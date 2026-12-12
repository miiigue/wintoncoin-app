'use strict';
const { Wallet, Interface } = require('ethers');
const owner = Wallet.createRandom();
const wallet = '0x' + '11'.repeat(20);
const risk = '0x' + '22'.repeat(20);
const ledger = '0x' + '33'.repeat(20);
const cfg = { epoch:'V6_DEMO', chainId:'11155420', fingerprint:'0x' + 'dd'.repeat(32),
    contracts:{RiskRegistry:risk, CommitmentLedger:ledger} };
const abi = new Interface([
    'function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))',
    'function owner() view returns(address)', 'function profileUpdateVersion() view returns(uint256)',
    'function matured(address) view returns(uint256)', 'function setCreditLimit(address,uint128)'
]);
const original = {...process.env};
afterEach(() => {
    process.env = {...original};
    jest.restoreAllMocks();
    jest.resetModules();
});

function fixture({ verified=true, kycInProgress=false, limit=0n, configured=true, wrongOwner=false }={}) {
    delete process.env.RELAYER_PRIVATE_KEY;
    delete process.env.GAS_SPONSOR_PRIVATE_KEY;
    if(configured)process.env.ADMIN_CHAIN_PRIVATE_KEY=owner.privateKey;
    else delete process.env.ADMIN_CHAIN_PRIVATE_KEY;
    const provider = { call:jest.fn(async ({data})=>{
        const name = abi.parseTransaction({data}).name;
        const response = {
            profile:[limit,3,verified], owner:wrongOwner?wallet:owner.address, profileUpdateVersion:1n, matured:0n
        }[name];
        return abi.encodeFunctionResult(name,[response]);
    }) };
    const pool = { query:jest.fn(async(sql,args)=>{
        if(sql.includes('FROM users'))return {rows:[{web3_wallet_address:wallet}]};
        if(kycInProgress && args?.[1]==='external-owner:kyc:'+wallet)return {rows:[{id:'kyc'}],rowCount:1};
        return {rows:[],rowCount:0};
    }) };
    const validate = jest.fn(async (_provider,selected) => {
        if(!selected)throw Error('Legacy fallback is forbidden');
        return {chainId:'11155420', mode:'NORMAL', blockNumber:123};
    });
    const assertOperational = jest.fn().mockResolvedValue({enabled:true});
    const prepare = jest.fn().mockResolvedValue({id:'credit'});
    const authorize = jest.fn().mockResolvedValue({operationId:'credit',pending:true});
    const bridge = {provider, _getProtocol:jest.fn(()=>{throw Error('Legacy protocol');}), setCreditLimit:jest.fn()};
    jest.doMock('../src/config/db',()=>pool);
    jest.doMock('../src/services/v6ChainBridge',()=>({activeV6Config:()=>cfg}));
    jest.doMock('../src/services/marketplaceDeployment',()=>({validate,isV6Epoch:epoch=>epoch==='V6_DEMO'}));
    jest.doMock('../src/services/economicWriteGate',()=>({assertOperational}));
    jest.doMock('../src/services/web3BridgeService',()=>bridge);
    jest.doMock('../src/services/chainOperationStore',()=>({
        ChainOperationStore:jest.fn(()=>({prepare,authorize})),
        locked:async(db,_key,fn)=>fn(db),
        error:(message,status)=>Object.assign(new Error(message),{status}),
        creditLimitLockKey:w=>'credit:'+w, findActiveCreditLimitOperation:async()=>null
    }));
    const durable = require('../src/services/durableAdministration');
    const scoring = require('../src/services/creditScoringService');
    jest.spyOn(scoring,'calculateUserScore').mockResolvedValue(100);
    return {validate,assertOperational,prepare,authorize,bridge,
        credit:()=>durable.credit(bridge,wallet,100,{manual:false}),
        score:()=>scoring.syncCreditLimitOnChain(9)};
}
test('Demo validates the pinned V6 deployment once and retains its identity, not the validation report',async()=>{
    const f=fixture();
    await expect(f.credit()).resolves.toMatchObject({operationId:'credit'});
    expect(f.validate).toHaveBeenCalledTimes(1);
    expect(f.validate).toHaveBeenCalledWith(f.bridge.provider,cfg);
    expect(f.assertOperational).toHaveBeenCalledWith(expect.objectContaining({config:cfg}));
    expect(f.prepare.mock.calls[0][0].payload).toMatchObject({to:risk,fingerprint:cfg.fingerprint,
        data:abi.encodeFunctionData('setCreditLimit',[wallet,100000000n])});
    expect(f.bridge._getProtocol).not.toHaveBeenCalled();
});
test.each([{configured:false},{wrongOwner:true}])('requires wallet owner without signing or preparing %j',async options=>{
    const f=fixture(options);
    await expect(f.credit()).rejects.toMatchObject({code:'CREDIT_OWNER_SIGNATURE_REQUIRED'});
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
});
test.each([{verified:false},{kycInProgress:true}])('blocks credit before KYC or during active KYC %j',async options=>{
    const f=fixture(options);
    await expect(f.credit()).rejects.toMatchObject({status:409});
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
});
test('wallet activation evaluates without granting a limit before KYC',async()=>{
    const f=fixture({verified:false});
    await expect(f.score()).resolves.toMatchObject({skipped:true,reason:'awaiting_kyc'});
    expect(f.bridge.setCreditLimit).not.toHaveBeenCalled();
});
test('combined KYC with existing policy limit needs no second transaction',async()=>{
    const f=fixture({limit:100000000n});
    await expect(f.score()).resolves.toMatchObject({skipped:true,reason:'already_current'});
    expect(f.bridge.setCreditLimit).not.toHaveBeenCalled();
});
