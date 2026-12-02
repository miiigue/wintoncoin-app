'use strict';

/**
 * Pruebas de concurrencia y exclusión mutua para el 3er productor de límites de compromiso RED
 * (`CODEX-233`): `durableAdministration.credit` / `execute` (`POST /api/admin/web3/credit-limit`)
 * frente a `externalOwnerAdministration` (`owner:policy_credit_init` / `owner:credit_limit`)
 * y `creditScoringService` (`alreadyLocked: true, client`).
 */

const { Wallet, Interface } = require('ethers');

const OWNER_WALLET = Wallet.createRandom();
const USER_WALLET = '0xbDbaDBB400ab19672999e9ff73BeCC5921704f59';
const RISK_REGISTRY_ADDR = '0x045c410000000000000000000000000000003601';
const CHAIN_ID = '11155420';
const FINGERPRINT = '0x4553a6b0c944978ee6cc907df71d041ba9aa74e954ced56125851cc9c93ef9e1';

const RISK_IFACE = new Interface([
    'function profileUpdateVersion() view returns (uint256)',
    'function owner() view returns (address)',
    'function setCreditLimit(address account, uint128 newCreditLimit)',
    'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))'
]);

function makeFakePool(initialRows = []) {
    const ops = [...initialRows];
    const auditLogs = [];
    const heldLocks = new Set();
    let lockAcquires = 0;
    let inserts = 0;

    function matchLike(value, pattern) {
        const regex = new RegExp('^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i');
        return regex.test(String(value || ''));
    }

    async function runQuery(sql, params = []) {
        const s = String(sql).replace(/\s+/g, ' ').trim();

        if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
        }
        if (s.includes('pg_try_advisory_lock')) {
            const key = String(params[0]);
            lockAcquires++;
            if (heldLocks.has(key)) return { rows: [{ acquired: false }], rowCount: 0 };
            heldLocks.add(key);
            return { rows: [{ acquired: true }], rowCount: 1 };
        }
        if (s.includes('pg_advisory_unlock')) {
            heldLocks.delete(String(params[0]));
            return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
        }
        if (s.includes('FROM chain_operations') && s.includes('resource_key LIKE $3')) {
            const [r1, r2, likePat, excludeRes] = params;
            const found = ops.filter((r) =>
                ['prepared', 'pending', 'conflict'].includes(r.state) &&
                (r.resource_key === r1 || r.resource_key === r2 || matchLike(r.resource_key, likePat)) &&
                (!excludeRes || r.resource_key !== excludeRes)
            );
            return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
        }
        if (s.includes('FROM chain_operations') && s.includes('resource_key=$2') && s.includes('chain_id=$1')) {
            const [chainId, resourceKey] = params;
            const found = ops.filter((r) =>
                String(r.chain_id) === String(chainId) &&
                r.resource_key === resourceKey &&
                ['prepared', 'pending', 'conflict'].includes(r.state)
            );
            return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
        }
        if (s.includes('SELECT * FROM chain_operations WHERE id=$1')) {
            const found = ops.filter((r) => r.id === params[0]);
            return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
        }
        if (s.includes('SELECT * FROM chain_operations WHERE request_key=$1')) {
            const found = ops.filter((r) => r.request_key === params[0]);
            return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
        }
        if (s.startsWith('INSERT INTO chain_operations')) {
            inserts++;
            const row = {
                id: params[0],
                user_id: params[1],
                request_key: params[2],
                chain_id: String(params[3]),
                sender: params[4],
                resource_key: params[5],
                kind: params[6],
                payload: JSON.parse(params[7]),
                projection: JSON.parse(params[8]),
                steps: [],
                state: 'prepared',
                error_code: null,
                created_at: new Date().toISOString()
            };
            ops.push(row);
            return { rows: [row], rowCount: 1 };
        }
        if (s.startsWith('UPDATE chain_operations SET state=\'abandoned\'')) {
            const row = ops.find((r) => r.id === params[0] && r.state === 'prepared' && (!r.steps || r.steps.length === 0));
            if (row) {
                row.state = 'abandoned';
                row.error_code = 'ADMIN_PREPARED_UNSENT_CANCELLED';
                return { rows: [row], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        }
        if (s.startsWith('INSERT INTO audit_log')) {
            auditLogs.push({ event_type: params[0], actor: params[1], metadata: JSON.parse(params[2]) });
            return { rows: [{ id: auditLogs.length }], rowCount: 1 };
        }
        if (s.includes('UPDATE chain_operations SET steps=$2')) {
            const row = ops.find((r) => r.id === params[0] && r.state === 'prepared');
            if (row) {
                row.steps = JSON.parse(params[1]);
                row.state = 'pending';
            }
            return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (s.includes('FROM chain_operations') && s.includes('id<>$4')) {
            return { rows: [], rowCount: 0 };
        }
        if (s.includes('FROM users WHERE id = $1') || s.includes('FROM users WHERE id=$1')) {
            return {
                rows: [{
                    id: 7,
                    username: 'user7',
                    web3_wallet_address: USER_WALLET,
                    red_credit_limit_override: null
                }],
                rowCount: 1
            };
        }
        if (s.includes('FROM app_settings')) {
            return { rows: [{ setting_value: 'false' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    }

    const client = {
        query: jest.fn((sql, params) => runQuery(sql, params)),
        release: jest.fn()
    };

    const pool = {
        query: jest.fn((sql, params) => runQuery(sql, params)),
        connect: jest.fn(async () => client),
        _ops: ops,
        _auditLogs: auditLogs,
        _heldLocks: heldLocks,
        _stats: () => ({ lockAcquires, inserts }),
        _client: client
    };
    return pool;
}

function makeFakeProvider() {
    return {
        call: jest.fn(async ({ data }) => {
            const selector = String(data || '').slice(0, 10).toLowerCase();
            if (selector === RISK_IFACE.getFunction('profileUpdateVersion').selector.toLowerCase()) {
                return RISK_IFACE.encodeFunctionResult('profileUpdateVersion', [1n]);
            }
            if (selector === RISK_IFACE.getFunction('owner').selector.toLowerCase()) {
                return RISK_IFACE.encodeFunctionResult('owner', [OWNER_WALLET.address]);
            }
            if (selector === RISK_IFACE.getFunction('profile').selector.toLowerCase()) {
                return RISK_IFACE.encodeFunctionResult('profile', [[0n, 0, true]]);
            }
            throw new Error(`Unexpected eth_call selector: ${selector}`);
        }),
        broadcastTransaction: jest.fn(async () => ({ hash: '0x' + 'ab'.repeat(32) })),
        getTransactionReceipt: jest.fn(async () => null),
        getTransaction: jest.fn(async () => null),
        getNetwork: jest.fn(async () => ({ chainId: BigInt(CHAIN_ID) })),
        destroy: jest.fn()
    };
}

describe('CODEX-233 — 3er productor administrativo (durableAdministration.credit/execute) y exclusión cruzada', () => {
    const savedEnv = { ...process.env };

    beforeEach(() => {
        jest.resetModules();
        process.env.ADMIN_CHAIN_PRIVATE_KEY = OWNER_WALLET.privateKey;
        delete process.env.RELAYER_PRIVATE_KEY;
        delete process.env.GAS_SPONSOR_PRIVATE_KEY;
    });

    afterEach(() => {
        process.env = { ...savedEnv };
    });

    function loadModulesWithMocks(fakePool) {
        const signStepMock = jest.fn(async () => ({
            raw: '0x02f8',
            hash: '0x' + 'cd'.repeat(32),
            label: 'setCreditLimit',
            confirmed: false
        }));
        const assertOperationalMock = jest.fn(async () => ({ allowed: true }));

        jest.doMock('../src/config/db', () => fakePool);
        jest.doMock('../src/services/marketplaceDeployment', () => ({
            configuration: jest.fn(() => ({
                chainId: CHAIN_ID,
                epoch: 'V6_DEMO',
                fingerprint: FINGERPRINT,
                contracts: { RiskRegistry: RISK_REGISTRY_ADDR }
            })),
            validate: jest.fn(async () => ({
                chainId: CHAIN_ID,
                epoch: 'V6_DEMO',
                fingerprint: FINGERPRINT,
                contracts: { RiskRegistry: RISK_REGISTRY_ADDR }
            })),
            isV6Epoch: jest.fn(() => true)
        }));
        jest.doMock('../src/services/economicWriteGate', () => ({
            PRELAUNCH_SETTING: 'pre_launch_mode_enabled',
            assertOperational: assertOperationalMock,
            operationalStatus: jest.fn(async () => ({ enabled: true, operational: true, preLaunchActive: false, allowed: true })),
            isContainmentAction: jest.fn(() => false),
            isFrozenRiskProfileInitAction: jest.fn(() => false),
            evaluate: jest.fn(async () => ({ operational: true, allowed: true }))
        }));
        jest.doMock('../src/services/chainSigning', () => ({
            signStep: signStepMock
        }));

        const durableAdmin = require('../src/services/durableAdministration');
        const storeMod = require('../src/services/chainOperationStore');
        return { durableAdmin, storeMod, signStepMock, assertOperationalMock };
    }

    test('1. owner:policy_credit_init (prepared) bloquea con 409 a durableAdministration.credit (manual: true) sin preparar ni firmar', async () => {
        const fakePool = makeFakePool([{
            id: 'op-owner-policy-1',
            chain_id: CHAIN_ID,
            resource_key: `external-owner:policy_credit_init:1:${USER_WALLET.toLowerCase()}`,
            kind: 'owner:policy_credit_init',
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, signStepMock } = loadModulesWithMocks(fakePool);
        const bridge = { provider: makeFakeProvider() };

        await expect(
            durableAdmin.credit(bridge, USER_WALLET, 150, { manual: true })
        ).rejects.toMatchObject({ status: 409 });

        expect(signStepMock).not.toHaveBeenCalled();
        expect(fakePool._stats().inserts).toBe(0);
        expect(fakePool._ops).toHaveLength(1);
        expect(fakePool._ops[0].state).toBe('prepared');
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('2. owner:policy_credit_init (prepared) bloquea con 409 a durableAdministration.credit (alreadyLocked: true, client) sin re-adquirir lock ni firmar', async () => {
        const fakePool = makeFakePool([{
            id: 'op-owner-policy-2',
            chain_id: CHAIN_ID,
            resource_key: `external-owner:policy_credit_init:1:${USER_WALLET.toLowerCase()}`,
            kind: 'owner:policy_credit_init',
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, signStepMock } = loadModulesWithMocks(fakePool);
        const bridge = { provider: makeFakeProvider() };

        await expect(
            durableAdmin.credit(bridge, USER_WALLET, 150, {
                manual: false,
                alreadyLocked: true,
                client: fakePool._client
            })
        ).rejects.toMatchObject({ status: 409 });

        // Reutilizó el client existente sin volver a adquirir pg_try_advisory_lock
        expect(fakePool._stats().lockAcquires).toBe(0);
        expect(signStepMock).not.toHaveBeenCalled();
        expect(fakePool._stats().inserts).toBe(0);
    });

    test('3. CODEX-234 Fallo inyectado tras INSERT/antes de authorize -> reintento idéntico reanuda MISMO operationId (1 fila) y avanza a confirmed', async () => {
        const fakePool = makeFakePool([]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);
        const bridge = { provider: makeFakeProvider() };

        let callCount = 0;
        const authorizeSpy = jest.spyOn(storeMod.ChainOperationStore.prototype, 'authorize')
            .mockImplementation(async (opId) => {
                callCount++;
                if (callCount === 1) {
                    throw Object.assign(new Error('INJECTED_RPC_FAILURE_BEFORE_SIGN'), { status: 503 });
                }
                const row = fakePool._ops.find((r) => r.id === opId);
                row.state = 'confirmed';
                row.steps = [{ hash: '0x' + 'ee'.repeat(32), confirmed: true, label: 'setCreditLimit' }];
                return { success: true, pending: false, operationId: opId, state: 'confirmed', txHash: row.steps[0].hash };
            });

        // Primer intento: INSERTA fila en 'prepared' y falla antes de firmar
        await expect(durableAdmin.credit(bridge, USER_WALLET, 150, { manual: true }))
            .rejects.toMatchObject({ status: 503, message: 'INJECTED_RPC_FAILURE_BEFORE_SIGN' });

        expect(fakePool._stats().inserts).toBe(1);
        expect(fakePool._ops).toHaveLength(1);
        const preparedId = fakePool._ops[0].id;
        expect(fakePool._ops[0].state).toBe('prepared');
        expect(fakePool._heldLocks.size).toBe(0);

        // Segundo intento (idéntico): reanuda MISMO operationId sin duplicar fila y avanza a confirmed
        const resumed = await durableAdmin.credit(bridge, USER_WALLET, 150, { manual: true });
        expect(resumed.success).toBe(true);
        expect(resumed.pending).toBe(false);
        expect(resumed.operationId).toBe(preparedId);
        expect(resumed.state).toBe('confirmed');
        expect(fakePool._stats().inserts).toBe(1);
        expect(fakePool._ops).toHaveLength(1);
        expect(authorizeSpy).toHaveBeenCalledTimes(2);
        expect(authorizeSpy).toHaveBeenNthCalledWith(2, preparedId, null, expect.any(Function));
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('4. Dirección inversa: credit:<wallet> en prepared bloquea con 409 a externalOwnerAdministration.prepareExternalOwnerAction(policy_credit_init)', async () => {
        const fakePool = makeFakePool([{
            id: 'op-admin-credit-prepared',
            chain_id: CHAIN_ID,
            resource_key: `credit:${USER_WALLET.toLowerCase()}`,
            kind: 'setCreditLimit',
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        loadModulesWithMocks(fakePool);
        jest.doMock('../src/services/v6ChainBridge', () => ({
            activeV6Config: jest.fn(() => ({
                chainId: CHAIN_ID,
                epoch: 'V6_DEMO',
                fingerprint: FINGERPRINT,
                contracts: { RiskRegistry: RISK_REGISTRY_ADDR }
            })),
            buildV6OwnerActionPlan: jest.fn(async () => ({
                chainId: CHAIN_ID,
                fingerprint: FINGERPRINT,
                action: 'policy_credit_init',
                kind: 'owner:policy_credit_init',
                resource: `external-owner:policy_credit_init:1:${USER_WALLET.toLowerCase()}`,
                target: RISK_REGISTRY_ADDR,
                data: '0x1234',
                projection: { type: 'credit_policy_sync', userId: 7, wallet: USER_WALLET, policyVersionId: 1 }
            }))
        }));

        const { prepare } = require('../src/services/externalOwnerAdministration');
        const provider = makeFakeProvider();

        await expect(
            prepare({
                pool: fakePool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7, walletAddress: USER_WALLET, policyVersionId: 1 }
            })
        ).rejects.toMatchObject({ status: 409 });

        expect(fakePool._stats().inserts).toBe(0);
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('5. Recuperación limpia: tras cerrar owner:policy_credit_init a abandoned/confirmed, durableAdministration.credit procede sin bloqueo permanente', async () => {
        const fakePool = makeFakePool([{
            id: 'op-owner-policy-closed',
            chain_id: CHAIN_ID,
            resource_key: `external-owner:policy_credit_init:1:${USER_WALLET.toLowerCase()}`,
            kind: 'owner:policy_credit_init',
            state: 'abandoned',
            error_code: 'RECONCILED_SUPERSEDED_POST_CONFIRMATION',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);
        const authorizeSpy = jest.spyOn(storeMod.ChainOperationStore.prototype, 'authorize')
            .mockResolvedValue({ success: true, pending: true, operationId: 'mock-auth-id', state: 'pending' });
        const bridge = { provider: makeFakeProvider() };

        const res = await durableAdmin.credit(bridge, USER_WALLET, 150, { manual: true });
        expect(res.success).toBe(true);
        expect(res.pending).toBe(true);
        expect(fakePool._stats().inserts).toBe(1);
        expect(authorizeSpy).toHaveBeenCalledTimes(1);
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('6. CODEX-234 Discrepancia de intención en prepared propio (200 vs 150) rechaza 409 sin firmar ni sobrescribir', async () => {
        const { parseUnits } = require('ethers');
        const data150 = RISK_IFACE.encodeFunctionData('setCreditLimit', [USER_WALLET, parseUnits('150', 6)]);
        const fakePool = makeFakePool([{
            id: 'op-own-prepared-150',
            user_id: null,
            chain_id: CHAIN_ID,
            sender: OWNER_WALLET.address.toLowerCase(),
            resource_key: `credit:${USER_WALLET.toLowerCase()}`,
            kind: 'setCreditLimit',
            payload: { to: RISK_REGISTRY_ADDR, data: data150, fingerprint: FINGERPRINT },
            projection: { type: 'credit_manual', value: '150', wallet: USER_WALLET },
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, signStepMock } = loadModulesWithMocks(fakePool);
        const bridge = { provider: makeFakeProvider() };

        await expect(durableAdmin.credit(bridge, USER_WALLET, 200, { manual: true }))
            .rejects.toMatchObject({
                status: 409,
                code: 'EXISTING_PREPARED_INTENT_MISMATCH',
                operationId: 'op-own-prepared-150',
                state: 'prepared'
            });

        expect(signStepMock).not.toHaveBeenCalled();
        expect(fakePool._stats().inserts).toBe(0);
        expect(fakePool._ops[0].state).toBe('prepared');
        expect(fakePool._ops[0].projection.value).toBe('150');
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('7. Operación propia en pending retorna idempotentemente sin re-firmar ni insertar duplicado', async () => {
        const fakePool = makeFakePool([{
            id: 'op-own-pending',
            user_id: null,
            chain_id: CHAIN_ID,
            sender: OWNER_WALLET.address.toLowerCase(),
            resource_key: `credit:${USER_WALLET.toLowerCase()}`,
            kind: 'setCreditLimit',
            state: 'pending',
            steps: [{ hash: '0x' + 'aa'.repeat(32), confirmed: false, label: 'setCreditLimit' }],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, signStepMock } = loadModulesWithMocks(fakePool);
        const bridge = { provider: makeFakeProvider() };

        const res = await durableAdmin.credit(bridge, USER_WALLET, 150, { manual: true });
        expect(res.success).toBe(true);
        expect(res.pending).toBe(true);
        expect(res.operationId).toBe('op-own-pending');
        expect(res.state).toBe('pending');
        expect(signStepMock).not.toHaveBeenCalled();
        expect(fakePool._stats().inserts).toBe(0);
    });

    test('8. CODEX-234 Cancelación auditada segura de prepared no firmado desbloquea cuenta y rechaza 409 si ya hay firma/pasos', async () => {
        const { parseUnits } = require('ethers');
        const data150 = RISK_IFACE.encodeFunctionData('setCreditLimit', [USER_WALLET, parseUnits('150', 6)]);
        const fakePool = makeFakePool([
            {
                id: 'op-unsent-prepared',
                user_id: null,
                chain_id: CHAIN_ID,
                sender: OWNER_WALLET.address.toLowerCase(),
                resource_key: `credit:${USER_WALLET.toLowerCase()}`,
                kind: 'setCreditLimit',
                payload: { to: RISK_REGISTRY_ADDR, data: data150, fingerprint: FINGERPRINT },
                projection: { type: 'credit_manual', value: '150', wallet: USER_WALLET },
                state: 'prepared',
                steps: [],
                created_at: new Date().toISOString()
            },
            {
                id: 'op-already-signed',
                user_id: null,
                chain_id: CHAIN_ID,
                sender: OWNER_WALLET.address.toLowerCase(),
                resource_key: `credit:0x2222222222222222222222222222222222222222`,
                kind: 'setCreditLimit',
                state: 'prepared',
                steps: [{ raw: '0x02f8', hash: '0x' + 'bb'.repeat(32), confirmed: false }],
                created_at: new Date().toISOString()
            }
        ]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);

        // Rechaza 409 si ya tiene pasos firmados
        await expect(durableAdmin.cancelUnsentPreparedAdminOperation({
            operationId: 'op-already-signed',
            actor: 'Miguel_admin'
        })).rejects.toMatchObject({ status: 409 });

        // Cancela auditadamente la operación nunca firmada
        const cancelled = await durableAdmin.cancelUnsentPreparedAdminOperation({
            operationId: 'op-unsent-prepared',
            actor: 'Miguel_admin',
            reason: 'POLICY_SUPERSEDED_BEFORE_SIGN'
        });
        expect(cancelled.cancelledUnsent).toBe(true);
        expect(cancelled.onChainEffect).toBe('never_signed_never_broadcast');
        expect(cancelled.state).toBe('abandoned');
        expect(fakePool._ops[0].state).toBe('abandoned');
        expect(fakePool._auditLogs).toHaveLength(1);
        expect(fakePool._auditLogs[0].event_type).toBe('ADMIN_PREPARED_UNSENT_CANCELLED');
        expect(fakePool._auditLogs[0].metadata.onChainEffect).toBe('never_signed_never_broadcast');

        // Tras cancelación auditada, la nueva intención (200) procede limpiamente sin bloqueo permanente
        const authorizeSpy = jest.spyOn(storeMod.ChainOperationStore.prototype, 'authorize')
            .mockResolvedValue({ success: true, pending: true, operationId: 'op-new-200', state: 'pending' });
        const bridge = { provider: makeFakeProvider() };
        const nextRes = await durableAdmin.credit(bridge, USER_WALLET, 200, { manual: true });
        expect(nextRes.success).toBe(true);
        expect(authorizeSpy).toHaveBeenCalledTimes(1);
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('9. CODEX-234 Prueba HTTP real adminWeb3Controller.setCreditLimit: propaga 409/503 con Cache-Control: no-store y cero fuga de stack/secretos', async () => {
        const http = require('http');
        const express = require('express');
        const fakePool = makeFakePool([]);
        jest.doMock('../src/config/db', () => fakePool);
        const setCreditLimitMock = jest.fn();
        jest.doMock('../src/services/web3BridgeService', () => ({
            setCreditLimit: setCreditLimitMock
        }));
        jest.doMock('../src/services/auditService', () => ({
            logAuditEvent: jest.fn(async () => {})
        }));

        const controller = require('../src/controllers/admin/adminWeb3Controller');
        const app = express();
        app.use(express.json());
        app.post('/api/admin/web3/credit-limit', (req, res) => {
            req.user = { id: 1, username: 'Miguel_admin' };
            return controller.setCreditLimit(req, res);
        });

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        async function postCreditLimit(body) {
            const res = await fetch(`http://127.0.0.1:${port}/api/admin/web3/credit-limit`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            return {
                status: res.status,
                cacheControl: res.headers.get('cache-control'),
                body: await res.json()
            };
        }

        try {
            // Caso A: 409 conflicto de intención preparada
            const err409 = Object.assign(new Error('Existe una operación preparada previa.'), {
                status: 409,
                code: 'EXISTING_PREPARED_INTENT_MISMATCH',
                operationId: 'op-mismatch-1',
                state: 'prepared',
                internalSecret: 'MUST_NOT_LEAK'
            });
            setCreditLimitMock.mockRejectedValueOnce(err409);

            const res409 = await postCreditLimit({ walletAddress: USER_WALLET, limit: 200 });
            expect(res409.status).toBe(409);
            expect(res409.cacheControl).toBe('no-store');
            expect(res409.body).toEqual({
                success: false,
                message: 'Existe una operación preparada previa.',
                code: 'EXISTING_PREPARED_INTENT_MISMATCH',
                operationId: 'op-mismatch-1',
                state: 'prepared'
            });
            expect(res409.body.stack).toBeUndefined();
            expect(res409.body.internalSecret).toBeUndefined();

            // Caso B: 503 RPC/gate fail-closed
            setCreditLimitMock.mockRejectedValueOnce(Object.assign(new Error('Servicio Web3 pausado por prelanzamiento.'), { status: 503 }));
            const res503 = await postCreditLimit({ walletAddress: USER_WALLET, limit: 200 });
            expect(res503.status).toBe(503);
            expect(res503.cacheControl).toBe('no-store');
            expect(res503.body).toEqual({
                success: false,
                message: 'Servicio Web3 pausado por prelanzamiento.'
            });

            // Caso C: Error interno inesperado -> 500 genérico sin fuga
            setCreditLimitMock.mockRejectedValueOnce(new Error('FATAL_SQL_PASSWORD_LEAK'));
            const res500 = await postCreditLimit({ walletAddress: USER_WALLET, limit: 200 });
            expect(res500.status).toBe(500);
            expect(res500.cacheControl).toBe('no-store');
            expect(res500.body).toEqual({
                success: false,
                message: 'Error interno del servidor.'
            });
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('10. CODEX-235 Recuperación AUTOMÁTICA entrando por creditScoringService.syncCreditLimitOnChain: fallo post-INSERT -> reintento reanuda MISMO operationId (1 fila, sin override)', async () => {
        const fakePool = makeFakePool([]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);
        const provider = makeFakeProvider();
        const ledgerIface = new Interface([
            'function matured(address) view returns (uint256)',
            'function firstLotId(address) view returns (uint256)'
        ]);
        const origCall = provider.call;
        provider.call = jest.fn(async (req) => {
            const sel = String(req?.data || '').slice(0, 10).toLowerCase();
            if (sel === ledgerIface.getFunction('matured').selector.toLowerCase()) {
                return ledgerIface.encodeFunctionResult('matured', [0n]);
            }
            return origCall(req);
        });

        const fakeBridge = {
            provider,
            setCreditLimit: (w, amt, opts) => durableAdmin.credit({ provider }, w, amt, opts)
        };
        jest.doMock('../src/services/web3BridgeService', () => fakeBridge);
        jest.doMock('../src/services/v6ChainBridge', () => ({
            activeV6Config: jest.fn(() => ({
                chainId: CHAIN_ID,
                epoch: 'V6_DEMO',
                fingerprint: FINGERPRINT,
                contracts: {
                    RiskRegistry: RISK_REGISTRY_ADDR,
                    CommitmentLedger: '0x045c410000000000000000000000000000003602'
                }
            }))
        }));

        const creditScoringService = require('../src/services/creditScoringService');
        jest.spyOn(creditScoringService, 'calculateUserScore').mockResolvedValue(100);

        let authCalls = 0;
        const authorizeSpy = jest.spyOn(storeMod.ChainOperationStore.prototype, 'authorize')
            .mockImplementation(async (opId) => {
                authCalls++;
                if (authCalls === 1) {
                    throw Object.assign(new Error('INJECTED_AUTO_RPC_FAIL_BEFORE_SIGN'), { status: 503 });
                }
                const row = fakePool._ops.find((r) => r.id === opId);
                row.state = 'confirmed';
                row.steps = [{ hash: '0x' + 'fa'.repeat(32), confirmed: true, label: 'setCreditLimit' }];
                return { success: true, pending: false, operationId: opId, state: 'confirmed', txHash: row.steps[0].hash };
            });

        // 1er ciclo cron: inserta credit_auto 'prepared' y falla antes de firmar
        await expect(creditScoringService.syncCreditLimitOnChain(7))
            .rejects.toMatchObject({ status: 503, message: 'INJECTED_AUTO_RPC_FAIL_BEFORE_SIGN' });

        expect(fakePool._stats().inserts).toBe(1);
        expect(fakePool._ops).toHaveLength(1);
        const preparedId = fakePool._ops[0].id;
        expect(fakePool._ops[0].state).toBe('prepared');
        expect(fakePool._ops[0].projection.type).toBe('credit_auto');
        expect(fakePool._heldLocks.size).toBe(0);

        // 2do ciclo cron real: NO retorna pending indefinido; revalida y reanuda MISMO operationId hasta confirmed
        const second = await creditScoringService.syncCreditLimitOnChain(7);
        expect(second.success).toBe(true);
        expect(second.operationId).toBe(preparedId);
        expect(second.state).toBe('confirmed');
        expect(fakePool._stats().inserts).toBe(1);
        expect(fakePool._ops).toHaveLength(1);
        expect(authorizeSpy).toHaveBeenCalledTimes(2);
        expect(authorizeSpy).toHaveBeenNthCalledWith(2, preparedId, null, expect.any(Function));
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('11. CODEX-235 Cambio de política entre fallo y reintento automático: cancela auditadamente prepared obsoleta (100) y emite nueva intención vigente (150)', async () => {
        const fakePool = makeFakePool([]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);
        const provider = makeFakeProvider();
        const ledgerIface = new Interface(['function matured(address) view returns (uint256)']);
        const origCall = provider.call;
        provider.call = jest.fn(async (req) => {
            const sel = String(req?.data || '').slice(0, 10).toLowerCase();
            if (sel === ledgerIface.getFunction('matured').selector.toLowerCase()) {
                return ledgerIface.encodeFunctionResult('matured', [0n]);
            }
            return origCall(req);
        });

        const fakeBridge = {
            provider,
            setCreditLimit: (w, amt, opts) => durableAdmin.credit({ provider }, w, amt, opts)
        };
        jest.doMock('../src/services/web3BridgeService', () => fakeBridge);
        jest.doMock('../src/services/v6ChainBridge', () => ({
            activeV6Config: jest.fn(() => ({
                chainId: CHAIN_ID,
                epoch: 'V6_DEMO',
                fingerprint: FINGERPRINT,
                contracts: {
                    RiskRegistry: RISK_REGISTRY_ADDR,
                    CommitmentLedger: '0x045c410000000000000000000000000000003602'
                }
            }))
        }));

        const creditScoringService = require('../src/services/creditScoringService');
        const scoreSpy = jest.spyOn(creditScoringService, 'calculateUserScore')
            .mockResolvedValueOnce(100)
            .mockResolvedValueOnce(150);

        let authCalls = 0;
        jest.spyOn(storeMod.ChainOperationStore.prototype, 'authorize')
            .mockImplementation(async (opId) => {
                authCalls++;
                if (authCalls === 1) {
                    throw Object.assign(new Error('INJECTED_FAIL_ON_100'), { status: 503 });
                }
                const row = fakePool._ops.find((r) => r.id === opId);
                row.state = 'confirmed';
                return { success: true, pending: false, operationId: opId, state: 'confirmed' };
            });

        await expect(creditScoringService.syncCreditLimitOnChain(7))
            .rejects.toMatchObject({ status: 503 });
        const oldOpId = fakePool._ops[0].id;
        expect(fakePool._ops[0].projection.value).toBe('100');

        // Política cambia a 150 -> cancela auditadamente la fila prepared 100 y crea/confirma 150
        const res = await creditScoringService.syncCreditLimitOnChain(7);
        expect(scoreSpy).toHaveBeenCalledTimes(2);
        expect(res.success).toBe(true);
        expect(res.state).toBe('confirmed');
        expect(res.operationId).not.toBe(oldOpId);
        expect(fakePool._ops).toHaveLength(2);
        expect(fakePool._ops[0].state).toBe('abandoned');
        expect(fakePool._ops[0].error_code).toBe('ADMIN_PREPARED_UNSENT_CANCELLED');
        expect(fakePool._ops[1].state).toBe('confirmed');
        expect(fakePool._ops[1].projection.value).toBe('150');
        expect(fakePool._auditLogs.some((a) => a.event_type === 'ADMIN_PREPARED_UNSENT_CANCELLED' && a.metadata.reason === 'AUTO_POLICY_SUPERSEDED_BEFORE_SIGN')).toBe(true);
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('12. CODEX-235 cancelUnsentPreparedAdminOperation rechaza 409 cualquier operación owner:* externa aunque steps esté vacío', async () => {
        const fakePool = makeFakePool([
            {
                id: 'op-owner-policy-ext',
                user_id: null,
                chain_id: CHAIN_ID,
                sender: OWNER_WALLET.address.toLowerCase(),
                resource_key: `external-owner:policy_credit_init:1:${USER_WALLET.toLowerCase()}`,
                kind: 'owner:policy_credit_init',
                projection: { type: 'credit_policy_sync', userId: 7, wallet: USER_WALLET },
                state: 'prepared',
                steps: [],
                created_at: new Date().toISOString()
            },
            {
                id: 'op-owner-kyc-ext',
                user_id: null,
                chain_id: CHAIN_ID,
                sender: OWNER_WALLET.address.toLowerCase(),
                resource_key: `external-owner:kyc:${USER_WALLET.toLowerCase()}`,
                kind: 'owner:kyc',
                projection: { type: 'kyc', wallet: USER_WALLET },
                state: 'prepared',
                steps: [],
                created_at: new Date().toISOString()
            }
        ]);
        const { durableAdmin } = loadModulesWithMocks(fakePool);

        await expect(durableAdmin.cancelUnsentPreparedAdminOperation({
            operationId: 'op-owner-policy-ext',
            actor: 'Miguel_admin'
        })).rejects.toMatchObject({ status: 409 });

        await expect(durableAdmin.cancelUnsentPreparedAdminOperation({
            operationId: 'op-owner-kyc-ext',
            actor: 'Miguel_admin'
        })).rejects.toMatchObject({ status: 409 });

        expect(fakePool._ops[0].state).toBe('prepared');
        expect(fakePool._ops[1].state).toBe('prepared');
        expect(fakePool._auditLogs).toHaveLength(0);
        expect(fakePool._heldLocks.size).toBe(0);
    });

    test('13. CODEX-235 Carrera cancel vs authorize con barreras deterministas y CAS rowCount: una sola decisión final auditada y 0 broadcast tras cancelación', async () => {
        const { parseUnits } = require('ethers');
        const data150 = RISK_IFACE.encodeFunctionData('setCreditLimit', [USER_WALLET, parseUnits('150', 6)]);
        const fakePool = makeFakePool([{
            id: 'op-race-cancel-auth',
            user_id: null,
            chain_id: CHAIN_ID,
            sender: OWNER_WALLET.address.toLowerCase(),
            resource_key: `credit:${USER_WALLET.toLowerCase()}`,
            kind: 'setCreditLimit',
            payload: { to: RISK_REGISTRY_ADDR, data: data150, fingerprint: FINGERPRINT },
            projection: { type: 'credit_auto', value: '150', wallet: USER_WALLET },
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        }]);
        const { durableAdmin, storeMod } = loadModulesWithMocks(fakePool);
        const provider = makeFakeProvider();
        const store = new storeMod.ChainOperationStore(fakePool, provider);
        const advanceSpy = jest.spyOn(store, 'advanceLocked');

        // Sub-escenario A: barrera dentro de cancel mientras sostiene signer:<chainId>:<sender>
        let releaseCancel;
        let cancelInSignerLock;
        const cancelEntered = new Promise((r) => { cancelInSignerLock = r; });
        const cancelGate = new Promise((r) => { releaseCancel = r; });

        const origClientQuery = fakePool._client.query;
        fakePool._client.query = jest.fn(async (sql, params) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (s.includes('FOR UPDATE')) {
                cancelInSignerLock();
                await cancelGate;
            }
            return origClientQuery(sql, params);
        });

        const cancelPromise = durableAdmin.cancelUnsentPreparedAdminOperation({
            operationId: 'op-race-cancel-auth',
            actor: 'Miguel_admin',
            reason: 'RACE_TEST_CANCEL'
        });

        await cancelEntered;

        // Mientras cancel sostiene signer:<chainId>:<sender>, authorize concurrente es rechazado con 409 (0 broadcast)
        await expect(store.authorize('op-race-cancel-auth', null, async () => {
            throw new Error('SHOULD_NOT_BUILD_WHILE_LOCKED');
        })).rejects.toMatchObject({ status: 409 });

        releaseCancel();
        const cancelled = await cancelPromise;
        expect(cancelled.state).toBe('abandoned');
        expect(advanceSpy).not.toHaveBeenCalled();
        expect(provider.broadcastTransaction).not.toHaveBeenCalled();

        // Sub-escenario B: CAS directo en authorize:309 — si UPDATE ... WHERE state='prepared' devuelve rowCount=0, lanza 409 y 0 broadcast
        fakePool._ops.push({
            id: 'op-cas-zero-rows',
            user_id: null,
            chain_id: CHAIN_ID,
            sender: OWNER_WALLET.address.toLowerCase(),
            resource_key: `credit:0x3333333333333333333333333333333333333333`,
            kind: 'setCreditLimit',
            payload: { to: RISK_REGISTRY_ADDR, data: data150, fingerprint: FINGERPRINT },
            projection: { type: 'credit_auto', value: '150', wallet: '0x3333333333333333333333333333333333333333' },
            state: 'prepared',
            steps: [],
            created_at: new Date().toISOString()
        });
        const signedTx = await OWNER_WALLET.signTransaction({
            to: RISK_REGISTRY_ADDR,
            data: data150,
            value: 0n,
            chainId: BigInt(CHAIN_ID),
            nonce: 0,
            gasLimit: 100000n,
            maxFeePerGas: 1000000000n,
            maxPriorityFeePerGas: 100000000n
        });
        const { keccak256 } = require('ethers');
        fakePool._client.query = origClientQuery;
        await expect(store.authorize('op-cas-zero-rows', null, async () => {
            // Simula que la fila pasó a abandoned justo antes del UPDATE de authorize
            fakePool._ops.find((r) => r.id === 'op-cas-zero-rows').state = 'abandoned';
            return [{ raw: signedTx, hash: keccak256(signedTx), label: 'setCreditLimit', confirmed: false }];
        })).rejects.toMatchObject({ status: 409 });

        expect(advanceSpy).not.toHaveBeenCalled();
        expect(provider.broadcastTransaction).not.toHaveBeenCalled();
        expect(fakePool._heldLocks.size).toBe(0);
    });
});
