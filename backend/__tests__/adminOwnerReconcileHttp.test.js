'use strict';

/**
 * Prueba HTTP real (Express + http.createServer en 127.0.0.1:0) sobre `adminRoutes.js`
 * para `POST /api/admin/web3/owner/confirm` y `POST /api/admin/web3/owner/reconcile-conflict` (CODEX-229 #3).
 */

const http = require('http');
const express = require('express');

const mockConfirm = jest.fn();
const mockReconcileConflict = jest.fn();
const mockRpcDestroy = jest.fn();

jest.mock('../src/config/db', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/services/auditService', () => ({
    logAuditEvent: jest.fn(async () => ({ recorded: true })),
    startAuditCleanupJob: jest.fn()
}));
jest.mock('../src/services/marketplaceDeployment', () => ({
    provider: jest.fn(() => ({ destroy: mockRpcDestroy }))
}));
jest.mock('../src/services/externalOwnerAdministration', () => ({
    prepare: jest.fn(),
    confirm: (...args) => mockConfirm(...args),
    reconcilePolicyInitConflict: (...args) => mockReconcileConflict(...args)
}));
jest.mock('../src/middleware/authMiddleware', () => ({
    authenticateAdmin: (req, res, next) => {
        if (req.headers.authorization === 'Bearer valid-admin-token') {
            req.user = { userId: 1, username: 'admin_http', role: 'admin' };
            return next();
        }
        return res.status(401).json({ success: false, message: 'No autorizado.' });
    }
}));
jest.mock('../src/middleware/rateLimiters', () => {
    const pass = (req, res, next) => next();
    return {
        loginLimiter: pass,
        web3RpcLimiter: pass,
        demoInventoryLimiter: pass,
        forgotPasswordLimiter: pass
    };
});
jest.mock('../src/controllers/admin/adminWeb3Controller', () => new Proxy({}, { get: () => (req, res) => res.json({}) }));
jest.mock('../src/controllers/adminController', () => new Proxy({}, { get: () => (req, res) => res.json({}) }));
jest.mock('../src/controllers/victimController', () => new Proxy({}, { get: () => (req, res) => res.json({}) }));
jest.mock('../src/controllers/emailTemplateController', () => new Proxy({}, { get: () => (req, res) => res.json({}) }));
jest.mock('../src/controllers/admin/adminDemoInventoryController', () => ({
    getDemoInventory: (req, res) => res.json({})
}));
jest.mock('../src/middleware/contractAdministration', () => new Proxy({}, {
    get: (_target, prop) => prop === 'getConfiguration'
        ? (req, res) => res.json({})
        : (req, res, next) => next()
}));

const adminRoutes = require('../src/routes/adminRoutes');

function postJson(port, path, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body || {});
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data),
                ...headers
            }
        }, res => {
            let raw = '';
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch { /* raw non-json */ }
                resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
            });
        });
        req.on('error', reject);
        req.write(data);
        req.end();
    });
}

describe('HTTP real — /api/admin/web3/owner/confirm y /api/admin/web3/owner/reconcile-conflict (CODEX-229 #3)', () => {
    let server;
    let port;

    beforeAll(async () => {
        const app = express();
        app.use(express.json());
        app.use('/api/admin', adminRoutes);
        server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterAll(async () => {
        if (server) {
            await new Promise(resolve => server.close(resolve));
        }
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('1. Sin autenticación admin -> 401 denegado en confirm y reconcile-conflict', async () => {
        const opId = '11111111-1111-4111-8111-111111111111';
        const r1 = await postJson(port, '/api/admin/web3/owner/confirm', {
            operationId: opId,
            txHash: '0x' + 'aa'.repeat(32)
        });
        expect([401, 403]).toContain(r1.status);
        expect(mockConfirm).not.toHaveBeenCalled();

        const r2 = await postJson(port, '/api/admin/web3/owner/reconcile-conflict', {
            operationId: opId
        });
        expect([401, 403]).toContain(r2.status);
        expect(mockReconcileConflict).not.toHaveBeenCalled();
    });

    test('2. POST /api/admin/web3/owner/confirm propaga HTTP 409 con Cache-Control: no-store y los 4 campos allowlist exactos', async () => {
        const opId = '22222222-2222-4222-8222-222222222222';
        const conflictErr = Object.assign(
            new Error('La versión de política RED cambió entre preparación y confirmación.'),
            {
                status: 409,
                code: 'POLICY_CHANGED_POST_CONFIRMATION',
                operationId: opId,
                state: 'conflict',
                reconciliationRequired: true,
                internalSecret: 'NEVER_LEAK'
            }
        );
        mockConfirm.mockRejectedValueOnce(conflictErr);

        const res = await postJson(
            port,
            '/api/admin/web3/owner/confirm',
            { operationId: opId, txHash: '0x' + 'bb'.repeat(32) },
            { Authorization: 'Bearer valid-admin-token' }
        );

        expect(res.status).toBe(409);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toEqual({
            success: false,
            message: 'La versión de política RED cambió entre preparación y confirmación.',
            code: 'POLICY_CHANGED_POST_CONFIRMATION',
            operationId: opId,
            state: 'conflict',
            reconciliationRequired: true
        });
        expect(res.body.internalSecret).toBeUndefined();
        expect(res.body.stack).toBeUndefined();
        expect(mockRpcDestroy).toHaveBeenCalledTimes(1);
    });

    test('3. POST /api/admin/web3/owner/reconcile-conflict: UUID inválido -> 400; UUID válido -> 200 con Cache-Control: no-store y campos canónicos', async () => {
        const badRes = await postJson(
            port,
            '/api/admin/web3/owner/reconcile-conflict',
            { operationId: 'not-a-uuid' },
            { Authorization: 'Bearer valid-admin-token' }
        );
        expect(badRes.status).toBe(400);
        expect(badRes.headers['cache-control']).toBe('no-store');
        expect(mockReconcileConflict).not.toHaveBeenCalled();

        const opId = '33333333-3333-4333-8333-333333333333';
        const blockHash = '0x' + 'cc'.repeat(32);
        mockReconcileConflict.mockResolvedValueOnce({
            success: true,
            operationId: opId,
            previousState: 'conflict',
            state: 'abandoned',
            errorCode: 'RECONCILED_SUPERSEDED_POST_CONFIRMATION',
            displayStatus: 'reconciled',
            onChainEffect: 'confirmed_not_cancelled',
            txHash: '0x' + 'dd'.repeat(32),
            receiptBlockHash: blockHash,
            receiptBlockNumber: 1000,
            fingerprint: '0x' + 'ee'.repeat(32),
            observedOnChainCreditLimitUnits: '100000000',
            observedKycVerified: true
        });

        const okRes = await postJson(
            port,
            '/api/admin/web3/owner/reconcile-conflict',
            { operationId: opId, confirmIdentityReconciled: true },
            { Authorization: 'Bearer valid-admin-token' }
        );

        expect(okRes.status).toBe(200);
        expect(okRes.headers['cache-control']).toBe('no-store');
        expect(okRes.body).toMatchObject({
            success: true,
            operationId: opId,
            state: 'abandoned',
            errorCode: 'RECONCILED_SUPERSEDED_POST_CONFIRMATION',
            displayStatus: 'reconciled',
            onChainEffect: 'confirmed_not_cancelled',
            receiptBlockHash: blockHash
        });
        expect(mockReconcileConflict).toHaveBeenCalledWith(expect.objectContaining({
            operationId: opId,
            actorId: 1,
            actorUsername: 'admin_http',
            confirmIdentityReconciled: true
        }));
        expect(mockRpcDestroy).toHaveBeenCalledTimes(1);
    });
});
