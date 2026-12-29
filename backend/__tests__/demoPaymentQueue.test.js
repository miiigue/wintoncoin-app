'use strict';
const {Wallet,keccak256}=require('ethers');
const {lockKeys,predecessor}=require('../src/services/demoPaymentQueue');
const env={IS_DEMO_ENV:'true',WINTON_ENVIRONMENT_ID:'demo'};
const account=Wallet.createRandom(),sender=account.address.toLowerCase();
const address=n=>'0x'+n.toString(16).padStart(40,'0');
const block=n=>({number:n,hash:'0x'+n.toString(16).padStart(64,'0')});
const row=i=>({chain_id:'11155420',state:'pending',sender,resource_key:'payment:'+address(i),kind:'sale',
    payload:{epoch:'V6_DEMO',payerId:i,payeeId:i+1,publicationId:i,payerWallet:address(i),payeeWallet:address(i+1),fingerprint:'demo'}});
const candidate=row(123);
const keys=lockKeys(candidate,env);
let rpc,prior,receipt;
async function sign(nonce){
    const raw=await account.signTransaction({type:0,chainId:11155420,gasLimit:21000,gasPrice:1,nonce,to:address(80)});
    return {nonce,raw,hash:keccak256(raw)};
}
beforeEach(async()=>{
    prior={...row(1),steps:[await sign(4)]};
    receipt={from:sender,hash:prior.steps[0].hash,blockNumber:70,blockHash:block(70).hash,status:1};
    rpc={getTransactionReceipt:jest.fn(async()=>receipt),
        getBlock:jest.fn(async n=>block(n==='latest'?91:n)),getTransactionCount:jest.fn(async()=>5)};
});
test('only explicit Demo relaying, matching network and valid participant metadata',()=>{
    expect(keys).toHaveLength(5);
    expect(lockKeys(candidate,{})).toEqual([]);
    expect(lockKeys({...candidate,chain_id:'1'},env)).toEqual([]);
    expect(lockKeys({...candidate,kind:'accountActivation'},env)).toEqual([]);
    expect(lockKeys({...candidate,payload:{...candidate.payload,payeeId:null}},env)).toBeNull();
});
test.each(['failed','missing','reorg','sender','hash','nonce','conflict','fingerprint','same-wallet','same-user','same-publication','other-kind','missing-id'])('never skips %s',async mode=>{
    switch(mode){
    case 'failed':receipt.status=0;break;
    case 'missing':receipt=null;break;
    case 'reorg':receipt.blockHash=block(69).hash;break;
    case 'sender':receipt.from=address(123);break;
    case 'hash':receipt.hash=block(111).hash;break;
    case 'nonce':rpc.getTransactionCount.mockResolvedValue(4);break;
    case 'conflict':prior.state='conflict';break;
    case 'fingerprint':prior.payload.fingerprint='different';break;
    case 'same-wallet':prior.payload.payeeWallet=candidate.payload.payerWallet;break;
    case 'same-user':prior.payload.payeeId=candidate.payload.payerId;break;
    case 'same-publication':prior.payload.publicationId=candidate.payload.publicationId;break;
    case 'other-kind':prior.kind='accountActivation';break;
    case 'missing-id':delete prior.payload.payeeId;break;
    }
    await expect(predecessor(rpc,candidate,keys,[prior])).resolves.toBe(false);
});
test('linked queue checks only tail receipt and canonical predecessor, rejecting prefix reorg',async()=>{
    const next={...row(3),steps:[await sign(5)]};
    next.steps[0].includedAfter=await predecessor(rpc,candidate,keys,[prior]);
    expect(next.steps[0].includedAfter.hash).toBe(prior.steps[0].hash);
    rpc.getTransactionCount.mockResolvedValue(6);
    receipt={...receipt,hash:next.steps[0].hash,blockNumber:71,blockHash:block(71).hash};
    rpc.getTransactionReceipt.mockClear();
    expect(await predecessor(rpc,candidate,keys,[next,prior])).toMatchObject({hash:receipt.hash,nonce:5});
    expect(rpc.getTransactionReceipt).toHaveBeenCalledTimes(2);
    expect(rpc.getTransactionReceipt.mock.calls.every(([hash])=>hash===receipt.hash)).toBe(true);
    next.steps[0].includedAfter.blockHash=block(100).hash;
    expect(await predecessor(rpc,candidate,keys,[prior,next])).toBe(false);
    delete next.steps[0].includedAfter;
    expect(await predecessor(rpc,candidate,keys,[next,prior])).toBe(false);
});
