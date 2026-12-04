'use strict';

const { expect } = require('chai');
const { randomBytes, randomUUID } = require('crypto');
const { Pool } = require('../../backend/node_modules/pg');
const { savePolicy, tick, retryIssue } = require('../../backend/src/services/creditPolicyJobs');

function fakeWallet(id) {
    return `0x${String(id).padStart(40, '0')}`;
}

(process.env.WINTON_MIGRATION_TEST_PORT ? describe : describe.skip)('Recuperación durable de políticas RED en PostgreSQL (CODEX-249)', function () {
    this.timeout(60000);

    let control;
    let pool;
    let schema;
    const openGate = { writeGate: { operationalStatus: async () => ({ enabled: true }) } };

    beforeEach(async () => {
        control = new Pool({
            host: '127.0.0.1',
            port: Number(process.env.WINTON_MIGRATION_TEST_PORT),
            user: 'review070',
            database: 'postgres',
            connectionTimeoutMillis: 5000
        });
        expect((await control.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\', '/')).to.match(/\/pg-review-070$/);
        schema = 'cpr249_' + randomBytes(6).toString('hex');
        await control.query(`CREATE SCHEMA ${schema}`);
        pool = new Pool({ ...control.options, options: `-c search_path=${schema}`, max: 8 });

        await pool.query(`
            CREATE TABLE users(
                id INTEGER PRIMARY KEY,
                web3_wallet_address TEXT,
                has_transaction_pin BOOLEAN,
                kyc_verified BOOLEAN,
                red_credit_limit_override NUMERIC,
                account_status TEXT DEFAULT 'active'
            );
            CREATE TABLE admin_users(id INTEGER PRIMARY KEY);
            CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TIMESTAMPTZ);
        `);
        await require('../../backend/migrations/116_durable_chain_operations').up(pool);
        await require('../../backend/migrations/117_payment_recovery_controls').up(pool);
        await require('../../backend/migrations/119_credit_policy_exponential_backoff').up(pool);
        await require('../../backend/migrations/121_recoverable_accounts').up(pool);
        await require('../../backend/migrations/133_credit_policy_evaluations').up(pool);
    });

    afterEach(async () => {
        if (pool) await pool.end();
        if (control) {
            await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            await control.end();
        }
    });

    async function seedUser(id, { state = 'active', backupAt = new Date(), override = null } = {}) {
        const wallet = fakeWallet(id);
        const identityId = randomUUID();
        await pool.query(
            'INSERT INTO users(id, web3_wallet_address, has_transaction_pin, kyc_verified, red_credit_limit_override) VALUES($1, $2, true, true, $3)',
            [id, wallet, override]
        );
        await pool.query("INSERT INTO account_identities(id, user_id, review_state) VALUES($1, $2, 'verified')", [identityId, id]);
        await pool.query(`
            INSERT INTO smart_accounts(identity_id, chain_id, address, passkey, recovery_address, manifest_hash, state, backup_confirmed_at)
            VALUES($1, '1337', $2, '{"owner":"0x1"}'::jsonb, '0x2', 'local-manifest', $3, $4)
        `, [identityId, wallet, state, backupAt]);
        return { id, wallet, identityId };
    }

    it('recupera 7 cuentas con ID <= cursor en múltiples lotes LIMIT 5 aunque job.updated_at avance', async () => {
        // 7 cuentas con IDs antiguos (1..7) aún en estado 'deployed' cuando corre la política global
        for (let id = 1; id <= 7; id++) {
            await seedUser(id, { state: 'deployed' });
        }
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const evaluated = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                evaluated.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };

        // El recorrido del cursor evalúa 1..7 mientras estaban 'deployed' y cierra el job en 'complete'
        await tick(pool, scorer, openGate);
        expect(evaluated).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
        expect((await pool.query('SELECT state, cursor_id FROM credit_policy_jobs')).rows[0]).to.deep.equal({ state: 'complete', cursor_id: 7 });

        // Todas pasan a 'active' después del cierre sin tocar backup_confirmed_at ni created_at
        await pool.query("UPDATE smart_accounts SET state = 'active'");

        // Primer tick ocioso: encola primer lote LIMIT 5 (1..5), moviendo job.updated_at a NOW()
        const recovered = [];
        const recoveryScorer = {
            syncCreditLimitOnChain: async id => {
                recovered.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };
        await tick(pool, recoveryScorer, openGate);
        const batch1 = (await pool.query("SELECT user_id FROM credit_policy_issues WHERE reason = 'ACTIVE_WALLET_POLICY_RECOVERY' ORDER BY user_id")).rows.map(r => r.user_id);
        expect(batch1).to.deep.equal([1, 2, 3, 4, 5]);

        // Procesamos las 5 incidencias del primer lote (1 por tick)
        for (let i = 0; i < 5; i++) {
            await tick(pool, recoveryScorer, openGate);
        }
        expect(recovered).to.deep.equal([1, 2, 3, 4, 5]);

        // Siguiente tick ocioso: debe encolar el segundo lote con las cuentas 6 y 7 (NO perderlas)
        await tick(pool, recoveryScorer, openGate);
        const allEnqueued = (await pool.query("SELECT user_id FROM credit_policy_issues WHERE reason = 'ACTIVE_WALLET_POLICY_RECOVERY' ORDER BY user_id")).rows.map(r => r.user_id);
        expect(allEnqueued).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);

        // Procesamos las cuentas 6 y 7 y confirmamos cierre limpio sin re-encolados extra
        await tick(pool, recoveryScorer, openGate);
        await tick(pool, recoveryScorer, openGate);
        await tick(pool, recoveryScorer, openGate);
        expect(recovered).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');
    });

    it('recupera una cuenta respaldada ANTES del cierre del job pero activada DESPUÉS (backup_confirmed_at viejo)', async () => {
        await seedUser(1, { state: 'deployed', backupAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                return { skipped: true, reason: 'wallet_not_active_yet' };
            }
        };

        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');

        // recoverableAccounts.status cambia state='active' sin modificar backup_confirmed_at ni created_at
        await pool.query("UPDATE smart_accounts SET state = 'active'");

        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 1]);
        expect((await pool.query("SELECT smart_account_state FROM credit_policy_evaluations WHERE user_id = 1")).rows[0].smart_account_state).to.equal('active');
    });

    it('recupera cuenta cuando el cursor avanza mientras estaba prepared y luego pasa a active', async () => {
        await seedUser(1, { state: 'prepared' });
        await seedUser(2, { state: 'active' });
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };

        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2]);

        // Solo la cuenta 1 pasa a active; la cuenta 2 ya fue evaluada en estado active y NO debe re-encolarse
        await pool.query("UPDATE smart_accounts SET state = 'active' WHERE address = $1", [fakeWallet(1)]);

        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2, 1]);
    });

    it('no re-encola cuentas activas already_current o con excepción individual y respeta prioridad de retryIssue', async () => {
        await seedUser(1, { state: 'active' });
        await seedUser(2, { state: 'active' });
        await seedUser(3, { state: 'active', override: 500 });
        const { policyVersion } = await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        let failOnce = true;
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                if (id === 1 && failOnce) {
                    failOnce = false;
                    throw new Error('RPC_TIMEOUT');
                }
                return { skipped: true, reason: id === 3 ? 'individual_exception' : 'already_current' };
            }
        };

        // Tick 1: user 1 falla y queda en issue con backoff; Tick 2: cursor procesa 2 y 3 y cierra con incidencias
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2, 3]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete_with_issues');

        // Tick 3 (incidencia 1 aún en backoff): NO debe re-encolar ni a 2 ni a 3
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2, 3]);

        // Reintento explícito para user 1 se ejecuta inmediatamente sin ser desplazado por 2 ni 3
        await retryIssue(pool, policyVersion, 1);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2, 3, 1]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');
    });

    it('una nueva versión de política re-evalúa cuentas previamente evaluadas en la versión anterior', async () => {
        await seedUser(1, { state: 'active' });
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };

        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1]);

        // Nueva versión de política debe re-evaluar a user 1 nuevamente
        await savePolicy(pool, 'red_credit_base_limit', '120', 1);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 1]);
    });

    it('CODEX252: recupera 17 cuentas con ID <= cursor en 4 lotes (5+5+5+2) sin repetición', async () => {
        for (let id = 1; id <= 17; id++) {
            await seedUser(id, { state: 'deployed' });
        }
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const initial = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                initial.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };
        await tick(pool, scorer, openGate);
        expect(initial).to.have.length(17);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');

        await pool.query("UPDATE smart_accounts SET state = 'active'");

        const recovered = [];
        const recoveryScorer = {
            syncCreditLimitOnChain: async id => {
                recovered.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };

        // 4 lotes de encolado (5+5+5+2) + 17 ticks de resolución + 2 ticks ociosos de estabilidad
        for (let i = 0; i < 25; i++) {
            await tick(pool, recoveryScorer, openGate);
        }
        expect(recovered).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');
    });

    it('CODEX252: cambio de billetera entre evaluación y registro (TOCTOU) NO marca la billetera nueva como already_current y la recupera una sola vez', async () => {
        await seedUser(1, { state: 'active' });
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const wallet99 = fakeWallet(99);
        const wallet100 = fakeWallet(100);
        const evaluatedWallets = [];
        let swapOnFirst = true;
        let swapOnSecond = true;

        const scorer = {
            syncCreditLimitOnChain: async id => {
                const currentWallet = (await pool.query('SELECT LOWER(web3_wallet_address) AS w FROM users WHERE id = $1', [id])).rows[0].w;
                evaluatedWallets.push(currentWallet);
                if (swapOnFirst) {
                    swapOnFirst = false;
                    // Simula recuperación de cuenta que cambia a wallet99 durante el await del cursor
                    await pool.query('UPDATE users SET web3_wallet_address = $2 WHERE id = $1', [id, wallet99]);
                    await pool.query("UPDATE smart_accounts SET address = $1, state = 'active'", [wallet99]);
                } else if (swapOnSecond) {
                    swapOnSecond = false;
                    // Simula un segundo cambio de billetera a wallet100 durante el await del reintento
                    await pool.query('UPDATE users SET web3_wallet_address = $2 WHERE id = $1', [id, wallet100]);
                    await pool.query("UPDATE smart_accounts SET address = $1, state = 'active'", [wallet100]);
                }
                return { skipped: true, reason: 'already_current' };
            }
        };

        // Tick 1 (cursor): evalúa wallet1; wallet99 entra durante el await -> se registra wallet1 (NO wallet99)
        await tick(pool, scorer, openGate);
        expect(evaluatedWallets).to.deep.equal([fakeWallet(1)]);
        expect((await pool.query('SELECT wallet_address FROM credit_policy_evaluations WHERE user_id = 1')).rows[0].wallet_address).to.equal(fakeWallet(1));

        // Tick 2 (unassigned) detecta wallet99 y la encola; Tick 3 evalúa wallet99 (wallet100 entra durante await)
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(evaluatedWallets).to.deep.equal([fakeWallet(1), wallet99]);
        expect((await pool.query('SELECT wallet_address FROM credit_policy_evaluations WHERE user_id = 1')).rows[0].wallet_address).to.equal(wallet99);

        // Tick 4 detecta wallet100 aunque issue previo esté 'resolved'; Tick 5 evalúa wallet100; Tick 6-7 estables sin bucle infinito
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(evaluatedWallets).to.deep.equal([fakeWallet(1), wallet99, wallet100]);
        expect((await pool.query('SELECT wallet_address, smart_account_state FROM credit_policy_evaluations WHERE user_id = 1')).rows[0]).to.deep.equal({
            wallet_address: wallet100,
            smart_account_state: 'active'
        });
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');
    });

    it('CODEX252: savePolicy concurrente durante await marca versión anterior superseded y evalúa todos los usuarios en la nueva versión', async () => {
        await seedUser(1, { state: 'active' });
        await seedUser(2, { state: 'active' });
        const v1 = (await savePolicy(pool, 'red_credit_base_limit', '100', 1)).policyVersion;

        let createdV2 = false;
        const calls = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                calls.push(id);
                if (!createdV2 && id === 1) {
                    createdV2 = true;
                    await savePolicy(pool, 'red_credit_base_limit', '150', 1);
                }
                return { skipped: true, reason: 'already_current' };
            }
        };

        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);

        const jobs = (await pool.query('SELECT version_id, state FROM credit_policy_jobs ORDER BY version_id')).rows;
        expect(jobs).to.have.length(2);
        expect(jobs[0].version_id).to.equal(v1);
        expect(jobs[1].state).to.equal('complete');
        expect(calls.filter(x => x === 1).length).to.be.at.least(2);
        expect(calls.filter(x => x === 2).length).to.be.at.least(1);
    });

    it('CODEX252: cuenta con override queda excluida de unassigned hasta limpiar override a NULL y entonces se recupera una sola vez', async () => {
        await seedUser(1, { state: 'deployed', override: 250 });
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                return { skipped: true, reason: 'individual_exception' };
            }
        };

        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1]);

        // Pasa a active pero mantiene override -> NO debe re-encolarse
        await pool.query("UPDATE smart_accounts SET state = 'active'");
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1]);

        // Al limpiar override a NULL, unassigned detecta que la evaluación previa fue en 'deployed' y recupera una sola vez
        await pool.query('UPDATE users SET red_credit_limit_override = NULL WHERE id = 1');
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 1]);
    });

    it('CODEX252: 100 intentos concurrentes locales de tick() se serializan sin evaluaciones duplicadas ni deadlocks', async () => {
        for (let id = 1; id <= 3; id++) {
            await seedUser(id, { state: 'active' });
        }
        await savePolicy(pool, 'red_credit_base_limit', '100', 1);

        const seen = [];
        const scorer = {
            syncCreditLimitOnChain: async id => {
                seen.push(id);
                return { skipped: true, reason: 'already_current' };
            }
        };

        // 100 intentos concurrentes acotados contra pool max:8; locked() rechaza contendientes con "en curso"
        const results = await Promise.allSettled(
            Array.from({ length: 100 }, () => tick(pool, scorer, openGate))
        );
        const fulfilled = results.filter(r => r.status === 'fulfilled');
        const rejected = results.filter(r => r.status === 'rejected');
        expect(fulfilled.length).to.be.at.least(1);
        for (const rej of rejected) {
            expect(rej.reason.message).to.match(/en curso/);
        }

        // Un tick final de convergencia asegura estado completo sin re-evaluaciones
        await tick(pool, scorer, openGate);
        expect(seen).to.deep.equal([1, 2, 3]);
        expect((await pool.query('SELECT state FROM credit_policy_jobs')).rows[0].state).to.equal('complete');
    });
});
