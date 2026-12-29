'use strict';

// Transportes simulados: la prueba nunca conecta con un RPC ni usa claves de despliegue.
jest.mock('@simplewebauthn/server', () => ({
    verifyRegistrationResponse: jest.fn(async () => ({
        verified: true,
        registrationInfo: {credential: {id: 'AQID', publicKey: Buffer.alloc(1)}}
    }))
}));
jest.mock('@simplewebauthn/server/helpers', () => ({
    decodeCredentialPublicKey: () => new Map([
        [1, 2], [3, -7], [-1, 1], [-2, Buffer.alloc(32, 1)], [-3, Buffer.alloc(32, 2)]
    ])
}));
jest.mock('../src/services/accountOperationNotificationOutbox', () => ({
    enqueueAccountOperationNotifications: jest.fn()
}));

const { Interface, Wallet, ZeroAddress, getAddress, keccak256, solidityPacked, dataLength } = require('ethers');
const { RecoverableAccounts, backupMessage } = require('../src/services/recoverableAccounts');
const policy = require('../src/services/safeAccountPolicy');
const signing = require('../src/services/safeExecution');
const { recoverySteps, validateRecoveryStep } = require('../src/services/activationRecoveryPlan');
const manifest = require('../config/accounts/optimism-sepolia.json');

const env = { IS_DEMO_ENV: 'true', WINTON_ENVIRONMENT_ID: 'demo' };
const config = { ...manifest, hash: 'mock-manifest' };
const owner = '0x' + '11'.repeat(20);
const account = { address: '0x' + '22'.repeat(20), recovery_address: '0x' + '33'.repeat(20) };
const moduleAddress = config.contracts.recoveryModule.address;
const multi = new Interface(['function multiSend(bytes)']);
const safe = new Interface(policy.abi);
const recovery = new Interface(policy.recoveryAbi);
const call = (to, data) => solidityPacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, to, 0, dataLength(data), data]);

function standaloneSteps(a) {
    return [
        { to: a.address, data: safe.encodeFunctionData('enableModule', [moduleAddress]), value: '0', userSignature: true },
        { to: moduleAddress, data: recovery.encodeFunctionData('addGuardianWithThreshold', [a.recovery_address, 1]), value: '0', userSignature: true }
    ];
}

afterEach(() => jest.restoreAllMocks());

test('registro Demo: dos pasos automáticos y una autorización final que cubre exactamente las dos llamadas', async () => {
    const id = '12345678-1234-4234-8234-123456789012';
    const guardian = Wallet.createRandom();
    const registration = { manifestHash: config.hash, options: { challenge: 'test' }, rp: { origin: 'https://demo.invalid', rpId: 'demo.invalid' } };
    let payload, stored;
    const client = {
        release: jest.fn(),
        query: async (sql, args) => {
            if (sql.startsWith('SELECT * FROM account_security_challenges')) return { rows: [{ payload: registration }] };
            if (sql.startsWith('SELECT web3_wallet_address')) return { rows: [{account_status:'active', web3_wallet_address:null}] };
            if (sql.startsWith('SELECT * FROM account_identities')) return { rows: [{id:'identity'}] };
            if (sql.startsWith('INSERT INTO smart_accounts')) {
                stored = { address: args[2], recovery_address: args[4], manifest_hash: args[5], state:'prepared', backup_confirmed_at:new Date() };
            }
            if (sql.startsWith('INSERT INTO chain_operations')) payload = JSON.parse(args[6]);
            return { rows: [] };
        }
    };
    const pool = { connect: async () => client, query: async () => ({ rows: [stored] }) };
    const factory = new Interface(['function getSigner(uint256,uint256,uint176) view returns(address)', 'function proxyCreationCode() view returns(bytes)']);
    const rpc = { call: async tx => {
        const method = factory.parseTransaction(tx).name;
        return factory.encodeFunctionResult(method, [method === 'getSigner' ? owner : '0x6000']);
    }};
    jest.spyOn(policy, 'validateInfrastructure').mockResolvedValue();
    jest.spyOn(signing, 'relayer').mockReturnValue({address:owner});
    const service = new RecoverableAccounts(pool, rpc, config, {env});
    await service.register(7, {
        id, response: {}, recoveryAddress: guardian.address,
        recoverySignature: await guardian.signMessage(backupMessage(id, 7, config))
    });
    expect(payload.planLength).toBe(3);
    expect(payload.plan.map(step => Boolean(step.userSignature))).toEqual([false, false, true]);
    expect(stored.recovery_address).toBe(guardian.address.toLowerCase());

    const row = { id, user_id: 7, kind: 'accountActivation', chain_id: config.chainId, payload, state:'prepared', steps:[] };
    service.store = {get: async () => row};
    for (let i=0; i<2; i++) {
        expect(await service.readActivation(7,id)).toMatchObject({requiresSignature:false, authorization:null});
        row.steps.push({confirmed:true});
    }
    const hash = keccak256('0x0199');
    const getTransactionHash = jest.fn(async () => hash);
    jest.spyOn(policy, 'validateAccount').mockResolvedValue({ nonce: async()=>0n, getTransactionHash });
    const result = await service.readActivation(7,id);
    expect(result.requiresSignature).toBe(true);
    const tx = result.authorization.transaction;
    expect(tx).toMatchObject({
        to:getAddress(config.contracts.multiSendCallOnly.address), operation:1, value:'0',
        gasPrice:'0', safeTxGas:'0', baseGas:'0', gasToken:ZeroAddress, refundReceiver:ZeroAddress
    });
    const expected = standaloneSteps(stored).map(s=>call(s.to,s.data).slice(2)).join('');
    expect(tx.data).toBe(multi.encodeFunctionData('multiSend',['0x'+expected]));
    expect(getTransactionHash).toHaveBeenCalledWith(...policy.args(tx),tx.nonce);
    const execution = policy.execution(stored.address,tx,'0x'+'11'.repeat(65));
    const decoded = safe.parseTransaction(execution).args;
    expect(decoded[3]).toBe(1n);
    expect(decoded[2]).toBe(tx.data);
    jest.spyOn(policy,'validateAccount').mockResolvedValue({nonce:async()=>1n,getTransactionHash});
    await expect(service.readActivation(7,id)).rejects.toThrow('activación ya cambió');
    row.state = 'pending';
    row.steps.push({ confirmed:false });
    expect(await service.readActivation(7,id)).toMatchObject({requiresSignature:false,authorization:null});
});

test('las dos autorizaciones antiguas pendientes conservan CALL directo sin delegación', () => {
    for (const step of standaloneSteps(account)) {
        expect(validateRecoveryStep(config,account,step,env)).toBe(0);
    }
});

test.each([
    ['destino', step=>({ ...step,to:config.contracts.multiSend.address })],
    ['valor', step=>({ ...step,value:'1' })],
    ['datos sobrantes',step=>({ ...step,data:step.data+'00' })],
    ['guardián distinto',()=>recoverySteps(config,account.address,owner,env)[0]],
    ['cuenta distinta',()=>recoverySteps(config,owner,account.recovery_address,env)[0]]
])('no permite autorizar un lote con %s', (_label, mutate) => {
    const [step] = recoverySteps(config,account.address,account.recovery_address,env);
    expect(()=>validateRecoveryStep(config,account,mutate(step),env)).toThrow();
});

test('el lote requiere una red Demo explícita y el contrato de solo llamadas aprobado', () => {
    const [step] = recoverySteps(config,account.address,account.recovery_address,env);
    expect(validateRecoveryStep(config,account,step,env)).toBe(1);
    for (const invalidEnv of [{}, {...env, IS_DEMO_ENV:'false'}]) {
        expect(()=>validateRecoveryStep(config,account,step,invalidEnv)).toThrow();
    }
    for (const replacement of [undefined, {...config.contracts.multiSendCallOnly, codeHash:'0x'+'00'.repeat(32)}, config.contracts.multiSend]) {
        const altered = {...config,contracts:{...config.contracts,multiSendCallOnly:replacement}};
        expect(()=>recoverySteps(altered,account.address,account.recovery_address,env)).toThrow();
    }
});
