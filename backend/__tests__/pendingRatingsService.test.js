'use strict';

const express = require('express');
const request = require('supertest');
const {
    MAX_PENDING_RATINGS,
    PENDING_RATINGS_SQL,
    RATING_ELIGIBILITY_SQL,
    RATING_STATUS_SQL,
    buildPendingRatingItem,
    listPendingRatingsForUser,
    hasEligibleSettledOperation,
    hasSubmittedRating,
} = require('../src/services/pendingRatingsService');

/**
 * Simulador minimalista de PostgreSQL en memoria para validar de extremo a extremo
 * el comportamiento lógico de las calificaciones pendientes sin depender de BD externa.
 * Respeta las mismas reglas de negocio de PENDING_RATINGS_SQL (incluyendo deduplicación
 * por (publication_id, counterparty_id)).
 */
function createMockDb({ operations = [], settlements = [], termSales = [], publications = [], users = [], ratings = [] }) {
    const query = jest.fn(async (sql, params) => {
        if (sql === RATING_ELIGIBILITY_SQL) {
            const [pubId, raterId, rateeId] = params;
            const found = operations.some((op) => {
                if (!['marketplace', 'sale'].includes(op.kind) || op.state !== 'confirmed') return false;
                const settlement = op.kind === 'marketplace'
                    ? settlements.find((s) => s.operation_id === op.id)
                    : null;
                const termSale = op.kind === 'sale'
                    ? termSales.find(
                        (a) =>
                            String(a.acceptance_id) === String(op.payload?.acceptanceId) &&
                            a.digest === op.payload?.digest &&
                            a.state === 'confirmed'
                    )
                    : null;
                if (!settlement && !termSale) return false;
                const opPubId = op.kind === 'sale' ? Number(termSale.publication_id) : Number(op.payload?.publicationId);
                if (opPubId !== pubId) return false;
                const pub = publications.find((p) => p.id === opPubId);
                if (!pub || (!['request', 'sell'].includes(pub.category) && pub.is_sell_post !== true)) return false;
                const payerId = op.kind === 'sale' ? Number(termSale.buyer_id) : Number(op.payload?.payerId);
                const payeeId = op.kind === 'sale' ? Number(termSale.seller_id) : Number(op.payload?.payeeId);
                if (payerId === payeeId) return false;
                return (payerId === raterId && payeeId === rateeId) || (payerId === rateeId && payeeId === raterId);
            });
            return { rowCount: found ? 1 : 0, rows: found ? [{ '?column?': 1 }] : [] };
        }

        expect(sql).toBe(PENDING_RATINGS_SQL);
        const [currentUserId, currentUsername, limit] = params;

        const eligible = [];
        for (const op of operations) {
            if (!['marketplace', 'sale'].includes(op.kind)) continue;
            if (op.state !== 'confirmed') continue;

            const settlement = op.kind === 'marketplace'
                ? settlements.find((s) => s.operation_id === op.id)
                : null;
            const termSale = op.kind === 'sale'
                ? termSales.find(
                    (a) =>
                        String(a.acceptance_id) === String(op.payload?.acceptanceId) &&
                        a.digest === op.payload?.digest &&
                        a.state === 'confirmed'
                )
                : null;

            if (!settlement && !termSale) continue;

            const pubId = op.kind === 'sale'
                ? Number(termSale.publication_id)
                : Number(op.payload?.publicationId);
            const pub = publications.find((p) => p.id === pubId);
            if (!pub) continue;

            if (!['request', 'sell'].includes(pub.category) && pub.is_sell_post !== true) continue;

            const payerId = op.kind === 'sale'
                ? Number(termSale.buyer_id)
                : Number(op.payload?.payerId);
            const payeeId = op.kind === 'sale'
                ? Number(termSale.seller_id)
                : Number(op.payload?.payeeId);
            const payer = users.find((u) => u.id === payerId);
            const payee = users.find((u) => u.id === payeeId);
            if (!payer || !payee || payer.id === payee.id) continue;

            if (payer.id !== currentUserId && payee.id !== currentUserId) continue;

            const role = payer.id === currentUserId ? 'payer' : 'payee';
            const counterpartyId = payer.id === currentUserId ? payee.id : payer.id;
            const counterparty = payer.id === currentUserId ? payee.username : payer.username;

            const alreadyRated = ratings.some(
                (r) =>
                    r.publication_id === pub.id &&
                    r.rater_username.toLowerCase() === currentUsername.toLowerCase() &&
                    r.ratee_username.toLowerCase() === counterparty.toLowerCase()
            );
            if (alreadyRated) continue;

            const auth = op.payload?.authorization || {};
            const amounts = termSale?.agreement?.quote?.amounts || {};
            const extraDays = termSale?.agreement?.quote?.request?.message?.extraDays;

            eligible.push({
                operation_id: op.id,
                kind: op.kind,
                publication_id: pub.id,
                concept: pub.title,
                role,
                counterparty_id: counterpartyId,
                counterparty_username: counterparty,
                payload_amount: op.payload?.amount ?? null,
                auth_amount_units: auth.amount ?? null,
                auth_fee_bps: auth.feeBps ?? null,
                auth_blue_units: auth.blueAmount ?? null,
                auth_red_units: auth.redAmount ?? null,
                auth_duration_seconds: auth.duration ?? null,
                sale_net_units: amounts.net ?? null,
                sale_payer_fee_units: amounts.payerFee ?? null,
                sale_publisher_fee_units: amounts.publisherFee ?? null,
                sale_total_units: amounts.total ?? null,
                sale_blue_units: amounts.blueAmount ?? null,
                sale_red_units: amounts.redAmount ?? null,
                sale_extra_days: extraDays ?? null,
                settled_at: settlement?.applied_at || termSale?.closed_at || op.updated_at || op.created_at,
            });
        }

        // Ordenar por settled_at DESC, operation_id DESC y deduplicar por (publication_id, counterparty_id)
        eligible.sort((a, b) => {
            const diff = new Date(b.settled_at) - new Date(a.settled_at);
            return diff !== 0 ? diff : b.operation_id.localeCompare(a.operation_id);
        });
        const seen = new Set();
        const deduped = [];
        for (const row of eligible) {
            const key = `${row.publication_id}:${row.counterparty_id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            deduped.push(row);
        }

        return { rows: deduped.slice(0, limit) };
    });

    return { query };
}

describe('pendingRatingsService (CODEX-359)', () => {
    const baseUsers = [
        { id: 10, username: 'Pagador1', web3_wallet_address: '0x1111111111111111111111111111111111111111' },
        { id: 20, username: 'Test7', web3_wallet_address: '0x2222222222222222222222222222222222222222' },
    ];

    const basePub = {
        id: 123,
        title: 'Necesito un traslado',
        category: 'request',
        is_sell_post: false,
    };

    const baseMarketplaceOp = {
        id: '11111111-2222-4333-8444-555555555555',
        kind: 'marketplace',
        state: 'confirmed',
        payload: {
            publicationId: '123',
            payerId: '10',
            payeeId: '20',
            amount: '50.0',
            authorization: {
                amount: '50000000',
                feeBps: '500',
                blueAmount: '42175000',
                redAmount: '10325000',
                duration: String(30 * 86400),
                payer: '0x1111111111111111111111111111111111111111',
                payee: '0x2222222222222222222222222222222222222222',
            },
        },
        created_at: '2026-12-30T10:00:00.000Z',
        updated_at: '2026-12-30T10:01:00.000Z',
    };

    const baseSettlement = {
        operation_id: baseMarketplaceOp.id,
        applied_at: '2026-12-30T10:02:00.000Z',
    };

    test('la consulta SQL es 100% parametrizada, deduplica antes de LIMIT y usa regex acotadas', () => {
        expect(PENDING_RATINGS_SQL).toContain('marketplace_payment_settlements');
        expect(PENDING_RATINGS_SQL).toContain('term_sale_acceptances');
        expect(PENDING_RATINGS_SQL).toContain("p.category IN ('request', 'sell') OR p.is_sell_post = TRUE");
        expect(PENDING_RATINGS_SQL).toContain('payer.id <> payee.id');
        expect(PENDING_RATINGS_SQL).toContain('NOT EXISTS');
        expect(PENDING_RATINGS_SQL).toContain('ROW_NUMBER() OVER');
        expect(PENDING_RATINGS_SQL).toContain('PARTITION BY publication_id, counterparty_id');
        expect(PENDING_RATINGS_SQL).toContain('WHERE rn = 1');
        expect(PENDING_RATINGS_SQL).toContain('^[1-9][0-9]{0,8}$');
        expect(PENDING_RATINGS_SQL).toContain('^[1-9][0-9]{0,17}$');
        expect(PENDING_RATINGS_SQL).toContain('$1');
        expect(PENDING_RATINGS_SQL).toContain('$2');
        expect(PENDING_RATINGS_SQL).toContain('$3');
        expect(PENDING_RATINGS_SQL).not.toMatch(/web3_wallet_address|tx_hash|password|pin_hash/i);
        expect(RATING_ELIGIBILITY_SQL).not.toContain('LIMIT $3');
    });

    test('pagador pendiente (marketplace) incluye desglose BLUE/RED y plazo exacto de 6 decimales', async () => {
        const db = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [basePub],
            users: baseUsers,
            ratings: [],
        });

        const items = await listPendingRatingsForUser(db, { userId: 10, username: 'Pagador1' });

        expect(db.query).toHaveBeenCalledWith(PENDING_RATINGS_SQL, [10, 'Pagador1', MAX_PENDING_RATINGS]);
        expect(items).toEqual([
            {
                operationId: '11111111-2222-4333-8444-555555555555',
                reference: '11111111',
                publicationId: 123,
                role: 'payer',
                counterpartyUsername: 'Test7',
                concept: 'Necesito un traslado',
                amount: '50.0',
                fee: '2.5',
                total: '52.5',
                blueUsed: '42.175',
                redAssumed: '10.325',
                durationDays: 30,
                settledAt: '2026-12-30T10:02:00.000Z',
            },
        ]);
        expect(JSON.stringify(items)).not.toMatch(/0x[0-9a-f]{40}/i);
    });

    test('privacidad CODEX-359: receptor (marketplace) NO recibe blueUsed, redAssumed ni durationDays', async () => {
        const db = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [basePub],
            users: baseUsers,
            ratings: [],
        });

        const items = await listPendingRatingsForUser(db, { userId: 20, username: 'Test7' });

        expect(items).toHaveLength(1);
        expect(items[0].role).toBe('payee');
        expect(items[0].counterpartyUsername).toBe('Pagador1');
        expect(items[0].amount).toBe('50.0');
        expect('fee' in items[0]).toBe(false);
        expect('total' in items[0]).toBe(false);
        expect('blueUsed' in items[0]).toBe(false);
        expect('redAssumed' in items[0]).toBe(false);
        expect('durationDays' in items[0]).toBe(false);
    });

    test('deduplica por (publicationId, counterpartyUsername) ante compras repetidas', async () => {
        const secondOp = {
            ...baseMarketplaceOp,
            id: '22222222-2222-4333-8444-555555555555',
            payload: {
                ...baseMarketplaceOp.payload,
                amount: '75.0',
                authorization: {
                    ...baseMarketplaceOp.payload.authorization,
                    amount: '75000000',
                },
            },
        };
        const secondSettlement = {
            operation_id: secondOp.id,
            applied_at: '2026-12-30T12:00:00.000Z',
        };
        const db = createMockDb({
            operations: [baseMarketplaceOp, secondOp],
            settlements: [baseSettlement, secondSettlement],
            publications: [basePub],
            users: baseUsers,
            ratings: [],
        });

        const items = await listPendingRatingsForUser(db, { userId: 10, username: 'Pagador1' });
        expect(items).toHaveLength(1);
        expect(items[0].operationId).toBe(secondOp.id);
        expect(items[0].amount).toBe('75.0');
    });

    test('cuando uno ya calificó, desaparece SOLO para quien calificó y sigue pendiente para el otro', async () => {
        const db = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [basePub],
            users: baseUsers,
            ratings: [
                {
                    publication_id: 123,
                    rater_username: 'Pagador1',
                    ratee_username: 'Test7',
                    rating: 5,
                },
            ],
        });

        const payerItems = await listPendingRatingsForUser(db, { userId: 10, username: 'Pagador1' });
        const payeeItems = await listPendingRatingsForUser(db, { userId: 20, username: 'Test7' });

        expect(payerItems).toEqual([]);
        expect(payeeItems).toHaveLength(1);
        expect(payeeItems[0].role).toBe('payee');
        expect(payeeItems[0].counterpartyUsername).toBe('Pagador1');
    });

    test('cuando ambos ya calificaron, devuelve items=[]', async () => {
        const db = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [basePub],
            users: baseUsers,
            ratings: [
                { publication_id: 123, rater_username: 'Pagador1', ratee_username: 'Test7', rating: 5 },
                { publication_id: 123, rater_username: 'Test7', ratee_username: 'Pagador1', rating: 4 },
            ],
        });

        expect(await listPendingRatingsForUser(db, { userId: 10, username: 'Pagador1' })).toEqual([]);
        expect(await listPendingRatingsForUser(db, { userId: 20, username: 'Test7' })).toEqual([]);
    });

    test('excluye publicaciones no calificables como donation y pagos sin settlement', async () => {
        const dbDonation = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [{ id: 123, title: 'Ayuda solidaria', category: 'donation', is_sell_post: false }],
            users: baseUsers,
            ratings: [],
        });
        expect(await listPendingRatingsForUser(dbDonation, { userId: 10, username: 'Pagador1' })).toEqual([]);

        const dbUnsettled = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [],
            publications: [basePub],
            users: baseUsers,
            ratings: [],
        });
        expect(await listPendingRatingsForUser(dbUnsettled, { userId: 10, username: 'Pagador1' })).toEqual([]);
    });

    test('no inventa ceros cuando faltan campos numéricos opcionales', () => {
        const item = buildPendingRatingItem({
            operation_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            kind: 'marketplace',
            publication_id: 55,
            role: 'payer',
            counterparty_username: 'Test7',
            concept: 'Servicio puntual',
            payload_amount: null,
            auth_amount_units: null,
            auth_fee_bps: null,
            auth_blue_units: null,
            auth_red_units: null,
            auth_duration_seconds: null,
            settled_at: '2026-12-30T11:00:00.000Z',
        });

        expect(item).toEqual({
            operationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            reference: 'aaaaaaaa',
            publicationId: 55,
            role: 'payer',
            counterpartyUsername: 'Test7',
            concept: 'Servicio puntual',
            settledAt: '2026-12-30T11:00:00.000Z',
        });
        expect('amount' in item).toBe(false);
        expect('fee' in item).toBe(false);
        expect('total' in item).toBe(false);
        expect('blueUsed' in item).toBe(false);
        expect('redAssumed' in item).toBe(false);
        expect('durationDays' in item).toBe(false);
    });

    test('venta a plazo (kind="sale"): payer ve 30+extraDays y payee NO ve blueUsed/redAssumed/durationDays', async () => {
        const saleOp = {
            id: '99999999-2222-4333-8444-555555555555',
            kind: 'sale',
            state: 'confirmed',
            payload: { acceptanceId: '77', digest: '0x' + 'a'.repeat(64) },
            created_at: '2026-12-30T09:00:00.000Z',
            updated_at: '2026-12-30T09:05:00.000Z',
        };
        const termSale = {
            acceptance_id: 77,
            publication_id: 200,
            buyer_id: 10,
            seller_id: 20,
            digest: '0x' + 'a'.repeat(64),
            state: 'confirmed',
            closed_at: '2026-12-30T09:06:00.000Z',
            agreement: {
                quote: {
                    amounts: {
                        net: '47500000',
                        payerFee: '1500000',
                        publisherFee: '1000000',
                        total: '50000000',
                        blueAmount: '20000000',
                        redAmount: '30000000',
                    },
                    request: { message: { extraDays: '15' } },
                },
            },
        };
        const db = createMockDb({
            operations: [saleOp],
            termSales: [termSale],
            publications: [{ id: 200, title: 'Venta laptop', category: 'sell', is_sell_post: true }],
            users: baseUsers,
            ratings: [],
        });

        const payerItems = await listPendingRatingsForUser(db, { userId: 10, username: 'Pagador1' });
        expect(payerItems).toEqual([
            {
                operationId: saleOp.id,
                reference: '99999999',
                publicationId: 200,
                role: 'payer',
                counterpartyUsername: 'Test7',
                concept: 'Venta laptop',
                amount: '48.5',
                fee: '1.5',
                total: '50.0',
                blueUsed: '20.0',
                redAssumed: '30.0',
                durationDays: 45, // 30 días base + 15 extraDays
                settledAt: '2026-12-30T09:06:00.000Z',
            },
        ]);

        const payeeItems = await listPendingRatingsForUser(db, { userId: 20, username: 'Test7' });
        expect(payeeItems).toHaveLength(1);
        expect(payeeItems[0].role).toBe('payee');
        expect(payeeItems[0].amount).toBe('47.5');
        expect(payeeItems[0].fee).toBe('1.0');
        expect('total' in payeeItems[0]).toBe(false);
        expect('blueUsed' in payeeItems[0]).toBe(false);
        expect('redAssumed' in payeeItems[0]).toBe(false);
        expect('durationDays' in payeeItems[0]).toBe(false);
    });

    test('hasEligibleSettledOperation reutiliza el criterio canónico sin límite de página', async () => {
        const db = createMockDb({
            operations: [baseMarketplaceOp],
            settlements: [baseSettlement],
            publications: [basePub],
            users: baseUsers,
        });

        expect(await hasEligibleSettledOperation(db, { publicationId: 123, raterUserId: 10, rateeUserId: 20 })).toBe(true);
        expect(await hasEligibleSettledOperation(db, { publicationId: 123, raterUserId: 20, rateeUserId: 10 })).toBe(true);
        expect(await hasEligibleSettledOperation(db, { publicationId: 123, raterUserId: 10, rateeUserId: 99 })).toBe(false);
        expect(await hasEligibleSettledOperation(db, { publicationId: 999, raterUserId: 10, rateeUserId: 20 })).toBe(false);
    });

    test('fail-closed: rechaza identidad incompleta con error 401', async () => {
        const db = { query: jest.fn() };
        await expect(listPendingRatingsForUser(db, { userId: 0, username: '' })).rejects.toMatchObject({
            status: 401,
        });
        expect(db.query).not.toHaveBeenCalled();
    });

    test('fail-closed: ante error de BD en la ruta HTTP responde 500 genérico sin filtrar SQL', async () => {
        jest.resetModules();
        const sqlLeak = 'ERROR: relation "marketplace_payment_settlements" does not exist at character 42';
        jest.doMock('../src/middleware/authMiddleware', () => ({
            authenticateToken: (req, _res, next) => {
                req.user = { userId: 10, username: 'Pagador1' };
                next();
            },
        }));
        jest.doMock('../src/config/db', () => ({
            query: jest.fn().mockRejectedValue(new Error(sqlLeak)),
        }));

        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const walletRoutes = require('../src/routes/walletOperationRoutes');
            const app = express();
            app.use('/api/me/operations', walletRoutes);

            const res = await request(app).get('/api/me/operations/pending-ratings');

            expect(res.status).toBe(500);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.body).toEqual({
                success: false,
                message: 'No se pudieron cargar las calificaciones pendientes.',
            });
            expect(JSON.stringify(res.body)).not.toContain('marketplace_payment_settlements');
            expect(JSON.stringify(res.body)).not.toContain('relation');
        } finally {
            errorSpy.mockRestore();
            jest.dontMock('../src/middleware/authMiddleware');
            jest.dontMock('../src/config/db');
        }
    });

    describe('hasSubmittedRating & GET /rating-status (CODEX-361)', () => {
        test('la consulta SQL de estado es 100% parametrizada y no usa límite de página', () => {
            expect(RATING_STATUS_SQL).toContain('FROM ratings');
            expect(RATING_STATUS_SQL).toContain('publication_id = $1');
            expect(RATING_STATUS_SQL).toContain('LOWER(rater_username) = LOWER($2)');
            expect(RATING_STATUS_SQL).toContain('LOWER(ratee_username) = LOWER($3)');
            expect(RATING_STATUS_SQL).not.toContain('$4');
            expect(RATING_STATUS_SQL).not.toContain('OFFSET');
        });

        test('devuelve true cuando ya existe calificación y false cuando no', async () => {
            const dbRated = { query: jest.fn().mockResolvedValue({ rowCount: 1, rows: [{ '?column?': 1 }] }) };
            expect(await hasSubmittedRating(dbRated, { userId: 10, username: 'Pagador1' }, {
                publicationId: '123',
                counterpartyUsername: '  Test7  ',
            })).toBe(true);
            expect(dbRated.query).toHaveBeenCalledWith(RATING_STATUS_SQL, [123, 'Pagador1', 'Test7']);

            const dbNotRated = { query: jest.fn().mockResolvedValue({ rowCount: 0, rows: [] }) };
            expect(await hasSubmittedRating(dbNotRated, { userId: 10, username: 'Pagador1' }, {
                publicationId: 123,
                counterpartyUsername: 'Test7',
            })).toBe(false);
        });

        test('fail-closed: rechaza publicationId inválido (400), counterparty vacío (400) e identidad ausente (401)', async () => {
            const db = { query: jest.fn() };
            await expect(hasSubmittedRating(db, { userId: 10, username: 'Pagador1' }, {
                publicationId: 'abc',
                counterpartyUsername: 'Test7',
            })).rejects.toMatchObject({ status: 400 });

            await expect(hasSubmittedRating(db, { userId: 10, username: 'Pagador1' }, {
                publicationId: '123',
                counterpartyUsername: '   ',
            })).rejects.toMatchObject({ status: 400 });

            await expect(hasSubmittedRating(db, {}, {
                publicationId: '123',
                counterpartyUsername: 'Test7',
            })).rejects.toMatchObject({ status: 401 });

            expect(db.query).not.toHaveBeenCalled();
        });

        test('ruta HTTP GET /api/me/operations/rating-status responde 200 y falla cerrado (500 genérico) ante error de BD', async () => {
            jest.resetModules();
            jest.doMock('../src/middleware/authMiddleware', () => ({
                authenticateToken: (req, _res, next) => {
                    req.user = { userId: 10, username: 'Pagador1' };
                    next();
                },
            }));
            const queryMock = jest.fn()
                .mockResolvedValueOnce({ rowCount: 1, rows: [{ '?column?': 1 }] })
                .mockRejectedValueOnce(new Error('ERROR: relation "ratings" does not exist'));
            jest.doMock('../src/config/db', () => ({ query: queryMock }));

            const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const walletRoutes = require('../src/routes/walletOperationRoutes');
                const app = express();
                app.use('/api/me/operations', walletRoutes);

                const okRes = await request(app).get('/api/me/operations/rating-status?publicationId=123&counterparty=Test7');
                expect(okRes.status).toBe(200);
                expect(okRes.headers['cache-control']).toBe('no-store');
                expect(okRes.body).toEqual({ success: true, rated: true });

                const badReq = await request(app).get('/api/me/operations/rating-status?publicationId=0&counterparty=Test7');
                expect(badReq.status).toBe(400);

                const errRes = await request(app).get('/api/me/operations/rating-status?publicationId=123&counterparty=Test7');
                expect(errRes.status).toBe(500);
                expect(errRes.headers['cache-control']).toBe('no-store');
                expect(errRes.body).toEqual({
                    success: false,
                    message: 'No se pudo comprobar el estado de la calificación.',
                });
                expect(JSON.stringify(errRes.body)).not.toContain('relation');
            } finally {
                errorSpy.mockRestore();
                jest.dontMock('../src/middleware/authMiddleware');
                jest.dontMock('../src/config/db');
            }
        });
    });
});
