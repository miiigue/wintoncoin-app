'use strict';

/**
 * Suite de Integración de Servicios Locales — CODEX-227 / CODEX-228 (P1 + P2)
 * Alcance real: firmas EIP-1559 criptográficas reales (ethers.Wallet) + servicios reales
 * (externalOwnerAdministration, v6ChainBridge, economicWriteGate, ChainOperationStore, creditScoringService)
 * ejecutados contra un provider EVM simulado y un motor SQL en memoria (NO E2E on-chain/PG real).
 *
 * Verifica:
 * - `policy_credit_init` / `owner:policy_credit_init` (`projection.type = 'credit_policy_sync'`)
 *   sin escribir `users.red_credit_limit_override` (preserva cálculo dinámico futuro).
 * - Trinquete económico (High-Water Mark) en V6.
 * - Recuperación auditable post-confirmación ante cambio de política o identidad (sin limbo `pending`).
 */

const { Wallet, Interface, Transaction, keccak256, getAddress, parseUnits } = require('ethers');

const mockDbPoolHolder = { current: null };
jest.mock('../src/config/db', () => ({
    query: (...args) => mockDbPoolHolder.current.query(...args),
    connect: (...args) => mockDbPoolHolder.current.connect(...args)
}));

const externalOwnerAdministration = require('../src/services/externalOwnerAdministration');
const economicWriteGate = require('../src/services/economicWriteGate');
const creditScoringService = require('../src/services/creditScoringService');
const web3BridgeService = require('../src/services/web3BridgeService');
const v6ChainBridge = require('../src/services/v6ChainBridge');
const {
    ChainOperationStore,
    PRELAUNCH_QUARANTINE
} = require('../src/services/chainOperationStore');

const CHAIN_ID = '11155420';
const VALID_FINGERPRINT = '0x' + 'b2'.repeat(32);
const RISK_REGISTRY = '0x1111111111111111111111111111111111111111';
const PAYMENT_ENGINE = '0x2222222222222222222222222222222222222222';
const EXCHANGE_ROUTER = '0x3333333333333333333333333333333333333333';
const COMMITMENT_LEDGER = '0x4444444444444444444444444444444444444444';

const RISK_IFACE = new Interface([
    'function owner() view returns (address)',
    'function profileUpdateVersion() view returns (uint256)',
    'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))',
    'function setKycStatus(address account, bool verified)',
    'function setCreditLimit(address account, uint128 newCreditLimit)'
]);

const LEDGER_IFACE = new Interface([
    'function matured(address) view returns (uint256)'
]);

function makeV6Config() {
    return {
        epoch: 'V6_DEMO',
        chainId: CHAIN_ID,
        fingerprint: VALID_FINGERPRINT,
        contracts: {
            RiskRegistry: RISK_REGISTRY,
            PaymentEngine: PAYMENT_ENGINE,
            ExchangeRouter: EXCHANGE_ROUTER,
            CommitmentLedger: COMMITMENT_LEDGER
        }
    };
}

function makeStatefulPool(initialState = {}) {
    const clone = obj => JSON.parse(JSON.stringify(obj));
    let state = {
        users: clone(initialState.users || []),
        app_settings: clone(initialState.app_settings || {
            pre_launch_mode_enabled: 'true',
            red_credit_base_limit: '100',
            red_credit_referral: '5',
            red_credit_culture_quiz: '1',
            red_credit_monthly_activity: '1',
            red_credit_early_payment: '2'
        }),
        credit_policy_versions: clone(initialState.credit_policy_versions || [
            { id: 1, settings: { red_credit_base_limit: '100' }, actor_id: null }
        ]),
        credit_policy_jobs: clone(initialState.credit_policy_jobs || [
            { version_id: 1, cursor_id: 7, state: 'complete_with_issues', operation_id: null, pending_user_id: null }
        ]),
        credit_policy_issues: clone(initialState.credit_policy_issues || []),
        chain_operations: clone(initialState.chain_operations || []),
        audit_log: clone(initialState.audit_log || [])
    };

    let snapshot = null;
    const heldLocks = new Set();
    let lockHooks = { onAcquire: null, onRelease: null };

    async function runQuery(sqlRaw, params = []) {
        const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();

        if (sql === 'BEGIN') {
            snapshot = clone(state);
            return { rowCount: 0, rows: [] };
        }
        if (sql === 'COMMIT') {
            snapshot = null;
            return { rowCount: 0, rows: [] };
        }
        if (sql === 'ROLLBACK') {
            if (snapshot) state = snapshot;
            snapshot = null;
            return { rowCount: 0, rows: [] };
        }
        if (sql.startsWith('SELECT pg_try_advisory_lock')) {
            const key = String(params[0]);
            if (heldLocks.has(key)) {
                return { rowCount: 1, rows: [{ acquired: false }] };
            }
            heldLocks.add(key);
            if (typeof lockHooks.onAcquire === 'function') {
                await lockHooks.onAcquire(key);
            }
            return { rowCount: 1, rows: [{ acquired: true }] };
        }
        if (sql.startsWith('SELECT pg_advisory_unlock')) {
            const key = String(params[0]);
            heldLocks.delete(key);
            if (typeof lockHooks.onRelease === 'function') {
                await lockHooks.onRelease(key);
            }
            return { rowCount: 1, rows: [{ pg_advisory_unlock: true }] };
        }

        // app_settings
        if (sql.startsWith('SELECT setting_value FROM app_settings WHERE setting_key=$1')) {
            const val = state.app_settings[params[0]];
            return val !== undefined ? { rowCount: 1, rows: [{ setting_value: val }] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes("FROM app_settings WHERE setting_key LIKE 'red_credit_%'")) {
            const rows = Object.entries(state.app_settings)
                .filter(([k]) => k.startsWith('red_credit_'))
                .map(([setting_key, setting_value]) => ({ setting_key, setting_value }));
            return { rowCount: rows.length, rows };
        }

        // users
        if (sql.startsWith('SELECT id FROM users WHERE LOWER(web3_wallet_address) = LOWER($1)')) {
            const matches = state.users
                .filter(x => String(x.web3_wallet_address || '').toLowerCase() === String(params[0]).toLowerCase())
                .map(x => ({ id: x.id }));
            return { rowCount: matches.length, rows: matches };
        }
        if (sql.startsWith('SELECT red_credit_limit_override FROM users WHERE id=$1')) {
            const u = state.users.find(x => Number(x.id) === Number(params[0]));
            return u ? { rowCount: 1, rows: [{ red_credit_limit_override: u.red_credit_limit_override }] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes('FROM users WHERE id = $1') || sql.includes('FROM users WHERE id=$1')) {
            const u = state.users.find(x => Number(x.id) === Number(params[0]));
            return u ? { rowCount: 1, rows: [clone(u)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith('SELECT COUNT(*) FROM users WHERE referrer_id = $1 AND kyc_verified = TRUE')) {
            const count = state.users.filter(x => Number(x.referrer_id) === Number(params[0]) && x.kyc_verified === true).length;
            return { rowCount: 1, rows: [{ count: String(count) }] };
        }
        if (sql.startsWith('SELECT COUNT(*) FROM users WHERE referrer_id = $1')) {
            const count = state.users.filter(x => Number(x.referrer_id) === Number(params[0])).length;
            return { rowCount: 1, rows: [{ count: String(count) }] };
        }
        if (sql.includes('FROM publication_acceptances pa')) {
            return { rowCount: 1, rows: [{ count: '0' }] };
        }
        if (sql.startsWith('UPDATE users SET red_credit_limit_override=$1 WHERE LOWER(web3_wallet_address)=LOWER($2)')) {
            const u = state.users.find(x => String(x.web3_wallet_address || '').toLowerCase() === String(params[1]).toLowerCase());
            if (!u) return { rowCount: 0, rows: [] };
            u.red_credit_limit_override = params[0];
            return { rowCount: 1, rows: [] };
        }
        if (
            sql.startsWith('UPDATE users SET kyc_verified=$1 FROM (SELECT id AS prev_id, kyc_verified AS previous_kyc_verified FROM users WHERE LOWER(web3_wallet_address)=LOWER($2) FOR UPDATE) prev WHERE users.id=prev.prev_id RETURNING users.id, users.referrer_id, prev.previous_kyc_verified') ||
            sql.startsWith('UPDATE users SET kyc_verified=$1 WHERE LOWER(web3_wallet_address)=LOWER($2) RETURNING id, referrer_id')
        ) {
            const u = state.users.find(x => String(x.web3_wallet_address || '').toLowerCase() === String(params[1]).toLowerCase());
            if (!u) return { rowCount: 0, rows: [] };
            const previousKycVerified = Boolean(u.kyc_verified);
            u.kyc_verified = Boolean(params[0]);
            return { rowCount: 1, rows: [{ id: u.id, referrer_id: u.referrer_id || null, previous_kyc_verified: previousKycVerified }] };
        }

        // credit_policy_versions
        if (sql.startsWith('SELECT id FROM credit_policy_versions ORDER BY id DESC LIMIT 1')) {
            const sorted = [...state.credit_policy_versions].sort((a, b) => Number(b.id) - Number(a.id));
            return sorted.length ? { rowCount: 1, rows: [{ id: sorted[0].id }] } : { rowCount: 0, rows: [] };
        }

        // credit_policy_issues
        if (sql.startsWith('UPDATE credit_policy_issues SET status=\'resolved\'')) {
            const [versionId, userId, opId] = params;
            let count = 0;
            for (const issue of state.credit_policy_issues) {
                if (Number(issue.version_id) === Number(versionId) && Number(issue.user_id) === Number(userId)) {
                    issue.status = 'resolved';
                    issue.operation_id = opId;
                    issue.last_error = null;
                    issue.retry_requested = false;
                    issue.updated_at = new Date().toISOString();
                    count++;
                }
            }
            return { rowCount: count, rows: [] };
        }
        if (sql.startsWith('INSERT INTO credit_policy_issues')) {
            const [versionId, userId, reason] = params;
            const existing = state.credit_policy_issues.find(i => Number(i.version_id) === Number(versionId) && Number(i.user_id) === Number(userId));
            if (existing) {
                existing.reason = reason;
                existing.status = existing.status === 'retrying' ? 'retrying' : 'open';
                existing.retry_requested = true;
            } else {
                state.credit_policy_issues.push({
                    version_id: Number(versionId),
                    user_id: Number(userId),
                    operation_id: null,
                    reason,
                    status: 'open',
                    retry_requested: true,
                    retry_count: 0,
                    max_retries: 5,
                    last_error: null
                });
            }
            return { rowCount: 1, rows: [] };
        }
        if (sql.startsWith("UPDATE credit_policy_jobs SET state = 'complete_with_issues'")) {
            return { rowCount: 1, rows: [] };
        }

        // chain_operations
        if (sql.startsWith('SELECT * FROM chain_operations WHERE id=$1')) {
            const op = state.chain_operations.find(o => o.id === params[0] && (params[1] == null || o.user_id === params[1]));
            return op ? { rowCount: 1, rows: [clone(op)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith('SELECT * FROM chain_operations WHERE request_key=$1')) {
            const op = state.chain_operations.find(o => o.request_key === params[0]);
            return op ? { rowCount: 1, rows: [clone(op)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith("SELECT id, resource_key, kind, state") && sql.includes("FROM chain_operations WHERE state IN ('prepared','pending','conflict')")) {
            const [exactCredit, exactManual, likePolicy, excludeResource] = params;
            const policySuffix = String(likePolicy || '').split('%').pop() || '';
            const op = state.chain_operations.find(o =>
                ['prepared', 'pending', 'conflict'].includes(o.state) &&
                (!excludeResource || o.resource_key !== excludeResource) &&
                (
                    o.resource_key === exactCredit ||
                    o.resource_key === exactManual ||
                    (o.resource_key.startsWith('external-owner:policy_credit_init:') && o.resource_key.endsWith(policySuffix))
                )
            );
            return op ? { rowCount: 1, rows: [clone(op)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith('SELECT id, resource_key, kind, state FROM chain_operations WHERE chain_id=$1')) {
            const [chainId, currentResource, walletLower] = params;
            const op = state.chain_operations.find(o =>
                String(o.chain_id) === String(chainId) &&
                ['prepared', 'pending', 'conflict'].includes(o.state) &&
                o.resource_key !== currentResource &&
                (
                    o.resource_key === `external-owner:credit_limit:${walletLower}` ||
                    o.resource_key === `credit:${walletLower}` ||
                    (o.resource_key.startsWith('external-owner:policy_credit_init:') && o.resource_key.endsWith(`:${walletLower}`))
                )
            );
            return op ? { rowCount: 1, rows: [clone(op)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith("SELECT * FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict')")) {
            const op = state.chain_operations.find(o =>
                String(o.chain_id) === String(params[0]) &&
                o.resource_key === params[1] &&
                ['prepared', 'pending', 'conflict'].includes(o.state)
            );
            return op ? { rowCount: 1, rows: [clone(op)] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith("SELECT id FROM chain_operations WHERE resource_key=$1 AND state IN ('pending','conflict') LIMIT 1")) {
            const op = state.chain_operations.find(o =>
                o.resource_key === params[0] &&
                ['pending', 'conflict'].includes(o.state)
            );
            return op ? { rowCount: 1, rows: [{ id: op.id }] } : { rowCount: 0, rows: [] };
        }
        if (sql.startsWith('INSERT INTO chain_operations')) {
            const [id, userId, requestKey, chainId, sender, resourceKey, kind, payloadJson, projectionJson] = params;
            const row = {
                id,
                user_id: userId,
                request_key: requestKey,
                chain_id: String(chainId),
                sender: String(sender).toLowerCase(),
                resource_key: resourceKey,
                kind,
                payload: JSON.parse(payloadJson),
                projection: JSON.parse(projectionJson),
                state: 'prepared',
                steps: [],
                error_code: null,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            };
            state.chain_operations.push(row);
            return { rowCount: 1, rows: [clone(row)] };
        }
        if (sql.startsWith("UPDATE chain_operations SET steps=$2,state='pending'")) {
            const op = state.chain_operations.find(o => o.id === params[0] && o.state === 'prepared');
            if (op) {
                op.steps = JSON.parse(params[1]);
                op.state = 'pending';
            }
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith('UPDATE chain_operations SET steps=$2,updated_at=NOW() WHERE id=$1')) {
            const op = state.chain_operations.find(o => o.id === params[0]);
            if (op) op.steps = JSON.parse(params[1]);
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith("UPDATE chain_operations SET state='confirmed',error_code=NULL")) {
            const op = state.chain_operations.find(o => o.id === params[0]);
            if (op) {
                op.state = 'confirmed';
                op.error_code = null;
            }
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith("UPDATE chain_operations SET state='conflict',steps=$2,error_code=$3")) {
            const op = state.chain_operations.find(o => o.id === params[0]);
            if (op) {
                op.state = 'conflict';
                op.steps = JSON.parse(params[1]);
                op.error_code = params[2];
            }
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith("UPDATE chain_operations SET state='abandoned',error_code=$2,updated_at=NOW() WHERE id=$1 AND state='conflict'")) {
            const op = state.chain_operations.find(o => o.id === params[0] && o.state === 'conflict');
            if (op) {
                op.state = 'abandoned';
                op.error_code = params[1];
            }
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith("UPDATE chain_operations SET state='conflict',error_code=$2")) {
            const op = state.chain_operations.find(o => o.id === params[0]);
            if (op) {
                op.state = 'conflict';
                op.error_code = params[1];
            }
            return { rowCount: op ? 1 : 0, rows: [] };
        }
        if (sql.startsWith('UPDATE chain_operations SET updated_at=NOW() WHERE id=$1')) {
            return { rowCount: 1, rows: [] };
        }

        // audit_log
        if (sql.startsWith('INSERT INTO audit_log')) {
            state.audit_log.push({
                event_type: params[0],
                actor_id: params[1],
                actor_username: params[2],
                target_username: params[3],
                publication_id: params[4],
                category: params[5],
                ip_address: params[6],
                user_agent: params[7],
                metadata: JSON.parse(params[8])
            });
            return { rowCount: 1, rows: [] };
        }

        // credit_referral_bonuses (no-op when user 7 has no referrer)
        if (sql.includes('credit_referral_episode_awards')) {
            return { rowCount: 0, rows: [] };
        }

        throw new Error(`Consulta SQL no soportada en prueba de integración: ${sql}`);
    }

    const client = {
        query: jest.fn(runQuery),
        release: jest.fn()
    };

    const pool = {
        getState: () => state,
        getHeldLocks: () => new Set(heldLocks),
        setLockHooks: hooks => { lockHooks = { onAcquire: null, onRelease: null, ...(hooks || {}) }; },
        query: jest.fn(runQuery),
        connect: jest.fn(async () => client)
    };

    return pool;
}

function makeSimulatedProvider(ownerAddress) {
    const profiles = new Map();
    const maturedByWallet = new Map();
    const txs = new Map();
    const receipts = new Map();
    const blockHash = '0x' + 'cc'.repeat(32);
    const blockNumber = 1000;
    let profileReadError = null;
    let ledgerReadError = null;

    function getProfile(wallet) {
        const key = String(wallet).toLowerCase();
        return profiles.get(key) || { creditLimit: 0n, level: 0, kycVerified: false };
    }

    function setProfile(wallet, patch) {
        const key = String(wallet).toLowerCase();
        profiles.set(key, { ...getProfile(wallet), ...patch });
    }

    function setMatured(wallet, amountUnits) {
        maturedByWallet.set(String(wallet).toLowerCase(), BigInt(amountUnits));
    }

    function registerMinedTx(rawSignedTx, { applyToRiskRegistry = true } = {}) {
        const parsed = Transaction.from(rawSignedTx);
        const hash = keccak256(rawSignedTx).toLowerCase();
        txs.set(hash, {
            hash,
            type: parsed.type,
            to: parsed.to,
            from: parsed.from,
            nonce: parsed.nonce,
            gasLimit: parsed.gasLimit,
            maxFeePerGas: parsed.maxFeePerGas,
            maxPriorityFeePerGas: parsed.maxPriorityFeePerGas,
            data: parsed.data,
            value: parsed.value,
            chainId: parsed.chainId,
            signature: parsed.signature
        });
        receipts.set(hash, {
            hash,
            blockNumber,
            blockHash,
            status: 1
        });
        if (applyToRiskRegistry && String(parsed.to).toLowerCase() === RISK_REGISTRY.toLowerCase()) {
            const decoded = RISK_IFACE.parseTransaction({ data: parsed.data, value: parsed.value });
            if (decoded?.name === 'setKycStatus') {
                setProfile(decoded.args[0], { kycVerified: Boolean(decoded.args[1]) });
            } else if (decoded?.name === 'setCreditLimit') {
                setProfile(decoded.args[0], { creditLimit: BigInt(decoded.args[1]) });
            }
        }
        return hash;
    }

    const provider = {
        setProfile,
        getProfile,
        setMatured,
        setProfileReadError: err => { profileReadError = err; },
        setLedgerReadError: err => { ledgerReadError = err; },
        registerMinedTx,
        getNetwork: jest.fn(async () => ({ chainId: BigInt(CHAIN_ID) })),
        getBlock: jest.fn(async tag => ({
            number: typeof tag === 'number' ? tag : blockNumber + 5,
            hash: typeof tag === 'number' && tag === blockNumber ? blockHash : '0x' + 'dd'.repeat(32),
            timestamp: Math.floor(Date.now() / 1000)
        })),
        getTransaction: jest.fn(async hash => txs.get(String(hash).toLowerCase()) || null),
        getTransactionReceipt: jest.fn(async hash => receipts.get(String(hash).toLowerCase()) || null),
        call: jest.fn(async tx => {
            const to = String(tx.to || '').toLowerCase();
            const data = String(tx.data || '');
            if (to === RISK_REGISTRY.toLowerCase()) {
                const selector = data.slice(0, 10).toLowerCase();
                if (selector === RISK_IFACE.getFunction('owner').selector.toLowerCase()) {
                    return RISK_IFACE.encodeFunctionResult('owner', [ownerAddress]);
                }
                if (selector === RISK_IFACE.getFunction('profileUpdateVersion').selector.toLowerCase()) {
                    return RISK_IFACE.encodeFunctionResult('profileUpdateVersion', [1n]);
                }
                if (selector === RISK_IFACE.getFunction('profile').selector.toLowerCase()) {
                    if (profileReadError) throw profileReadError;
                    const [wallet] = RISK_IFACE.decodeFunctionData('profile', data);
                    const p = getProfile(wallet);
                    return RISK_IFACE.encodeFunctionResult('profile', [[p.creditLimit, p.level, p.kycVerified]]);
                }
            }
            if (to === COMMITMENT_LEDGER.toLowerCase()) {
                const selector = data.slice(0, 10).toLowerCase();
                if (selector === LEDGER_IFACE.getFunction('matured').selector.toLowerCase()) {
                    if (ledgerReadError) throw ledgerReadError;
                    const [wallet] = LEDGER_IFACE.decodeFunctionData('matured', data);
                    const matured = maturedByWallet.get(String(wallet).toLowerCase()) || 0n;
                    return LEDGER_IFACE.encodeFunctionResult('matured', [matured]);
                }
            }
            throw new Error(`eth_call no simulado para ${to} (${data.slice(0, 10)})`);
        })
    };

    return provider;
}

async function signOwnerTx(wallet, { to, data, nonce = 0 }) {
    return wallet.signTransaction({
        type: 2,
        chainId: Number(CHAIN_ID),
        nonce,
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 100_000_000n,
        gasLimit: 150_000n,
        to,
        data,
        value: 0n
    });
}

describe('CODEX-227 (P1) — Integración end-to-end de policy_credit_init (credit_policy_sync)', () => {
    let ownerWallet;
    let user7Wallet;
    let altWallet;
    let v6Config;
    let mockDeployment;

    beforeAll(() => {
        ownerWallet = new Wallet('0x' + '33'.repeat(32));
        user7Wallet = new Wallet('0x' + '77'.repeat(32));
        altWallet = new Wallet('0x' + '88'.repeat(32));
        v6Config = makeV6Config();
        mockDeployment = {
            configuration: jest.fn(() => v6Config),
            validate: jest.fn(async () => true),
            isV6Epoch: jest.fn(epoch => /^V6(?:_|$)/.test(String(epoch || '')))
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        mockDbPoolHolder.current = null;
    });

    test('Escenario userId: 7 feliz completo — inicialización bajo PRELAUNCH_FROZEN sin override + idempotencia + cálculo dinámico futuro en NORMAL', async () => {
        const pool = makeStatefulPool({
            users: [{
                id: 7,
                username: 'usuario_demo_7',
                web3_wallet_address: user7Wallet.address,
                kyc_verified: false,
                red_credit_limit_override: null,
                referrer_id: null
            }],
            credit_policy_issues: [{
                version_id: 1,
                user_id: 7,
                operation_id: null,
                reason: 'PRELAUNCH_INIT_PENDING',
                status: 'open',
                retry_requested: false,
                retry_count: 1,
                max_retries: 5,
                last_error: 'PRELAUNCH_ACTIVE'
            }]
        });
        mockDbPoolHolder.current = pool;

        const provider = makeSimulatedProvider(ownerWallet.address);
        const frozenInspector = jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }));

        // Paso 1: Confirmar KYC de userId: 7 bajo PRELAUNCH_FROZEN
        const kycPrep = await externalOwnerAdministration.prepare({
            pool,
            provider,
            action: 'kyc',
            input: { walletAddress: user7Wallet.address, status: true },
            v6Config,
            deployment: mockDeployment,
            v6StatusInspector: frozenInspector
        });
        const kycRaw = await signOwnerTx(ownerWallet, { to: kycPrep.to, data: kycPrep.data, nonce: 0 });
        const kycHash = provider.registerMinedTx(kycRaw);
        const kycConfirm = await externalOwnerAdministration.confirm({
            pool,
            provider,
            id: kycPrep.operationId,
            hash: kycHash,
            v6Config,
            deployment: mockDeployment,
            v6StatusInspector: frozenInspector
        });
        expect(kycConfirm.success).toBe(true);
        expect(provider.getProfile(user7Wallet.address).kycVerified).toBe(true);

        // Paso 2: Preparar policy_credit_init (ignora cualquier importe arbitrario de UI y calcula 100.000000 en servidor)
        const initPrep = await externalOwnerAdministration.prepare({
            pool,
            provider,
            action: 'policy_credit_init',
            input: { userId: 7, walletAddress: user7Wallet.address, limit: '999999' },
            creditScoringService,
            v6Config,
            deployment: mockDeployment,
            v6StatusInspector: frozenInspector
        });

        const storedOp = pool.getState().chain_operations.find(o => o.id === initPrep.operationId);
        expect(storedOp.kind).toBe('owner:policy_credit_init');
        expect(storedOp.projection).toMatchObject({
            type: 'credit_policy_sync',
            userId: 7,
            wallet: getAddress(user7Wallet.address),
            policyVersionId: 1,
            expectedLimit: '100.000000',
            expectedLimitUnits: '100000000',
            requireKycVerified: true
        });
        // El calldata debe codificar exactamente 100.000000 (100_000_000n), nunca 999999
        const expectedCalldata = RISK_IFACE.encodeFunctionData('setCreditLimit', [getAddress(user7Wallet.address), 100_000_000n]);
        expect(initPrep.data).toBe(expectedCalldata);

        // Paso 3: Firmar EIP-1559 real y confirmar bajo PRELAUNCH_FROZEN
        const initRaw = await signOwnerTx(ownerWallet, { to: initPrep.to, data: initPrep.data, nonce: 1 });
        const initHash = provider.registerMinedTx(initRaw);
        const initConfirm = await externalOwnerAdministration.confirm({
            pool,
            provider,
            id: initPrep.operationId,
            hash: initHash,
            creditScoringService,
            v6Config,
            deployment: mockDeployment,
            v6StatusInspector: frozenInspector
        });

        expect(initConfirm.success).toBe(true);
        expect(initConfirm.state).toBe('confirmed');

        // Verificaciones SQL y on-chain post-confirmación:
        const user7After = pool.getState().users.find(u => u.id === 7);
        expect(user7After.red_credit_limit_override).toBeNull();

        const issueAfter = pool.getState().credit_policy_issues.find(i => i.version_id === 1 && i.user_id === 7);
        expect(issueAfter.status).toBe('resolved');
        expect(issueAfter.operation_id).toBe(initPrep.operationId);
        expect(issueAfter.last_error).toBeNull();
        expect(issueAfter.retry_requested).toBe(false);

        const auditEntries = pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED');
        expect(auditEntries).toHaveLength(1);
        expect(auditEntries[0].actor_username).toBe('external_owner');
        expect(auditEntries[0].metadata).toEqual({
            userId: 7,
            wallet: getAddress(user7Wallet.address),
            policyVersionId: 1,
            expectedLimit: '100.000000',
            expectedLimitUnits: '100000000',
            operationId: initPrep.operationId,
            txHash: initHash,
            signer: ownerWallet.address.toLowerCase()
        });

        // Paso 4: Idempotencia — reaplicar confirm NO duplica audit_log ni rompe estado
        const idempotentConfirm = await externalOwnerAdministration.confirm({
            pool,
            provider,
            id: initPrep.operationId,
            hash: initHash,
            creditScoringService,
            v6Config,
            deployment: mockDeployment,
            v6StatusInspector: frozenInspector
        });
        expect(idempotentConfirm.success).toBe(true);
        expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED')).toHaveLength(1);

        // Paso 5: Apertura a NORMAL y aumento de política base (100 -> 150):
        // creditScoringService.syncCreditLimitOnChain(7) DEBE recalcular dinámicamente a 150 (NUNCA individual_exception)
        pool.getState().app_settings.pre_launch_mode_enabled = 'false';
        pool.getState().app_settings.red_credit_base_limit = '150';
        jest.spyOn(v6ChainBridge, 'activeV6Config').mockReturnValue(v6Config);
        const origBridgeProvider = web3BridgeService.provider;
        web3BridgeService.provider = provider;
        const setLimitSpy = jest.spyOn(web3BridgeService, 'setCreditLimit').mockResolvedValue({
            success: true,
            operationId: 'op-dynamic-150'
        });

        try {
            const syncResult = await creditScoringService.syncCreditLimitOnChain(7);
            expect(syncResult).toEqual({ success: true, operationId: 'op-dynamic-150' });
            expect(syncResult.skipped).not.toBe(true);
            expect(setLimitSpy).toHaveBeenCalledWith(user7Wallet.address, 150, expect.objectContaining({ manual: false, alreadyLocked: true, client: expect.anything() }));
        } finally {
            web3BridgeService.provider = origBridgeProvider;
        }
    });

    describe('Casos negativos obligatorios (CODEX-227)', () => {
        test('1. Usuario inexistente -> rechazado con HTTP 404', async () => {
            const pool = makeStatefulPool({ users: [] });
            const provider = makeSimulatedProvider(ownerWallet.address);

            await expect(
                externalOwnerAdministration.prepare({
                    pool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 9999 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' })
                })
            ).rejects.toMatchObject({ status: 404 });
        });

        test('2. Wallet cambiada entre prepare y confirm -> rechazado 409 sin cerrar incidencia ni mutar override', async () => {
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);

            // Mutación de wallet antes de confirmar
            pool.getState().users[0].web3_wallet_address = altWallet.address;

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'IDENTITY_CHANGED_POST_CONFIRMATION', state: 'conflict', reconciliationRequired: true });

            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
            expect(pool.getState().users[0].red_credit_limit_override).toBeNull();
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED')).toHaveLength(0);
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION')).toHaveLength(1);
            expect(pool.getState().chain_operations[0].state).toBe('conflict');
            expect(pool.getState().chain_operations[0].error_code).toBe('IDENTITY_CHANGED_POST_CONFIRMATION');
        });

        test('3. Política o límite calculado cambiado entre prepare y confirm -> rechazado 409 sin aplicar política obsoleta', async () => {
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);

            // Sube versión de política y límite base entre prepare y confirm
            pool.getState().credit_policy_versions.push({ id: 2, settings: { red_credit_base_limit: '120' }, actor_id: 1 });
            pool.getState().app_settings.red_credit_base_limit = '120';

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'POLICY_CHANGED_POST_CONFIRMATION', state: 'conflict', reconciliationRequired: true });

            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED')).toHaveLength(0);
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION')).toHaveLength(1);
        });

        test('4. Límite on-chain distinto al esperado o KYC no verificado en RiskRegistry -> rechazado fail-closed 409', async () => {
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 50_000_000n });
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            // Simula recibo minado pero el límite on-chain en RiskRegistry NO coincide (50 vs 100)
            const hash = provider.registerMinedTx(raw, { applyToRiskRegistry: false });

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });

            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
            expect(pool.getState().audit_log).toHaveLength(0);
        });

        test('5. Excepción manual preexistente (250.000000) -> policy_credit_init rechaza 409 y preserva override; credit_limit manual sigue operativo', async () => {
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: '250.000000' }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 250_000_000n });
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            await expect(
                externalOwnerAdministration.prepare({
                    pool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool.getState().users[0].red_credit_limit_override).toBe('250.000000');

            // owner:credit_limit manual sigue funcionando para excepciones deliberadas
            const manualPrep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'credit_limit',
                input: { walletAddress: user7Wallet.address, limit: '300.000000' },
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const manualRaw = await signOwnerTx(ownerWallet, { to: manualPrep.to, data: manualPrep.data, nonce: 0 });
            const manualHash = provider.registerMinedTx(manualRaw);
            const manualConfirm = await externalOwnerAdministration.confirm({
                pool,
                provider,
                id: manualPrep.operationId,
                hash: manualHash,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            expect(manualConfirm.success).toBe(true);
            expect(pool.getState().users[0].red_credit_limit_override).toBe('300.000000');
        });

        test('6. Fallo de RPC al leer RiskRegistry.profile durante confirmación -> fail-closed 503 sin éxito aparente ni cierre de incidencia', async () => {
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);

            provider.setProfileReadError(new Error('RPC_TIMEOUT'));

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 503 });

            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
            expect(pool.getState().audit_log).toHaveLength(0);
            expect(pool.getState().chain_operations[0].state).not.toBe('confirmed');
        });

        test('7. Cero bypass económico bajo PRELAUNCH_FROZEN (1)', async () => {
            const pool = makeStatefulPool();
            const frozenInspector = jest.fn(async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' }));
            const store = new ChainOperationStore(pool, {}, {
                writeGate: economicWriteGate,
                deployment: mockDeployment,
                env: {},
                v6StatusInspector: frozenInspector
            });

            for (const op of ['marketplace', 'payment', 'exchange', 'withdraw', 'unpause_protocol', 'accountActivation']) {
                await expect(
                    economicWriteGate.assertOperational({
                        pool,
                        env: {},
                        config: v6Config,
                        operation: op,
                        inspectV6: frozenInspector
                    })
                ).rejects.toMatchObject({ status: 503, code: 'PRELAUNCH_ACTIVE' });

                const row = {
                    id: `op-blocked-${op}`,
                    kind: op,
                    state: 'pending',
                    chain_id: CHAIN_ID,
                    sender: ownerWallet.address.toLowerCase(),
                    payload: { to: PAYMENT_ENGINE, data: '0x12345678', value: '0', fingerprint: VALID_FINGERPRINT },
                    steps: []
                };
                pool.getState().chain_operations.push(row);
                const gate = await store.ensureBroadcastAllowed(row, pool);
                expect(gate.allowed).toBe(false);
                expect(row.state).toBe('conflict');
                expect(row.error_code).toBe(PRELAUNCH_QUARANTINE);
            }
        });

        test('8. [Endurecimiento Punto 1] Billetera compartida por 2 usuarios -> rechazado 409 en prepare y en confirm sin proyectar', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            // Caso A: duplicada desde antes de prepare
            const dupPool = makeStatefulPool({
                users: [
                    { id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null },
                    { id: 8, username: 'u8', web3_wallet_address: user7Wallet.address.toLowerCase(), kyc_verified: true, red_credit_limit_override: null }
                ]
            });
            await expect(
                externalOwnerAdministration.prepare({
                    pool: dupPool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(dupPool.getState().chain_operations).toHaveLength(0);

            // Caso B: se duplica entre prepare y confirm
            const racePool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const prep = await externalOwnerAdministration.prepare({
                pool: racePool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);
            racePool.getState().users.push({
                id: 99,
                username: 'u99_dup',
                web3_wallet_address: user7Wallet.address,
                kyc_verified: true,
                red_credit_limit_override: null
            });

            await expect(
                externalOwnerAdministration.confirm({
                    pool: racePool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'IDENTITY_CHANGED_POST_CONFIRMATION', state: 'conflict' });
            expect(racePool.getState().credit_policy_issues[0].status).toBe('open');
            expect(racePool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED')).toHaveLength(0);
            expect(racePool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION')).toHaveLength(1);
        });

        test('9. [Endurecimiento Punto 2] Intento de pasar requireKycVerified: false desde cliente -> ignorado (siempre true) y bloqueado 409 si on-chain kycVerified=false', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: false, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: false, creditLimit: 0n });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7, requireKycVerified: false },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const op = pool.getState().chain_operations.find(o => o.id === prep.operationId);
            expect(op.projection.requireKycVerified).toBe(true);

            // Incluso si alguien adulterara la proyección en memoria/BD a false, chainOperationStore exige kycVerified===true
            op.projection.requireKycVerified = false;
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
            expect(pool.getState().audit_log).toHaveLength(0);
        });

        test('10. [Endurecimiento Punto 3] Cuenta con mora activa (matured > 0n o mora_penalty_base_limit != null) -> rechazado 409 fail-closed', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            // Caso A: mora_penalty_base_limit != null en SQL
            const penaltyPool = makeStatefulPool({
                users: [{
                    id: 7,
                    username: 'u7',
                    web3_wallet_address: user7Wallet.address,
                    kyc_verified: true,
                    red_credit_limit_override: null,
                    mora_penalty_base_limit: '50.000000',
                    mora_target_limit: '100.000000'
                }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 50_000_000n });

            await expect(
                externalOwnerAdministration.prepare({
                    pool: penaltyPool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });

            // Caso B: CommitmentLedger.matured(wallet) > 0n en prepare
            const maturedPool = makeStatefulPool({
                users: [{
                    id: 7,
                    username: 'u7',
                    web3_wallet_address: user7Wallet.address,
                    kyc_verified: true,
                    red_credit_limit_override: null,
                    mora_penalty_base_limit: null
                }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            provider.setMatured(user7Wallet.address, 10_000_000n);
            await expect(
                externalOwnerAdministration.prepare({
                    pool: maturedPool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });

            // Caso C: mora aparece on-chain entre prepare y confirm -> bloqueado 409 sin cerrar incidencia
            provider.setMatured(user7Wallet.address, 0n);
            const prep = await externalOwnerAdministration.prepare({
                pool: maturedPool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const hash = provider.registerMinedTx(raw);
            provider.setMatured(user7Wallet.address, 5_000_000n);

            await expect(
                externalOwnerAdministration.confirm({
                    pool: maturedPool,
                    provider,
                    id: prep.operationId,
                    hash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'MORA_CHANGED_POST_CONFIRMATION', state: 'conflict' });
            expect(maturedPool.getState().credit_policy_issues[0].status).toBe('open');
            expect(maturedPool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFIRMED')).toHaveLength(0);
            expect(maturedPool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION')).toHaveLength(1);
        });

        test('11. [CODEX-228 P1 Trinquete] Preserva límite adquirido (150 vs política 100 -> 409) y evita duplicar si on-chain ya es 100 -> 409', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);

            // Caso A: on-chain 150 > política 100 (sin mora ni override) -> trinquete rechaza 409
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 150_000_000n });
            await expect(
                externalOwnerAdministration.prepare({
                    pool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool.getState().chain_operations).toHaveLength(0);

            // Caso B: on-chain 100 === política 100 -> rechaza 409 sin preparar transacción redundante
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 100_000_000n });
            await expect(
                externalOwnerAdministration.prepare({
                    pool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool.getState().chain_operations).toHaveLength(0);
        });

        test('12. [CODEX-228 P2 Recuperación política post-firma] conflict auditable -> reconcilePolicyInitConflict -> nueva prepare(150) + confirm(150) sin override ni limbo', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [
                    { version_id: 1, user_id: 7, operation_id: null, reason: 'INIT_V1', status: 'open', retry_requested: false },
                    { version_id: 2, user_id: 7, operation_id: null, reason: 'INIT_V2', status: 'open', retry_requested: false }
                ]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            // 1. Preparar op1 para política v1 (100 RED)
            const prep100 = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw100 = await signOwnerTx(ownerWallet, { to: prep100.to, data: prep100.data, nonce: 0 });
            const txHash100 = provider.registerMinedTx(raw100); // On-chain queda en 100_000_000n

            // 2. Política sube a v2 (150 RED) antes de confirm(op1)
            pool.getState().credit_policy_versions.push({ id: 2, settings: { red_credit_base_limit: '150' }, actor_id: 1 });
            pool.getState().app_settings.red_credit_base_limit = '150';

            // 3. confirm(op1) falla 409 y transiciona op1 a state='conflict' preservando recibo y auditando
            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep100.operationId,
                    hash: txHash100,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({
                status: 409,
                code: 'POLICY_CHANGED_POST_CONFIRMATION',
                operationId: prep100.operationId,
                state: 'conflict',
                reconciliationRequired: true
            });

            const op1AfterConflict = pool.getState().chain_operations.find(o => o.id === prep100.operationId);
            expect(op1AfterConflict.state).toBe('conflict');
            expect(op1AfterConflict.error_code).toBe('POLICY_CHANGED_POST_CONFIRMATION');
            expect(op1AfterConflict.steps[0].confirmed).toBe(true);
            expect(op1AfterConflict.steps[0].hash).toBe(txHash100);
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION')).toHaveLength(1);

            // 4. Intentar prepare(150) ANTES de conciliar sigue bloqueado 409
            await expect(
                externalOwnerAdministration.prepare({
                    pool,
                    provider,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });

            // 5. Conciliar explícitamente op1 -> lee efecto real on-chain (100_000_000n), pasa a 'abandoned' preservando recibo
            const rec = await externalOwnerAdministration.reconcilePolicyInitConflict({
                pool,
                provider,
                operationId: prep100.operationId,
                actorId: 1,
                actorUsername: 'miguel_admin',
                v6Config,
                deployment: mockDeployment
            });
            expect(rec).toEqual({
                success: true,
                operationId: prep100.operationId,
                previousState: 'conflict',
                state: 'abandoned',
                errorCode: 'RECONCILED_SUPERSEDED_POST_CONFIRMATION',
                displayStatus: 'reconciled',
                onChainEffect: 'confirmed_not_cancelled',
                txHash: txHash100,
                receiptBlockHash: '0x' + 'cc'.repeat(32),
                receiptBlockNumber: 1000,
                fingerprint: VALID_FINGERPRINT,
                observedOnChainCreditLimitUnits: '100000000',
                observedKycVerified: true
            });
            const op1AfterReconcile = pool.getState().chain_operations.find(o => o.id === prep100.operationId);
            expect(op1AfterReconcile.state).toBe('abandoned');
            expect(op1AfterReconcile.steps[0].hash).toBe(txHash100); // Recibo intacto
            expect(pool.getState().audit_log.filter(a => a.event_type === 'POLICY_CREDIT_INIT_RECONCILED_SUPERSEDED')).toHaveLength(1);

            // 6. Ahora prepare(150) -> firma -> confirm(150) funciona limpiamente sin reemitir TX100
            const prep150 = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            expect(prep150.operationId).not.toBe(prep100.operationId);
            const raw150 = await signOwnerTx(ownerWallet, { to: prep150.to, data: prep150.data, nonce: 1 });
            const txHash150 = provider.registerMinedTx(raw150);
            const confirm150 = await externalOwnerAdministration.confirm({
                pool,
                provider,
                id: prep150.operationId,
                hash: txHash150,
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            expect(confirm150.success).toBe(true);
            expect(confirm150.state).toBe('confirmed');
            expect(pool.getState().users[0].red_credit_limit_override).toBeNull();
            expect(pool.getState().credit_policy_issues.find(i => i.version_id === 2 && i.user_id === 7).status).toBe('resolved');
            expect(provider.getProfile(user7Wallet.address).creditLimit).toBe(150_000_000n);
        });

        test('13. [CODEX-228 P2 Recuperación identidad post-firma] exige confirmIdentityReconciled=true y nunca traslada límite automáticamente a la nueva wallet', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });
            provider.setProfile(altWallet.address, { kycVerified: true, creditLimit: 0n });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const txHash = provider.registerMinedTx(raw);

            // Cambia la wallet del usuario antes de confirmar
            pool.getState().users[0].web3_wallet_address = altWallet.address;

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash: txHash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'IDENTITY_CHANGED_POST_CONFIRMATION', state: 'conflict' });

            // Sin confirmIdentityReconciled: true -> rechazado 409
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    actorId: 1,
                    actorUsername: 'miguel_admin',
                    confirmIdentityReconciled: false,
                    v6Config,
                    deployment: mockDeployment
                })
            ).rejects.toMatchObject({ status: 409 });

            // Con confirmIdentityReconciled: true -> concilia a 'abandoned' y NO traslada automáticamente el límite a altWallet
            const rec = await externalOwnerAdministration.reconcilePolicyInitConflict({
                pool,
                provider,
                operationId: prep.operationId,
                actorId: 1,
                actorUsername: 'miguel_admin',
                confirmIdentityReconciled: true,
                v6Config,
                deployment: mockDeployment
            });
            expect(rec.success).toBe(true);
            expect(rec.state).toBe('abandoned');
            expect(rec.errorCode).toBe('RECONCILED_SUPERSEDED_POST_CONFIRMATION');
            expect(provider.getProfile(altWallet.address).creditLimit).toBe(0n);
            expect(pool.getState().credit_policy_issues[0].status).toBe('open');
        });

        test('14. [CODEX-232 C — Intercalado determinista real con mutex por billetera] TOCTOU, owner<->auto, auto<->owner y liberación tras fallo RPC 503', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });

            // --- Sub-escenario 1: Eliminación de TOCTOU (B adquiere lock, prepara/confirma 150 mientras A intenta concurrentemente y luego reintenta) ---
            const pool1 = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }]
            });
            const provider1 = makeSimulatedProvider(ownerWallet.address);
            provider1.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            let releaseB;
            let bInsideLock;
            const bInsideLockPromise = new Promise(resolve => { bInsideLock = resolve; });
            const bCanProceedPromise = new Promise(resolve => { releaseB = resolve; });
            let pausedOnce = false;
            pool1.setLockHooks({
                onAcquire: async (key) => {
                    if (!pausedOnce && key === `credit:${user7Wallet.address.toLowerCase()}`) {
                        pausedOnce = true;
                        bInsideLock();
                        await bCanProceedPromise;
                    }
                }
            });

            // B inicia prepare(credit_limit 150) y queda pausado DENTRO del lock `credit:<wallet>`
            const bPreparePromise = externalOwnerAdministration.prepare({
                pool: pool1,
                provider: provider1,
                action: 'credit_limit',
                input: { walletAddress: user7Wallet.address, limit: '150' },
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            await bInsideLockPromise;

            // Mientras B sostiene el lock, A intenta prepare(policy_credit_init 100) -> rechazado 409 inmediatamente por mutex
            await expect(
                externalOwnerAdministration.prepare({
                    pool: pool1,
                    provider: provider1,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });

            // B completa prepare(150), libera el lock y confirma 150 on-chain (sin override para probar trinquete puro)
            releaseB();
            const bPrep = await bPreparePromise;
            const bRaw = await signOwnerTx(ownerWallet, { to: bPrep.to, data: bPrep.data, nonce: 0 });
            const bHash = provider1.registerMinedTx(bRaw);
            await externalOwnerAdministration.confirm({
                pool: pool1,
                provider: provider1,
                id: bPrep.operationId,
                hash: bHash,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            // Simular cuenta sin override (trinquete puro) con límite on-chain ya en 150
            pool1.getState().users[0].red_credit_limit_override = null;

            // Ahora A adquiere el lock, lee on-chain 150 DENTRO del lock y es rechazado 409 por trinquete sin crear calldata 100
            await expect(
                externalOwnerAdministration.prepare({
                    pool: pool1,
                    provider: provider1,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool1.getState().chain_operations.filter(o => o.kind === 'owner:policy_credit_init')).toHaveLength(0);

            // --- Sub-escenario 2: Owner policy_credit_init (prepared) bloquea a productor automático (syncCreditLimitOnChain) ---
            const pool2 = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }]
            });
            mockDbPoolHolder.current = pool2;
            const provider2 = makeSimulatedProvider(ownerWallet.address);
            provider2.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            const prepPolicy2 = await externalOwnerAdministration.prepare({
                pool: pool2,
                provider: provider2,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const setLimitSpy = jest.spyOn(web3BridgeService, 'setCreditLimit').mockResolvedValue({ success: true, operationId: 'should-not-run' });
            const autoRes = await creditScoringService.syncCreditLimitOnChain(7);
            expect(autoRes).toEqual({
                pending: true,
                operationId: prepPolicy2.operationId,
                kind: 'owner:policy_credit_init',
                state: 'prepared'
            });
            expect(setLimitSpy).not.toHaveBeenCalled();
            setLimitSpy.mockRestore();

            // --- Sub-escenario 3: Productor automático (`credit:<wallet>` en pending) bloquea a externalOwnerAdministration.prepare(policy_credit_init) ---
            const pool3 = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                chain_operations: [{
                    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    user_id: null,
                    request_key: 'auto-credit-req-1',
                    chain_id: CHAIN_ID,
                    sender: ownerWallet.address.toLowerCase(),
                    resource_key: `credit:${user7Wallet.address.toLowerCase()}`,
                    kind: 'credit_limit',
                    payload: { to: RISK_REGISTRY, data: '0x1234', value: '0', fingerprint: VALID_FINGERPRINT },
                    projection: { type: 'credit_auto' },
                    state: 'pending',
                    steps: [],
                    error_code: null,
                    created_at: new Date().toISOString()
                }]
            });
            const provider3 = makeSimulatedProvider(ownerWallet.address);
            provider3.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            await expect(
                externalOwnerAdministration.prepare({
                    pool: pool3,
                    provider: provider3,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409 });
            expect(pool3.getState().chain_operations).toHaveLength(1);

            // --- Sub-escenario 4: Liberación tras fallo RPC 503 dentro del lock -> B adquiere el lock y prepara limpiamente ---
            const pool4 = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }]
            });
            const provider4 = makeSimulatedProvider(ownerWallet.address);
            provider4.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });
            provider4.setProfileReadError(new Error('RPC_TIMEOUT_IN_LOCK'));

            await expect(
                externalOwnerAdministration.prepare({
                    pool: pool4,
                    provider: provider4,
                    action: 'policy_credit_init',
                    input: { userId: 7 },
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 503 });
            expect(pool4.getHeldLocks().size).toBe(0);

            provider4.setProfileReadError(null);
            const prepAfterRecover = await externalOwnerAdministration.prepare({
                pool: pool4,
                provider: provider4,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            expect(prepAfterRecover.operationId).toBeDefined();
            expect(pool4.getHeldLocks().size).toBe(0);
        });

        test('15. [CODEX-229 #2 Revalidación canónica en reconcilePolicyInitConflict] rechaza fingerprint distinto (409), reorg/recibo nulo (409), status=0 (409), fallo RPC (503) y valida éxito', async () => {
            const frozenInspector = async () => ({ configured: true, mode: 'PRELAUNCH_FROZEN' });
            const pool = makeStatefulPool({
                users: [{ id: 7, username: 'u7', web3_wallet_address: user7Wallet.address, kyc_verified: true, red_credit_limit_override: null }],
                credit_policy_issues: [{ version_id: 1, user_id: 7, operation_id: null, reason: 'INIT', status: 'open', retry_requested: false }]
            });
            const provider = makeSimulatedProvider(ownerWallet.address);
            provider.setProfile(user7Wallet.address, { kycVerified: true, creditLimit: 0n });

            const prep = await externalOwnerAdministration.prepare({
                pool,
                provider,
                action: 'policy_credit_init',
                input: { userId: 7 },
                creditScoringService,
                v6Config,
                deployment: mockDeployment,
                v6StatusInspector: frozenInspector
            });
            const raw = await signOwnerTx(ownerWallet, { to: prep.to, data: prep.data, nonce: 0 });
            const txHash = provider.registerMinedTx(raw);

            pool.getState().credit_policy_versions.push({ id: 2, settings: { red_credit_base_limit: '150' }, actor_id: 1 });
            pool.getState().app_settings.red_credit_base_limit = '150';

            await expect(
                externalOwnerAdministration.confirm({
                    pool,
                    provider,
                    id: prep.operationId,
                    hash: txHash,
                    creditScoringService,
                    v6Config,
                    deployment: mockDeployment,
                    v6StatusInspector: frozenInspector
                })
            ).rejects.toMatchObject({ status: 409, code: 'POLICY_CHANGED_POST_CONFIRMATION', state: 'conflict' });

            // 1) Fingerprint distinto -> 409
            const changedDeployment = {
                ...mockDeployment,
                configuration: jest.fn(() => ({ ...v6Config, fingerprint: '0x' + 'ff'.repeat(32) }))
            };
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    v6Config: { ...v6Config, fingerprint: '0x' + 'ff'.repeat(32) },
                    deployment: changedDeployment
                })
            ).rejects.toMatchObject({ status: 409 });

            // 2) Reorg (receipt.blockHash distinto) -> 409
            provider.getTransactionReceipt.mockResolvedValueOnce({
                hash: txHash,
                blockNumber: 1000,
                blockHash: '0x' + 'ee'.repeat(32),
                status: 1
            });
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    v6Config,
                    deployment: mockDeployment
                })
            ).rejects.toMatchObject({ status: 409 });

            // 3) Recibo nulo -> 409
            provider.getTransactionReceipt.mockResolvedValueOnce(null);
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    v6Config,
                    deployment: mockDeployment
                })
            ).rejects.toMatchObject({ status: 409 });

            // 4) receipt.status === 0 -> 409
            provider.getTransactionReceipt.mockResolvedValueOnce({
                hash: txHash,
                blockNumber: 1000,
                blockHash: '0x' + 'cc'.repeat(32),
                status: 0
            });
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    v6Config,
                    deployment: mockDeployment
                })
            ).rejects.toMatchObject({ status: 409 });

            // 5) Fallo RPC en getTransactionReceipt -> 503 fail-closed
            provider.getTransactionReceipt.mockRejectedValueOnce(new Error('RPC_DOWN'));
            await expect(
                externalOwnerAdministration.reconcilePolicyInitConflict({
                    pool,
                    provider,
                    operationId: prep.operationId,
                    v6Config,
                    deployment: mockDeployment
                })
            ).rejects.toMatchObject({ status: 503 });

            // 6) Éxito con recibo canónico verificado -> displayStatus, onChainEffect y receiptBlockHash
            const ok = await externalOwnerAdministration.reconcilePolicyInitConflict({
                pool,
                provider,
                operationId: prep.operationId,
                actorId: 1,
                actorUsername: 'miguel_admin',
                v6Config,
                deployment: mockDeployment
            });
            expect(ok).toMatchObject({
                success: true,
                state: 'abandoned',
                errorCode: 'RECONCILED_SUPERSEDED_POST_CONFIRMATION',
                displayStatus: 'reconciled',
                onChainEffect: 'confirmed_not_cancelled',
                receiptBlockHash: '0x' + 'cc'.repeat(32),
                receiptBlockNumber: 1000,
                fingerprint: VALID_FINGERPRINT
            });
        });
    });
});
