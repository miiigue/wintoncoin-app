'use strict';
const { Contract, formatUnits, id } = require('ethers');
const { configFromManifest } = require('./exchangeIndexerV6');
const horizons=[7,30,60,90];
const cache=new WeakMap();

/**
 * Lee la paridad global autoritativa BLUE == RED y los saldos de Tesorería/Reserva
 * en un mismo bloque confirmado. Nunca convierte fallos RPC en 0.
 */
async function readGlobalParity(config, customProvider = null) {
    try {
        const provider = customProvider || require('./marketplaceDeployment').provider();
        const expectedChainId = BigInt(config.chainId);
        const network = await provider.getNetwork();
        if (network?.chainId !== expectedChainId) {
            return { available: false, error: 'chain_mismatch' };
        }
        const block = await provider.getBlock('safe');
        if (!block || block.number == null || !block.hash) {
            return { available: false, error: 'safe_block_unavailable' };
        }
        const blockTag = block.number;
        const tokenAbi = [
            'function decimals() view returns(uint8)',
            'function totalSupply() view returns(uint256)',
            'function balanceOf(address) view returns(uint256)'
        ];
        const blue = new Contract(config.contracts.BlueTokenV6, tokenAbi, provider);
        const red = new Contract(config.contracts.RedTokenV6, tokenAbi, provider);
        const treasuryAddr = config.contracts.ProtocolTreasuryV6 || null;
        const reserveAddr = config.contracts.Reserve || config.contracts.LiquidityReserve || null;

        const [blueDec, redDec, blueSupply, redSupply, treasuryBal, reserveBal] = await Promise.all([
            blue.decimals({ blockTag }),
            red.decimals({ blockTag }),
            blue.totalSupply({ blockTag }),
            red.totalSupply({ blockTag }),
            treasuryAddr ? blue.balanceOf(treasuryAddr, { blockTag }) : Promise.resolve(null),
            reserveAddr ? blue.balanceOf(reserveAddr, { blockTag }) : Promise.resolve(null)
        ]);
        if (blueDec !== 6n || redDec !== 6n) {
            return { available: false, error: 'decimals_mismatch' };
        }
        const blockAfter = await provider.getBlock(blockTag);
        if (!blockAfter || blockAfter.hash !== block.hash) {
            return { available: false, error: 'block_hash_changed' };
        }

        const diff = redSupply - blueSupply;
        return {
            available: true,
            blockNumber: blockTag,
            blockHash: block.hash,
            capturedAt: new Date().toISOString(),
            blueTotalSupply: formatUnits(blueSupply, 6),
            redTotalSupply: formatUnits(redSupply, 6),
            treasuryAvailable: Boolean(treasuryAddr),
            treasuryBlueBalance: treasuryBal != null ? formatUnits(treasuryBal, 6) : null,
            reserveAvailable: Boolean(reserveAddr),
            reserveBlueBalance: reserveBal != null ? formatUnits(reserveBal, 6) : null,
            parityOk: blueSupply === redSupply,
            difference: formatUnits(diff, 6)
        };
    } catch {
        // Fail-closed: nunca devolver 0 ante un fallo de RPC, red, decimales o cambio de hash.
        return { available: false, error: 'parity_unavailable' };
    }
}

// This is an operational sample. Wallets are observed at different safe
// blocks. Never use these totals to authorize, reprice or penalize a payment.
async function readSample(pool, config, fingerprint) {
    if (String(config.chainId)!=='11155420' || config.epoch!=='V6_DEMO') throw Error('DEMO_ONLY');
    const client=await pool.connect();
    let discard=false;
    try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await client.query("SET LOCAL statement_timeout='5s'");
        const key=[config.chainId,config.contracts.PaymentEngine.toLowerCase()];
        const {rows:[wallets]}=await client.query(`
          WITH sample AS (
            SELECT snapshot s,checked_at, (snapshot#>>'{term,used}')::numeric exposure
            FROM web3_wallet_snapshots
            WHERE chain_id=$1 AND core_address=$2 AND snapshot->>'epoch'='V6_DEMO'
              AND snapshot->>'finality'='safe' AND snapshot->'credit' ? 'hasMatured'
          )
          SELECT now() AS captured_at, count(*) AS observed, min(checked_at) AS oldest,
            count(*) FILTER(WHERE checked_at<now()-interval '15 minutes') AS stale,
            count(*) FILTER(WHERE (s#>>'{credit,hasMatured}')::boolean) AS matured_accounts,
            sum((s->>'blueAvailable')::numeric) AS free_blue,
            sum((s->>'blueOrdinaryParking')::numeric) AS parking,
            sum((s->>'blueStrictLocked')::numeric) AS blocked,
            sum((s#>>'{credit,maturedRed}')::numeric) AS matured,
            sum((s#>>'{credit,coveredByFifo}')::numeric) AS covered,
            sum((s#>>'{credit,uncoveredRed}')::numeric) AS uncovered,
            sum((s#>>'{collateralVault,reservedInExchange}')::numeric) AS reserved,
            sum(exposure) AS term_used, round(100*max(exposure)/nullif(sum(exposure),0),2) AS top_pct,
            ${horizons.map(d=>`CASE WHEN count(s#>>'{upcomingRed,${d}}')=count(*)
              THEN sum((s#>>'{upcomingRed,${d}}')::numeric) END AS due_${d}`).join(',')}
          FROM sample`,key);
        const market=[config.chainId,config.contracts.ExchangeRouter.toLowerCase()];
        const {rows:[sync]}=await client.query(`SELECT cursor_block,updated_at FROM web3_exchange_v6_sync
            WHERE chain_id=$1 AND router_address=$2 AND stream_fingerprint=$3 AND status='ready'
            AND cursor_hash IS NOT NULL AND updated_at>now()-interval '120 seconds'`,[...market,fingerprint]);
        let fifo=null;
        if (sync) {
            const {rows:[orders]}=await client.query(`
                SELECT coalesce(sum((data->>'remaining')::numeric) FILTER(WHERE data->>'side'='1'),0)*0.000001 AS waiting_usdt,
                 coalesce(sum((data->>'remaining')::numeric) FILTER(WHERE data->>'side'='0'),0)*0.000001 AS offered_blue,
                 round(avg((extract(epoch FROM now())-(data->>'createdAt')::numeric)/60)
                    FILTER(WHERE data->>'side'='1'),1) AS mean_minutes
                FROM web3_exchange_v6_orders WHERE chain_id=$1 AND router_address=$2
                 AND data->>'status' IN ('1','2') AND (data->>'remaining')::numeric>0`,market);
            fifo={...orders,...sync};
        }
        await client.query('COMMIT');
        client.release(discard);
        // Liberar la conexión SQL ANTES de esperar llamadas RPC.
        const globalParity = await readGlobalParity(config);
        return {wallets,fifo,globalParity};
    } catch(error) {
        await client.query('ROLLBACK').catch(()=>{discard=true;});
        client.release(discard);
        throw error;
    }
}
function sample(pool) {
    const config=require('./v6ChainBridge').activeV6Config();
    if (!config || config.epoch!=='V6_DEMO') throw Error('DEMO_ONLY');
    const streams=configFromManifest({...config.manifest,startBlocks:require('./v6ReleasePin').startBlocks}).streams;
    const key=config.fingerprint;
    const entry=cache.get(pool);
    if(entry?.key===key && entry.until>Date.now()) return entry.task;
    const task=readSample(pool,config,id(JSON.stringify(streams))).catch(err=>{
        if(cache.get(pool)?.task===task) cache.delete(pool);
        throw err;
    });
    cache.set(pool,{task,key,until:Date.now()+60000});
    return task;
}
module.exports={readSample,readGlobalParity,sample};
