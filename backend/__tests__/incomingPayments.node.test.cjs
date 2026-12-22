'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {amountFor,createFeed}=require('../src/services/incomingPayments');
const {follow}=require('../src/services/paymentFollow');
const {ChainOperationStore}=require('../src/services/chainOperationStore');
const {MarketplacePayments}=require('../src/services/marketplacePayments');
const {iface}=require('../src/services/marketplacePaymentV6');
const {abi}=require('../src/services/termSaleV61');
const payer='0x'+'11'.repeat(20),payee='0x'+'22'.repeat(20);
const hash='0x'+'33'.repeat(32),blockHash='0x'+'44'.repeat(32);
const contracts={PaymentEngine:'0x'+'55'.repeat(20),SaleTermsV61:'0x'+'66'.repeat(20)};
const config={contracts,epoch:'V6_DEMO',fingerprint:hash,chainId:'11155420'};
const row={hash,kind:'marketplace',id:'one',recipient:1,wallet:payee,
    authorization:{payer,payee,amount:2000000,feeBps:500,blueAmount:0,redAmount:2100000}};
const log={address:contracts.PaymentEngine,...iface.encodeEventLog('PaymentProcessed',[payer,payee,2000000,100000,0,2100000,1])};
const receipt={status:1,blockNumber:100,hash,blockHash,logs:[log]};
test('marketplace: amount excludes payer fee, invalid recipient, hash and revert rejected',()=>{
    assert.equal(amountFor(row,receipt,contracts),'2.0');
    assert.equal(amountFor({...row,wallet:payer},receipt,contracts),null);
    assert.equal(amountFor(row,{...receipt,hash:blockHash},contracts),null);
    assert.equal(amountFor(row,{...receipt,status:0},contracts),null);
    assert.throws(()=>amountFor(row,{...receipt,logs:[log,log]},contracts));
});
for(const extraDays of [0,30])test('sale net after seller fee, extra days '+extraDays,()=>{
    const sale={...row,kind:'sale',digest:hash,quote:{request:{message:{buyer:payer,seller:payee,saleId:blockHash,price:'2000000',extraDays}},amounts:{total:'2100000',net:'1920000'}}};
    const data=[blockHash,payer,payee,1,2100000,1920000,100000,80000,...(extraDays?[100,200]:[0]),hash];
    const saleLog={address:contracts.SaleTermsV61,...abi.encodeEventLog(extraDays?'TermSaleSettled':'SaleSettled',data)};
    const r={...receipt,logs:[saleLog]};
    assert.equal(amountFor(sale,r,contracts),'1.92');
    assert.equal(amountFor({...sale,digest:blockHash},r,contracts),null);
    assert.equal(amountFor({...sale,wallet:payer},r,contracts),null);
});
test('receipt-only reconciliation never broadcasts when receipt disappears',async()=>{
    const result=await ChainOperationStore.prototype.advanceLocked.call({provider:{
        getNetwork:async()=>({chainId:11155420}),getTransactionReceipt:async()=>null,
        broadcastTransaction:()=>assert.fail('broadcast')}},
        {id:'1',chain_id:'11155420',state:'pending',steps:[{hash}]},{query:async()=>{}},{receiptOnly:true});
    assert.equal(result.pending,true);
});
test('unsecured block cannot advance',async()=>{
    assert.equal(await follow({pool:{query:async()=>({rows:[row]})},rpc:{getBlock:async()=>({number:99}),getTransactionReceipt:async()=>receipt},
        config,store:{finality:'safe'}}),0);
});
test('settlement queue bounded to two concurrent operations',async()=>{
    let active=0,high=0;
    const seen=new Set();
    const total=await MarketplacePayments.prototype.sweep.call({pool:{query:async()=>({rows:Array.from({length:20},(_,id)=>({id}))})},
        settle:async id=>{seen.add(id);high=Math.max(high,++active);await new Promise(setImmediate);active--;return true;}},20,2);
    assert.deepEqual([total,seen.size,high],[20,20,2]);
});
test('1000 simulated subscriptions share reads, no disclosure across accounts, orphan removed',async()=>{
    const responses=[],frames=[],seen=[];
    let reads=0,canonical=blockHash;
    const feed=createFeed({config,pool:{query:async()=>({rows:[row]})},rpc:{
        getNetwork:async()=>({chainId:11155420}),getTransactionReceipt:async()=>{reads++;return receipt;},
        getBlock:async()=>({hash:canonical})}});
    try{
        for(let i=1;i<=1000;i++){
            const res=new EventEmitter();
            res.set=()=>{};
            res.write=s=>{if(s.startsWith('data: ')){frames.push([i,s]);if(s.includes('one'))seen.push(i);}};
            responses.push(res);
            feed.subscribe(i,res);
        }
        await new Promise(setImmediate);
        assert.deepEqual(seen,[1]);
        assert.equal(frames.length,1);
        assert.equal(reads,1);
        canonical=hash;
        await new Promise(r=>setTimeout(r,2200));
        assert.deepEqual(frames.filter(([id])=>id===1).at(-1),[1,'data: []\n\n']);
    }finally{responses.forEach(r=>r.emit('close'));}
});
test('PostgreSQL real aislado: filtra el destinatario y excluye pagos ya conciliados',
 {skip:process.env.WINTON_QUEUE_PG_TEST!=='1'},async()=>{
    const db=new (require('pg').Client)({host:'127.0.0.1',port:58136,user:'queue_test',database:'postgres',ssl:false});
    await db.connect();
    try{
        assert.match((await db.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\','/'),/\/pg-queue-136$/);
        await db.query(`CREATE TEMP TABLE users(id int,account_status text,web3_wallet_address text,username text);
            CREATE TEMP TABLE publications(id bigint,title text);
            CREATE TEMP TABLE chain_operations(id uuid,chain_id text,kind text,state text,steps jsonb,payload jsonb,created_at timestamptz);
            CREATE TEMP TABLE term_sale_acceptances(acceptance_id bigint,seller_id bigint,buyer_id bigint,publication_id bigint,digest text,state text,agreement jsonb,closed_at timestamptz,tx_hash text);
            CREATE TEMP TABLE marketplace_payment_settlements(operation_id uuid,applied_at timestamptz,tx_hash text);`);
        await require('../migrations/147_incoming_payments').up(db);
        await db.query("INSERT INTO users VALUES (1,'active',$1,'seller'),(2,'active',$2,'buyer')",[payee,payer]);
        await db.query("INSERT INTO publications VALUES (7,'Car wash')");
        await db.query(`INSERT INTO chain_operations SELECT gen_random_uuid(),'11155420','marketplace','pending',$1,$2,now() FROM generate_series(1,1000)`,
            [JSON.stringify([{hash}]),{payeeId:1,payerId:2,publicationId:7,fingerprint:hash,authorization:row.authorization}]);
        const {query}=require('../src/services/incomingPayments');
        const read=async id=>{
            const all=[];
            for(;;){
                const last=all.at(-1);
                const {rows}=await db.query(query,[hash,[id],last?.cursor_time||null,last?.id||null]);
                all.push(...rows);
                if(rows.length<128)return all;
            }
        };
        assert.equal((await read(2)).length,0);
        const pending=await read(1);
        assert.equal(pending.length,1000);
        assert.equal(new Set(pending.map(p=>p.id)).size,1000);
        assert.ok(pending.every(p=>p.payer_username==='buyer'&&p.concept==='Car wash'&&p.settled===false));
        await db.query('INSERT INTO marketplace_payment_settlements SELECT id, now(), $1 FROM chain_operations',[hash]);
        assert.equal((await read(1))[0].settled,true);
        await db.query("UPDATE marketplace_payment_settlements SET applied_at=now()-interval '1 minute'");
        assert.equal((await read(1)).length,0);
        await db.query("INSERT INTO term_sale_acceptances VALUES (10,1,2,7,$1,'submitted','{}',null,null)",[hash]);
        await db.query("INSERT INTO chain_operations VALUES (gen_random_uuid(),'11155420','sale','pending',$1,$2,now())",
            [JSON.stringify([{hash}]),{acceptanceId:10,digest:hash,fingerprint:hash}]);
        const [sale]=await read(1);
        assert.equal(sale.publication_id,'7');
        assert.equal(sale.concept,'Car wash');
        assert.equal(sale.payer_username,'buyer');
        assert.equal(sale.settled,false);
        assert.equal((await read(2)).length,0);
        await db.query("UPDATE term_sale_acceptances SET state='confirmed',closed_at=now(),tx_hash=$1",[hash]);
        assert.equal((await read(1))[0].settled,true);
    }finally{await db.end();}
});
test('canal RPC de avisos agrupa lecturas y rechaza escrituras sin transporte',async()=>{
    const {ChainRpcProvider}=require('../src/services/chainRpcProvider');
    const provider=new ChainRpcProvider(['http://127.0.0.1:1'],11155420,5000,true,true);
    const calls=[];
    provider.transport=async(_,payload)=>{
        calls.push(payload);
        if(!Array.isArray(payload))return {id:payload.id,jsonrpc:'2.0',result:'0xaa37dc'};
        return payload.map(q=>({id:q.id,jsonrpc:'2.0',result:null}));
    };
    try{
        await assert.rejects(provider._send({method:'eth_sendRawTransaction',params:[],id:1}),/solo admite/);
        assert.equal(calls.length,0);
        const result=await provider._send([1,2].map(id=>({method:'eth_getTransactionReceipt',params:[hash],id,jsonrpc:'2.0'})));
        assert.equal(result.length,2);
        assert.equal(calls.filter(Array.isArray).length,1);
    }finally{provider.destroy();}
});
