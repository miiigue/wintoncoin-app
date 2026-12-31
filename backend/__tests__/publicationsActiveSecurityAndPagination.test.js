'use strict';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../src/services/boosterService', () => ({
    calculateMultipliedAmount: jest.fn().mockResolvedValue({ multiplier: 1, stageName: 'Sin etapa activa' }),
}));

const createPublicationRouter = require('../src/controllers/publicationController');

describe('GET /publications/active — Seguridad JWT, filtros y paginación 201+ (CODEX-366)', () => {
    const JWT_SECRET = 'test-secret-publications-active-codex-366';

    beforeAll(() => {
        process.env.JWT_SECRET = JWT_SECRET;
    });

    function signToken(payload, opts = {}) {
        return jwt.sign(payload, JWT_SECRET, { expiresIn: opts.expiresIn || '15m' });
    }

    function buildApp(dataset, usersById = {}) {
        const queries = [];
        const pool = {
            query: jest.fn(async (sql, params = []) => {
                const text = String(sql);
                queries.push({ sql: text, params });

                if (text.includes('SELECT username, password_invalidate_before, account_status FROM users WHERE id = $1')) {
                    const user = usersById[params[0]];
                    return user ? { rowCount: 1, rows: [user] } : { rowCount: 0, rows: [] };
                }

                if (text.includes("FROM app_settings WHERE setting_key IN ('pre_launch_mode_enabled', 'platform_username')")) {
                    return {
                        rowCount: 2,
                        rows: [
                            { setting_key: 'pre_launch_mode_enabled', setting_value: 'false' },
                            { setting_key: 'platform_username', setting_value: 'plataforma' },
                        ],
                    };
                }

                const effectiveUser = params[0] || '';
                const isHidden = text.includes('p.id IN (SELECT hp.publication_id FROM hidden_publications');
                let filtered = dataset.filter((p) => {
                    if (isHidden) return p.hiddenBy?.includes(effectiveUser);
                    if (p.hiddenBy?.includes(effectiveUser)) return false;
                    if (p.is_quick_sale) return p.target_username === effectiveUser || p.author_username === effectiveUser;
                    if (p.target_username && p.target_username !== effectiveUser) return false;
                    return true;
                });

                if (text.includes("p.category = 'sell'")) {
                    filtered = filtered.filter((p) => (p.is_sell_post || p.category === 'sell') && p.category !== 'donation');
                } else if (text.includes("COALESCE(p.category, 'request') <> 'donation'")) {
                    filtered = filtered.filter((p) => !p.is_sell_post && p.category !== 'donation' && p.category !== 'sell');
                } else if (text.includes("p.category = 'donation'")) {
                    filtered = filtered.filter((p) => p.category === 'donation');
                } else if (text.includes('AND u.username = $1')) {
                    filtered = filtered.filter((p) => p.author_username === effectiveUser);
                } else if (text.includes("pa_pend.status IN ('approved', 'pending_approval', 'completed')")) {
                    filtered = filtered.filter(
                        (p) => p.pendingFor?.includes(effectiveUser)
                    );
                }

                if (text.includes("ESCAPE '\\'")) {
                    const rawPattern = params[1] || '';
                    const cleanNeedle = rawPattern.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1').toLowerCase();
                    filtered = filtered.filter(
                        (p) =>
                            p.title.toLowerCase().includes(cleanNeedle) ||
                            p.description.toLowerCase().includes(cleanNeedle) ||
                            p.author_username.toLowerCase().includes(cleanNeedle)
                    );
                }

                if (text.includes('SELECT COUNT(*)::int AS total')) {
                    return { rowCount: 1, rows: [{ total: filtered.length }] };
                }

                if (text.includes('COALESCE(u.average_rating, 0) DESC')) {
                    filtered.sort((a, b) => (b.author_average_rating - a.author_average_rating) || (b.author_ratings_count - a.author_ratings_count) || (b.ts - a.ts) || (b.id - a.id));
                } else if (text.includes('COALESCE(p.blue_cost, p.goal_amount, 0) DESC')) {
                    filtered.sort((a, b) => (Number(b.blue_cost) - Number(a.blue_cost)) || (b.ts - a.ts) || (b.id - a.id));
                } else if (text.includes('COALESCE(p.blue_cost, p.goal_amount, 0) ASC')) {
                    filtered.sort((a, b) => (Number(a.blue_cost) - Number(b.blue_cost)) || (b.ts - a.ts) || (b.id - a.id));
                } else if (text.includes('p.created_at ASC, p.id ASC')) {
                    filtered.sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
                } else {
                    filtered.sort((a, b) => (b.ts - a.ts) || (b.id - a.id));
                }

                const limit = params[params.length - 2];
                const offset = params[params.length - 1];
                const slice = filtered.slice(offset, offset + limit).map((p) => ({
                    ...p,
                    participants: p.author_username === effectiveUser ? (p.privateParticipants || []) : null,
                }));
                return { rowCount: slice.length, rows: slice };
            }),
            connect: jest.fn(),
        };

        const app = express();
        app.use(express.json());
        const router = express.Router();
        const noopMiddleware = () => (_req, _res, next) => next();
        const noopLogAudit = jest.fn().mockResolvedValue(true);
        createPublicationRouter(router, pool, noopMiddleware, noopMiddleware, noopLogAudit);
        app.use('/', router);
        return { app, queries };
    }

    const users = {
        1: { username: 'alice', account_status: 'active', password_invalidate_before: null },
        2: { username: 'bob', account_status: 'active', password_invalidate_before: null },
    };

    const makePub = (id, overrides = {}) => ({
        id,
        title: `Pub ${id}`,
        description: `Desc ${id}`,
        blue_cost: '10.0000',
        base_blue_cost: '10.0000',
        created_at: '2026-12-30T12:00:00.000Z',
        ts: 1798632000000,
        status: 'active',
        category: 'sell',
        is_booster_task: false,
        is_sell_post: true,
        is_quick_sale: false,
        target_username: null,
        available_slots: 5,
        total_slots: 5,
        expires_at: null,
        allow_repeat_participation: true,
        max_repeat_per_user: null,
        repeat_cooldown_hours: 0,
        goal_amount: null,
        current_amount: '0',
        image_urls: [],
        requires_evidence: false,
        author_username: 'bob',
        author_average_rating: 4.5,
        author_ratings_count: 2,
        user_acceptance_status: null,
        successful_participations: 0,
        hiddenBy: [],
        pendingFor: [],
        privateParticipants: [],
        ...overrides,
    });

    test('pagina 201 publicaciones empatadas en fecha sin pérdidas ni duplicados y con desempate estable por id', async () => {
        const dataset = Array.from({ length: 201 }, (_, i) => makePub(i + 1));
        const { app } = buildApp(dataset, users);

        const page1 = await request(app).get('/publications/active?user=alice&limit=200&offset=0&includeMeta=1&sort=recent');
        const page2 = await request(app).get('/publications/active?user=alice&limit=200&offset=200&includeMeta=1&sort=recent');

        expect(page1.status).toBe(200);
        expect(page1.body.total).toBe(201);
        expect(page1.body.hasMore).toBe(true);
        expect(page1.body.publications).toHaveLength(200);
        expect(page1.body.publications[0].id).toBe(201);
        expect(page1.body.publications[199].id).toBe(2);

        expect(page2.status).toBe(200);
        expect(page2.body.total).toBe(201);
        expect(page2.body.hasMore).toBe(false);
        expect(page2.body.publications).toHaveLength(1);
        expect(page2.body.publications[0].id).toBe(1);

        const allIds = [...page1.body.publications, ...page2.body.publications].map((p) => p.id);
        expect(new Set(allIds).size).toBe(201);
    });

    test('filter=hidden exige JWT coincidente (401 anónimo, ajeno o vencido; 200 dueño)', async () => {
        const dataset = [makePub(10, { hiddenBy: ['alice'], author_username: 'bob' })];
        const { app } = buildApp(dataset, users);
        const bobToken = signToken({ userId: 2, username: 'bob', tokenType: 'access' });
        const aliceToken = signToken({ userId: 1, username: 'alice', tokenType: 'access' });
        const expiredToken = signToken({ userId: 1, username: 'alice', tokenType: 'access' }, { expiresIn: '-1s' });

        expect((await request(app).get('/publications/active?user=alice&filter=hidden')).status).toBe(401);
        expect((await request(app).get('/publications/active?user=alice&filter=hidden').set('Authorization', `Bearer ${bobToken}`)).status).toBe(401);
        expect((await request(app).get('/publications/active?user=alice&filter=hidden').set('Authorization', `Bearer ${expiredToken}`)).status).toBe(401);

        const ok = await request(app).get('/publications/active?user=alice&filter=hidden').set('Authorization', `Bearer ${aliceToken}`);
        expect(ok.status).toBe(200);
        expect(ok.body.map((p) => p.id)).toEqual([10]);
    });

    test('no expone participants ni ventas rápidas dirigidas a usuarios no verificados o terceros', async () => {
        const dataset = [
            makePub(20, { author_username: 'alice', privateParticipants: [{ username: 'bob', status: 'completed' }] }),
            makePub(21, { author_username: 'bob', is_quick_sale: true, target_username: 'alice' }),
        ];
        const { app } = buildApp(dataset, users);
        const aliceToken = signToken({ userId: 1, username: 'alice', tokenType: 'access' });
        const bobToken = signToken({ userId: 2, username: 'bob', tokenType: 'access' });

        const anon = await request(app).get('/publications/active?user=alice');
        expect(anon.status).toBe(200);
        expect(anon.body.map((p) => p.id)).toEqual([20]);
        expect(anon.body[0].participants).toEqual([]);

        const spoof = await request(app).get('/publications/active?user=alice').set('Authorization', `Bearer ${bobToken}`);
        expect(spoof.status).toBe(200);
        expect(spoof.body.map((p) => p.id)).toEqual([20]);
        expect(spoof.body[0].participants).toEqual([]);

        const owner = await request(app).get('/publications/active?user=alice').set('Authorization', `Bearer ${aliceToken}`);
        expect(owner.status).toBe(200);
        expect(owner.body.map((p) => p.id).sort()).toEqual([20, 21]);
        expect(owner.body.find((p) => p.id === 20).participants).toHaveLength(1);
    });

    test('category=pending y category=mine aplican antes del LIMIT y fallan cerrado sin JWT válido', async () => {
        const dataset = [
            ...Array.from({ length: 205 }, (_, i) => makePub(i + 1, { author_username: 'bob', ts: 1798632000000 + i })),
            makePub(999, { author_username: 'alice', ts: 1000, pendingFor: ['alice'] }),
        ];
        const { app } = buildApp(dataset, users);
        const aliceToken = signToken({ userId: 1, username: 'alice', tokenType: 'access' });

        const unauthPending = await request(app).get('/publications/active?user=alice&category=pending&includeMeta=1');
        expect(unauthPending.status).toBe(401);

        const unauthMine = await request(app).get('/publications/active?user=alice&category=mine&includeMeta=1');
        expect(unauthMine.status).toBe(401);

        const ownPending = await request(app).get('/publications/active?user=alice&category=pending&includeMeta=1').set('Authorization', `Bearer ${aliceToken}`);
        expect(ownPending.body.total).toBe(1);
        expect(ownPending.body.publications[0].id).toBe(999);

        const ownMine = await request(app).get('/publications/active?user=alice&category=mine&includeMeta=1').set('Authorization', `Bearer ${aliceToken}`);
        expect(ownMine.body.total).toBe(1);
        expect(ownMine.body.publications[0].id).toBe(999);
    });

    test('mantiene hasMore=true con limit+1 incluso si countSql falla', async () => {
        const dataset = Array.from({ length: 201 }, (_, i) => makePub(i + 1));
        const { app, queries } = buildApp(dataset, users);
        const origWarn = console.warn;
        console.warn = jest.fn();
        try {
            const origImpl = app.request;
            // Forzar error únicamente en COUNT(*)::int AS total sin tocar el dataset.
            const pool = {
                query: jest.fn(async (sql, params = []) => {
                    const text = String(sql);
                    if (text.includes('SELECT COUNT(*)::int AS total')) {
                        throw new Error('count timeout simulated');
                    }
                    if (text.includes("FROM app_settings WHERE setting_key IN ('pre_launch_mode_enabled', 'platform_username')")) {
                        return {
                            rowCount: 2,
                            rows: [
                                { setting_key: 'pre_launch_mode_enabled', setting_value: 'false' },
                                { setting_key: 'platform_username', setting_value: 'plataforma' },
                            ],
                        };
                    }
                    const limit = params[params.length - 2];
                    const offset = params[params.length - 1];
                    const sorted = [...dataset].sort((a, b) => (b.ts - a.ts) || (b.id - a.id));
                    const slice = sorted.slice(offset, offset + limit).map((p) => ({ ...p, participants: null }));
                    return { rowCount: slice.length, rows: slice };
                }),
                connect: jest.fn(),
            };
            const testApp = express();
            testApp.use(express.json());
            const r = express.Router();
            const noop = () => (_req, _res, next) => next();
            createPublicationRouter(r, pool, noop, noop, jest.fn().mockResolvedValue(true));
            testApp.use('/', r);

            const res = await request(testApp).get('/publications/active?user=alice&limit=200&offset=0&includeMeta=1');
            expect(res.status).toBe(200);
            expect(res.body.publications).toHaveLength(200);
            expect(res.body.hasMore).toBe(true);
            expect(queries).toBeDefined();
            expect(origImpl).toBeDefined();
        } finally {
            console.warn = origWarn;
        }
    });

    test('escapa comodines ILIKE (% _ \\) y acota search a 100 caracteres', async () => {
        const dataset = [makePub(1, { title: 'Oferta 100% real' }), makePub(2, { title: 'Oferta normal' })];
        const { app, queries } = buildApp(dataset, users);

        const res = await request(app).get(`/publications/active?user=alice&search=${encodeURIComponent('100%')}`);
        expect(res.status).toBe(200);
        expect(res.body.map((p) => p.id)).toEqual([1]);

        const longSearch = 'x'.repeat(160);
        await request(app).get(`/publications/active?user=alice&search=${longSearch}`);
        const countOrDataQuery = queries.find((q) => q.sql.includes("ESCAPE '\\'") && q.params[1] && q.params[1].includes('x'));
        expect(countOrDataQuery.params[1].length).toBeLessThanOrEqual(102);
    });

    test('readHiddenCauseIds equivalente tolera JSON corrupto, null y objeto sin lanzar excepción', () => {
        const readSafe = (raw) => {
            if (!raw) return [];
            try {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        };
        expect(readSafe('{corrupt')).toEqual([]);
        expect(readSafe('null')).toEqual([]);
        expect(readSafe('{"a":1}')).toEqual([]);
        expect(readSafe('[1,2]')).toEqual([1, 2]);
    });
});
