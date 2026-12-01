'use strict';

const { Wallet, Interface, keccak256 } = require('ethers');
const economicWriteGate = require('../src/services/economicWriteGate');
const {
    ChainOperationStore,
    PRELAUNCH_QUARANTINE,
    CONTAINMENT_INTENT_QUARANTINE,
    SET_KYC_STATUS_SELECTOR,
    SET_CREDIT_LIMIT_SELECTOR
} = require('../src/services/chainOperationStore');

const V6_EPOCH = 'V6_DEMO';
const VALID_FINGERPRINT = '0x' + 'a1'.repeat(32);
const CHAIN_ID = '11155420';
const RISK_REGISTRY = '0x1111111111111111111111111111111111111111';
const PAYMENT_ENGINE = '0x2222222222222222222222222222222222222222';
const EXCHANGE_ROUTER = '0x3333333333333333333333333333333333333333';
const TARGET_USER = '0x4444444444444444444444444444444444444444';

const riskIface = new Interface([
    'function setKycStatus(address user, bool verified)',
    'function setCreditLimit(address user, uint128 limit)',
    'function setProfile(address user, bool verified, uint128 limit)',
    'function mintPair(address to, uint256 amount)'
]);

function makeV6Config(overrides = {}) {
    return {
        epoch: V6_EPOCH,
        chainId: CHAIN_ID,
        fingerprint: VALID_FINGERPRINT,
        contracts: {
            RiskRegistry: RISK_REGISTRY,
            PaymentEngine: PAYMENT_ENGINE,
            ExchangeRouter: EXCHANGE_ROUTER
        },
        ...overrides
    };
}

function makePrelaunchPool(prelaunchValue = 'true') {
    const queries = [];
    const pool = {
        queries,
        query: jest.fn(async (sql, params) => {
            queries.push({ sql, params });
            if (String(sql).includes('app_settings')) {
                return { rowCount: 1, rows: [{ setting_value: prelaunchValue }] };
            }
            return { rowCount: 1, rows: [] };
        })
    };
    return pool;
}

async function makeSignedStep(wallet, { to, data, value = 0n, chainId = Number(CHAIN_ID), nonce = 0 }) {
    const raw = await wallet.signTransaction({
        type: 2,
        chainId,
        nonce,
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 100_000_000n,
        gasLimit: 120_000n,
        to,
        data,
        value
    });
    return { raw, hash: keccak256(raw), confirmed: false, label: 'init' };
}

function makeStore({ v6StatusInspector, config = makeV6Config() }) {
    const pool = makePrelaunchPool('true');
    const deployment = {
        configuration: jest.fn(() => config)
    };
    const store = new ChainOperationStore(pool, {}, {
        writeGate: economicWriteGate,
        deployment,
        env: {},
        v6StatusInspector
    });
    return { store, pool, deployment };
}

describe('D04 P1 — Inicialización administrativa acotada de RiskRegistry bajo PRELAUNCH_FROZEN', () => {
    let operatorWallet;
    let otherWallet;

    beforeAll(() => {
        operatorWallet = new Wallet('0x' + '11'.repeat(32));
        otherWallet = new Wallet('0x' + '22'.repeat(32));
    });

    test('selectores canónicos de 4 bytes para setKycStatus y setCreditLimit coinciden con ABI', () => {
        const kycCalldata = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]).toLowerCase();
        const limitCalldata = riskIface.encodeFunctionData('setCreditLimit', [TARGET_USER, 500_000_000n]).toLowerCase();
        expect(kycCalldata.startsWith(SET_KYC_STATUS_SELECTOR)).toBe(true);
        expect(limitCalldata.startsWith(SET_CREDIT_LIMIT_SELECTOR)).toBe(true);
    });

    describe('Escenario 1: Operaciones permitidas bajo PRELAUNCH_FROZEN', () => {
        test('isFrozenRiskProfileInitAction solo admite kyc/credit_limit y variantes owner:* en época V6', () => {
            const v6 = makeV6Config();
            const v5 = makeV6Config({ epoch: economicWriteGate.V5_EPOCH });
            for (const op of ['kyc', 'credit_limit', 'owner:kyc', 'owner:credit_limit']) {
                expect(economicWriteGate.isFrozenRiskProfileInitAction(op, v6)).toBe(true);
                expect(economicWriteGate.isFrozenRiskProfileInitAction(op, v5)).toBe(false);
            }
            for (const op of ['marketplace', 'payment', 'exchange', 'withdraw', 'unpause_protocol', 'accountActivation', '']) {
                expect(economicWriteGate.isFrozenRiskProfileInitAction(op, v6)).toBe(false);
            }
        });

        test.each(['owner:kyc', 'owner:credit_limit', 'kyc', 'credit_limit'])(
            'assertOperational permite %s bajo pre_launch_mode_enabled=true + PRELAUNCH_FROZEN',
            async (operation) => {
                const pool = makePrelaunchPool('true');
                const config = makeV6Config();
                const inspectV6 = jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }));

                const result = await economicWriteGate.assertOperational({
                    pool,
                    env: {},
                    config,
                    operation,
                    inspectV6
                });

                expect(inspectV6).toHaveBeenCalledTimes(1);
                expect(result.enabled).toBe(false);
                expect(result.preLaunchActive).toBe(true);
                expect(result.frozenRiskProfileInitAllowed).toBe(true);
            }
        );

        test('ChainOperationStore.ensureBroadcastAllowed permite owner:kyc firmado hacia RiskRegistry con setKycStatus y value=0', async () => {
            const data = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]);
            const step = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 0n });
            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const row = {
                id: 'op-kyc-1',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            };

            const gate = await store.ensureBroadcastAllowed(row, pool);
            expect(gate.allowed).toBe(true);
            expect(gate.status.frozenRiskProfileInitAllowed).toBe(true);
            expect(pool.queries.some(q => String(q.sql).includes('UPDATE chain_operations'))).toBe(false);
        });

        test('ChainOperationStore.ensureBroadcastAllowed permite owner:credit_limit firmado hacia RiskRegistry con setCreditLimit y value=0', async () => {
            const data = riskIface.encodeFunctionData('setCreditLimit', [TARGET_USER, 1_000_000_000n]);
            const step = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 0n });
            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const row = {
                id: 'op-limit-1',
                kind: 'owner:credit_limit',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            };

            const gate = await store.ensureBroadcastAllowed(row, pool);
            expect(gate.allowed).toBe(true);
            expect(gate.status.frozenRiskProfileInitAllowed).toBe(true);
            expect(pool.queries.some(q => String(q.sql).includes('UPDATE chain_operations'))).toBe(false);
        });
    });

    describe('Escenario 2: Operaciones económicas bloqueadas (cero bypass)', () => {
        const economicOps = [
            'marketplace',
            'payment',
            'exchange',
            'withdraw',
            'unpause_protocol',
            'accountActivation'
        ];

        test.each(economicOps)(
            'assertOperational rechaza %s con HTTP 503 bajo PRELAUNCH_FROZEN',
            async (operation) => {
                const pool = makePrelaunchPool('true');
                const config = makeV6Config();
                const inspectV6 = jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }));

                await expect(
                    economicWriteGate.assertOperational({ pool, env: {}, config, operation, inspectV6 })
                ).rejects.toMatchObject({ status: 503, code: 'PRELAUNCH_ACTIVE' });
                expect(inspectV6).not.toHaveBeenCalled();
            }
        );

        test.each(economicOps)(
            'ChainOperationStore.ensureBroadcastAllowed cuarentena %s con PRELAUNCH_QUARANTINED bajo PRELAUNCH_FROZEN',
            async (kind) => {
                const { store, pool } = makeStore({
                    v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
                });
                const row = {
                    id: `op-econ-${kind}`,
                    kind,
                    state: 'pending',
                    chain_id: CHAIN_ID,
                    sender: operatorWallet.address.toLowerCase(),
                    payload: { to: PAYMENT_ENGINE, data: '0x12345678', value: '0', fingerprint: VALID_FINGERPRINT },
                    steps: []
                };

                const gate = await store.ensureBroadcastAllowed(row, pool);
                expect(gate.allowed).toBe(false);
                expect(gate.result.state).toBe('conflict');
                const quarantineQuery = pool.queries.find(q => String(q.sql).includes('UPDATE chain_operations'));
                expect(quarantineQuery).toBeDefined();
                expect(quarantineQuery.params).toEqual([row.id, PRELAUNCH_QUARANTINE]);
            }
        );
    });

    describe('Escenario 3: Intentos adulterados o fuera de modo PRELAUNCH_FROZEN bloqueados', () => {
        test('rechaza destino distinto de RiskRegistry (PaymentEngine) con CONTAINMENT_INTENT_QUARANTINE', async () => {
            const data = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]);
            const step = await makeSignedStep(operatorWallet, { to: PAYMENT_ENGINE, data, value: 0n });
            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const row = {
                id: 'op-bad-target',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: PAYMENT_ENGINE, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            };

            const gate = await store.ensureBroadcastAllowed(row, pool);
            expect(gate.allowed).toBe(false);
            const quarantineQuery = pool.queries.find(q => String(q.sql).includes('UPDATE chain_operations'));
            expect(quarantineQuery.params).toEqual([row.id, CONTAINMENT_INTENT_QUARANTINE]);
        });

        test.each([
            ['mintPair', riskIface.encodeFunctionData('mintPair', [TARGET_USER, 100n]), 'owner:kyc'],
            ['setProfile', riskIface.encodeFunctionData('setProfile', [TARGET_USER, true, 100n]), 'owner:kyc'],
            ['setCreditLimit en owner:kyc', riskIface.encodeFunctionData('setCreditLimit', [TARGET_USER, 100n]), 'owner:kyc'],
            ['setKycStatus en owner:credit_limit', riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]), 'owner:credit_limit']
        ])('rechaza selector adulterado (%s) con CONTAINMENT_INTENT_QUARANTINE', async (_label, data, kind) => {
            const step = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 0n });
            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const row = {
                id: `op-bad-selector-${kind}`,
                kind,
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            };

            const gate = await store.ensureBroadcastAllowed(row, pool);
            expect(gate.allowed).toBe(false);
            const quarantineQuery = pool.queries.find(q => String(q.sql).includes('UPDATE chain_operations'));
            expect(quarantineQuery.params).toEqual([row.id, CONTAINMENT_INTENT_QUARANTINE]);
        });

        test('rechaza value > 0 en payload o en transacción firmada con CONTAINMENT_INTENT_QUARANTINE', async () => {
            const data = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]);
            const stepWithValue = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 1n });
            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const rowPayloadValue = {
                id: 'op-bad-val-payload',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '1', fingerprint: VALID_FINGERPRINT },
                steps: []
            };
            const g1 = await store.ensureBroadcastAllowed(rowPayloadValue, pool);
            expect(g1.allowed).toBe(false);
            expect(pool.queries.at(-1).params).toEqual([rowPayloadValue.id, CONTAINMENT_INTENT_QUARANTINE]);

            const rowSignedValue = {
                id: 'op-bad-val-signed',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [stepWithValue]
            };
            const g2 = await store.ensureBroadcastAllowed(rowSignedValue, pool);
            expect(g2.allowed).toBe(false);
            expect(pool.queries.at(-1).params).toEqual([rowSignedValue.id, CONTAINMENT_INTENT_QUARANTINE]);
        });

        test('rechaza paso firmado inconsistente (payload válido pero raw firmado hacia otro contrato o firmante)', async () => {
            const goodData = riskIface.encodeFunctionData('setCreditLimit', [TARGET_USER, 100n]);
            const evilData = riskIface.encodeFunctionData('mintPair', [TARGET_USER, 100n]);
            const badStepData = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data: evilData, value: 0n });
            const badStepSigner = await makeSignedStep(otherWallet, { to: RISK_REGISTRY, data: goodData, value: 0n });

            const { store, pool } = makeStore({
                v6StatusInspector: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
            });

            const g1 = await store.ensureBroadcastAllowed({
                id: 'op-mismatch-data',
                kind: 'owner:credit_limit',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data: goodData, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [badStepData]
            }, pool);
            expect(g1.allowed).toBe(false);
            expect(pool.queries.at(-1).params).toEqual(['op-mismatch-data', CONTAINMENT_INTENT_QUARANTINE]);

            const g2 = await store.ensureBroadcastAllowed({
                id: 'op-mismatch-signer',
                kind: 'owner:credit_limit',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data: goodData, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [badStepSigner]
            }, pool);
            expect(g2.allowed).toBe(false);
            expect(pool.queries.at(-1).params).toEqual(['op-mismatch-signer', CONTAINMENT_INTENT_QUARANTINE]);
        });

        test.each([
            ['EMERGENCY_EXIT_ONLY', { configured: true, mode: 'EMERGENCY_EXIT_ONLY' }],
            ['NORMAL', { configured: true, mode: 'NORMAL' }],
            ['configured=false', { configured: false, mode: 'PRELAUNCH_FROZEN' }]
        ])('rechaza owner:kyc cuando el modo on-chain es %s (assertOperational 503 y store cuarentena)', async (_label, v6Status) => {
            const pool = makePrelaunchPool('true');
            const config = makeV6Config();
            const inspectV6 = jest.fn(async () => v6Status);

            await expect(
                economicWriteGate.assertOperational({ pool, env: {}, config, operation: 'owner:kyc', inspectV6 })
            ).rejects.toMatchObject({ status: 503, code: 'PRELAUNCH_ACTIVE' });

            const data = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]);
            const step = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 0n });
            const { store, pool: storePool } = makeStore({ v6StatusInspector: jest.fn(async () => v6Status) });

            const gate = await store.ensureBroadcastAllowed({
                id: 'op-wrong-mode',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            }, storePool);

            expect(gate.allowed).toBe(false);
            expect(storePool.queries.at(-1).params).toEqual(['op-wrong-mode', CONTAINMENT_INTENT_QUARANTINE]);
        });

        test('rechaza fail-closed si v6StatusInspector lanza error o si falta fingerprint V6 válido', async () => {
            const pool = makePrelaunchPool('true');
            const config = makeV6Config();

            await expect(
                economicWriteGate.assertOperational({
                    pool,
                    env: {},
                    config,
                    operation: 'owner:kyc',
                    inspectV6: jest.fn(async () => { throw new Error('RPC_TIMEOUT'); })
                })
            ).rejects.toMatchObject({ status: 503, code: 'PRELAUNCH_ACTIVE' });

            await expect(
                economicWriteGate.assertOperational({
                    pool,
                    env: {},
                    config: makeV6Config({ fingerprint: 'invalid-fingerprint' }),
                    operation: 'owner:kyc',
                    inspectV6: jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }))
                })
            ).rejects.toMatchObject({ status: 503, code: 'PRELAUNCH_ACTIVE' });

            const data = riskIface.encodeFunctionData('setKycStatus', [TARGET_USER, true]);
            const step = await makeSignedStep(operatorWallet, { to: RISK_REGISTRY, data, value: 0n });
            const { store, pool: storePool } = makeStore({
                v6StatusInspector: jest.fn(async () => { throw new Error('RPC_TIMEOUT'); })
            });

            const gate = await store.ensureBroadcastAllowed({
                id: 'op-rpc-fail',
                kind: 'owner:kyc',
                state: 'pending',
                chain_id: CHAIN_ID,
                sender: operatorWallet.address.toLowerCase(),
                payload: { to: RISK_REGISTRY, data, value: '0', fingerprint: VALID_FINGERPRINT },
                steps: [step]
            }, storePool);

            expect(gate.allowed).toBe(false);
            expect(storePool.queries.at(-1).params).toEqual(['op-rpc-fail', CONTAINMENT_INTENT_QUARANTINE]);
        });
    });
});
