'use strict';

jest.mock('../src/services/marketplaceDeployment',()=>({
    isV6Epoch:epoch=>epoch==='V6_DEMO', validate:jest.fn(async()=>{})
}));
const { id, zeroPadValue }=require('ethers');
const { createQueue }=require('../src/services/chainMaintenanceQueue');
const { createMaintenanceWorker }=require('../src/services/chainMaintenance');
const config={chainId:'11155420',epoch:'V6_DEMO',
    contracts:{PaymentEngine:'0x'+'11'.repeat(20),CommitmentLedger:'0x'+'22'.repeat(20)}};
const hash='0x'+'aa'.repeat(32);
const wallet=n=>'0x'+n.toString(16).padStart(40,'0');
const snapshot=(w)=>({
    success:true,chainId:config.chainId,epoch:config.epoch,wallet:w,finality:'safe',
    blockNumber:50,blockHash:hash,credit:{isKYCVerified:true,isDelinquent:false,hasMatured:true},
    blueBalance:'5',blueEligible:'2',redCommitment:'2',debtLots:[{dueAt:'2020-01-01T00:00:00Z'}]
});
const wait=()=>new Promise(resolve=>setTimeout(resolve,4));
function harness(n,override={}) {
    const jobs=Array.from({length:n},(_,i)=>({id:i+1,web3_wallet_address:wallet(i+1)}));
    const queue={discover:jest.fn(),seed:jest.fn(),claim:async(lane,count)=>lane===0?jobs.splice(0,count):[],
        finish:jest.fn(),renew:jest.fn(async()=>true)};
    const opts={queueFactory:()=>queue,config,execute:jest.fn(async()=>({success:true})),
        rpc:{getBlock:async()=>({hash})},bridge:{getUserAuditDetailed:async w=>snapshot(w)},...override};
    const worker=createMaintenanceWorker({query:async()=>({rowCount:1})},opts);
    return {worker,queue,opts};
}
test('Las lecturas se solapan con límite, las firmas no y el mismo proceso no duplica ciclos',async()=>{
    let reads=0,writes=0,peakReads=0,peakWrites=0;
    const {worker,queue}=harness(7,{concurrency:3,
        bridge:{getUserAuditDetailed:async w=>{
            peakReads=Math.max(peakReads,++reads);await wait();reads--;return snapshot(w);
        }},execute:async()=>{peakWrites=Math.max(peakWrites,++writes);await wait();writes--;return {success:true};}
    });
    const running=worker.tick();
    expect(await worker.tick()).toEqual({status:'busy'});
    expect(await running).toMatchObject({checked:7,failed:0});
    expect([peakReads,peakWrites]).toEqual([3,1]);
    expect(queue.finish).toHaveBeenCalledTimes(7);
});
test('Una lease expirada entre lectura y envío no autoriza la firma',async()=>{
    const {worker,opts,queue}=harness(1);
    queue.renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await worker.tick()).toMatchObject({failed:1});
    expect(opts.execute).not.toHaveBeenCalled();
    expect(queue.finish.mock.calls[0][1]).toBeUndefined();
});
test('Drena más de veinte vencimientos con un tope de cinco páginas por ciclo',async()=>{
    const {worker}=harness(115);
    expect(await worker.tick()).toMatchObject({checked:100,failed:0});
    expect(await worker.tick()).toMatchObject({checked:15,failed:0});
});
test('FIFO ya cubierto sin BLUE elegibles no solicita un segundo patrocinio',async()=>{
    const {worker,opts}=harness(1,{bridge:{getUserAuditDetailed:async w=>{
        const s=snapshot(w);s.credit.settlementState='covered_fifo';
        return {...s,blueEligible:'0',collateralVault:{automaticAtMaturity:true}};
    }},checkCollateralConsent:async()=>true,loadCollateralOrders:async()=>['1'],executeCollateral:jest.fn()});
    expect(await worker.tick()).toMatchObject({checked:1,failed:0});
    expect(opts.execute).not.toHaveBeenCalled();expect(opts.executeCollateral).not.toHaveBeenCalled();
});
test('Un error del indexador no bloquea los vencimientos conocidos, incluso con cobertura al día',async()=>{
    const {worker,opts,queue}=harness(1);
    queue.discover.mockRejectedValueOnce(Error('RPC'));
    expect(await worker.tick()).toMatchObject({failed:1,checked:1});
    expect(opts.execute).toHaveBeenCalledTimes(1);
});
test('No consume BLUE estrictamente bloqueados, sin consentimiento tampoco usa la garantía',async()=>{
    const {worker,opts}=harness(1,{bridge:{getUserAuditDetailed:async w=>({
        ...snapshot(w),blueEligible:'0',collateralVault:{automaticAtMaturity:true}
    })},checkCollateralConsent:async()=>false,executeCollateral:jest.fn()});
    await worker.tick();
    expect(opts.execute).not.toHaveBeenCalled();expect(opts.executeCollateral).not.toHaveBeenCalled();
});
test.each([{wallet:wallet(9)},{epoch:'other'},{blockHash:'bad'},{debtLots:[]},{chainId:'1'},{finality:'latest'}])(
    'Rechaza instantáneas incoherentes %p',async fields=>{
        const {worker,opts}=harness(1,{bridge:{getUserAuditDetailed:async w=>({...snapshot(w),...fields})}});
        expect(await worker.tick()).toMatchObject({failed:1});expect(opts.execute).not.toHaveBeenCalled();
    });
test('La cola rechaza despliegues fuera de Demo',()=>{
    expect(()=>createQueue({}, {...config,chainId:'1'})).toThrow('NOT_DEMO_QUEUE');
});
const pgTest=process.env.WINTON_QUEUE_PG_TEST==='1'?test:test.skip;
pgTest('PG aislado: concurrencia, reanudación, eventos, cambio de dirección e índice con 100.000 filas',async()=>{
    const {Pool}=require('pg');
    const schema='maintenance_'+process.pid+'_'+Date.now();
    const pool=new Pool({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',options:'-c search_path='+schema});
    let created=false;
    try {
        const db=async(sql,p)=>(await pool.query(sql,p)).rows;
        expect((await db('SHOW data_directory'))[0].data_directory.replaceAll('\\','/')).toMatch(/\/pg-queue-136$/);
        await db('CREATE SCHEMA '+schema);created=true;
        await db('CREATE TABLE users (id INTEGER PRIMARY KEY,web3_wallet_address TEXT UNIQUE)');
        await db('CREATE UNIQUE INDEX users_wallet ON users(lower(web3_wallet_address))');
        for(const n of [1,2,3])await db('INSERT INTO users VALUES($1,$2)',[n,wallet(n)]);
        const migration=require('../migrations/136_chain_maintenance_queue');
        await migration.up(pool);await migration.up(pool);
        const q=createQueue(pool,config);
        const event={address:config.contracts.CommitmentLedger,blockNumber:51,blockHash:hash,data:'0x'+'00'.repeat(96),
            topics:[id('CommitmentAmortized(address,uint256,uint256,bool)'),zeroPadValue(wallet(2),32)]};
        let number=50;
        const rpc={getBlock:async n=>({number:n==='safe'?number:n,hash}),getLogs:async()=>[event]};
        await q.discover(rpc);await q.seed(2);
        const jobs=(await Promise.all([q.claim(2,1),q.claim(2,1)])).flat();
        expect(jobs.map(x=>x.id).sort()).toEqual([1,2]);
        expect(await q.claim(2,10)).toHaveLength(0);
        await db("UPDATE web3_maintenance_queue SET lease_until=NOW()-interval '1 second' WHERE wallet_address=$1",[wallet(1)]);
        const [newLease]=await q.claim(2,1);
        const oldLease=jobs.find(x=>x.id===1);
        expect(await q.renew(oldLease)).toBe(false);
        await q.finish(oldLease,snapshot(wallet(1)));
        expect(await q.renew(newLease)).toBe(true);
        await q.finish(newLease,{debtLots:[{dueAt:'2099-01-01T00:00:00Z'}]});
        number=51;
        await Promise.all([q.discover(rpc),q.discover(rpc)]);
        const changed=jobs.find(x=>x.id===2);
        expect(await q.renew(changed)).toBe(false);
        await q.finish(changed,{debtLots:[]});
        const [again]=await q.claim(1,2);
        expect(again.id).toBe(2);expect(Number(again.revision)).toBe(1);
        await q.finish(again,snapshot(wallet(2)));
        await q.seed(2);const [third]=await q.claim(2,2);
        expect(third.id).toBe(3);
        await db('UPDATE users SET web3_wallet_address=$1 WHERE id=3',[wallet(4)]);
        expect(await q.renew(third)).toBe(false);
        await q.finish(third);
        const [relinked]=await q.claim(1,2);
        expect(relinked.web3_wallet_address).toBe(wallet(4));
        await q.finish(relinked,{debtLots:[]});
        expect((await db('SELECT count(*)::int AS n FROM web3_maintenance_queue WHERE due_at IS NOT NULL'))[0].n).toBe(2);
        number=52;
        await expect(q.discover({...rpc,getLogs:async()=>[{...event,removed:true}]})).rejects.toThrow('INVALID_LEDGER_EVENT');
        expect(Number((await db('SELECT cursor_number FROM web3_maintenance_heads'))[0].cursor_number)).toBe(51);
        const blue=wallet(31),vault=wallet(32);
        const full=createQueue(pool,{...config,contracts:{...config.contracts,BlueTokenV6:blue,CollateralVaultV6:vault}});
        const word=n=>zeroPadValue(wallet(n),32);
        const transfer={address:blue,blockNumber:52,blockHash:hash,data:word(5),
            topics:[id('Transfer(address,address,uint256)'),word(0),word(4)]};
        const reserve={...transfer,address:vault,
            topics:[id('CollateralOrderCreated(address,uint64,uint128)'),word(2),word(10)]};
        for (const invalid of [{...transfer,address:vault},{...reserve,address:blue},{...transfer,data:'0x'},
            {...transfer,blockHash:'0x'+'ff'.repeat(32)},{...transfer,topics:[...transfer.topics.slice(0,2),'0x'+'ff'.repeat(32)]}]) {
            await expect(full.discover({...rpc,getLogs:async()=>[invalid]})).rejects.toThrow('INVALID_LEDGER_EVENT');
        }
        const before=await db('SELECT wallet_address,revision FROM web3_maintenance_queue ORDER BY wallet_address');
        const getLogs=jest.fn(async()=>[transfer,transfer,reserve,
            {...transfer,topics:[transfer.topics[0],word(4),word(99)]},
            {...transfer,data:word(0),topics:[transfer.topics[0],word(1),word(4)]}]);
        await full.discover({...rpc,getLogs});
        expect(getLogs).toHaveBeenCalledTimes(1);
        expect(getLogs.mock.calls[0][0].address.map(a=>a.toLowerCase())).toEqual([config.contracts.CommitmentLedger,blue,vault]);
        const after=await db('SELECT wallet_address,revision FROM web3_maintenance_queue ORDER BY wallet_address');
        const affected=new Set([wallet(2),wallet(4)]);
        expect(after).toEqual(before.map(row=>({...row,revision:String(Number(row.revision)+Number(affected.has(row.wallet_address)))})));
        await db(`INSERT INTO web3_maintenance_queue(chain_id,core_address,wallet_address,priority,next_check_at)
            SELECT $1,$2,'0x'||lpad(to_hex(n),40,'0'),0,NOW()+interval '2 days' FROM generate_series(10,100009) n`,
            [config.chainId,config.contracts.PaymentEngine]);
        await db('ANALYZE web3_maintenance_queue');
        await db("UPDATE web3_maintenance_queue SET next_check_at=NOW() WHERE wallet_address=ANY($1::text[])",[Array.from({length:30},(_,i)=>wallet(10+i))]);
        const plan=await db(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT wallet_address FROM web3_maintenance_queue
            WHERE chain_id=$1 AND core_address=$2 AND priority=0 AND next_check_at<=NOW()
            ORDER BY next_check_at,wallet_address LIMIT 20 FOR UPDATE SKIP LOCKED`,
            [config.chainId,config.contracts.PaymentEngine]);
        expect(JSON.stringify(plan)).toContain('web3_maintenance_ready');
        const execution=plan[0]['QUERY PLAN'][0];
        expect(execution.Plan['Actual Rows']).toBe(20);
        console.info('Local PostgreSQL, 100003 rows, claim candidate lookup only',
            {ms:execution['Execution Time'],hits:execution.Plan['Shared Hit Blocks'],rows:execution.Plan['Actual Rows']});
        await migration.down(pool);
    }finally{
        if(created)await pool.query('DROP SCHEMA '+schema+' CASCADE');
        await pool.end();
    }
},60000);
