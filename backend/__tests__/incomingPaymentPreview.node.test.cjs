'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {includedAmount,createFeed}=require('../src/services/incomingPayments');
const {iface}=require('../src/services/marketplacePaymentV6');
const {abi}=require('../src/services/termSaleV61');
const hex=(n,len=32)=>'0x'+n.toString(16).padStart(len*2,'0');
const payer=hex(1,20),payee=hex(2,20),hash=hex(3),blockHash=hex(4);
const contracts={PaymentEngine:hex(5,20),SaleTermsV61:hex(6,20)};
const config={contracts,chainId:'11155420',epoch:'V6_DEMO',fingerprint:hex(7)};
const row={kind:'marketplace',hash,wallet:payee,recipient:8,id:'one',
    authorization:{payer,payee,amount:1000000,feeBps:500,blueAmount:0,redAmount:1050000}};
const receipt={status:1,hash,blockHash,blockNumber:14,logs:[{address:contracts.PaymentEngine,
    ...iface.encodeEventLog('PaymentProcessed',[payer,payee,1000000,50000,0,1050000,1])}]};
function provider(){
    return {getNetwork:async()=>({chainId:11155420n}),getTransactionReceipt:async()=>receipt,
        getBlock:async()=>({number:14,hash:blockHash})};
}
test('1000 concurrent checks share reads, never share authorization or cache finality',async()=>{
    const rpc=provider(),counts={};
    for(const [key,read] of Object.entries(rpc)){
        counts[key]=0;
        rpc[key]=async(...args)=>{counts[key]++;return read(...args);};
    }
    const results=await Promise.all(Array.from({length:1000},(_,i)=>includedAmount(i%2?row:{...row,wallet:payer},rpc,config)));
    assert(results.every((amount,i)=>amount===(i%2?'1.0':null)));
    assert.deepEqual(counts,{getNetwork:1,getTransactionReceipt:1,getBlock:1});
    rpc.getBlock=async()=>({number:14,hash:hex(9)});
    assert.equal(await includedAmount(row,rpc,config),null);
    assert.equal(counts.getTransactionReceipt,2);
});
test('bad configuration, wrong chain, reverted, malformed or unavailable receipts fail closed',async()=>{
    const rpc=provider();
    assert.equal(await includedAmount(row,rpc,{...config,chainId:'2'}),null);
    for(const override of [
        {getNetwork:async()=>({chainId:2n})},
        {getTransactionReceipt:async()=>({...receipt,status:0})},
        {getTransactionReceipt:async()=>({...receipt,logs:[]})},
        {getBlock:async()=>({number:15,hash:blockHash})},
        {getBlock:async()=>{throw Error('timeout');}}
    ])assert.equal(await includedAmount(row,{...rpc,...override},config),null);
});
test('slow provider bounds outstanding reads, abandons previews without waiting for RPC retries',async()=>{
    const rpc=provider();
    let calls=0;
    rpc.getTransactionReceipt=()=>{calls++;return new Promise(()=>{});};
    const start=Date.now();
    const results=await Promise.all(Array.from({length:100},(_,i)=>includedAmount({...row,hash:hex(100+i)},rpc,config)));
    assert(results.every(v=>v===null));
    assert.equal(calls,24);
    assert(Date.now()-start<3000);
});
test('sale preview for buyer returns only verified seller net and rejects wrong digest',async()=>{
    const saleId=hex(12),digest=hex(13),rpc=provider();
    const sale={...row,kind:'sale',digest,quote:{request:{message:{buyer:payer,seller:payee,saleId,price:'1000000',extraDays:0}},amounts:{total:'1050000',net:'960000'}}};
    rpc.getTransactionReceipt=async()=>({...receipt,logs:[{address:contracts.SaleTermsV61,
        ...abi.encodeEventLog('SaleSettled',[saleId,payer,payee,1,1050000,960000,50000,40000,0,digest])}]});
    assert.equal(await includedAmount(sale,rpc,config),'0.96');
    assert.equal(await includedAmount({...sale,digest:hex(14)},rpc,config),null);
});
test('disconnected recipient cannot leak a stale preview to a reconnect after reorg',async()=>{
    const rpc=provider(),pool={query:async()=>({rows:[row]})};
    const feed=createFeed({config,pool,rpc});
    function connect(){
        const res=new EventEmitter();
        res.set=()=>{};
        res.events=[];
        res.write=chunk=>{if(chunk.startsWith('data: '))res.events.push(JSON.parse(chunk.slice(6)));};
        feed.subscribe(8,res);
        return res;
    }
    const first=connect();
    try{
        await new Promise(setImmediate);
        assert.equal(first.events[0][0].settled,false);
        assert.equal(first.events[0][0].amount,'1.0');
    }finally{first.emit('close');}
    rpc.getBlock=async()=>({number:14,hash:hex(11)});
    const next=connect();
    try{
        await new Promise(setImmediate);
        assert.deepEqual(next.events,[[]]);
    }finally{next.emit('close');}
});
