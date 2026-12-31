'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createFeed,deliveryQuery}=require('../src/services/incomingPayments');
const policy=require('../src/services/rapidDeliveryPolicy');
const {reconcile}=require('../src/services/deliveryVerification');
const {iface}=require('../src/services/marketplacePaymentV6');
const addr=n=>'0x'+String(n).padStart(40,'0');
const hash='0x'+'3'.repeat(64),blockHash='0x'+'4'.repeat(64);
const config={chainId:'11155420',epoch:'V6_DEMO',fingerprint:'fixture',contracts:{PaymentEngine:addr(9)}};
const sale={id:'test',recipient:2,buyer_id:1,kind:'marketplace',hash,wallet:addr(2),settled:false,
    authorization:{payer:addr(1),payee:addr(2),amount:1000000,feeBps:500,blueAmount:0,redAmount:1050000}};
function rpc(block=blockHash){
    return {getNetwork:async()=>({chainId:11155420n}),getBlock:async()=>({number:7,hash:block}),
        getTransactionReceipt:async()=>({hash,blockNumber:7,blockHash:block,status:1,
        logs:[{address:addr(9),...iface.encodeEventLog('PaymentProcessed',[addr(1),addr(2),1000000,50000,0,1050000,1])}]})};
}
function stream(t,nodes,row=sale){
    t.mock.method(policy,'getPolicy',async()=>({enabled:true,allowUnfunded:true,requireDualRpc:true,version:1,rapidLimit:'50',buyerLimit:'50',safeLimit:'100',globalLimit:'5000'}));
    const fallback=t.mock.fn(async()=>({chainId:11155420n}));
    const decide=t.mock.method(policy,'decide',async()=>({state:'authorized',canDeliver:true}));
    const pool={query:async sql=>({rows:sql===deliveryQuery?[row]:[]})};
    const feed=createFeed({config,pool,rpc:{...rpc(),getNetwork:fallback},deliveryNodes:nodes});
    const read=()=>new Promise((resolve,reject)=>{
        const res=new EventEmitter();
        res.set=()=>{};
        res.end=()=>{res.emit('close');reject(Error('timeout'));};
        res.write=chunk=>{
            if(!chunk.startsWith('data:'))return;
            setImmediate(()=>{res.emit('close');resolve(JSON.parse(chunk.slice(5)));});
        };
        feed.subscribe(2,res,5000);
    });
    return {read,decide,fallback};
}
test('Dos tiempos agotados no generan una tercera lectura secuencial',async t=>{
    const stalled=()=>new Promise(()=>{});
    const calls=t.mock.fn(stalled);
    const s=stream(t,[0,1].map(()=>({getNetwork:stalled,getTransactionReceipt:calls})));
    assert.deepEqual(await s.read(),[]);
    assert.equal(calls.mock.callCount(),2);
    assert.equal(s.fallback.mock.callCount(),0);
    assert.equal(s.decide.mock.callCount(),0);
});
test('Primer lector ausente no duplica el voto del segundo',async t=>{
    const s=stream(t,[{...rpc(),getNetwork:async()=>{throw Error('offline');}},rpc()]);
    assert.equal((await s.read())[0].deliveryState,'waiting');
    assert.equal(s.decide.mock.callCount(),0);
    assert.equal(s.fallback.mock.callCount(),0);
});
test('Un desacuerdo no autoriza ni reutiliza votos en otra consulta',async t=>{
    const a=rpc(),b=rpc(),network=t.mock.method(a,'getNetwork');
    const s=stream(t,[a,b]);
    assert.equal((await s.read())[0].deliveryState,'authorized');
    Object.assign(b,rpc('0x'+'5'.repeat(64)));
    assert.equal((await s.read())[0].deliveryState,'waiting');
    assert.equal(network.mock.callCount(),1);
    assert.equal(s.decide.mock.callCount(),1);
});
test('Cerrar un reclamo no confirma el cobro. La conciliacion exige registro previo',async t=>{
    const s=stream(t,[rpc(),rpc()],{...sale,delivery_state:'resolved',settled:true});
    assert.deepEqual(await s.read(),[]);
    const mark=t.mock.method(policy,'markSettled',async()=>{});
    const item={operationId:sale.id,state:'resolved',txHash:hash,blockNumber:7,blockHash};
    const nodes=[rpc(),rpc()],heads=new Map();
    const net=t.mock.method(nodes[0],'getNetwork');
    for(const rowCount of [0,1]){
        await reconcile({query:async()=>({rowCount})},item,nodes,heads);
        assert.equal(mark.mock.callCount(),rowCount);
    }
    assert.equal(net.mock.callCount(),1);
});
