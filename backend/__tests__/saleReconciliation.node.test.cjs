'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {id,keccak256}=require('ethers');
const {reconcile}=require('../src/services/saleReconciliation');
function fixture(state='prepared'){
    const sender='0x'+'1'.repeat(40),to='0x'+'2'.repeat(40),hash=id('tx'),digest=id('agreement'),data='0x01';
    const config={chainId:'11155420',manifest:{saleOperator:sender},contracts:{SaleTermsV61:to},fingerprint:id('demo')};
    const row={acceptance_id:1,agreement:{fingerprint:config.fingerprint,offer:{deadline:100}},digest,
        proof:{evidence:{calldataHash:keccak256(data)}},state,tx_hash:hash};
    const op={kind:'sale',sender,state:'prepared',steps:[],payload:{digest,callHash:keccak256(data),fingerprint:config.fingerprint}};
    const calls=[];
    const store={withdraw:async()=>calls.push('withdraw'),recordSubmitted:async()=>calls.push('linked'),
        confirm:async()=>{throw Error('no success');},releaseFailed:async(_,d,db,reason)=>{assert.equal(d,digest);calls.push(reason);}};
    const blockHash=id('block');
    const receipt={status:0,hash,blockHash,blockNumber:5};
    const rpc={getBlock:async()=>({number:5,hash:blockHash}),getTransactionReceipt:async()=>receipt,
        getTransaction:async()=>({data,hash,blockHash,from:sender,to,value:0n,chainId:11155420n})};
    const db={release(){},query:async sql=>({rows:[sql.includes('pg_try')?{acquired:true}:sql.includes('FROM chain_operations')?op:row]})};
    const run=t=>reconcile({connect:async()=>db},rpc,config,store,row,t);
    return {run,op,receipt,calls,row,rpc};
}
test('Sin envío se conserva cupo hasta superar el vencimiento en bloque seguro',async()=>{
    const f=fixture();await f.run(100);assert.deepEqual(f.calls,[]);
    await f.run(101);assert.deepEqual(f.calls,['unsent_expired']);
});
test('Si hay firma registrada solo se recupera el hash, incluso tras el vencimiento',async()=>{
    const f=fixture();f.op.steps=[{hash:f.row.tx_hash}];f.op.state='pending';
    await f.run(101);assert.deepEqual(f.calls,['linked']);
});
test('Una espera, una respuesta inconsistente o una transacción distinta nunca libera cupo',async()=>{
    const f=fixture('submitted');
    f.rpc.getTransactionReceipt=async()=>null;
    await assert.rejects(f.run(101));
    f.rpc.getTransactionReceipt=async()=>f.receipt;
    f.op.state='pending';f.op.steps=[{hash:id('otra')}];
    await assert.rejects(f.run(101));assert.deepEqual(f.calls,[]);
    f.op.steps[0].hash=f.row.tx_hash;
    await f.run(101);assert.deepEqual(f.calls,['reverted']);
});
