'use strict';

/**
 * Pruebas unitarias de contención de lock, manejo de errores en pasos automáticos
 * y finalidad rápida en Demo para activación de billeteras recuperables.
 */
describe('RecoverableAccounts activationStatus & Demo fast finality contention guards', () => {
    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
    });

    function buildAccountRow(overrides = {}) {
        return {
            id: 'op-test5-001',
            user_id: 5,
            kind: 'accountActivation',
            state: 'prepared',
            steps: [],
            payload: {
                manifestHash: 'manifest-demo-v6',
                account: '0x0000000000000000000000000000000000000005',
                plan: [
                    { label: 'Registrar dispositivo', userSignature: false },
                    { label: 'Crear cuenta permanente', userSignature: false }
                ]
            },
            ...overrides
        };
    }

    test('activationStatus devuelve estado busy controlado cuando reconcile lanza 409 (lock ocupado)', async () => {
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow({ state: 'pending', steps: [{ hash: '0xabc', confirmed: false }] });
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => {
                throw Object.assign(new Error('Ya hay una operación en curso. Espera su confirmación.'), { status: 409 });
            })
        };

        const out = await svc.activationStatus(5, row.id);
        expect(out.busy).toBe(true);
        expect(out.retryAfterMs).toBe(4000);
        expect(out.requiresSignature).toBe(false);
        expect(out.state).toBe('pending');
        expect(out.message).toMatch(/Otra operación de la red está confirmándose/);
    });

    test('activationStatus propaga fail-closed errores 500 inesperados de reconcile', async () => {
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => {
                throw Object.assign(new Error('DB connection lost'), { status: 500 });
            })
        };

        await expect(svc.activationStatus(5, row.id)).rejects.toThrow('DB connection lost');
    });

    test('activationStatus expone mensaje controlado (402/429/503) cuando falla un paso automático en vez de tragarlo', async () => {
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => ({ success: false, state: 'prepared', requiresSignature: false }))
        };
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('El presupuesto diario de patrocinio de gas se agotó temporalmente.'), { status: 402 });
        });

        const out = await svc.activationStatus(5, row.id);
        expect(out.deferred).toBe(true);
        expect(out.retryAfterMs).toBe(5000);
        expect(out.message).toContain('presupuesto diario de patrocinio de gas');
    });

    test('durableAdministration.reconcile usa finalidad rápida (confirmations: 2) en Demo 11155420', async () => {
        const capturedOptions = [];
        const destroy = jest.fn();
        jest.doMock('../src/config/db', () => ({ query: jest.fn() }));
        jest.doMock('../src/services/marketplaceDeployment', () => ({
            provider: jest.fn(() => ({ destroy })),
            configuration: jest.fn(() => ({ chainId: '11155420' }))
        }));
        jest.doMock('../src/services/chainOperationStore', () => ({
            ChainOperationStore: jest.fn((_pool, _rpc, opts) => {
                capturedOptions.push(opts);
                return { sweep: jest.fn(async () => ({ checked: 1 })) };
            }),
            locked: jest.fn(),
            publicResult: jest.fn(),
            error: jest.fn()
        }));
        jest.doMock('../src/services/legacyMigrationExecution', () => ({
            sweep: jest.fn(async () => ({ migrated: 0 }))
        }));

        const { reconcile } = require('../src/services/durableAdministration');
        const res = await reconcile();
        expect(res).toEqual({ checked: 1, migrations: { migrated: 0 } });
        expect(capturedOptions).toEqual([{ finality: null, confirmations: 2 }]);
        expect(destroy).toHaveBeenCalledTimes(1);
    });
});
