'use strict';
const { randomUUID } = require('crypto');
const { id, getAddress, ZeroAddress } = require('ethers');

// PostgreSQL schedules reads. Only a fresh canonical snapshot and the existing
// contract, consent and gas checks can authorize a write.
// Static event signatures only. Each emitter has its own allowlist because the
// RPC topic filter applies the union of signatures to the union of addresses.
function events(definitions) {
    return new Map(definitions.map(([signature,indexed,words])=>[id(signature),{indexed,words}]));
}
const LEDGER = events([
    ['CommitmentCreated(address,uint256,uint256,uint256,uint256,uint256)',2,4],
    ['CommitmentExtended(address,uint256,uint256,uint256,uint256)',2,3],
    ['CommitmentAmortized(address,uint256,uint256,bool)',1,3]
]);
const BLUE = events([['Transfer(address,address,uint256)',2,1]]);
const VAULT = events([
    ['Deposited(address,uint256)',1,1],['Withdrawn(address,uint256)',1,1],
    ['CollateralOrderCreated(address,uint64,uint128)',2,1],
    ['CollateralConsumed(address,uint64,uint128,uint128)',2,2],
    ['CollateralReturned(address,uint64,uint128)',2,1],
    ['AutomaticExchangeCollateralChanged(address,bool)',1,1],
    ['ExistingOrderCollateralized(address,uint64,uint128,bool)',2,2],
    ['ExistingOrderCollateralReleased(address,uint64,uint128)',2,1]
]);
const HASH = /^0x[0-9a-f]{64}$/i;
const LEASE_SECONDS = 180;

function createQueue(pool, config) {
    const key = [String(config.chainId), getAddress(config.contracts.PaymentEngine).toLowerCase()];
    const ledger = getAddress(config.contracts.CommitmentLedger);
    if (key[0] !== '11155420' || config.epoch !== 'V6_DEMO') throw Error('NOT_DEMO_QUEUE');
    const emitters=new Map([[ledger,LEDGER]]);
    for (const [target,allowed] of [[config.contracts.BlueTokenV6,BLUE],[config.contracts.CollateralVaultV6,VAULT]]) {
        if (target==null) continue;
        const address=getAddress(target);
        if(address===ZeroAddress || emitters.has(address)) throw Error('INVALID_QUEUE_EMITTER');
        emitters.set(address,allowed);
    }
    const addresses=[...emitters.keys()];
    const signatures=[...emitters.values()].flatMap(group=>[...group.keys()]);

    // New installations reconcile existing users in finite pages. New wallet
    // links are enqueued by trigger, including older IDs and wallet rotations.
    async function seed(limit) {
        await pool.query(`WITH head AS (
            SELECT after_user_id FROM web3_maintenance_heads WHERE chain_id=$1 AND core_address=$2
            FOR UPDATE SKIP LOCKED
        ), batch AS (
            SELECT id,lower(web3_wallet_address) AS wallet FROM users
            WHERE id>(SELECT after_user_id FROM head) ORDER BY id LIMIT $3
        ), jobs AS (
            INSERT INTO web3_maintenance_queue(chain_id,core_address,wallet_address,priority)
            SELECT $1,$2,wallet,2 FROM batch WHERE wallet ~ '^0x[0-9a-f]{40}$'
            ORDER BY wallet ON CONFLICT DO NOTHING
        ) UPDATE web3_maintenance_heads SET after_user_id=(SELECT max(id) FROM batch)
            WHERE chain_id=$1 AND core_address=$2 AND EXISTS(SELECT FROM batch)`, [...key,limit]);
    }

    // Scan a bounded range of safe logs, including direct contract activity.
    // The cursor and all wakeups commit in one statement. Concurrent scanners
    // may read the same logs, but only the winner advances the cursor.
    async function discover(rpc) {
        const safe = await rpc.getBlock('safe');
        if (!Number.isSafeInteger(safe?.number) || safe.number<0 || !HASH.test(safe.hash)) throw Error('INVALID_SAFE_HEAD');
        await pool.query(`INSERT INTO web3_maintenance_heads(chain_id,core_address,cursor_number,cursor_hash)
            VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[...key,safe.number,safe.hash]);
        const {rows:[head]} = await pool.query(`SELECT cursor_number,cursor_hash FROM web3_maintenance_heads
            WHERE chain_id=$1 AND core_address=$2`,key);
        const cursor=Number(head.cursor_number);
        if (!Number.isSafeInteger(cursor) || cursor<0 || safe.number<cursor) throw Error('SAFE_HEAD_BEHIND_CURSOR');
        const prev = cursor===safe.number ? safe : await rpc.getBlock(cursor);
        if (!HASH.test(prev?.hash)) throw Error('NO_CURSOR_HASH');
        if (prev.hash!==head.cursor_hash) {
            // Replay recent history, wake future commitments even after a deep
            // reorg via periodic, bounded revalidation of all queue entries.
            const rewind=await rpc.getBlock(Math.max(0,cursor-1024));
            if (!HASH.test(rewind?.hash) || rewind.number!==Math.max(0,cursor-1024)) throw Error('NO_REWIND_HASH');
            await pool.query(`UPDATE web3_maintenance_heads SET cursor_number=$5,cursor_hash=$6
                WHERE chain_id=$1 AND core_address=$2 AND cursor_number=$3 AND cursor_hash=$4`,
                [...key,cursor,head.cursor_hash,rewind.number,rewind.hash]);
            throw Error('CURSOR_REORG');
        }
        if (cursor===safe.number) return;
        const end=Math.min(safe.number,cursor+512);
        const tip=end===safe.number ? safe : await rpc.getBlock(end);
        if (!HASH.test(tip?.hash) || tip.number!==end) throw Error('INVALID_PAGE_HASH');
        const logs=await rpc.getLogs({address:addresses.length===1?ledger:addresses,fromBlock:cursor+1,toBlock:end,topics:[signatures]});
        const wallets=new Set();
        for (const log of logs) {
            const group=emitters.get(getAddress(log.address));
            const spec=group?.get(log.topics?.[0]);
            if (log.removed || !spec || !Array.isArray(log.topics) || log.topics.length!==1+spec.indexed ||
                !log.topics.every(t=>HASH.test(t)) || !/^0x[0-9a-f]+$/i.test(log.data) ||
                log.data.length!==2+64*spec.words || !HASH.test(log.blockHash) ||
                (log.blockNumber===end && log.blockHash!==tip.hash) || !Number.isSafeInteger(log.blockNumber) ||
                log.blockNumber<=cursor || log.blockNumber>end) throw Error('INVALID_LEDGER_EVENT');
            for (const topic of log.topics.slice(1,group===BLUE?3:2)) {
                if (!/^0x0{24}[0-9a-f]{40}$/i.test(topic)) throw Error('INVALID_LEDGER_EVENT');
                const account='0x'+topic.slice(-40).toLowerCase();
                if (account!==ZeroAddress && (group!==BLUE || BigInt(log.data)!==0n)) wallets.add(account);
            }
        }
        if ((await rpc.getBlock(end))?.hash!==tip.hash) throw Error('LEDGER_REORG');
        await pool.query(`WITH moved AS (
            UPDATE web3_maintenance_heads SET cursor_number=$5,cursor_hash=$6
            WHERE chain_id=$1 AND core_address=$2 AND cursor_number=$3 AND cursor_hash=$4 RETURNING 1
        ) INSERT INTO web3_maintenance_queue AS q(chain_id,core_address,wallet_address)
            SELECT DISTINCT $1,$2,lower(web3_wallet_address) FROM users
            WHERE EXISTS (SELECT FROM moved) AND lower(web3_wallet_address)=ANY($7::text[])
            ORDER BY lower(web3_wallet_address)
            ON CONFLICT(chain_id,core_address,wallet_address) DO UPDATE SET
              revision=q.revision+1,priority=LEAST(q.priority,1),next_check_at=NOW()`,
            [...key,cursor,head.cursor_hash,end,tip.hash,[...wallets]]);
    }

    async function claim(priority,limit) {
        if (limit<=0) return [];
        return (await pool.query(`WITH batch AS (
            SELECT wallet_address FROM web3_maintenance_queue
            WHERE chain_id=$1 AND core_address=$2 AND priority=$3 AND next_check_at<=NOW()
                AND (lease_until IS NULL OR lease_until<=NOW())
            ORDER BY next_check_at,wallet_address LIMIT $4 FOR UPDATE SKIP LOCKED
        ) UPDATE web3_maintenance_queue AS q SET lease_id=$5,lease_until=NOW()+$6*interval '1 second'
          FROM batch WHERE q.chain_id=$1 AND q.core_address=$2 AND q.wallet_address=batch.wallet_address
          RETURNING q.wallet_address AS web3_wallet_address,q.revision,q.lease_id,q.failures,
              (SELECT id FROM users WHERE lower(web3_wallet_address)=q.wallet_address) AS id`,
        [...key,priority,limit,randomUUID(),LEASE_SECONDS])).rows;
    }

    const token = job=>[...key,job.web3_wallet_address,job.lease_id,job.revision];
    async function renew(job) {
        const result=await pool.query(`UPDATE web3_maintenance_queue q SET lease_until=NOW()+$7*interval '1 second'
            WHERE chain_id=$1 AND core_address=$2 AND wallet_address=$3 AND lease_id=$4
              AND revision=$5 AND lease_until>NOW()
              AND EXISTS (SELECT FROM users WHERE id=$6 AND lower(web3_wallet_address)=$3)`,
            [...token(job),job.id,LEASE_SECONDS]);
        return result.rowCount===1;
    }
    async function finish(job,snapshot) {
        if (!job.id) {
            await pool.query(`DELETE FROM web3_maintenance_queue WHERE chain_id=$1 AND core_address=$2
                AND wallet_address=$3 AND lease_id=$4 AND revision=$5
                AND NOT EXISTS (SELECT FROM users WHERE lower(web3_wallet_address)=$3)`,token(job));
            return;
        }
        const due=snapshot?.debtLots?.[0]?.dueAt || null;
        const retry=Math.min(3600,60*2**Math.min(job.failures,6));
        // A notification received during an audit increments revision. Release
        // this lease without overwriting that notification or a newer claim.
        await pool.query(`UPDATE web3_maintenance_queue SET lease_id=NULL,lease_until=NULL,
            due_at=CASE WHEN revision=$5 AND $6 THEN $7::timestamptz ELSE due_at END,
            priority=CASE WHEN revision<>$5 THEN priority WHEN NOT $6 THEN 1
                WHEN $7::timestamptz IS NULL THEN 2 WHEN $7<=NOW() THEN 1 ELSE 0 END,
            failures=CASE WHEN $6 OR revision<>$5 THEN 0 ELSE failures+1 END,
            next_check_at=CASE WHEN revision<>$5 THEN NOW()
                WHEN NOT $6 THEN NOW()+$8*interval '1 second'
                WHEN $7::timestamptz IS NULL THEN NOW()+interval '24 hours'
                WHEN $7<=NOW() THEN NOW()+interval '2 minutes'
                ELSE LEAST($7,NOW()+interval '24 hours') END
            WHERE chain_id=$1 AND core_address=$2 AND wallet_address=$3 AND lease_id=$4`,
            [...token(job),Boolean(snapshot),due,retry]);
    }
    return {discover,seed,claim,renew,finish};
}

module.exports={createQueue};
