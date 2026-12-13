'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {AbiCoder, Interface, Wallet} = require('ethers');
const marketplace = require('../src/services/marketplaceDeployment');
const gate = require('../src/services/economicWriteGate');
const {ChainOperationStore} = require('../src/services/chainOperationStore');
const {mintMockUsdtV6} = require('../src/services/v6ChainBridge');

const walletAddress = '0x' + '1'.repeat(40);
const config = {
    epoch:'V6_DEMO', chainId:'11155420', fingerprint:'0x' + 'a'.repeat(64),
    contracts:{USDT:'0x' + '2'.repeat(40), RiskRegistry:'0x' + '3'.repeat(40)}
};

function stubModule(t, name, exports) {
    const path = require.resolve(name);
    const old = require.cache[path];
    require.cache[path] = {id:path, loaded:true, exports};
    t.after(() => { if (old) require.cache[path] = old; else delete require.cache[path]; });
}

test('Faucet V6 usa la huella activa, respeta el bloqueo y reutiliza la operación al reintentar', async t => {
    const env = process.env;
    process.env = {...env, ENABLE_TEST_TOKEN_MINT:'true', RELAYER_PRIVATE_KEY:Wallet.createRandom().privateKey};
    t.after(() => { process.env = env; });
    const rows = new Map();
    stubModule(t, '../src/config/db', {
        async query(sql, params) {
            if (sql.startsWith('SELECT')) return {rows:[rows.get(params[0])].filter(Boolean)};
            assert.match(sql, /INSERT INTO chain_operations/);
            const [id,user_id,key,chain,sender,resource,kind,payload] = params;
            const row = {id,user_id,key,chain,sender,resource,kind,payload:JSON.parse(payload)};
            rows.set(key,row);
            return {rows:[row]};
        }
    });
    t.mock.method(ChainOperationStore.prototype, 'authorize', async id => ({operationId:id,pending:true}));
    t.mock.method(marketplace,'configuration', () => config);
    t.mock.method(marketplace,'validate', async (rpc, selected) => {
        assert.equal(selected,config);
        return {chainId:config.chainId, contracts:config.contracts};
    });
    let blocked = true;
    t.mock.method(gate,'assertOperational', async input => {
        assert.equal(input.config,config);
        assert.equal(input.operation,'mint');
        if (blocked) throw gate.containedError('PRELAUNCH_ACTIVE');
    });
    let kyc = true;
    const bridge = {
        _isReady:() => true,
        provider:{
            getNetwork:async () => ({chainId:11155420n}),
            call:async () => AbiCoder.defaultAbiCoder().encode(['bool'],[kyc])
        }
    };
    const requestId = randomUUID();
    const mint = (amount='500', id=requestId, selected=config) =>
        mintMockUsdtV6(bridge,selected,walletAddress,amount,id,{id:1,username:'qa'});
    await assert.rejects(mint(),{status:503,code:'PRELAUNCH_ACTIVE'});
    blocked = false;
    await assert.rejects(mint('500','invalid'),{status:400});
    kyc = false;
    assert.match((await mint()).error,/KYC/);
    kyc = true;
    assert.equal((await mint('5000.000001')).success,false);
    const wrong = {...config, contracts:{...config.contracts,USDT:walletAddress}};
    assert.equal((await mint('500',requestId,wrong)).success,false);
    assert.equal(rows.size,0);
    const first = await mint();
    assert.ok(first.pending);
    assert.deepEqual(await mint('500.00',requestId.toUpperCase()),first);
    await assert.rejects(mint('501'),{status:409});
    assert.equal(rows.size,1);
    const row = rows.get('faucet:'+requestId);
    assert.equal(row.payload.fingerprint,config.fingerprint);
    assert.equal(row.payload.faucet.actor.username,'qa');
    assert.equal(row.payload.to,config.contracts.USDT);
    assert.equal(row.payload.data,new Interface(['function mint(address,uint256)'])
        .encodeFunctionData('mint',[walletAddress,500000000n]));
    assert.notEqual((await mint('500',randomUUID())).operationId,first.operationId);
});

test('El controlador distingue monto inválido, mantenimiento, pendiente y confirmación', async t => {
    stubModule(t,'../src/config/db',{});
    stubModule(t,'../src/services/auditService',{logAuditEvent:async () => {}});
    const requestId = randomUUID();
    let result;
    stubModule(t,'../src/services/web3BridgeService',{
        async mintMockUsdt(...args) {
            assert.deepEqual(args,[walletAddress,'500',requestId,{id:1,username:'qa'}]);
            if (!result) throw gate.containedError('V6_INDEXER_NOT_READY');
            return result;
        }
    });
    const {mintTestTokens} = require('../src/controllers/admin/adminWeb3Controller');
    const run = async (amount='500') => mintTestTokens({user:{userId:1,username:'qa'},body:{walletAddress,amount,requestId}},{
        status(status){return {json:body => ({status,body})};}
    });
    assert.equal((await run('500abc')).status,400);
    const blocked = await run();
    assert.equal(blocked.status,503);
    assert.equal(blocked.body.code,'V6_INDEXER_NOT_READY');
    result = {pending:true,operationId:randomUUID()};
    assert.equal((await run()).status,202);
    result = {success:false,state:'conflict',operationId:result.operationId};
    assert.equal((await run()).status,409);
    result = {success:true,operationId:result.operationId};
    assert.equal((await run()).status,200);
});
