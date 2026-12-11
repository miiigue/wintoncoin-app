'use strict';

/**
 * Pruebas unitarias de endurecimiento CODEX-257:
 * - Clasificación estricta de HTTP 409 (`SIGNER_LOCK_BUSY` vs 409 de negocio/write-gate).
 * - Lista blanca estricta de mensajes en pasos automáticos (cero exposición de texto crudo RPC).
 * - Finalidad rápida restringida a época explícita V6_DEMO + `accountActivation`, conservando `safe`
 *   para operaciones críticas y cualquier red no Demo (`chainId: 10`).
 * - Pruebas de estado `pending` (confirmaciones insuficientes) y reorg en `chainConfirmation`.
 */
describe('CODEX-257: RecoverableAccounts contention, allowlist, Demo epoch scoping & finality guards', () => {
    afterEach(() => {
        jest.dontMock('../src/config/db');
        jest.dontMock('../src/services/marketplaceDeployment');
        jest.dontMock('../src/services/chainOperationStore');
        jest.dontMock('../src/services/legacyMigrationExecution');
        jest.dontMock('../src/middleware/authMiddleware');
        jest.dontMock('../src/middleware/adminSession');
        jest.dontMock('../src/services/recoverableAccounts');
        jest.resetModules();
        jest.clearAllMocks();
    });

    function buildAccountRow(overrides = {}) {
        return {
            id: 'op-test5-001',
            user_id: 5,
            kind: 'accountActivation',
            state: 'prepared',
            steps: [],
            payload: {
                manifestHash: 'manifest-demo-v6',
                account: '0x0000000000000000000000000000000000000005',
                plan: [
                    { label: 'Registrar dispositivo', userSignature: false },
                    { label: 'Crear cuenta permanente', userSignature: false }
                ]
            },
            ...overrides
        };
    }

    test('activationStatus devuelve busy SOLO ante 409 con code=SIGNER_LOCK_BUSY', async () => {
        const { SIGNER_LOCK_BUSY_CODE } = require('../src/services/chainOperationStore');
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow({ state: 'pending', steps: [{ hash: '0xabc', confirmed: false }] });
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => {
                throw Object.assign(new Error('Ya hay una operación en curso. Espera su confirmación.'), {
                    status: 409,
                    code: SIGNER_LOCK_BUSY_CODE
                });
            })
        };

        const out = await svc.activationStatus(5, row.id);
        expect(out.busy).toBe(true);
        expect(out.code).toBe(SIGNER_LOCK_BUSY_CODE);
        expect(out.retryAfterMs).toBe(4000);
        expect(out.requiresSignature).toBe(false);
        expect(out.state).toBe('pending');
        expect(out.message).toMatch(/Otra operación de la red está confirmándose/);
    });

    test('activationStatus propaga fail-closed cualquier otro 409 (negocio / write gate / conflicto sin SIGNER_LOCK_BUSY)', async () => {
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow({ state: 'pending' });
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => {
                throw Object.assign(new Error('Conflicto de negocio en operación.'), {
                    status: 409,
                    code: 'ECONOMIC_WRITE_GATE_CONFLICT'
                });
            })
        };

        await expect(svc.activationStatus(5, row.id)).rejects.toMatchObject({
            status: 409,
            code: 'ECONOMIC_WRITE_GATE_CONFLICT'
        });
    });

    test('una operación pendiente del relayer compartido bloquea un paso nuevo sin firmar ni emitir otra transacción', async () => {
        const {ChainOperationStore,SIGNER_QUEUE_BLOCKED_CODE}=require('../src/services/chainOperationStore');
        const row={id:'operation-test5',user_id:5,chain_id:'11155420',sender:'0x0000000000000000000000000000000000000001',
            resource_key:'account:test5',state:'prepared',kind:'accountActivation',steps:[],payload:{planLength:4}};
        const blockingId='operation-other-user';
        const client={query:jest.fn(async(sql)=>{
            if(sql.includes('pg_try_advisory_lock'))return {rows:[{acquired:true}]};
            if(sql.includes('pg_advisory_unlock'))return {rows:[{pg_advisory_unlock:true}]};
            if(sql.includes('state IN (\'pending\',\'conflict\')'))return {rows:[{id:blockingId}],rowCount:1};
            throw new Error('unexpected SQL');
        }),release:jest.fn()};
        const pool={connect:jest.fn(async()=>client)};
        const store=new ChainOperationStore(pool,{});
        store.get=jest.fn(async()=>row);
        store.ensureBroadcastAllowed=jest.fn(async()=>({allowed:true}));
        const build=jest.fn();
        const log=jest.spyOn(console,'warn').mockImplementation(()=>{});

        await expect(store.authorize(row.id,row.user_id,build)).rejects.toMatchObject({status:409,code:SIGNER_QUEUE_BLOCKED_CODE});
        expect(build).not.toHaveBeenCalled();
        expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE chain_operations SET steps='),expect.anything());
        expect(log).toHaveBeenCalledWith('[CHAIN_OPERATION] signer queue blocked',{
            operationId:row.id,blockingOperationId:blockingId
        });
        expect(client.release).toHaveBeenCalled();
        log.mockRestore();
    });

    test('activationStatus informa código seguro de cola bloqueada y solo su propio identificador', async () => {
        const {RecoverableAccounts}=require('../src/services/recoverableAccounts');
        const {SIGNER_QUEUE_BLOCKED_CODE}=require('../src/services/chainOperationStore');
        const svc=new RecoverableAccounts({}, {}, {chainId:'11155420',hash:'manifest-demo-v6',contracts:{}});
        const row=buildAccountRow();
        svc.store={get:jest.fn(async()=>row),reconcile:jest.fn(async()=>({success:false,state:'prepared',requiresSignature:false}))};
        svc.activate=jest.fn(async()=>{throw Object.assign(new Error('other account operation id must remain private'),{
            status:409,code:SIGNER_QUEUE_BLOCKED_CODE
        });});
        const log=jest.spyOn(console,'warn').mockImplementation(()=>{});
        await expect(svc.activationStatus(5,row.id)).rejects.toMatchObject({
            status:409,code:SIGNER_QUEUE_BLOCKED_CODE,operationId:row.id
        });
        expect(log).toHaveBeenCalledWith('[RECOVERABLE_ACCOUNTS] Fallo en paso automático (fail-closed):',SIGNER_QUEUE_BLOCKED_CODE);
        log.mockRestore();
    });

    test('activationStatus difiere un nonce pendiente sin convertirlo en conflicto definitivo', async () => {
        const {RecoverableAccounts}=require('../src/services/recoverableAccounts');
        const svc=new RecoverableAccounts({}, {}, {chainId:'11155420',hash:'manifest-demo-v6',contracts:{}});
        const row=buildAccountRow();
        svc.store={get:jest.fn(async()=>row),reconcile:jest.fn(async()=>({success:false,state:'prepared',requiresSignature:false}))};
        svc.activate=jest.fn(async()=>{throw Object.assign(new Error('RPC_PRIVATE_URL'),{status:409,code:'SIGNER_NONCE_PENDING'});});
        const log=jest.spyOn(console,'warn').mockImplementation(()=>{});
        const result=await svc.activationStatus(5,row.id);
        expect(result).toMatchObject({deferred:true,deferredCode:'SIGNER_NONCE_PENDING'});
        expect(JSON.stringify(result)).not.toContain('RPC_PRIVATE_URL');
        log.mockRestore();
    });

    test('la ruta revela solo código permitido y referencia propia, nunca códigos arbitrarios', async () => {
        const express=require('express');
        const request=require('supertest');
        let mockThrown;
        jest.doMock('../src/middleware/authMiddleware',()=>({authenticateToken:(req,_res,next)=>{req.user={userId:5};next();}}));
        jest.doMock('../src/middleware/adminSession',()=>({trustedOrigin:()=>true}));
        jest.doMock('../src/services/recoverableAccounts',()=>({RecoverableAccounts:class {
            async activationStatus(){throw mockThrown;}
            async activate(){throw mockThrown;}
        }}));
        const app=express();
        app.use('/api/me/account',require('../src/routes/recoverableAccountRoutes'));
        const ownId='11111111-1111-4111-8111-111111111111';
        mockThrown=Object.assign(new Error('https://admin:secret@rpc.internal/path'),{
            status:409,code:'SIGNER_QUEUE_BLOCKED',operationId:ownId
        });
        const safe=await request(app).get('/api/me/account/activation/'+ownId);
        expect(safe.status).toBe(409);
        expect(safe.body).toMatchObject({code:'SIGNER_QUEUE_BLOCKED',operationId:ownId});
        expect(JSON.stringify(safe.body)).not.toContain('rpc.internal');
        expect(JSON.stringify(safe.body)).not.toContain('secret');
        mockThrown=Object.assign(new Error('https://admin:secret@rpc.internal/path'),{
            status:409,code:'RPC_https://secret@example.invalid/key',operationId:'22222222-2222-4222-8222-222222222222'
        });
        const unsafe=await request(app).get('/api/me/account/activation/'+ownId);
        expect(unsafe.status).toBe(409);
        expect(unsafe.body.code).toBeUndefined();
        expect(unsafe.body.operationId).toBe(ownId);
        expect(JSON.stringify(unsafe.body)).not.toContain('rpc.internal');
        expect(JSON.stringify(unsafe.body)).not.toContain('secret');
        expect(JSON.stringify(unsafe.body)).not.toContain('22222222');
        mockThrown=Object.assign(new Error('postgres://admin:secret@db.internal/winton'),{status:503,code:'RPC_SECRET'});
        const post=await request(app).post('/api/me/account/activation/'+ownId).send({});
        expect(post.status).toBe(503);
        expect(post.body).toMatchObject({success:false,operationId:ownId});
        expect(post.body.code).toBeUndefined();
        expect(JSON.stringify(post.body)).not.toContain('secret');
        expect(JSON.stringify(post.body)).not.toContain('db.internal');
    });

    test('activationStatus propaga fail-closed errores 500 inesperados de reconcile', async () => {
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => {
                throw Object.assign(new Error('DB connection lost'), { status: 500 });
            })
        };

        await expect(svc.activationStatus(5, row.id)).rejects.toThrow('DB connection lost');
    });

    test('activationStatus usa lista blanca estricta para 402/429/503 en pasos automáticos y nunca filtra texto crudo de RPC', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => ({ success: false, state: 'prepared', requiresSignature: false }))
        };
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('SENSITIVE_RPC_URL=https://secret.alchemy.com/key123 insufficient funds'), { status: 402 });
        });

        const out = await svc.activationStatus(5, row.id);
        expect(out.deferred).toBe(true);
        expect(out.deferredCode).toBe('402');
        expect(out.retryAfterMs).toBe(5000);
        expect(out.message).toContain('patrocinio de gas');
        expect(out.message).not.toContain('SENSITIVE_RPC_URL');
        expect(out.message).not.toContain('alchemy');
        // El log también queda sanitizado al código seguro
        expect(warnSpy).toHaveBeenCalledWith('[RECOVERABLE_ACCOUNTS] Paso automático diferido:', 402);
        warnSpy.mockRestore();
    });

    test('durableAdministration.reconcile acelera SOLO accountActivation en época explícita V6_DEMO (11155420) y mantiene safe para el resto', async () => {
        const storeCalls = [];
        const destroy = jest.fn();
        jest.doMock('../src/config/db', () => ({ query: jest.fn() }));
        jest.doMock('../src/services/marketplaceDeployment', () => ({
            provider: jest.fn(() => ({ destroy })),
            configuration: jest.fn(() => ({ chainId: '11155420', epoch: 'V6_DEMO' }))
        }));
        jest.doMock('../src/services/chainOperationStore', () => ({
            ChainOperationStore: jest.fn((_pool, _rpc, opts) => ({
                sweep: jest.fn(async (limit, filter) => {
                    storeCalls.push({ opts: opts || {}, limit: limit ?? 25, filter: filter || null });
                    return { checked: 1, confirmed: 1 };
                })
            })),
            locked: jest.fn(),
            publicResult: jest.fn(),
            error: jest.fn()
        }));
        jest.doMock('../src/services/legacyMigrationExecution', () => ({
            sweep: jest.fn(async () => ({ migrated: 0 }))
        }));

        const { reconcile } = require('../src/services/durableAdministration');
        const res = await reconcile();
        expect(res.fastActivation).toEqual({ checked: 1, confirmed: 1 });
        expect(storeCalls).toEqual([
            { opts: { finality: null, confirmations: 2 }, limit: 25, filter: { kinds: ['accountActivation'] } },
            { opts: {}, limit: 25, filter: { excludeKinds: ['accountActivation'] } }
        ]);
        expect(destroy).toHaveBeenCalledTimes(1);
    });

    test('durableAdministration.reconcile NUNCA usa finalidad rápida en red no Demo (chainId 10) ni sin época V6_DEMO', async () => {
        for (const cfg of [
            { chainId: '10', epoch: 'V6_MAINNET' },
            { chainId: '11155420', epoch: 'V5_LEGACY' }
        ]) {
            jest.resetModules();
            const storeCalls = [];
            const destroy = jest.fn();
            jest.doMock('../src/config/db', () => ({ query: jest.fn() }));
            jest.doMock('../src/services/marketplaceDeployment', () => ({
                provider: jest.fn(() => ({ destroy })),
                configuration: jest.fn(() => cfg)
            }));
            jest.doMock('../src/services/chainOperationStore', () => ({
                ChainOperationStore: jest.fn((_pool, _rpc, opts) => ({
                    sweep: jest.fn(async (limit, filter) => {
                        storeCalls.push({ opts: opts || {}, limit: limit ?? 25, filter: filter || null });
                        return { checked: 0, confirmed: 0 };
                    })
                })),
                locked: jest.fn(),
                publicResult: jest.fn(),
                error: jest.fn()
            }));
            jest.doMock('../src/services/legacyMigrationExecution', () => ({
                sweep: jest.fn(async () => ({ migrated: 0 }))
            }));

            const { reconcile } = require('../src/services/durableAdministration');
            const res = await reconcile();
            expect(res.fastActivation).toEqual({ checked: 0, confirmed: 0 });
            expect(storeCalls).toEqual([{ opts: {}, limit: 25, filter: null }]);
            expect(destroy).toHaveBeenCalledTimes(1);
        }
    });

    test('chainConfirmation mantiene pending con <2 confirmaciones y rechaza confirmación ante reorg (blockHash distinto)', async () => {
        const { confirmedReceipt } = require('../src/services/chainConfirmation');
        const txHash = '0x' + 'a'.repeat(64);

        // Caso 1: solo 1 confirmación (receipt en bloque 100, head 'latest' en 100) -> pending (null)
        const pendingRpc = {
            getTransactionReceipt: jest.fn(async () => ({ status: 1, blockNumber: 100, blockHash: '0xhash100' })),
            getBlock: jest.fn(async tag => tag === 'latest' || tag === 100 ? { number: 100, hash: '0xhash100' } : null)
        };
        const rPending = await confirmedReceipt(pendingRpc, txHash, { finality: null, confirmations: 2 });
        expect(rPending).toBeNull();

        // Caso 2: 2+ confirmaciones pero hubo reorg (bloque canónico 100 tiene hash diferente) -> NO confirma (null)
        const reorgRpc = {
            getTransactionReceipt: jest.fn(async () => ({ status: 1, blockNumber: 100, blockHash: '0xorphan100' })),
            getBlock: jest.fn(async tag => {
                if (tag === 'latest' || tag === 105) return { number: 105, hash: '0xhead105' };
                if (tag === 100) return { number: 100, hash: '0xcanonical100' };
                return null;
            })
        };
        const rReorg = await confirmedReceipt(reorgRpc, txHash, { finality: null, confirmations: 2 });
        expect(rReorg).toBeNull();

        // Caso 3: 2+ confirmaciones y bloque canónico + ancla coinciden -> confirma recibo
        const okRpc = {
            getTransactionReceipt: jest.fn(async () => ({ status: 1, blockNumber: 100, blockHash: '0xcanonical100' })),
            getBlock: jest.fn(async tag => {
                if (tag === 'latest' || tag === 102) return { number: 102, hash: '0xhead102' };
                if (tag === 100) return { number: 100, hash: '0xcanonical100' };
                return null;
            })
        };
        const rOk = await confirmedReceipt(okRpc, txHash, { finality: null, confirmations: 2 });
        expect(rOk).toEqual({ status: 1, blockNumber: 100, blockHash: '0xcanonical100' });
    });

    test('CODEX-258: selección SQL con doble simulado (fakePool) en V6_DEMO NO re-selecciona accountActivation pending (<2 confirmaciones) en el barrido safe', async () => {
        const sqlQueries = [];
        const reconciledCalls = [];
        const fakeDbRows = [
            { id: 'op-act-pending', kind: 'accountActivation', state: 'pending' },
            { id: 'op-credit-pending', kind: 'setCreditLimit', state: 'pending' }
        ];
        const fakePool = {
            query: jest.fn(async (sql, params) => {
                sqlQueries.push({ sql, params });
                let filtered = fakeDbRows.filter(r => r.state === 'pending');
                if (/AND kind=ANY\(\$5::text\[\]\)/.test(sql)) {
                    filtered = filtered.filter(r => params[4].includes(r.kind));
                }
                if (/AND NOT \(kind=ANY\(\$5::text\[\]\)\)/.test(sql)) {
                    filtered = filtered.filter(r => !params[4].includes(r.kind));
                }
                return { rows: filtered.map(r => ({ id: r.id })), rowCount: filtered.length };
            })
        };
        const destroy = jest.fn();
        jest.doMock('../src/config/db', () => fakePool);
        jest.doMock('../src/services/marketplaceDeployment', () => ({
            provider: jest.fn(() => ({ destroy })),
            configuration: jest.fn(() => ({ chainId: '11155420', epoch: 'V6_DEMO' }))
        }));
        jest.doMock('../src/services/legacyMigrationExecution', () => ({
            sweep: jest.fn(async () => ({ migrated: 0 }))
        }));

        const { ChainOperationStore } = require('../src/services/chainOperationStore');
        const reconcileSpy = jest.spyOn(ChainOperationStore.prototype, 'reconcile').mockImplementation(async function (id) {
            reconciledCalls.push({ id, finality: this.finality, confirmations: this.confirmations });
            // op-act-pending sigue con <2 confirmaciones -> permanece pending (success: false)
            return { success: id === 'op-credit-pending', state: id === 'op-credit-pending' ? 'confirmed' : 'pending' };
        });

        const { reconcile } = require('../src/services/durableAdministration');
        const out = await reconcile();

        // Dos consultas SQL estrictamente disjuntas
        expect(sqlQueries).toHaveLength(2);
        expect(sqlQueries[0].sql).toMatch(/AND kind=ANY\(\$5::text\[\]\)/);
        expect(sqlQueries[0].params[4]).toEqual(['accountActivation']);
        expect(sqlQueries[1].sql).toMatch(/AND NOT \(kind=ANY\(\$5::text\[\]\)\)/);
        expect(sqlQueries[1].params[4]).toEqual(['accountActivation']);

        // op-act-pending SOLO se procesa una vez con finalidad rápida (2 confs) y NUNCA en el barrido safe
        expect(reconciledCalls).toEqual([
            { id: 'op-act-pending', finality: null, confirmations: 2 },
            { id: 'op-credit-pending', finality: 'safe', confirmations: 2 }
        ]);
        expect(out.fastActivation).toEqual({ checked: 1, confirmed: 0 });
        expect(out.checked).toBe(1);
        expect(out.confirmed).toBe(1);
        expect(destroy).toHaveBeenCalledTimes(1);
        reconcileSpy.mockRestore();
    });

    test('CODEX-258: activationStatus propaga fail-closed un 409 no-lock dentro de this.activate() con mensaje y log sanitizados', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => ({ success: false, state: 'prepared', requiresSignature: false }))
        };
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('INTERNAL_RPC_LEAK write gate blocked for 0xdeadbeef'), {
                status: 409,
                code: 'ECONOMIC_WRITE_GATE_CONFLICT'
            });
        });

        await expect(svc.activationStatus(5, row.id)).rejects.toMatchObject({
            status: 409,
            code: 'ECONOMIC_WRITE_GATE_CONFLICT'
        });
        // Verifica que ni la excepción ni el log expongan texto crudo interno
        await svc.activationStatus(5, row.id).catch(err => {
            expect(err.message).not.toContain('INTERNAL_RPC_LEAK');
            expect(err.message).not.toContain('0xdeadbeef');
        });
        expect(warnSpy).toHaveBeenCalledWith(
            '[RECOVERABLE_ACCOUNTS] Fallo en paso automático (fail-closed):',
            'ECONOMIC_WRITE_GATE_CONFLICT'
        );
        warnSpy.mockRestore();
    });

    test('CODEX-258: activationStatus propaga fail-closed un 500 dentro de this.activate() sin disfrazarlo de pendiente ni filtrar RPC/BD', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => ({ success: false, state: 'prepared', requiresSignature: false }))
        };
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('postgres://secret-user:secret-pass@db.internal:5432/winton'), { status: 500 });
        });

        await expect(svc.activationStatus(5, row.id)).rejects.toMatchObject({ status: 500 });
        await svc.activationStatus(5, row.id).catch(err => {
            expect(err.message).not.toContain('secret-pass');
            expect(err.message).not.toContain('db.internal');
        });
        expect(warnSpy).toHaveBeenCalledWith(
            '[RECOVERABLE_ACCOUNTS] Fallo en paso automático (fail-closed):',
            'ACTIVATION_AUTO_STEP_FAILED'
        );
        warnSpy.mockRestore();
    });

    test('CODEX-259: activationStatus reemplaza un err.code malicioso con URL/credencial por código público fijo tanto en excepción como en log', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { RecoverableAccounts } = require('../src/services/recoverableAccounts');
        const svc = new RecoverableAccounts({}, {}, { chainId: '11155420', hash: 'manifest-demo-v6', contracts: {} });
        const row = buildAccountRow();
        const maliciousCode = 'ERR_RPC_https://admin:super-secret-pass@rpc.internal.example/v2/key999';

        svc.store = {
            get: jest.fn(async () => row),
            reconcile: jest.fn(async () => ({ success: false, state: 'prepared', requiresSignature: false }))
        };

        // Caso 1: status 500 con err.code malicioso
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('raw rpc failure with https://user:pw@secret.host'), {
                status: 500,
                code: maliciousCode
            });
        });

        let caught500 = null;
        try {
            await svc.activationStatus(5, row.id);
        } catch (err) {
            caught500 = err;
        }
        expect(caught500).not.toBeNull();
        expect(caught500.status).toBe(500);
        expect(caught500.code).toBe('ACTIVATION_AUTO_STEP_FAILED');
        expect(caught500.code).not.toContain('super-secret-pass');
        expect(caught500.code).not.toContain('rpc.internal');
        expect(caught500.message).not.toContain('super-secret-pass');
        expect(caught500.message).not.toContain('secret.host');
        expect(warnSpy).toHaveBeenCalledWith(
            '[RECOVERABLE_ACCOUNTS] Fallo en paso automático (fail-closed):',
            'ACTIVATION_AUTO_STEP_FAILED'
        );

        // Caso 2: status 409 con err.code malicioso fuera de lista blanca
        warnSpy.mockClear();
        svc.activate = jest.fn(async () => {
            throw Object.assign(new Error('raw conflict with https://user:pw@secret.host'), {
                status: 409,
                code: maliciousCode
            });
        });

        let caught409 = null;
        try {
            await svc.activationStatus(5, row.id);
        } catch (err) {
            caught409 = err;
        }
        expect(caught409).not.toBeNull();
        expect(caught409.status).toBe(409);
        expect(caught409.code).toBe('ACTIVATION_AUTO_STEP_CONFLICT');
        expect(caught409.code).not.toContain('super-secret-pass');
        expect(caught409.message).not.toContain('secret.host');
        expect(warnSpy).toHaveBeenCalledWith(
            '[RECOVERABLE_ACCOUNTS] Fallo en paso automático (fail-closed):',
            'ACTIVATION_AUTO_STEP_CONFLICT'
        );
        const allLogText = warnSpy.mock.calls.flat().join(' ');
        expect(allLogText).not.toContain('super-secret-pass');
        expect(allLogText).not.toContain('rpc.internal');
        warnSpy.mockRestore();
    });
});
