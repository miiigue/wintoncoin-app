'use strict';

const { Wallet, Interface, parseUnits } = require('ethers');

describe('V6 Credit Write Path, Durable Policy Recovery & Publication Capacity', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
    });

    test('durableAdministration.credit cambia exclusivamente el límite RED en V6', async () => {
        const adminWallet = Wallet.createRandom();
        const userWallet = Wallet.createRandom().address;
        const riskAddress = Wallet.createRandom().address;
        process.env.ADMIN_CHAIN_PRIVATE_KEY = adminWallet.privateKey;
        delete process.env.RELAYER_PRIVATE_KEY;
        delete process.env.GAS_SPONSOR_PRIVATE_KEY;

        const riskIface = new Interface([
            'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))',
            'function setCreditLimit(address account, uint128 newCreditLimit)',
            'function profileUpdateVersion() view returns (uint256)',
            'function owner() view returns (address)'
        ]);

        const mockPool = {
            query: jest.fn(async () => ({ rows: [], rowCount: 0 }))
        };
        const mockDeployment = {
            validate: jest.fn(async () => ({
                chainId: '11155420',
                epoch: 'V6_DEMO',
                fingerprint: '0x' + 'ab'.repeat(32),
                contracts: { RiskRegistry: riskAddress }
            })),
            isV6Epoch: jest.fn(epoch => /^V6(?:_|$)/.test(String(epoch || '')))
        };
        const mockGate = {
            assertOperational: jest.fn(async () => ({ enabled: true }))
        };
        const prepareSpy = jest.fn(async payload => ({ id: 'op-1', ...payload }));
        const authorizeSpy = jest.fn(async () => ({ success: true, pending: true, operationId: 'op-1' }));

        jest.doMock('../src/config/db', () => mockPool);
        jest.doMock('../src/services/marketplaceDeployment', () => mockDeployment);
        jest.doMock('../src/services/economicWriteGate', () => mockGate);
        jest.doMock('../src/services/chainOperationStore', () => ({
            ChainOperationStore: jest.fn().mockImplementation(() => ({
                prepare: prepareSpy,
                authorize: authorizeSpy
            })),
            locked: jest.fn(async (_pool, _key, fn) => fn()),
            publicResult: jest.fn(x => x),
            creditLimitLockKey: jest.fn(w => 'credit:' + String(w || '').toLowerCase()),
            findActiveCreditLimitOperation: jest.fn(async () => null),
            error: jest.fn((msg, status = 409) => Object.assign(new Error(msg), { status }))
        }));
        jest.doMock('../src/services/chainSigning', () => ({
            signStep: jest.fn(async () => ({ raw: '0x00', hash: '0x11', label: 'setProfile', nonce: 1 }))
        }));

        const provider = {
            call: jest.fn(async ({ data }) => {
                if (data.startsWith(riskIface.getFunction('profileUpdateVersion').selector)) {
                    return riskIface.encodeFunctionResult('profileUpdateVersion', [1]);
                }
                if (data.startsWith(riskIface.getFunction('profile').selector)) {
                    return riskIface.encodeFunctionResult('profile', [{ creditLimit: 0n, level: 2, kycVerified: true }]);
                }
                if (data.startsWith(riskIface.getFunction('owner').selector)) {
                    return riskIface.encodeFunctionResult('owner', [adminWallet.address]);
                }
                throw new Error('Unexpected eth_call: ' + data);
            })
        };

        const durableAdmin = require('../src/services/durableAdministration');
        const res = await durableAdmin.credit({ provider }, userWallet, 100, { manual: false, alreadyLocked: true });

        expect(res.success).toBe(true);
        expect(prepareSpy).toHaveBeenCalledTimes(1);
        const prepArg = prepareSpy.mock.calls[0][0];
        expect(prepArg.kind).toBe('setCreditLimit');
        expect(prepArg.resource).toBe('credit:' + userWallet.toLowerCase());
        expect(prepArg.payload.to.toLowerCase()).toBe(riskAddress.toLowerCase());
        const decoded = riskIface.decodeFunctionData('setCreditLimit', prepArg.payload.data);
        expect(decoded[0].toLowerCase()).toBe(userWallet.toLowerCase());
        expect(decoded[1]).toBe(parseUnits('100', 6));
        expect(decoded.length).toBe(2);
    });

    test('creditPolicyJobs.enqueueUserSync registra de forma durable el usuario recién activado', async () => {
        const queries = [];
        const client = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('SELECT id FROM credit_policy_versions')) {
                    return { rows: [{ id: 1 }], rowCount: 1 };
                }
                return { rows: [], rowCount: 1 };
            })
        };
        const { enqueueUserSync } = require('../src/services/creditPolicyJobs');
        const out = await enqueueUserSync(client, 7, 'WALLET_ACTIVATED');

        expect(out).toEqual({ versionId: 1, userId: 7 });
        expect(queries.some(q => q.sql.includes('INSERT INTO credit_policy_issues') && q.params[1] === 7 && q.params[2] === 'WALLET_ACTIVATED')).toBe(true);
        expect(queries.some(q => q.sql.includes("SET state = 'complete_with_issues'"))).toBe(true);
    });

    test('creditPolicyJobs.tick detecta y encola cuentas activas sin perfil crediticio confirmado', async () => {
        const queries = [];
        const client = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('SELECT * FROM credit_policy_jobs')) {
                    return { rows: [{ version_id: 1, state: 'complete', cursor_id: 0 }], rowCount: 1 };
                }
                if (sql.includes('JOIN smart_accounts sa')) {
                    return { rows: [{ id: 7 }], rowCount: 1 };
                }
                if (sql.includes('FROM credit_policy_issues')) {
                    return { rows: [], rowCount: 0 };
                }
                if (sql.includes('SELECT id FROM credit_policy_versions')) {
                    return { rows: [{ id: 1 }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            })
        };
        jest.doMock('../src/services/chainOperationStore', () => ({
            locked: jest.fn(async (_pool, _key, fn) => fn(client))
        }));
        const { tick } = require('../src/services/creditPolicyJobs');
        await tick({}, { syncCreditLimitOnChain: jest.fn() });

        expect(queries.some(q => q.sql.includes('INSERT INTO credit_policy_issues') && q.params[1] === 7 && q.params[2] === 'ACTIVE_WALLET_POLICY_RECOVERY')).toBe(true);
    });

    test('creditPolicyJobs.tick usa credit_policy_evaluations (sin fronteras de fecha mutable) y recordEvaluation guarda smart_account_state real (CODEX-249)', async () => {
        const queries = [];
        const client = {
            query: jest.fn(async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('SELECT LOWER(u.web3_wallet_address) AS wallet_address')) {
                    return { rows: [{ wallet_address: '0xabc0000000000000000000000000000000000001', smart_account_state: 'active' }], rowCount: 1 };
                }
                if (sql.includes('SELECT * FROM credit_policy_jobs')) {
                    return { rows: [{ version_id: 3, state: 'complete', cursor_id: 2 }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            })
        };
        jest.doMock('../src/services/chainOperationStore', () => ({
            locked: jest.fn(async (_pool, _key, fn) => fn(client))
        }));
        const { tick, recordEvaluation } = require('../src/services/creditPolicyJobs');
        await recordEvaluation(client, 3, 2, 'already_current');
        const evalInsert = queries.find(q => q.sql.includes('INSERT INTO credit_policy_evaluations'));
        expect(evalInsert).toBeDefined();
        expect(evalInsert.params).toEqual([3, 2, '0xabc0000000000000000000000000000000000001', 'active', 'already_current']);

        const scoreService = { syncCreditLimitOnChain: jest.fn() };
        await tick({}, scoreService, { writeGate: { operationalStatus: async () => ({ enabled: true }) } });

        const recoveryQuery = queries.find(q => q.sql.includes("sa.state = 'active'"));
        expect(recoveryQuery).toBeDefined();
        expect(recoveryQuery.sql).toContain('FROM credit_policy_evaluations e');
        expect(recoveryQuery.sql).toContain("e.smart_account_state = 'active'");
        expect(recoveryQuery.sql).not.toContain('backup_confirmed_at');
        expect(recoveryQuery.params).toEqual([3]);
        expect(scoreService.syncCreditLimitOnChain).not.toHaveBeenCalled();
    });

    test('chainOperationStore.advanceLocked al confirmar proyección kyc=true encola de forma durable al usuario y a su referente', async () => {
        jest.dontMock('../src/services/chainOperationStore');
        const enqueueSpy = jest.fn(async () => ({ versionId: 1 }));
        jest.doMock('../src/services/creditPolicyJobs', () => ({ enqueueUserSync: enqueueSpy }));
        jest.doMock('../src/services/chainConfirmation', () => ({
            confirmedReceipt: jest.fn(async () => ({ status: 1, blockHash: '0xblock' }))
        }));
        const { ChainOperationStore } = require('../src/services/chainOperationStore');
        const db = {
            query: jest.fn(async sql => {
                if (sql.startsWith('UPDATE users SET kyc_verified=')) {
                    return { rowCount: 1, rows: [{ id: 15, referrer_id: 4 }] };
                }
                return { rowCount: 1, rows: [] };
            })
        };
        const provider = {
            getNetwork: jest.fn(async () => ({ chainId: 11155420n })),
            getTransactionReceipt: jest.fn(async () => ({ status: 1, blockHash: '0xblock' }))
        };
        const store = new ChainOperationStore({}, provider);
        const row = {
            id: 'op-kyc-1',
            chain_id: '11155420',
            sender: '0x0000000000000000000000000000000000000001',
            kind: 'owner:kyc',
            state: 'pending',
            payload: { planLength: 1 },
            projection: { type: 'kyc', wallet: '0x0000000000000000000000000000000000000015', value: true },
            steps: [{ hash: '0xtx', confirmed: false, raw: '0x00' }]
        };

        const res = await store.advanceLocked(row, db);
        expect(res.success).toBe(true);
        expect(enqueueSpy).toHaveBeenCalledWith(db, 15, 'KYC_VERIFIED');
        expect(enqueueSpy).toHaveBeenCalledWith(db, 4, 'REFERRAL_KYC_VERIFIED');
    });

    describe('publicationController.createPublication — Validación Real de Cobertura V6 y Reservas', () => {
        function buildControllerFixture({
            category = 'request',
            blueCost = 50,
            slots = 1,
            maxRepeat = 1,
            commissionPct = '5',
            creditCapacity = '100.0',
            blueAvailable = '0.0',
            blueParking = '0.0',
            onChainFeeBps = 500,
            maxPayment = '100000',
            omitPaymentTerms = false,
            transactionClient = null,
            alreadyLocked = '0',
            authorId = 8,
            responsibleUserId = 8,
            walletAddress = '0x375fccc338df9b0d654449cc7688d763f54f96a8',
            auditSuccess = true
        } = {}) {
            const queries = [];
            const client = {
                query: jest.fn(async (sql, params) => {
                    queries.push({ sql, params });
                    if (transactionClient && (
                        ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql.trim()) ||
                        sql.includes('SELECT red_balance, liquid_blue_balance, web3_wallet_address FROM users') ||
                        sql.includes('FROM web3_escrow_holds') || sql.includes('INSERT INTO web3_escrow_holds')
                    )) return transactionClient.query(sql, params);
                    if (sql.includes('FROM app_settings')) {
                        return {
                            rows: [
                                { setting_key: 'allow_new_publications', setting_value: 'true' },
                                { setting_key: 'allow_request_publications', setting_value: 'true' },
                                { setting_key: 'allow_sell_publications', setting_value: 'true' },
                                { setting_key: 'allow_donation_publications', setting_value: 'true' },
                                { setting_key: 'pre_launch_mode_enabled', setting_value: 'false' },
                                { setting_key: 'platform_commission_percentage', setting_value: commissionPct }
                            ]
                        };
                    }
                    if (sql.includes('FROM users WHERE referral_code = $1')) {
                        return { rows: [{ id: 55, username: 'Beneficiario', referral_code: 'BEN55', web3_wallet_address: '0x0000000000000000000000000000000000000055' }], rowCount: 1 };
                    }
                    if (sql.includes('FROM users WHERE username = $1')) {
                        return { rows: [{ id: authorId, is_verified: true, web3_wallet_address: walletAddress }] };
                    }
                    if (sql.includes('SELECT red_balance, liquid_blue_balance, web3_wallet_address FROM users')) {
                        return { rows: [{ red_balance: '0', liquid_blue_balance: '0', web3_wallet_address: walletAddress }] };
                    }
                    if (sql.includes('FROM web3_escrow_holds')) {
                        return { rows: [{ total_locked: alreadyLocked }] };
                    }
                    if (sql.includes('INSERT INTO publications')) {
                        return { rows: [{ id: 999 }] };
                    }
                    return { rows: [], rowCount: 1 };
                }),
                release: jest.fn()
            };
            const pool = { connect: jest.fn(async () => client), query: client.query };

            jest.doMock('../src/config/db', () => pool);
            jest.doMock('../src/services/publicationKyc', () => ({
                requirePublicationKyc: jest.fn(async () => true)
            }));
            jest.doMock('../src/services/publicationService', () => ({
                getDebtResponsibleUserById: jest.fn(async () => ({ user_id: responsibleUserId })),
                resolveRepeatCooldownHours: jest.fn(() => 24)
            }));
            jest.doMock('../src/services/v6ChainBridge', () => ({
                activeV6Config: jest.fn(() => ({ epoch: 'V6_DEMO', chainId: '11155420' }))
            }));
            jest.doMock('../src/services/web3BridgeService', () => ({
                getUserAuditDetailed: jest.fn(async () => auditSuccess
                    ? { success: true, blueAvailable,
                        paymentTerms: omitPaymentTerms ? undefined : { commissionBps: String(onChainFeeBps), maxPayment },
                        credit: { availableCapacity: creditCapacity,
                            paymentCapacity: require('ethers').formatUnits(parseUnits(creditCapacity, 6) + parseUnits(blueAvailable, 6) + parseUnits(blueParking, 6), 6) } }
                    : { success: false, error: 'RPC down' })
            }));
            jest.doMock('../src/services/auditService', () => ({
                logAuditEvent: jest.fn(async () => {})
            }));
            jest.doMock('../src/services/notificationService', () => ({
                sendPushNotificationToAll: jest.fn(async () => {}),
                sendNotificationToAll: jest.fn(async () => {})
            }));

            const routes = {};
            const mockRouter = {
                get: jest.fn(),
                put: jest.fn(),
                delete: jest.fn(),
                patch: jest.fn(),
                post: jest.fn((path, ...handlers) => {
                    routes[path] = handlers[handlers.length - 1];
                })
            };
            const registerController = require('../src/controllers/publicationController');
            const noopMw = () => (_req, _res, next) => next();
            registerController(mockRouter, pool, noopMw, noopMw, jest.fn(async () => {}));
            const createPublication = routes['/publish'];

            const req = {
                user: { userId: authorId, username: 'TestUser' },
                body: {
                    title: 'Tarea de prueba',
                    description: 'Descripción válida para prueba',
                    blueCost: category === 'request' ? blueCost : undefined,
                    blueSell: category === 'sell' ? blueCost : undefined,
                    goalAmount: category === 'donation' ? blueCost : undefined,
                    beneficiaryReferralCode: category === 'donation' ? 'BEN55' : undefined,
                    publicationType: category,
                    availableSlots: slots,
                    maxRepeatPerUser: maxRepeat,
                    allowRepeatParticipation: maxRepeat > 1,
                    authorUsername: 'TestUser'
                }
            };
            const res = {
                statusCode: 200,
                body: null,
                status(code) { this.statusCode = code; return this; },
                json(payload) { this.body = payload; return this; }
            };
            return { controller: { createPublication }, req, res, queries };
        }

        test('acepta BLUE en parking para una publicación con pago mixto', async () => {
            const { controller, req, res } = buildControllerFixture({
                blueCost: 50, creditCapacity: '0', blueAvailable: '0', blueParking: '52.5'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
        });

        test.each(['1junk', '1.0000001', 'Infinity', '-1', '1e2'])('rechaza importe ambiguo %s sin reservar capacidad', async blueCost => {
            const { controller, req, res, queries } = buildControllerFixture({ blueCost });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(400);
            expect(queries.some(q => q.sql.includes('INSERT INTO publications'))).toBe(false);
        });

        test.each(['2x', '1.5', 0, '2147483648'])('rechaza cupos inválidos %s', async slots => {
            const { controller, req, res, queries } = buildControllerFixture({ slots });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(400);
            expect(queries.some(q => q.sql.includes('INSERT INTO web3_escrow_holds'))).toBe(false);
        });

        test('rechaza repetición fraccionaria sin truncarla', async () => {
            const { controller, req, res } = buildControllerFixture({ maxRepeat: 2.5 });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(400);
        });

        test('persiste precio y base idénticos con seis decimales', async () => {
            const { controller, req, res, queries } = buildControllerFixture({ blueCost: '1,234567' });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
            const inserted = queries.find(q => q.sql.includes('INSERT INTO publications'));
            expect(inserted.params[2]).toBe('1.234567');
            expect(inserted.params[3]).toBe('1.234567');
        });

        const localPostgresTest = process.env.WINTON_LOCAL_PG_TEST === '1' ? test : test.skip;
        localPostgresTest('20 publicaciones simultáneas de tutelados comparten capacidad real PostgreSQL sin sobrerreservar', async () => {
            const { Client } = require('pg');
            const options = { host: '127.0.0.1', port: 55471, user: 'v6test', database: 'postgres' };
            const admin = new Client(options);
            const clients = [];
            await admin.connect();
            const schema = `publication_race_${process.pid}_${Date.now()}`;
            let created = false;
            try {
                const directory = (await admin.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\', '/');
                expect(directory).toMatch(/\/v6-pg-isolated$/);
                await admin.query(`CREATE SCHEMA ${schema}`);
                created = true;
                await admin.query(`SET search_path TO ${schema}`);
                await admin.query('CREATE TABLE publications(base_blue_cost NUMERIC(15,4),goal_amount NUMERIC(15,4))');
                await admin.query('INSERT INTO publications VALUES(1.2345,10)');
                const precisionMigration = require('../migrations/131_publication_base_precision');
                await precisionMigration.up(admin);
                await precisionMigration.up(admin);
                await admin.query('INSERT INTO publications VALUES(1.234567,10.000001)');
                const prices = (await admin.query('SELECT * FROM publications ORDER BY base_blue_cost')).rows;
                expect(prices[0].base_blue_cost).toBe('1.234500');
                expect(prices[1].base_blue_cost).toBe('1.234567');
                expect(prices[1].goal_amount).toBe('10.000001');
                await admin.query(`CREATE TABLE ${schema}.users(id INTEGER PRIMARY KEY, red_balance NUMERIC, liquid_blue_balance NUMERIC, web3_wallet_address TEXT)`);
                await admin.query(`INSERT INTO ${schema}.users VALUES(10,0,0,'0x375fccc338df9b0d654449cc7688d763f54f96a8')`);
                await admin.query(`CREATE TABLE ${schema}.web3_escrow_holds(publication_id INTEGER,author_id INTEGER,responsible_user_id INTEGER,amount_locked NUMERIC(30,6),commission_rate_locked NUMERIC,status TEXT)`);
                const cases = [];
                for (let i = 0; i < 20; i++) {
                    const db = new Client(options);
                    await db.connect();
                    clients.push(db);
                    await db.query(`SET search_path TO ${schema}`);
                    jest.resetModules();
                    cases.push(buildControllerFixture({ transactionClient: db, authorId: i + 20, responsibleUserId: 10 }));
                }
                await Promise.all(cases.map(c => c.controller.createPublication(c.req, c.res)));
                expect(cases.filter(c => c.res.statusCode === 201)).toHaveLength(1);
                expect(cases.filter(c => c.res.statusCode === 402)).toHaveLength(19);
                const result = (await admin.query(`SELECT COUNT(*) AS count,SUM(amount_locked) AS total FROM ${schema}.web3_escrow_holds`)).rows[0];
                expect(result.count).toBe('1');
                expect(result.total).toBe('52.500000');
            } finally {
                await Promise.all(clients.map(c => c.end()));
                if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
                await admin.end();
            }
        }, 30000);

        test.each([
            [{ onChainFeeBps: -1 }, 503],
            [{ onChainFeeBps: 10001 }, 503],
            [{ omitPaymentTerms: true }, 503],
            [{ maxPayment: '49.999999' }, 402]
        ])('falla cerrado si términos V6 no permiten pago %j', async (options, status) => {
            const { controller, req, res, queries } = buildControllerFixture(options);
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(status);
            expect(queries.some(q => q.sql.includes('INSERT INTO publications'))).toBe(false);
        });

        test('usa comisión contractual y trunca igual que PaymentEngine al sexto decimal', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                blueCost: '0.000001', creditCapacity: '0.000001', commissionPct: '99', onChainFeeBps: 500
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
            const hold = queries.find(q => q.sql.includes('INSERT INTO web3_escrow_holds'));
            expect(hold.params[3]).toBe('0.000001');
            expect(hold.params[4]).toBe(5);
        });

        test('rechaza con 402 cuando capacidad=0, BLUE=100 y reservas=100 (sin doble conteo de BLUE)', async () => {
            const { controller, req, res } = buildControllerFixture({
                category: 'request',
                blueCost: 10,
                creditCapacity: '0.0',
                blueAvailable: '100.0',
                alreadyLocked: '100.0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(402);
            expect(res.body.message).toMatch(/Fondos Insuficientes/i);
        });

        test('permite publicar request cuando la capacidad V6 confirmada (100) cubre coste + comisión (52.5)', async () => {
            const { controller, req, res } = buildControllerFixture({
                category: 'request',
                blueCost: 50,
                commissionPct: '5',
                creditCapacity: '100.0',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
        });

        test('consulta reservas por COALESCE(responsible_user_id, author_id) para tutelados y bloquea al segundo tutelado si el tutor excede capacidad', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                category: 'request',
                blueCost: 50,
                commissionPct: '5',
                creditCapacity: '100.0',
                blueAvailable: '0.0',
                alreadyLocked: '52.5',
                authorId: 22,
                responsibleUserId: 10
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(402);
            const escrowQuery = queries.find(q => q.sql.includes('FROM web3_escrow_holds'));
            expect(escrowQuery.sql).toContain('COALESCE(responsible_user_id, author_id) = $1');
            expect(escrowQuery.params).toEqual([10]);
        });

        test('no bloquea publicaciones de venta (sell) aunque el autor tenga límite RED 0', async () => {
            const { controller, req, res } = buildControllerFixture({
                category: 'sell',
                blueCost: 50,
                creditCapacity: '0.0',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
        });

        test('falla cerrado con 503 si la auditoría on-chain V6 no responde (nunca cae a SQL)', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                category: 'request',
                blueCost: 10,
                auditSuccess: false
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(503);
            expect(queries.some(q => q.sql.includes('INSERT INTO publications'))).toBe(false);
        });

        test('falla cerrado con 412 si el responsable no tiene billetera Web3 activada', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                category: 'request',
                blueCost: 10,
                walletAddress: null
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(412);
            expect(queries.some(q => q.sql.includes('INSERT INTO publications'))).toBe(false);
        });

        test('precisión exacta al 6.º decimal con múltiples cupos y repetición sin sobre-reservar (3 cupos x 10 + 5% = 31.500000 aunque maxRepeat=2)', async () => {
            // Cada aceptación (incluso repetida) descuenta 1 de available_slots;
            // maxRepeat solo acota cuántas veces participa un mismo usuario dentro de esos 3 cupos totales.
            const failCase = buildControllerFixture({
                category: 'request',
                blueCost: 10,
                slots: 3,
                maxRepeat: 2,
                commissionPct: '5',
                creditCapacity: '31.499999',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await failCase.controller.createPublication(failCase.req, failCase.res);
            expect(failCase.res.statusCode).toBe(402);

            jest.resetModules();
            const passCase = buildControllerFixture({
                category: 'request',
                blueCost: 10,
                slots: 3,
                maxRepeat: 2,
                commissionPct: '5',
                creditCapacity: '31.500000',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await passCase.controller.createPublication(passCase.req, passCase.res);
            expect(passCase.res.statusCode).toBe(201);
            const holdInsert = passCase.queries.find(q => q.sql.includes('INSERT INTO web3_escrow_holds'));
            expect(holdInsert.params[3]).toBe('31.5');
        });

        test('regresión Demo @Test8: solicitud repetible (1 BLUE, 10 cupos, maxRepeat=2, 5% comisión) reserva 10.5 y no 21.0', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                category: 'request',
                blueCost: 1,
                slots: 10,
                maxRepeat: 2,
                commissionPct: '5',
                creditCapacity: '100.0',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
            const holdInsert = queries.find(q => q.sql.includes('INSERT INTO web3_escrow_holds'));
            expect(holdInsert).toBeDefined();
            expect(holdInsert.params[3]).toBe('10.5');
        });

        test('cobertura mixta exacta (40 capacidad + 60 BLUE libre - 47.5 reservas = 52.5 disponible)', async () => {
            const passCase = buildControllerFixture({
                category: 'request',
                blueCost: 50,
                commissionPct: '5',
                creditCapacity: '40.0',
                blueAvailable: '60.0',
                alreadyLocked: '47.5'
            });
            await passCase.controller.createPublication(passCase.req, passCase.res);
            expect(passCase.res.statusCode).toBe(201);

            jest.resetModules();
            const failCase = buildControllerFixture({
                category: 'request',
                blueCost: 50.000001,
                commissionPct: '5',
                creditCapacity: '40.0',
                blueAvailable: '60.0',
                alreadyLocked: '47.5'
            });
            await failCase.controller.createPublication(failCase.req, failCase.res);
            expect(failCase.res.statusCode).toBe(402);
        });

        test('no bloquea campañas de donación (donation) aunque el autor tenga límite RED 0', async () => {
            const { controller, req, res } = buildControllerFixture({
                category: 'donation',
                blueCost: 500,
                creditCapacity: '0.0',
                blueAvailable: '0.0',
                alreadyLocked: '0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(201);
        });

        test('rechaza con 400 si maxRepeatPerUser supera availableSlots en solicitud repetible', async () => {
            const { controller, req, res, queries } = buildControllerFixture({
                category: 'request',
                blueCost: 1,
                slots: 3,
                maxRepeat: 4,
                creditCapacity: '100.0'
            });
            await controller.createPublication(req, res);
            expect(res.statusCode).toBe(400);
            expect(queries.some(q => q.sql.includes('INSERT INTO publications'))).toBe(false);
        });
    });
});
