'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {classify}=require('../src/services/rapidDeliveryPolicy');
const v=require('../src/services/deliveryVerification');
const p={enabled:true,version:1,allowUnfunded:true,requireDualRpc:true,rapidLimit:'50',buyerLimit:'50',safeLimit:'100',globalLimit:'5000'};
for(const [price,used,expected] of [[50000000n,0n,'rapid'],[50000001n,0n,'safe'],[100000000n,0n,'safe'],[100000001n,0n,'finalized'],[1n,50000000n,'safe']]){
    test('Importe y exposición '+price+' / '+used,()=>assert.equal(classify(p,price,used,true),expected));
}
test('Interruptores y doble verificación',()=>{
    for(const k of ['enabled','allowUnfunded'])assert.equal(classify({...p,[k]:false},1n,0n,true),'safe');
    assert.equal(classify(p,1n,0n,false),null);
    assert.throws(()=>classify({...p,rapidLimit:'101'},1n,0n,true));
});
test('Rechaza límites de exposición fuera de rango, imprecisos o inesperados',()=>{
    for(const bad of [{globalLimit:'1000001'},{globalLimit:'0'},{globalLimit:'50.0000001'},{buyerLimit:'999999999999'},{extra:true},{globalLimit:5000}]){
        assert.throws(()=>classify({...p,...bad},1n,0n,true));
    }
});
test('Una sola prueba o bloques distintos no autorizan',async()=>{
    const row={buyer_id:1,recipient:2,authorization:{amount:'1000000'}};
    const proof={amount:'1',receipt:{hash:'tx',blockNumber:7,blockHash:'A'}};
    for(const second of [null,{...proof,receipt:{...proof.receipt,blockHash:'B'}}]){
        assert.equal(await v.assess(null,row,proof,second,p),'waiting');
    }
});
test('Sin recibo o con un proveedor caído no se abre reclamo',async()=>{
    const item={state:'authorized',txHash:'tx',blockNumber:7,blockHash:'A'};
    const node={getNetwork:async()=>({chainId:11155420}),getBlock:async()=>({number:7,hash:'A'}),getTransactionReceipt:async()=>null};
    assert.equal(await v.observe(node,item,'safe'),null);
    await v.reconcile(null,item,[{...node,getBlock:async()=>({number:7,hash:'B'})},{}]);
});
test('Diagnóstico de dos redes sin exponer direcciones',async()=>{
    const node=(hash,number)=>({getNetwork:async()=>({chainId:11155420}),getBlock:async n=>({number:n==='safe'?number:n,hash:'0x'+hash.repeat(64)})});
    assert.equal(await v.probe([node('a',12),node('a',10)]),'match');
    assert.equal(await v.probe([node('a',12),node('b',10)]),'mismatch');
    assert.equal(await v.probe([node('a',12),{}]),'unavailable');
    assert.equal(await v.probe([]),'missing');
});
