'use strict';

const { Interface } = require('ethers');

describe('Ciclo de Vida Atómico de Reservas RED (web3_escrow_holds)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
    });

    test('Migración 134 amplía amount_locked a NUMERIC(30, 6) y bloquea downgrade destructivo', async () => {
        const queries = [];
        const mockClient = {
            query: jest.fn(async (sql) => {
                queries.push(sql);
                return { rows: [], rowCount: 0 };
            })
        };
        const migration134 = require('../migrations/134_web3_escrow_holds_precision');
        await migration134.up(mockClient);
        expect(queries.some(sql => /ALTER TABLE web3_escrow_holds/i.test(sql) && /NUMERIC\(30,\s*6\)/i.test(sql))).toBe(true);
        await expect(migration134.down(mockClient)).rejects.toThrow(/precisión/i);
    });

    test('getActiveTaskReserveUnits excluye eliminadas/vencidas en SQL y falla cerrado ante precisión > 6 o valor corrupto', async () => {
        const { getActiveTaskReserveUnits, applyTaskReserveToCredit } = require('../src/services/publicationService');
        const wallet = '0x' + 'a'.repeat(40);

        const validClient = {
            query: jest.fn(async () => ({ rows: [{ total_locked: '15.750000' }] }))
        };
        const units = await getActiveTaskReserveUnits(validClient, { walletAddress: wallet });
        expect(units).toBe(15750000n);
        const sqlText = validClient.query.mock.calls[0][0];
        expect(sqlText).toContain('LEFT JOIN publications p ON p.id = h.publication_id');
        expect(sqlText).toContain('p.deleted_at IS NULL');
        expect(sqlText).toContain("('pending_approval', 'approved', 'completed')");

        const net = applyTaskReserveToCredit({
            availableCapacity: '100.0',
            paymentCapacity: '100.0'
        }, units);
        expect(net).toMatchObject({
            onChainAvailableCapacity: '100.0',
            availableCapacity: '84.25',
            onChainPaymentCapacity: '100.0',
            paymentCapacity: '84.25',
            tasksReserved: '15.75'
        });

        const corruptClient = {
            query: jest.fn(async () => ({ rows: [{ total_locked: 'abc-corrupt' }] }))
        };
        await expect(getActiveTaskReserveUnits(corruptClient, { walletAddress: wallet })).rejects.toThrow(/inválido/i);

        const overPrecClient = {
            query: jest.fn(async () => ({ rows: [{ total_locked: '1.1234567' }] }))
        };
        await expect(getActiveTaskReserveUnits(overPrecClient, { walletAddress: wallet })).rejects.toThrow(/6 decimales/i);
    });

    test('escrowCleanupService protege aceptaciones en curso (NOT EXISTS) y cubre repetibles con available_slots <= 0', async () => {
        const mockClient = {
            query: jest.fn(async (sql) => {
                if (typeof sql === 'string' && sql.includes('UPDATE web3_escrow_holds AS e')) {
                    return { rows: [{ id: 11, publication_id: 22, author_id: 8, amount_locked: '10.500000' }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            }),
            release: jest.fn()
        };
        const mockPool = { connect: jest.fn(async () => mockClient) };
        jest.doMock('../src/services/auditService', () => ({ logAuditEvent: jest.fn().mockResolvedValue(true) }));

        const { releaseOrphanedEscrows } = require('../src/services/escrowCleanupService');
        const res = await releaseOrphanedEscrows(mockPool);
        expect(res).toEqual({ released: 1, errors: 0 });

        const updateSql = mockClient.query.mock.calls.find(c => typeof c[0] === 'string' && c[0].includes('UPDATE web3_escrow_holds AS e'))[0];
        expect(updateSql).toContain('NOT EXISTS');
        expect(updateSql).toContain("('pending_approval', 'approved', 'completed')");
        expect(updateSql).toContain('p.available_slots <= 0');
        expect(updateSql).not.toContain('COALESCE(p.allow_repeat_participation, FALSE) = FALSE');
    });

    test('MarketplacePayments.settle descuenta parcialmente en multi-cupo y libera solo cuando no queda exposición', async () => {
        const payer = '0x' + '1'.repeat(40);
        const payee = '0x' + '2'.repeat(40);
        const core = '0x' + '3'.repeat(40);
        const coreIface = new Interface([
            'event PaymentProcessed(address indexed payer, address indexed payee, uint256 netAmount, uint256 fee, uint256 lotId, uint256 dueAt)'
        ]);
        const encodedLog = coreIface.encodeEventLog('PaymentProcessed', [payer, payee, 1000000n, 50000n, 1n, 1900000000n]);
        const receipt = {
            status: 1,
            hash: '0xtx1',
            blockHash: '0xblk1',
            logs: [{ address: core, topics: encodedLog.topics, data: encodedLog.data }]
        };

        jest.doMock('../src/services/chainConfirmation', () => ({
            confirmedReceipt: jest.fn(async () => receipt)
        }));
        jest.doMock('../src/services/chainOperationStore', () => ({
            ChainOperationStore: jest.fn().mockImplementation(() => ({
                get: jest.fn(async () => ({
                    id: 'op-1',
                    kind: 'marketplace',
                    state: 'confirmed',
                    chain_id: '11155420',
                    request_key: 'rk-1',
                    steps: [{ hash: '0xtx1', blockHash: '0xblk1' }],
                    payload: {
                        fingerprint: 'fp-demo',
                        epoch: 'V5_DEMO',
                        core,
                        publicationId: 77,
                        acceptanceId: 501,
                        category: 'request',
                        payerId: 8,
                        payeeId: 9,
                        payer: 'Test8',
                        payee: 'Worker9',
                        payerWallet: payer,
                        payeeWallet: payee,
                        amount: '1.000000',
                        authorization: { amount: '1000000', feeBps: '500', paymentKey: 'pk-1' },
                        paymentKey: 'pk-1'
                    }
                }))
            })),
            locked: jest.fn(async (_pool, _key, fn) => fn(mockClient)),
            publicResult: jest.fn(x => x),
            error: jest.fn((msg, status = 409) => Object.assign(new Error(msg), { status }))
        }));

        let queries = [];
        let remainingSlots = 9;
        let unpaidCount = 0;
        const mockClient = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('SELECT 1 FROM marketplace_payment_settlements')) return { rowCount: 0, rows: [] };
                if (sql.includes('SELECT * FROM publications WHERE id=$1 FOR UPDATE')) {
                    return { rowCount: 1, rows: [{ id: 77, title: 'Multi cupo', available_slots: remainingSlots, deleted_at: null, status: 'open', expires_at: null }] };
                }
                if (sql.includes("UPDATE publication_acceptances SET status='confirmed_paid'")) return { rowCount: 1, rows: [{ id: 501 }] };
                if (sql.includes('SELECT COUNT(*)::int AS active_unpaid')) return { rowCount: 1, rows: [{ active_unpaid: unpaidCount }] };
                if (sql.includes("INSERT INTO transactions(user_id,type,description,blue_change,red_change,related_publication_id,platform_fee_blue,tx_hash)")) return { rowCount: 1, rows: [{ id: 900 }] };
                return { rowCount: 1, rows: [] };
            })
        };

        const { MarketplacePayments } = require('../src/services/marketplacePayments');
        const svc = new MarketplacePayments(mockClient, {}, { fingerprint: 'fp-demo', epoch: 'V5_DEMO', chainId: '11155420', contracts: { CoreProtocol: core } });

        // Escenario 1: aún quedan 9 cupos abiertos -> descuento proporcional de 1.050000, NO liberación ciega
        await svc.settle('op-1');
        const partialUpdate = queries.find(q => q.sql.includes('amount_locked = CASE'));
        expect(partialUpdate).toBeDefined();
        expect(partialUpdate.params).toEqual([77, '1.05']);

        // Escenario 2: último cupo pagado (available_slots=0, active_unpaid=0) -> libera todo el hold
        queries = [];
        remainingSlots = 0;
        unpaidCount = 0;
        await svc.settle('op-1');
        const fullRelease = queries.find(q => q.sql.includes("UPDATE web3_escrow_holds SET status='released',released_at=NOW() WHERE publication_id=$1 AND status='locked'"));
        expect(fullRelease).toBeDefined();
        expect(fullRelease.params).toEqual([77]);
    });

    test('DELETE /publications/:id libera web3_escrow_holds en la misma transacción y audita metadata', async () => {
        const queries = [];
        const mockClient = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('FROM publications p') && sql.includes('FOR UPDATE')) {
                    return { rowCount: 1, rows: [{ id: 2, author_username: 'Test8', deleted_at: null, category: 'request' }] };
                }
                if (sql.includes('FROM publication_acceptances')) return { rowCount: 0, rows: [] };
                if (sql.includes('UPDATE web3_escrow_holds')) return { rowCount: 1, rows: [{ id: 88, amount_locked: '21.000000' }] };
                return { rowCount: 1, rows: [] };
            }),
            release: jest.fn()
        };
        const mockPool = { connect: jest.fn(async () => mockClient) };
        jest.doMock('../src/services/marketplacePayments', () => ({ assertPublicationMutable: jest.fn().mockResolvedValue(true) }));
        jest.doMock('../src/services/notificationService', () => ({ sendNotificationToUser: jest.fn() }));
        jest.doMock('../src/services/publicationService', () => ({
            resolveRepeatCooldownHours: jest.fn(),
            updateUserBoosterLevel: jest.fn(),
            processRequestPayment: jest.fn(),
            processDirectPaymentCompletion: jest.fn(),
            processRequestCompletion: jest.fn()
        }));

        const routes = {};
        const router = {
            get: jest.fn(),
            post: jest.fn(),
            put: jest.fn(),
            delete: jest.fn((path, _mw, handler) => { routes[path] = handler; })
        };
        const auditMock = jest.fn().mockResolvedValue(true);
        const registerController = require('../src/controllers/publicationController');
        registerController(router, mockPool, () => (_req, _res, next) => next(), jest.fn(), auditMock);

        const req = { params: { id: '2' }, body: { deleterUsername: 'Test8' } };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
        await routes['/publications/:id'](req, res);

        expect(res.status).toHaveBeenCalledWith(200);
        const holdRelease = queries.find(q => q.sql.includes('UPDATE web3_escrow_holds'));
        expect(holdRelease).toBeDefined();
        expect(holdRelease.params).toEqual(['2']);
        expect(auditMock).toHaveBeenCalledWith(mockClient, req, expect.objectContaining({
            eventType: 'publication.deleted',
            metadata: expect.objectContaining({
                soft_delete: true,
                escrow_released_count: 1,
                escrow_released_ids: [88]
            })
        }));
    });
});
