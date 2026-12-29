'use strict';
const {Wallet}=require('ethers');
const {paymentSigner}=require('../src/services/paymentRelayers');
const {MarketplacePayments}=require('../src/services/marketplacePayments');
const {follow}=require('../src/services/paymentFollow');
const incoming=require('../src/services/incomingPayments');
const config={epoch:'V6_DEMO',chainId:'11155420',fingerprint:'demo'};
const primary=Wallet.createRandom(),extra=Wallet.createRandom();
const env={IS_DEMO_ENV:'true',WINTON_ENVIRONMENT_ID:'demo',RELAYER_PRIVATE_KEY:primary.privateKey,
    DEMO_PAYMENT_RELAYER_KEYS:extra.privateKey};
afterEach(()=>jest.restoreAllMocks());
test('Demo distributes different payers, pins retries and excludes other environments',()=>{
    const choose=(id,sender,vars=env)=>paymentSigner(config,id,sender,{},vars).address;
    expect(choose(1)).toBe(extra.address);
    expect(choose(2)).toBe(primary.address);
    expect(choose(1,primary.address.toLowerCase())).toBe(primary.address);
    expect(choose(1,null,{...env,IS_DEMO_ENV:'false'})).toBe(primary.address);
    expect(choose(1,null,{...env,DEMO_PAYMENT_RELAYER_KEYS:''})).toBe(primary.address);
    expect(()=>choose(1,Wallet.createRandom().address)).toThrow('operadores');
    for(const value of ['invalid',primary.privateKey,extra.privateKey+','+extra.privateKey]){
        expect(()=>choose(1,null,{...env,DEMO_PAYMENT_RELAYER_KEYS:value})).toThrow('operadores');
    }
});
test('only the authenticated payer can see inclusion, never a settlement or another signature',async()=>{
    const db={query:jest.fn(async()=>({rowCount:0}))};
    const svc=new MarketplacePayments(db,{},config,{journalPool:db,walletService:{}});
    const row={kind:'marketplace',id:'id',chain_id:config.chainId,state:'pending',steps:[{hash:'0x'+'1'.repeat(64)}],
        payload:{...config,payerId:5,publicationId:9,payeeWallet:extra.address,authorization:{}}};
    svc.store.get=jest.fn(async()=>row);
    const verify=jest.spyOn(incoming,'includedAmount').mockResolvedValue('1.0');
    await expect(svc.status(6,'id')).rejects.toThrow('Pago no encontrado');
    expect(verify).not.toHaveBeenCalled();
    expect(await svc.status(5,'id',false)).not.toHaveProperty('included');
    expect(verify).not.toHaveBeenCalled();
    expect(await svc.status(5,'id')).toMatchObject({included:true,pending:true,success:false,settled:false,requiresSignature:false,authorization:null});
    verify.mockResolvedValue(null);
    expect(await svc.status(5,'id')).not.toHaveProperty('included');
    row.payload.fingerprint='other';
    expect(await svc.status(5,'id')).not.toHaveProperty('included');
    expect(verify).toHaveBeenCalledTimes(2);
});
test('waiting for safe does not repeatedly fetch the same receipt, safe requires fresh evidence',async()=>{
    jest.spyOn(console,'info').mockImplementation(()=>{});
    const row={id:'1',hash:'hash',sender:'sender'};
    const rpc={getBlock:jest.fn(async()=>({number:12})),getTransactionReceipt:jest.fn(async()=>({blockNumber:20}))};
    const service={config,rpc,pool:{query:async()=>({rows:[row]})},store:{finality:'safe'}};
    const page={};
    for(let i=0;i<10;i++)expect(await follow(service,page)).toBe(0);
    expect(rpc.getTransactionReceipt).toHaveBeenCalledTimes(1);
    rpc.getBlock.mockResolvedValue({number:20});
    rpc.getTransactionReceipt.mockResolvedValue(null);
    expect(await follow(service,page)).toBe(0);
    expect(rpc.getTransactionReceipt).toHaveBeenCalledTimes(2);
});

test('retry admission briefly but never repeat a build, signature or broadcast',async()=>{
    const {authorizePayment}=require('../src/services/demoPaymentQueue');
    const busy=Object.assign(Error('busy'),{code:'SIGNER_LOCK_BUSY'});
    const store={env,authorize:jest.fn().mockRejectedValueOnce(busy).mockImplementation((id,user,build)=>build())};
    const build=jest.fn(async()=>{throw busy;});
    jest.useFakeTimers();
    try{
        const outcome=expect(authorizePayment(store,'id',build)).rejects.toBe(busy);
        await jest.runAllTimersAsync();
        await outcome;
        expect(store.authorize).toHaveBeenCalledTimes(2);
        expect(build).toHaveBeenCalledTimes(1);
    }finally{jest.useRealTimers();}
});
