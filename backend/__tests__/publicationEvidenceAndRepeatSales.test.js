const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../src/services/notificationService', () => ({
    sendNotificationToAll: jest.fn().mockResolvedValue(true),
    sendNotificationToUser: jest.fn().mockResolvedValue(true),
}));

jest.mock('../src/services/boosterService', () => ({
    calculateMultipliedAmount: jest.fn().mockResolvedValue({
        multiplier: 1,
        stageName: 'Producción',
    }),
}));

jest.mock('../src/services/publicationService', () => ({
    resolveRepeatCooldownHours: jest.fn(() => 24),
    updateUserBoosterLevel: jest.fn().mockResolvedValue(true),
    processRequestPayment: jest.fn(),
    processDirectPaymentCompletion: jest.fn().mockResolvedValue({ message: 'Pago directo completado' }),
    processRequestCompletion: jest.fn().mockResolvedValue({ message: 'Tarea culminada correctamente' }),
}));

jest.mock('../src/services/saleOffer', () => ({
    checkout: jest.fn(() => false),
    currentPolicy: jest.fn().mockResolvedValue(null),
}));

const registerPublicationController = require('../src/controllers/publicationController');
const { publicationEligibility } = require('../src/services/publicationEligibility');

function buildApp(poolMock, logAuditEventMock) {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    const passThroughLegal = () => (req, res, next) => next();
    const verifyAdminToken = (req, res, next) => next();
    registerPublicationController(router, poolMock, passThroughLegal, verifyAdminToken, logAuditEventMock);
    app.use(router);
    return app;
}

describe('Evidencias Fotográficas (Zero-Trust/SOC2) y Ventas Repetibles', () => {
    const OLD_SECRET = process.env.JWT_SECRET;

    beforeAll(() => {
        process.env.JWT_SECRET = 'test-jwt-secret-fintech-audit-only';
    });

    afterAll(() => {
        process.env.JWT_SECRET = OLD_SECRET;
    });

    test('1. Ventas repetibles (sell): permite recompra tras confirmed_paid, bloquea orden activa simultánea y bloquea sin stock', () => {
        const sellPub = {
            status: 'open',
            is_paused: false,
            expires_at: null,
            available_slots: 5,
            allow_repeat_participation: true,
            max_repeat_per_user: null,
            repeat_cooldown_hours: 0,
        };

        // Tras una compra pagada, el comprador puede volver a comprar de inmediato si hay stock
        expect(publicationEligibility(sellPub, [
            { status: 'confirmed_paid', paid_recorded_at: new Date().toISOString() },
        ])).toEqual({ allowed: true });

        // Con una compra aún en curso, bloquea una segunda simultánea (anti-acaparamiento)
        const activeBlock = publicationEligibility(sellPub, [
            { status: 'confirmed_paid', paid_recorded_at: new Date().toISOString() },
            { status: 'approved', paid_recorded_at: null },
        ]);
        expect(activeBlock.allowed).toBe(false);
        expect(activeBlock.code).toBe('ACTIVE_PARTICIPATION');

        // Sin stock disponible, bloquea nuevas compras
        const noStock = publicationEligibility({ ...sellPub, available_slots: 0 }, [
            { status: 'confirmed_paid', paid_recorded_at: new Date().toISOString() },
        ]);
        expect(noStock.allowed).toBe(false);
        expect(noStock.code).toBe('NO_SLOTS');
    });

    test('2. GET /api/publications/:id (Zero-Trust Anti-BOLA): sin JWT, JWT revocado y cuenta suspendida pasan verifiedViewer=null; JWT válido pasa username real', async () => {
        const capturedViewerParams = [];
        let mockUserRow = {
            username: 'Test5',
            account_status: 'active',
            password_invalidate_before: null,
        };

        const clientMock = {
            query: jest.fn(async (sql, params) => {
                if (sql.includes('SELECT username, password_invalidate_before, account_status FROM users')) {
                    return { rowCount: mockUserRow ? 1 : 0, rows: mockUserRow ? [mockUserRow] : [] };
                }
                if (sql.includes('publications p') && sql.includes('p.id = $1')) {
                    capturedViewerParams.push(params[2]);
                    return {
                        rowCount: 1,
                        rows: [{
                            id: 101,
                            title: 'Lavar auto',
                            description: 'Avenida Brasil 333',
                            blue_cost: '2.0000',
                            base_blue_cost: '2.0000',
                            status: 'open',
                            category: 'request',
                            is_sell_post: false,
                            is_booster_task: false,
                            available_slots: 1,
                            total_slots: 2,
                            author_username: 'Test5',
                            participants: params[2] === 'Test5'
                                ? [{ username: 'Test8', status: 'completed', evidence_urls: ['/uploads/foto1.jpg'] }]
                                : [],
                        }],
                    };
                }
                if (sql.includes('FROM app_settings')) {
                    return { rows: [{ setting_key: 'pre_launch_mode_enabled', setting_value: 'false' }] };
                }
                if (sql.includes('FROM publication_acceptances WHERE publication_id=$1')) {
                    return { rows: [] };
                }
                return { rows: [], rowCount: 0 };
            }),
            release: jest.fn(),
        };

        const poolMock = { connect: jest.fn().mockResolvedValue(clientMock) };
        const app = buildApp(poolMock, jest.fn().mockResolvedValue(true));

        // Caso A: Atacante intenta spoofear ?user=Test5 SIN token JWT -> verifiedViewer debe ser null
        const resNoJwt = await request(app).get('/api/publications/101?user=Test5');
        expect(resNoJwt.status).toBe(200);
        expect(capturedViewerParams[0]).toBeNull();
        expect(resNoJwt.body.participants).toEqual([]);

        // Caso B: JWT válido de Test5 -> verifiedViewer === 'Test5' y recibe evidence_urls
        const validToken = jwt.sign(
            { userId: 5, username: 'Test5', tokenType: 'access' },
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );
        const resValid = await request(app)
            .get('/api/publications/101?user=Test5')
            .set('Authorization', `Bearer ${validToken}`);
        expect(resValid.status).toBe(200);
        expect(capturedViewerParams[1]).toBe('Test5');
        expect(resValid.body.participants[0].evidence_urls).toEqual(['/uploads/foto1.jpg']);

        // Caso C: JWT emitido ANTES de password_invalidate_before (sesión revocada) -> verifiedViewer debe ser null
        mockUserRow = {
            username: 'Test5',
            account_status: 'active',
            password_invalidate_before: new Date(Date.now() + 60_000).toISOString(),
        };
        const resRevoked = await request(app)
            .get('/api/publications/101?user=Test5')
            .set('Authorization', `Bearer ${validToken}`);
        expect(resRevoked.status).toBe(200);
        expect(capturedViewerParams[2]).toBeNull();

        // Caso D: Cuenta suspendida -> verifiedViewer debe ser null
        mockUserRow = {
            username: 'Test5',
            account_status: 'suspended',
            password_invalidate_before: null,
        };
        const resSuspended = await request(app)
            .get('/api/publications/101?user=Test5')
            .set('Authorization', `Bearer ${validToken}`);
        expect(resSuspended.status).toBe(200);
        expect(capturedViewerParams[3]).toBeNull();
    });

    test('3. POST /publications/:id/complete: rechaza URL smuggling/XSS (400), deduplica válidas y registra auditoría SOC 2', async () => {
        const auditEvents = [];
        const logAuditEvent = jest.fn(async (_client, _req, evt) => {
            auditEvents.push(evt);
        });

        let savedEvidenceArg = null;
        const clientMock = {
            query: jest.fn(async (sql, params) => {
                if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
                if (sql.includes('FROM app_settings')) {
                    return {
                        rows: [
                            { setting_key: 'pre_launch_mode_enabled', setting_value: 'false' },
                            { setting_key: 'max_images_evidence', setting_value: '2' },
                        ],
                    };
                }
                if (sql.includes('FROM publications p') && sql.includes('FOR UPDATE')) {
                    return {
                        rowCount: 1,
                        rows: [{
                            blue_cost: '2.0000',
                            base_blue_cost: '2.0000',
                            is_sell_post: false,
                            title: 'Lavar auto',
                            category: 'request',
                            form_fields: null,
                            is_booster_task: false,
                            requires_evidence: true,
                            author_username: 'Test5',
                            acceptance_id: 77,
                            form_responses_submitted_at: null,
                        }],
                    };
                }
                if (sql.includes('UPDATE publication_acceptances')) {
                    savedEvidenceArg = params[2];
                    return { rows: [{ form_responses_submitted_at: new Date().toISOString() }] };
                }
                if (sql.includes('SELECT id FROM users WHERE username = $1')) {
                    return { rowCount: 1, rows: [{ id: 5 }] };
                }
                return { rows: [], rowCount: 0 };
            }),
            release: jest.fn(),
        };

        const poolMock = { connect: jest.fn().mockResolvedValue(clientMock) };
        const app = buildApp(poolMock, logAuditEvent);

        // Payloads maliciosos que deben rechazarse con HTTP 400
        const maliciousUrls = [
            'javascript:alert(1)',
            'data:image/svg+xml,<svg onload=alert(1)>',
            '/uploads/../../etc/passwd',
            '/uploads/a\\b.png',
            '/uploads/%2e%2e/secret.png',
            'https://user:pass@evil.com/photo.jpg',
        ];
        for (const badUrl of maliciousUrls) {
            const badRes = await request(app)
                .post('/publications/101/complete')
                .send({ completerUsername: 'Test8', evidence_urls: [badUrl] });
            expect(badRes.status).toBe(400);
        }

        // URL válida enviada repetida: se acepta, se deduplica a 1 sola y se audita SOC 2
        const okRes = await request(app)
            .post('/publications/101/complete')
            .send({
                completerUsername: 'Test8',
                evidence_urls: ['/uploads/lavado-ok.jpg', '/uploads/lavado-ok.jpg'],
            });
        expect(okRes.status).toBe(200);
        expect(savedEvidenceArg).toEqual(['/uploads/lavado-ok.jpg']);

        const evidenceEvt = auditEvents.find(e => e.eventType === 'publication.evidence_submitted');
        expect(evidenceEvt).toBeDefined();
        expect(evidenceEvt.metadata.evidence_count).toBe(1);
        expect(evidenceEvt.metadata.evidence_urls).toEqual(['/uploads/lavado-ok.jpg']);

        const completedEvt = auditEvents.find(e => e.eventType === 'publication.completed');
        expect(completedEvt).toBeDefined();
        expect(completedEvt.metadata.requires_evidence).toBe(true);
        expect(completedEvt.metadata.evidence_count).toBe(1);
    });
});
