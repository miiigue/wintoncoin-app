'use strict';

/**
 * Suite integral Carril 3 (`CODEX-231` / `CODEX-237`):
 * - Aritmética exacta BigInt 6 decimales (microimporte 0.000001 x 1 = 0.000001, overflow 1e308 rechazado)
 * - Lock-on-Acceptance extremo a extremo: aceptar 8x9=72 -> cambia etapa a 5x -> paga 72; nuevos cupos 40
 * - Preservación de 6 decimales exactos en modo normal V6 (BLUE)
 * - Proyección API en adminPublicationsController (base, vigente, multiplicador y locked_* de participantes)
 * - Equivalencia DRY SQL en adminAuditStatsController + verificación UI sin fallback histórico
 */

const fs = require('fs');
const path = require('path');

describe('CODEX-231 — Carril 3: Precios exactos BigInt 6-dec, Lock-on-Acceptance, API y UI', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    test('1. Aritmética exacta BigInt 6 decimales: microimporte 0.000001x1=0.000001 (jamás 0) y 8x9=72 / 8x5=40', () => {
        const pricing = require('../src/services/publicationPricing');

        const micro = pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '0.000001', blue_cost: '0.000001', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 1 }
        );
        expect(micro.effectiveCost).toBe('0.000001');
        expect(micro.finalBlueCost).toBe(0.000001);
        expect(micro.unit).toBe('BLUE IOU');

        const micro9 = pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '0.000001', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 9 }
        );
        expect(micro9.effectiveCost).toBe('0.000009');

        const stage9 = pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '8.000000', blue_cost: '72.000000', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 9 }
        );
        expect(stage9.effectiveCost).toBe('72.000000');
        expect(stage9.appliedMultiplier).toBe('9.0000');

        const stage5 = pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '8.000000', blue_cost: '72.000000', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 5 }
        );
        expect(stage5.effectiveCost).toBe('40.000000');
        expect(stage5.appliedMultiplier).toBe('5.0000');
    });

    test('2. Validación estricta de rango/overflow: rechaza 1e308x5 (jamás Infinity), negativos, NaN y multiplicador 0', () => {
        const pricing = require('../src/services/publicationPricing');

        expect(() => pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: 1e308, is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 5 }
        )).toThrow(RangeError);

        expect(() => pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '100000000000', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 2 }
        )).toThrow(RangeError);

        expect(() => pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '-5', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 5 }
        )).toThrow(RangeError);

        expect(() => pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '8', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 0 }
        )).toThrow(RangeError);

        expect(() => pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '8', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: Number.NaN }
        )).toThrow(RangeError);
    });

    test('3. Distinción BLUE IOU vs BLUE V6 normal: modo normal usa multiplicador 1x y conserva 6 decimales', () => {
        const pricing = require('../src/services/publicationPricing');
        const normalV6 = pricing.resolveEffectivePublicationPricing(
            { base_blue_cost: '0.000001', blue_cost: '0.000001', is_booster_task: false },
            { preLaunchMode: false, activeMultiplier: 9 }
        );
        expect(normalV6.isBoosterTx).toBe(false);
        expect(normalV6.unit).toBe('BLUE');
        expect(normalV6.appliedMultiplier).toBe('1.0000');
        expect(normalV6.effectiveCost).toBe('0.000001');
    });

    test('4. Lock-on-Acceptance E2E: aceptar 8x9=72 -> cambia etapa a 5x -> processRequestPayment paga 72; nuevos cupos ven 40', async () => {
        const pricing = require('../src/services/publicationPricing');

        // A) Usuario acepta en etapa 9x -> snapshot inmutable 72 BLUE IOU
        const pub = { id: 60, title: 'WintonCoin en Grok', base_blue_cost: '8.000000', blue_cost: '72.000000', is_booster_task: true };
        const snapshot = pricing.buildAcceptancePricingSnapshot(pub, { preLaunchMode: true, activeMultiplier: 9 });
        expect(snapshot).toEqual({
            locked_base_cost: '8.000000',
            locked_multiplier: '9.0000',
            locked_reward_amount: '72.000000',
            locked_unit: 'BLUE IOU',
            isBoosterTx: true
        });

        // B) Etapa cambia a 5x: nuevos cupos libres ven 40 BLUE IOU
        const freeSlotPricing = pricing.resolveEffectivePublicationPricing(pub, { preLaunchMode: true, activeMultiplier: 5 });
        expect(freeSlotPricing.effectiveCost).toBe('40.000000');
        expect(freeSlotPricing.unit).toBe('BLUE IOU');

        // C) Al pagar la aceptación previa en etapa 5x, processRequestPayment liquida 72 (snapshot congelado), NO 40
        const boosterMock = { calculateMultipliedAmount: jest.fn(async () => ({ multiplier: 5 })) };
        jest.doMock('../src/services/boosterService', () => boosterMock);
        jest.doMock('../src/services/emailService', () => ({ sendTransactionEmail: jest.fn(async () => {}) }));

        const { processRequestPayment } = require('../src/services/publicationService');
        const queries = [];
        const fakeClient = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql: String(sql).trim(), params });
                if (String(sql).includes('SELECT id FROM users WHERE username = $1')) {
                    return { rows: [{ id: 7 }], rowCount: 1 };
                }
                if (String(sql).includes('SELECT username, email FROM users')) {
                    return { rows: [], rowCount: 0 };
                }
                if (String(sql).includes('SELECT COALESCE(SUM(amount), 0)')) {
                    return { rows: [{ total: 72 }], rowCount: 1 };
                }
                return { rows: [], rowCount: 1 };
            })
        };

        const acceptance = {
            acceptance_id: 901,
            blue_cost: '72.000000',
            base_blue_cost: '8.000000',
            title: 'WintonCoin en Grok',
            author_username: 'Plataforma WintonCoin',
            workerUsername: 'worker7',
            is_booster_task: true,
            locked_base_cost: snapshot.locked_base_cost,
            locked_multiplier: snapshot.locked_multiplier,
            locked_reward_amount: snapshot.locked_reward_amount,
            locked_unit: snapshot.locked_unit
        };

        const payResult = await processRequestPayment(fakeClient, acceptance, 60, true, {}, null);
        expect(payResult.success).toBe(true);
        expect(payResult.paidAmount).toBe('72.000000');
        expect(payResult.pricingSource).toBe('locked_snapshot');
        expect(payResult.currencyLabel).toBe('BLUE IOU');

        const ledgerCall = queries.find((q) => q.sql.includes('record_booster_event'));
        expect(ledgerCall.params).toEqual([7, '72.000000', 60]);
        const txCall = queries.find((q) => q.sql.includes('INSERT INTO booster_transactions'));
        expect(txCall.params[1]).toBe('72.000000');
    });

    test('5. Pago en modo normal V6 (BLUE on-chain) entrega 0.000001 exacto (6 decimales) a marketplacePayments', async () => {
        const beginMock = jest.fn(async () => ({ success: true, txHash: '0x' + '11'.repeat(32) }));
        jest.doMock('../src/services/marketplacePayments', () => ({
            service: () => ({ begin: beginMock })
        }));
        const { processRequestPayment } = require('../src/services/publicationService');

        const acceptance = {
            acceptance_id: 902,
            blue_cost: '0.000001',
            base_blue_cost: '0.000001',
            title: 'Microtarea V6',
            author_username: 'alice',
            workerUsername: 'bob',
            is_booster_task: false,
            locked_base_cost: '0.000001',
            locked_multiplier: '1.0000',
            locked_reward_amount: '0.000001',
            locked_unit: 'BLUE',
            expectedFeeBps: 500
        };

        await processRequestPayment({ query: jest.fn() }, acceptance, 61, false, {}, '123456');
        expect(beginMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                publicationId: '61',
                acceptanceId: '902',
                amount: '0.000001'
            }),
            '123456'
        );
    });

    test('6. Aceptación heredada sin snapshot (pre-132) no se clasifica como locked y usa fallback controlado', () => {
        const pricing = require('../src/services/publicationPricing');
        const legacy = {
            base_blue_cost: '8.000000',
            blue_cost: '72.000000',
            is_booster_task: true,
            locked_base_cost: null,
            locked_multiplier: null,
            locked_reward_amount: null,
            locked_unit: null
        };
        expect(pricing.hasValidLockedSnapshot(legacy)).toBe(false);
        const resolved = pricing.resolvePaymentAmountForAcceptance(legacy, { preLaunchMode: true, activeMultiplier: 5 });
        expect(resolved.source).toBe('dynamic_legacy_fallback');
        expect(resolved.amountExact).toBe('40.000000');
    });

    test('7. API adminPublicationsController proyecta base, vigente, multiplicador y locked_* de cada participante sin inventar nulos', async () => {
        const fakePool = {
            query: jest.fn(async (sql) => {
                if (String(sql).includes("setting_key = 'pre_launch_mode_enabled'")) {
                    return { rows: [{ setting_value: 'true' }], rowCount: 1 };
                }
                return {
                    rows: [{
                        id: 60,
                        title: 'WintonCoin en Grok',
                        base_blue_cost: '8.000000',
                        blue_cost: '72.000000',
                        is_booster_task: true,
                        available_slots: 10,
                        participants: [
                            {
                                acceptor_username: 'Gre',
                                status: 'completed',
                                locked_base_cost: '8.000000',
                                locked_multiplier: '9.0000',
                                locked_reward_amount: '72.000000',
                                locked_unit: 'BLUE IOU',
                                locked_at: '2026-12-01T10:00:00Z'
                            },
                            {
                                acceptor_username: 'LegacyUser',
                                status: 'confirmed_paid',
                                locked_base_cost: null,
                                locked_multiplier: null,
                                locked_reward_amount: null,
                                locked_unit: null,
                                locked_at: null
                            }
                        ]
                    }],
                    rowCount: 1
                };
            })
        };
        jest.doMock('../src/config/db', () => fakePool);
        jest.doMock('../src/services/boosterService', () => ({
            calculateMultipliedAmount: jest.fn(async () => ({ multiplier: 5 }))
        }));
        jest.doMock('../src/services/auditService', () => ({
            logAuditEvent: jest.fn(async () => {})
        }));

        const { getPlatformPublicationsWithParticipants } = require('../src/controllers/admin/adminPublicationsController');
        let responseBody = null;
        const res = {
            json: jest.fn((body) => { responseBody = body; }),
            status: jest.fn().mockReturnThis()
        };

        await getPlatformPublicationsWithParticipants({}, res);
        expect(responseBody).toHaveLength(1);
        expect(responseBody[0].base_blue_cost).toBe(8);
        expect(responseBody[0].effective_blue_cost).toBe('40.000000');
        expect(responseBody[0].active_multiplier).toBe(5);
        expect(responseBody[0].pricing_unit).toBe('BLUE IOU');
        expect(responseBody[0].participants[0].locked_reward_amount).toBe('72.000000');
        expect(responseBody[0].participants[0].locked_unit).toBe('BLUE IOU');
        expect(responseBody[0].participants[1].locked_base_cost).toBeNull();
        expect(responseBody[0].participants[1].locked_reward_amount).toBeNull();
    });

    test('8. UI admin-panel.js muestra precio vigente/base/multiplicador y JAMÁS sustituye locked ausente con pub.base_blue_cost', () => {
        const uiSource = fs.readFileSync(
            path.join(__dirname, '..', '..', 'frontend', 'src', 'pages', 'admin-panel.js'),
            'utf8'
        );
        expect(uiSource).toContain('Precio vigente:');
        expect(uiSource).toContain('Precio base:');
        expect(uiSource).toContain('Multiplicador vigente:');
        expect(uiSource).toContain('Congelado al aceptar:');
        expect(uiSource).toContain('dato histórico no disponible');
        // Prohibición expresa de CODEX-231: ningún fallback a pub.base_blue_cost dentro del badge locked
        expect(uiSource).not.toMatch(/locked_base_cost\s*\?\?\s*pub/);
        // Prohibición de doble escape HTML sobre formatBalance (AG-06 / AG-11 P1)
        expect(uiSource).not.toMatch(/escapeHtml\s*\(\s*formatBalance\s*\(/);
    });

    test('9. DRY SQL: buildEffectivePricingSqlExpression valida identificadores (anti-SQLi) y se reutiliza en adminAuditStatsController.js', () => {
        const pricing = require('../src/services/publicationPricing');
        const freeExpr = pricing.buildEffectivePricingSqlExpression({ pubAlias: 'p', acceptanceAlias: null, multiplierParam: '$2', preLaunchParam: '$3' });
        const accExpr = pricing.buildEffectivePricingSqlExpression({ pubAlias: 'p', acceptanceAlias: 'pa', multiplierParam: '$2', preLaunchParam: '$3' });

        expect(freeExpr).toContain('COALESCE(NULLIF(p.base_blue_cost, 0), p.blue_cost, 0)');
        expect(accExpr).toContain('COALESCE(pa.locked_reward_amount,');
        expect(() => pricing.buildEffectivePricingSqlExpression({ pubAlias: 'p; DROP TABLE users;--' })).toThrow(RangeError);
        expect(() => pricing.buildEffectivePricingSqlExpression({ multiplierParam: '1 OR 1=1' })).toThrow(RangeError);

        const statsSrc = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'controllers', 'admin', 'adminAuditStatsController.js'),
            'utf8'
        );
        expect(statsSrc).toContain('buildEffectivePricingSqlExpression');
    });

    test('10. CODEX-238 #1 Vista usuario (feed/detalle): publicationController delega en publicationPricing (sin toFixed(4), conserva 0.000001)', () => {
        const ctrlSrc = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'controllers', 'publicationController.js'),
            'utf8'
        );
        const fnMatch = ctrlSrc.match(/function calculatePublicationEffectiveCost[\s\S]*?\n    \}/);
        expect(fnMatch).not.toBeNull();
        expect(fnMatch[0]).toContain('resolveEffectivePublicationPricing');
        expect(fnMatch[0]).not.toContain('.toFixed(4)');
    });

    test('11. CODEX-238 #2 Snapshot parcial/corrupto rechaza fail-closed 409 (jamás cae a 40 ni cambia unidad)', () => {
        const pricing = require('../src/services/publicationPricing');

        // Reproducción exacta de CODEX-238: base=8, locked_reward=72, locked_base=NULL, mult=9, unit=IOU, locked_at presente
        const partial = {
            base_blue_cost: '8.000000',
            blue_cost: '72.000000',
            is_booster_task: true,
            locked_base_cost: null,
            locked_multiplier: '9.0000',
            locked_reward_amount: '72.000000',
            locked_unit: 'BLUE IOU',
            locked_at: '2026-12-01T10:00:00Z'
        };
        expect(pricing.classifyLockedSnapshot(partial)).toBe('corrupt_or_incomplete');
        expect(() => pricing.resolvePaymentAmountForAcceptance(partial, { preLaunchMode: true, activeMultiplier: 5 }))
            .toThrow(/incompleto o es incoherente/i);

        try {
            pricing.resolvePaymentAmountForAcceptance(partial, { preLaunchMode: true, activeMultiplier: 5 });
        } catch (err) {
            expect(err.status).toBe(409);
            expect(err.code).toBe('CORRUPT_OR_INCOMPLETE_LOCKED_SNAPSHOT');
        }

        // Incoherencia aritmética: 8 x 9 != 999
        const incoherent = {
            locked_base_cost: '8.000000',
            locked_multiplier: '9.0000',
            locked_reward_amount: '999.000000',
            locked_unit: 'BLUE IOU',
            locked_at: '2026-12-01T10:00:00Z'
        };
        expect(pricing.classifyLockedSnapshot(incoherent)).toBe('corrupt_or_incomplete');

        // Unidad inválida
        const badUnit = {
            locked_base_cost: '8.000000',
            locked_multiplier: '1.0000',
            locked_reward_amount: '8.000000',
            locked_unit: 'USDT',
            locked_at: '2026-12-01T10:00:00Z'
        };
        expect(pricing.classifyLockedSnapshot(badUnit)).toBe('corrupt_or_incomplete');
    });

    test('12. CODEX-238 #3 Ventas (sell): aceptada a 10, publicación editada a 20 -> processDirectPaymentCompletion liquida 10 exacto (V6 e IOU)', async () => {
        const beginMock = jest.fn(async () => ({ success: true, txHash: '0x' + '22'.repeat(32) }));
        jest.doMock('../src/services/marketplacePayments', () => ({
            service: () => ({ begin: beginMock })
        }));
        jest.doMock('../src/services/financialCoreService', () => ({
            getUserEligibleBalance: jest.fn(async () => ({ totalBalance: 100, eligibleBalance: 100 }))
        }));
        jest.doMock('../src/services/emailService', () => ({ sendTransactionEmail: jest.fn(async () => {}) }));
        jest.doMock('../src/services/boosterService', () => ({
            calculateMultipliedAmount: jest.fn(async () => ({ multiplier: 5 }))
        }));

        const { processDirectPaymentCompletion } = require('../src/services/publicationService');

        // Caso A: Venta V6 normal aceptada a 10, publicación editada después a 20
        const sellV6 = {
            acceptance_id: 910,
            category: 'sell',
            title: 'Producto V6',
            author_username: 'seller1',
            completerUsername: 'buyer1',
            blue_cost: '20.000000',
            base_blue_cost: '20.000000',
            is_booster_task: false,
            locked_base_cost: '10.000000',
            locked_multiplier: '1.0000',
            locked_reward_amount: '10.000000',
            locked_unit: 'BLUE',
            locked_at: '2026-12-01T10:00:00Z',
            expectedFeeBps: 500
        };
        await processDirectPaymentCompletion({ query: jest.fn() }, sellV6, 70, false, {}, '123456');
        expect(beginMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                publicationId: '70',
                acceptanceId: '910',
                category: 'sell',
                amount: '10.000000'
            }),
            '123456'
        );

        // Caso B: Venta IOU aceptada a 10 (base 2 x 5x), publicación editada después a 20
        const queries = [];
        const fakeClient = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql: String(sql).trim(), params });
                if (String(sql).includes('SELECT id FROM users WHERE username = $1')) {
                    return { rows: [{ id: params[0] === 'buyer1' ? 11 : 12 }], rowCount: 1 };
                }
                if (String(sql).includes('SELECT username, email FROM users')) return { rows: [], rowCount: 0 };
                if (String(sql).includes('SELECT COALESCE(SUM(amount), 0)')) return { rows: [{ total: 10 }], rowCount: 1 };
                return { rows: [], rowCount: 1 };
            })
        };
        const sellIou = {
            ...sellV6,
            acceptance_id: 911,
            is_booster_task: true,
            locked_base_cost: '2.000000',
            locked_multiplier: '5.0000',
            locked_reward_amount: '10.000000',
            locked_unit: 'BLUE IOU'
        };
        await processDirectPaymentCompletion(fakeClient, sellIou, 71, true, {}, null);
        const sentCall = queries.find((q) => q.sql.includes("record_booster_event($1, 'payment_sent'"));
        const recvCall = queries.find((q) => q.sql.includes("record_booster_event($1, 'payment_received'"));
        expect(sentCall.params).toEqual([11, '-10.000000', 71]);
        expect(recvCall.params).toEqual([12, '10.000000', 71]);
    });

    test('13. CODEX-238 Controlador HTTP real: POST /publications/:id/accept (9x -> 72) + rechazo doble aceptación + cambio a 5x + POST /confirm-payment paga 72', async () => {
        const http = require('http');
        const express = require('express');
        let currentMultiplier = 9;
        const dbState = {
            publications: [{
                id: 60,
                author_id: 1,
                author_username: 'Plataforma WintonCoin',
                title: 'WintonCoin en Grok',
                category: 'request',
                blue_cost: '72.000000',
                base_blue_cost: '8.000000',
                available_slots: 5,
                auto_approve: true,
                is_booster_task: true,
                is_sell_post: false,
                allow_repeat_participation: false,
                deleted_at: null,
                expires_at: null,
                is_paused: false
            }],
            acceptances: [],
            auditLogs: [],
            boosterEvents: []
        };

        const fakeClient = {
            query: jest.fn(async (rawSql, params = []) => {
                const sql = String(rawSql).replace(/\s+/g, ' ').trim();
                if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
                if (sql.includes("setting_key IN ('pre_launch_mode_enabled'") || sql.includes("setting_key = 'pre_launch_mode_enabled'")) {
                    return { rows: [{ setting_key: 'pre_launch_mode_enabled', setting_value: 'true' }], rowCount: 1 };
                }
                if (sql.includes('SELECT username FROM users WHERE id = $1 FOR SHARE')) return Promise.resolve({rows:[{username:'Plataforma WintonCoin'}],rowCount:1});
                if (sql.includes('FROM publications p') && sql.includes('WHERE p.id = $1') && !sql.includes('publication_acceptances pa')) {
                    const pub = dbState.publications.find((p) => String(p.id) === String(params[0]));
                    return pub ? { rows: [{ ...pub }], rowCount: 1 } : { rows: [], rowCount: 0 };
                }
                if (sql.includes('FROM users WHERE username = $1') && sql.includes('is_minor')) {
                    return { rows: [{ id: 7, username: params[0], is_minor: false, tutor_user_id: null, account_status: 'active', web3_wallet_address: null }], rowCount: 1 };
                }
                if (sql.includes('SELECT id FROM users WHERE username = $1')) {
                    return { rows: [{ id: 7 }], rowCount: 1 };
                }
                if (sql.includes('SELECT tutor_user_id FROM users WHERE id = $1')) {
                    return { rows: [{ tutor_user_id: null }], rowCount: 1 };
                }
                if (sql.includes('SELECT status, paid_recorded_at FROM publication_acceptances')) {
                    const prev = dbState.acceptances.filter((a) => String(a.publication_id) === String(params[0]) && a.acceptor_username === params[1]);
                    return { rows: prev, rowCount: prev.length };
                }
                if (sql.startsWith('UPDATE publications SET available_slots = available_slots - 1')) {
                    const pub = dbState.publications.find((p) => String(p.id) === String(params[0]));
                    pub.available_slots -= 1;
                    return { rows: [], rowCount: 1 };
                }
                if (sql.startsWith('INSERT INTO publication_acceptances')) {
                    const row = {
                        id: dbState.acceptances.length + 1,
                        publication_id: Number(params[0]),
                        acceptor_username: params[1],
                        status: 'approved',
                        blue_cost: params[2],
                        locked_base_cost: params[3],
                        locked_multiplier: params[4],
                        locked_reward_amount: params[5],
                        locked_unit: params[6],
                        locked_at: new Date().toISOString()
                    };
                    dbState.acceptances.push(row);
                    return { rows: [row], rowCount: 1 };
                }
                if (sql.includes('FROM publications p') && sql.includes('JOIN publication_acceptances pa') && sql.includes("pa.status = 'completed'")) {
                    const acc = dbState.acceptances.find((a) => String(a.publication_id) === String(params[0]) && a.acceptor_username === params[1] && a.status === 'completed');
                    if (!acc) return { rows: [], rowCount: 0 };
                    const pub = dbState.publications.find((p) => p.id === acc.publication_id);
                    return {
                        rows: [{
                            blue_cost: pub.blue_cost,
                            base_blue_cost: pub.base_blue_cost,
                            title: pub.title,
                            category: pub.category,
                            is_booster_task: pub.is_booster_task,
                            author_id: pub.author_id,
                            author_username: pub.author_username,
                            worker_id: 7,
                            acceptance_id: acc.id,
                            acceptor_username: acc.acceptor_username,
                            locked_base_cost: acc.locked_base_cost,
                            locked_multiplier: acc.locked_multiplier,
                            locked_reward_amount: acc.locked_reward_amount,
                            locked_unit: acc.locked_unit,
                            locked_at: acc.locked_at
                        }],
                        rowCount: 1
                    };
                }
                if (sql.startsWith("SELECT record_booster_event($1, 'task_reward'")) {
                    dbState.boosterEvents.push({ userId: params[0], amount: params[1], pubId: params[2] });
                    return { rows: [], rowCount: 1 };
                }
                if (sql.startsWith("UPDATE publication_acceptances SET status = 'confirmed_paid'")) {
                    const acc = dbState.acceptances.find((a) => a.id === params[0]);
                    if (acc) acc.status = 'confirmed_paid';
                    return { rows: [], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            }),
            release: jest.fn()
        };
        const fakePool = { connect: jest.fn(async () => fakeClient), query: fakeClient.query };

        jest.doMock('../src/config/db', () => fakePool);
        jest.doMock('../src/services/boosterService', () => ({
            calculateMultipliedAmount: jest.fn(async () => ({ multiplier: currentMultiplier }))
        }));
        jest.doMock('../src/services/notificationService', () => ({
            sendNotificationToUser: jest.fn(async () => {})
        }));
        jest.doMock('../src/services/emailService', () => ({
            sendTransactionEmail: jest.fn(async () => {})
        }));
        jest.doMock('../src/services/auditService', () => ({
            logAuditEvent: jest.fn(async (_c, _r, ev) => { dbState.auditLogs.push(ev); })
        }));
        jest.doMock('../src/middleware/legalAcceptanceMiddleware', () => ({
            requireAcceptedLegalByUsernameField: () => (_req, _res, next) => next()
        }));

        const registerPubRoutes = require('../src/controllers/publicationController');
        const app = express();
        const router = express.Router();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { id: 7, username: req.headers['x-test-user'] || 'worker7' };
            next();
        });
        registerPubRoutes(
            router,
            fakePool,
            () => (_req, _res, next) => next(),
            (_req, _res, next) => next(),
            jest.fn(async (_c, _r, ev) => { dbState.auditLogs.push(ev); })
        );
        app.use('/', router);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        try {
            // 1. Aceptar en etapa 9x -> congela 8 x 9 = 72.000000 BLUE IOU
            const accRes = await fetch(`http://127.0.0.1:${port}/publications/60/accept`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-test-user': 'worker7' },
                body: JSON.stringify({ acceptorUsername: 'worker7' })
            });
            expect(accRes.status).toBe(200);
            expect(dbState.acceptances).toHaveLength(1);
            expect(dbState.acceptances[0]).toMatchObject({
                locked_base_cost: '8.000000',
                locked_multiplier: '9.0000',
                locked_reward_amount: '72.000000',
                locked_unit: 'BLUE IOU'
            });
            expect(dbState.publications[0].available_slots).toBe(4);

            // 2. Doble aceptación por el mismo usuario -> rechazada, slots no bajan de 4
            const dupRes = await fetch(`http://127.0.0.1:${port}/publications/60/accept`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-test-user': 'worker7' },
                body: JSON.stringify({ acceptorUsername: 'worker7' })
            });
            expect(dupRes.status).toBeGreaterThanOrEqual(400);
            expect(dbState.acceptances).toHaveLength(1);
            expect(dbState.publications[0].available_slots).toBe(4);

            // 3. Etapa cambia a 5x, trabajador culmina y plataforma confirma pago -> liquida 72.000000 (NO 40)
            currentMultiplier = 5;
            dbState.acceptances[0].status = 'completed';

            const payRes = await fetch(`http://127.0.0.1:${port}/publications/60/confirm-payment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-test-user': 'Plataforma WintonCoin' },
                body: JSON.stringify({ acceptorUsername: 'worker7', workerUsername: 'worker7', authorUsername: 'Plataforma WintonCoin' })
            });
            expect(payRes.status).toBe(200);
            expect(dbState.boosterEvents).toEqual([{ userId: 7, amount: '72.000000', pubId: '60' }]);
            expect(dbState.acceptances[0].status).toBe('confirmed_paid');
            const paidAudit = dbState.auditLogs.find((a) => a.eventType === 'publication.confirmed_paid');
            expect(paidAudit.metadata.locked_reward_amount).toBe('72.000000');
            expect(paidAudit.metadata.pricing_source).toBe('locked_snapshot');
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('14. CODEX-239 #1 Guardia de representabilidad IOU 4 decimales: rechaza fail-closed sub-4-dec en IOU (accept 400 / pay 409) y preserva 6 decimales en BLUE V6', async () => {
        const pricing = require('../src/services/publicationPricing');

        // A) BLUE IOU con 5.º/6.º decimal -> RECHAZADO fail-closed al construir snapshot (HTTP 400)
        for (const badCase of [
            { pub: { base_blue_cost: '0.000001', is_booster_task: true }, opts: { preLaunchMode: true, activeMultiplier: 1 } },
            { pub: { base_blue_cost: '0.0001', is_booster_task: true }, opts: { preLaunchMode: true, activeMultiplier: 1.25 } }
        ]) {
            let caught = null;
            try {
                pricing.buildAcceptancePricingSnapshot(badCase.pub, badCase.opts);
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(RangeError);
            expect(caught.status).toBe(400);
            expect(caught.code).toBe('IOU_PRECISION_EXCEEDS_4_DECIMALS');
        }

        // B) BLUE IOU representable en 4 decimales -> ACEPTADO exacto
        const okIou = pricing.buildAcceptancePricingSnapshot(
            { base_blue_cost: '0.000100', is_booster_task: true },
            { preLaunchMode: true, activeMultiplier: 1 }
        );
        expect(okIou.locked_reward_amount).toBe('0.000100');
        expect(okIou.locked_unit).toBe('BLUE IOU');

        // C) BLUE on-chain V6 con 6 decimales (0.000001) -> ACEPTADO y preservado exacto
        const okV6 = pricing.buildAcceptancePricingSnapshot(
            { base_blue_cost: '0.000001', is_booster_task: false },
            { preLaunchMode: false, activeMultiplier: 9 }
        );
        expect(okV6.locked_reward_amount).toBe('0.000001');
        expect(okV6.locked_unit).toBe('BLUE');

        // D) Revalidación al liquidar (resolvePaymentAmountForAcceptance) rechaza IOU sub-4-dec con HTTP 409 (cero redondeo silencioso)
        const badLockedIou = {
            locked_base_cost: '0.000001',
            locked_multiplier: '1.0000',
            locked_reward_amount: '0.000001',
            locked_unit: 'BLUE IOU',
            locked_at: '2026-12-01T10:00:00Z'
        };
        let payErr = null;
        try {
            pricing.resolvePaymentAmountForAcceptance(badLockedIou, { preLaunchMode: true, activeMultiplier: 1 });
        } catch (err) {
            payErr = err;
        }
        expect(payErr).toBeInstanceOf(RangeError);
        expect(payErr.status).toBe(409);
        expect(payErr.code).toBe('IOU_PRECISION_EXCEEDS_4_DECIMALS');

        const badLegacyIou = {
            base_blue_cost: '0.000001',
            blue_cost: '0.000001',
            is_booster_task: true,
            locked_base_cost: null,
            locked_multiplier: null,
            locked_reward_amount: null,
            locked_unit: null,
            locked_at: null
        };
        let legacyPayErr = null;
        try {
            pricing.resolvePaymentAmountForAcceptance(badLegacyIou, { preLaunchMode: true, activeMultiplier: 1 });
        } catch (err) {
            legacyPayErr = err;
        }
        expect(legacyPayErr).toBeInstanceOf(RangeError);
        expect(legacyPayErr.status).toBe(409);
        expect(legacyPayErr.code).toBe('IOU_PRECISION_EXCEEDS_4_DECIMALS');

        // E) Controlador HTTP real POST /publications/62/accept rechaza micro-IOU 0.000001 con 400 antes de tocar BD
        const http = require('http');
        const express = require('express');
        const microDb = {
            pub: {
                id: 62,
                author_id: 1,
                author_username: 'Plataforma WintonCoin',
                title: 'Micro IOU invalido',
                category: 'request',
                blue_cost: '0.000001',
                base_blue_cost: '0.000001',
                available_slots: 3,
                auto_approve: true,
                is_booster_task: true,
                is_sell_post: false,
                allow_repeat_participation: false,
                deleted_at: null,
                expires_at: null,
                is_paused: false
            },
            acceptInserts: 0,
            slotUpdates: 0
        };
        const fakeClient = {
            query: jest.fn(async (rawSql) => {
                const sql = String(rawSql).replace(/\s+/g, ' ').trim();
                if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
                if (sql.includes("setting_key IN ('pre_launch_mode_enabled'")) {
                    return { rows: [{ setting_key: 'pre_launch_mode_enabled', setting_value: 'true' }], rowCount: 1 };
                }
                if (sql.includes('SELECT username FROM users WHERE id = $1 FOR SHARE')) return Promise.resolve({rows:[{username:'Plataforma WintonCoin'}],rowCount:1});
                if (sql.includes('FROM publications p') && sql.includes('WHERE p.id = $1')) {
                    return { rows: [{ ...microDb.pub }], rowCount: 1 };
                }
                if (sql.includes('FROM users WHERE username = $1') && sql.includes('is_minor')) {
                    return { rows: [{ id: 7, username: 'worker7', is_minor: false, tutor_user_id: null, account_status: 'active', web3_wallet_address: null }], rowCount: 1 };
                }
                if (sql.includes('SELECT tutor_user_id FROM users WHERE id = $1')) {
                    return { rows: [{ tutor_user_id: null }], rowCount: 1 };
                }
                if (sql.includes('SELECT status, paid_recorded_at FROM publication_acceptances')) {
                    return { rows: [], rowCount: 0 };
                }
                if (sql.startsWith('UPDATE publications SET available_slots')) {
                    microDb.slotUpdates += 1;
                    return { rows: [], rowCount: 1 };
                }
                if (sql.startsWith('INSERT INTO publication_acceptances')) {
                    microDb.acceptInserts += 1;
                    return { rows: [], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            }),
            release: jest.fn()
        };
        const fakePool = { connect: jest.fn(async () => fakeClient), query: fakeClient.query };
        jest.doMock('../src/config/db', () => fakePool);
        jest.doMock('../src/services/boosterService', () => ({
            calculateMultipliedAmount: jest.fn(async () => ({ multiplier: 1 }))
        }));
        jest.doMock('../src/services/notificationService', () => ({ sendNotificationToUser: jest.fn(async () => {}) }));
        jest.doMock('../src/services/emailService', () => ({ sendTransactionEmail: jest.fn(async () => {}) }));
        jest.doMock('../src/services/auditService', () => ({ logAuditEvent: jest.fn(async () => {}) }));
        jest.doMock('../src/middleware/legalAcceptanceMiddleware', () => ({
            requireAcceptedLegalByUsernameField: () => (_req, _res, next) => next()
        }));

        const registerPubRoutes = require('../src/controllers/publicationController');
        const app = express();
        const router = express.Router();
        app.use(express.json());
        app.use((req, _res, next) => { req.user = { id: 7, username: 'worker7' }; next(); });
        registerPubRoutes(router, fakePool, () => (_req, _res, next) => next(), (_req, _res, next) => next(), jest.fn(async () => {}));
        app.use('/', router);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        try {
            const resp = await fetch(`http://127.0.0.1:${port}/publications/62/accept`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ acceptorUsername: 'worker7' })
            });
            const body = await resp.json();
            expect(resp.status).toBe(400);
            expect(body.code).toBe('IOU_PRECISION_EXCEEDS_4_DECIMALS');
            expect(microDb.acceptInserts).toBe(0);
            expect(microDb.slotUpdates).toBe(0);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
