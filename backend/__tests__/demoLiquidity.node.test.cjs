'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {classifyCoverage}=require('../src/services/redCoverageV6');
const {readSample}=require('../src/services/demoLiquidity');

test('FIFO exige reserva efectiva neta además de BLUE elegibles. Unidades mínimas y coberturas parciales',()=>{
    const check=(reserved,eligible=0n)=>classifyCoverage({matured:100000000n,eligible,reserved,feeBps:100n});
    assert.equal(check(100000000n).uncoveredRed,'1.0');
    assert.equal(check(101010101n).settlementState,'covered_fifo');
    assert.equal(check(101010100n).uncoveredRed,'0.000001');
    assert.equal(check(100000000n,1000000n).isDelinquent,false);
    assert.equal(check(0n,100000000n).settlementState,'awaiting_burn');
    assert.equal(check(0n,80000000n).uncoveredRed,'20.0');
    assert.throws(()=>check(-1n));
    for(const fee of [0n,1n,100n,500n])for(let i=1n;i<=500n;i++){
        const gross=i*1050407n, left=gross/3n, right=gross-left;
        const net=n=>n-n*fee/10000n;
        assert(net(left)+net(right)>=net(gross));
        const result=classifyCoverage({matured:net(gross),eligible:0n,reserved:gross,feeBps:fee});
        assert.equal(result.settlementState,'covered_fifo');
    }
});

test('Muestra operativa aislada, cobertura, FIFO reciente, índice atrasado y diferentes horizontes',{
    skip:process.env.WINTON_QUEUE_PG_TEST!=='1'
},async()=>{
    const {Pool}=require('pg');
    const schema='liquidity_'+process.pid+'_'+Date.now();
    const pool=new Pool({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false,options:'-c search_path='+schema});
    const core='0x'+'1'.repeat(40), router='0x'+'2'.repeat(40);
    const config={epoch:'V6_DEMO',chainId:'11155420',contracts:{PaymentEngine:core,ExchangeRouter:router}};
    const sample=()=>readSample(pool,config,'stream');
    let created=false;
    try{
        assert.match((await pool.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\','/'),/\/pg-queue-136$/);
        await pool.query('CREATE SCHEMA '+schema);created=true;
        await pool.query('CREATE TABLE app_settings(setting_key text primary key,setting_value text)');
        await require('../migrations/118_chain_wallet_snapshots').up(pool);
        await require('../migrations/127_exchange_indexer_v6').up(pool);
        const snap={epoch:'V6_DEMO',finality:'safe',blueAvailable:'20',blueOrdinaryParking:'5',blueStrictLocked:'40',
            credit:{hasMatured:true,maturedRed:'10',coveredByFifo:'9',uncoveredRed:'1'},term:{used:'40'},
            collateralVault:{reservedInExchange:'10'},upcomingRed:{7:'0',30:'20',60:'30',90:'35'}};
        const insert=(address,s)=>pool.query('INSERT INTO web3_wallet_snapshots VALUES(11155420,$1,$2,1,$3,$4,now())',
            [core,address,'0x'+'b'.repeat(64),s]);
        await insert(core,snap);
        const a=await sample();
        assert.equal(a.fifo,null);assert.equal(a.wallets.due_30,'20');assert.equal(a.wallets.covered,'9');
        await insert(router,{...snap,upcomingRed:null});
        await pool.query("INSERT INTO web3_exchange_v6_sync VALUES(11155420,$1,1,'stream',2,'hash','ready',now())",[router]);
        for(const [i,side,status] of [[1,0,1],[2,1,2],[3,1,5]]){
            await pool.query("INSERT INTO web3_exchange_v6_orders VALUES(11155420,$1,$2,$3,1,'hash')",[router,i,
                {side,status,remaining:'3000000',createdAt:Math.floor(Date.now()/1000)-60}]);
        }
        const b=await sample();
        assert.equal(b.wallets.due_30,null);assert.equal(b.wallets.top_pct,'50.00');
        assert.equal(b.fifo.waiting_usdt,'3.000000');assert.equal(b.fifo.offered_blue,'3.000000');
        await pool.query("UPDATE web3_exchange_v6_sync SET updated_at=now()-interval '10 minutes'");
        assert.equal((await sample()).fifo,null);
        await assert.rejects(readSample(pool,{...config,chainId:'1'},'stream'),/DEMO_ONLY/);
    }finally{
        if(created) await pool.query('DROP SCHEMA '+schema+' CASCADE');
        await pool.end();
    }
});
