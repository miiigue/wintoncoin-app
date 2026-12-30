'use strict';

/**
 * Pool transaccional en memoria con soporte para:
 *  - pg_advisory_xact_lock (serialización real por par)
 *  - SELECT id FROM users WHERE id = $1 FOR UPDATE (serialización real por destinatario)
 *  - Elegibilidad canónica usando RATING_ELIGIBILITY_SQL
 *  - Rollback atómico por transacción
 */
function createStatefulMockPool({ users, ratings = [], eligiblePairs = [] }) {
    const advisoryLocks = new Map();
    const rowLocks = new Map();

    async function acquireLock(map, key) {
        while (map.get(key)) {
            await map.get(key);
        }
        let release;
        const promise = new Promise((resolve) => {
            release = resolve;
        });
        map.set(key, promise);
        return () => {
            map.delete(key);
            release();
        };
    }

    const connect = jest.fn(async () => {
        const heldReleases = [];
        let pendingInsert = null;
        let pendingUserUpdate = null;

        const client = {
            query: jest.fn(async (sql, params = []) => {
                if (sql === 'BEGIN') return { rowCount: 0, rows: [] };
                if (sql === 'ROLLBACK') {
                    pendingInsert = null;
                    pendingUserUpdate = null;
                    while (heldReleases.length) heldReleases.pop()();
                    return { rowCount: 0, rows: [] };
                }
                if (sql === 'COMMIT') {
                    if (pendingInsert) {
                        ratings.push(pendingInsert);
                        pendingInsert = null;
                    }
                    if (pendingUserUpdate) {
                        const target = users.find((u) => u.id === pendingUserUpdate.userId);
                        if (target) {
                            const userRatings = ratings.filter(
                                (r) => r.ratee_username.toLowerCase() === target.username.toLowerCase()
                            );
                            target.ratings_count = userRatings.length;
                            target.average_rating = userRatings.length
                                ? userRatings.reduce((acc, r) => acc + r.rating, 0) / userRatings.length
                                : 0;
                        }
                        pendingUserUpdate = null;
                    }
                    while (heldReleases.length) heldReleases.pop()();
                    return { rowCount: 0, rows: [] };
                }

                if (sql.includes('pg_advisory_xact_lock')) {
                    const release = await acquireLock(advisoryLocks, params[0]);
                    heldReleases.push(release);
                    return { rowCount: 1, rows: [] };
                }

                if (sql.includes('FROM users WHERE id = $1 FOR UPDATE')) {
                    const release = await acquireLock(rowLocks, `user:${params[0]}`);
                    heldReleases.push(release);
                    const u = users.find((x) => x.id === params[0]);
                    return { rowCount: u ? 1 : 0, rows: u ? [{ id: u.id }] : [] };
                }

                if (sql.includes('SELECT id, username FROM users WHERE id = $1')) {
                    const u = users.find((x) => x.id === params[0]);
                    return { rowCount: u ? 1 : 0, rows: u ? [{ id: u.id, username: u.username }] : [] };
                }

                if (sql.includes('LOWER(username) = LOWER($1)')) {
                    const u = users.find((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
                    return { rowCount: u ? 1 : 0, rows: u ? [{ id: u.id, username: u.username }] : [] };
                }

                if (sql.includes('FROM chain_operations o')) {
                    const [pubId, raterId, rateeId] = params;
                    const ok = eligiblePairs.some(
                        (p) =>
                            p.publicationId === pubId &&
                            ((p.payerId === raterId && p.payeeId === rateeId) ||
                                (p.payerId === rateeId && p.payeeId === raterId))
                    );
                    return { rowCount: ok ? 1 : 0, rows: ok ? [{ '?column?': 1 }] : [] };
                }

                if (sql.includes('FROM ratings') && sql.includes('publication_id = $1')) {
                    const [pubId, raterUsername, rateeUsername] = params;
                    const exists = ratings.some(
                        (r) =>
                            r.publication_id === pubId &&
                            r.rater_username.toLowerCase() === raterUsername.toLowerCase() &&
                            r.ratee_username.toLowerCase() === rateeUsername.toLowerCase()
                    );
                    return { rowCount: exists ? 1 : 0, rows: exists ? [{ '?column?': 1 }] : [] };
                }

                if (sql.includes('INSERT INTO ratings')) {
                    const [publication_id, rater_username, ratee_username, rating, comment] = params;
                    pendingInsert = { publication_id, rater_username, ratee_username, rating, comment };
                    return { rowCount: 1, rows: [] };
                }

                if (sql.includes('UPDATE users u')) {
                    pendingUserUpdate = { userId: params[0], username: params[1] };
                    return { rowCount: 1, rows: [] };
                }

                return { rowCount: 0, rows: [] };
            }),
            release: jest.fn(),
        };
        return client;
    });

    return { connect, query: jest.fn() };
}

function loadControllerWithPool(mockPool) {
    jest.resetModules();
    jest.doMock('../src/config/db', () => mockPool);
    return require('../src/controllers/userController');
}

function createRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

describe('UserController.createRating (endurecimiento P1 AG-06 + CODEX-359)', () => {
    afterEach(() => {
        jest.dontMock('../src/config/db');
        jest.clearAllMocks();
    });

    test('rechaza petición sin usuario autenticado (JWT) con 401', async () => {
        const pool = createStatefulMockPool({ users: [] });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            { body: { publication_id: 123, ratee_username: 'Test7', rating: 5 } },
            res
        );

        expect(res.statusCode).toBe(401);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test.each([0, 6, -1, 3.5, 'abc', '0', '6', '4.2', true])(
        'rechaza rating inválido (%p) con 400 sin abrir conexión de BD',
        async (badRating) => {
            const pool = createStatefulMockPool({ users: [] });
            const UserController = loadControllerWithPool(pool);
            const res = createRes();

            await UserController.createRating(
                {
                    user: { userId: 10, username: 'Pagador1' },
                    body: { publication_id: 123, ratee_username: 'Test7', rating: badRating },
                },
                res
            );

            expect(res.statusCode).toBe(400);
            expect(pool.connect).not.toHaveBeenCalled();
        }
    );

    test('rechaza comment > 500 caracteres y comment no-string con 400', async () => {
        const pool = createStatefulMockPool({ users: [] });
        const UserController = loadControllerWithPool(pool);

        const resLong = createRes();
        await UserController.createRating(
            {
                user: { userId: 10, username: 'Pagador1' },
                body: { publication_id: 123, ratee_username: 'Test7', rating: 5, comment: 'a'.repeat(501) },
            },
            resLong
        );
        expect(resLong.statusCode).toBe(400);

        const resObj = createRes();
        await UserController.createRating(
            {
                user: { userId: 10, username: 'Pagador1' },
                body: { publication_id: 123, ratee_username: 'Test7', rating: 5, comment: { bad: true } },
            },
            resObj
        );
        expect(resObj.statusCode).toBe(400);
    });

    test('rechaza publicación inválida o fuera de rango integer con 400', async () => {
        const pool = createStatefulMockPool({ users: [] });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            {
                user: { userId: 10, username: 'Pagador1' },
                body: { publication_id: '999999999999', ratee_username: 'Test7', rating: 5 },
            },
            res
        );

        expect(res.statusCode).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('bloquea suplantación cuando rater_username del body difiere del JWT (403)', async () => {
        const pool = createStatefulMockPool({
            users: [
                { id: 10, username: 'Pagador1' },
                { id: 20, username: 'Test7' },
            ],
            eligiblePairs: [{ publicationId: 123, payerId: 10, payeeId: 20 }],
        });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            {
                user: { userId: 10, username: 'Pagador1' },
                body: { publication_id: 123, rater_username: 'OtroUsuario', ratee_username: 'Test7', rating: 5 },
            },
            res
        );

        expect(res.statusCode).toBe(403);
    });

    test('bloquea autocalificación (case-insensitive) con 400', async () => {
        const pool = createStatefulMockPool({
            users: [{ id: 20, username: 'Test7' }],
        });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            {
                user: { userId: 20, username: 'Test7' },
                body: { publication_id: 123, ratee_username: 'test7', rating: 5 },
            },
            res
        );

        expect(res.statusCode).toBe(400);
    });

    test('rechaza con 403 cuando no existe pago confirmado, liquidado y calificable', async () => {
        const pool = createStatefulMockPool({
            users: [
                { id: 10, username: 'Pagador1' },
                { id: 20, username: 'Test7' },
            ],
            eligiblePairs: [],
        });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            {
                user: { userId: 10, username: 'Pagador1' },
                body: { publication_id: 123, ratee_username: 'Test7', rating: 5 },
            },
            res
        );

        expect(res.statusCode).toBe(403);
        expect(res.body.message).toContain('No tienes un pago confirmado pendiente de calificar');
    });

    test('resuelve username canónico (case-insensitive), adquiere FOR UPDATE y guarda calificación (201)', async () => {
        const users = [
            { id: 10, username: 'Pagador1', ratings_count: 0, average_rating: 0 },
            { id: 20, username: 'Test7', ratings_count: 0, average_rating: 0 },
        ];
        const ratings = [];
        const pool = createStatefulMockPool({
            users,
            ratings,
            eligiblePairs: [{ publicationId: 123, payerId: 10, payeeId: 20 }],
        });
        const UserController = loadControllerWithPool(pool);
        const res = createRes();

        await UserController.createRating(
            {
                user: { userId: 10, username: 'pagador1' },
                body: {
                    publication_id: '123',
                    rater_username: 'pagador1',
                    ratee_username: 'test7',
                    rating: '5',
                    comment: '  Muy puntual  ',
                },
            },
            res
        );

        expect(res.statusCode).toBe(201);
        expect(res.body).toEqual({
            success: true,
            rated: true,
            code: 'RATING_SAVED',
            message: '¡Calificación enviada con éxito!',
        });
        expect(ratings).toEqual([
            {
                publication_id: 123,
                rater_username: 'Pagador1',
                ratee_username: 'Test7',
                rating: 5,
                comment: 'Muy puntual',
            },
        ]);
        expect(users[1].ratings_count).toBe(1);
        expect(users[1].average_rating).toBe(5);
    });

    test('concurrencia: doble calificación del mismo par devuelve una 201 y una 409', async () => {
        const users = [
            { id: 10, username: 'Pagador1', ratings_count: 0, average_rating: 0 },
            { id: 20, username: 'Test7', ratings_count: 0, average_rating: 0 },
        ];
        const ratings = [];
        const pool = createStatefulMockPool({
            users,
            ratings,
            eligiblePairs: [{ publicationId: 123, payerId: 10, payeeId: 20 }],
        });
        const UserController = loadControllerWithPool(pool);

        const res1 = createRes();
        const res2 = createRes();
        await Promise.all([
            UserController.createRating(
                {
                    user: { userId: 10, username: 'Pagador1' },
                    body: { publication_id: 123, ratee_username: 'Test7', rating: 5 },
                },
                res1
            ),
            UserController.createRating(
                {
                    user: { userId: 10, username: 'Pagador1' },
                    body: { publication_id: 123, ratee_username: 'Test7', rating: 4 },
                },
                res2
            ),
        ]);

        const statuses = [res1.statusCode, res2.statusCode].sort();
        expect(statuses).toEqual([201, 409]);
        const savedRes = res1.statusCode === 201 ? res1 : res2;
        const dupRes = res1.statusCode === 409 ? res1 : res2;
        expect(savedRes.body).toEqual({
            success: true,
            rated: true,
            code: 'RATING_SAVED',
            message: '¡Calificación enviada con éxito!',
        });
        expect(dupRes.body).toEqual({
            success: false,
            code: 'RATING_ALREADY_SUBMITTED',
            message: 'Ya calificaste esta operación.',
        });
        expect(ratings).toHaveLength(1);
        expect(users[1].ratings_count).toBe(1);
    });

    test('concurrencia: dos autores distintos calificando al mismo destinatario recalculan el promedio exacto', async () => {
        const users = [
            { id: 10, username: 'Pagador1', ratings_count: 0, average_rating: 0 },
            { id: 11, username: 'Pagador2', ratings_count: 0, average_rating: 0 },
            { id: 20, username: 'Test7', ratings_count: 0, average_rating: 0 },
        ];
        const ratings = [];
        const pool = createStatefulMockPool({
            users,
            ratings,
            eligiblePairs: [
                { publicationId: 123, payerId: 10, payeeId: 20 },
                { publicationId: 124, payerId: 11, payeeId: 20 },
            ],
        });
        const UserController = loadControllerWithPool(pool);

        const res1 = createRes();
        const res2 = createRes();
        await Promise.all([
            UserController.createRating(
                {
                    user: { userId: 10, username: 'Pagador1' },
                    body: { publication_id: 123, ratee_username: 'Test7', rating: 5 },
                },
                res1
            ),
            UserController.createRating(
                {
                    user: { userId: 11, username: 'Pagador2' },
                    body: { publication_id: 124, ratee_username: 'Test7', rating: 3 },
                },
                res2
            ),
        ]);

        expect(res1.statusCode).toBe(201);
        expect(res2.statusCode).toBe(201);
        expect(ratings).toHaveLength(2);
        expect(users[2].ratings_count).toBe(2);
        expect(users[2].average_rating).toBe(4);
    });
});
