'use strict';
const { Interface, parseUnits } = require('ethers');
const localTest = process.env.WINTON_LOCAL_PG_TEST === '1' ? test : test.skip;

localTest('PostgreSQL: bonos deduplicados, política congelada, cierre atómico y recaída sin duplicar mérito', async () => {
    jest.resetModules();
    const { Client, Pool } = require('pg');
    const options = { host: '127.0.0.1', port: 55471, user: 'v6test', database: 'postgres' };
    const admin = new Client(options);
    await admin.connect();
    const schema = `credit_episode_${process.pid}_${Date.now()}`;
    let created = false, dbPool, clock;
    const wallet = '0x' + '11'.repeat(20), risk = '0x' + '22'.repeat(20), ledger = '0x' + '33'.repeat(20);
    const chain = { limit: parseUnits('100', 6), matured: 1n, due: Math.floor(Date.now() / 1000) - 60 };
    let score = 100, failCureLog = false;
    try {
        expect((await admin.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\', '/')).toMatch(/\/v6-pg-isolated$/);
        await admin.query(`CREATE SCHEMA ${schema}`); created = true;
        await admin.query(`SET search_path TO ${schema}`);
        await admin.query(`CREATE TABLE users(id INTEGER PRIMARY KEY, web3_wallet_address TEXT, red_credit_limit_override NUMERIC,
            kyc_verified BOOLEAN, referrer_id INTEGER REFERENCES users(id))`);
        await admin.query(`CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY,setting_value TEXT);
            INSERT INTO app_settings VALUES('red_credit_referral','4');
            CREATE TABLE chain_operations(id TEXT,resource_key TEXT,state TEXT,kind TEXT,steps jsonb,projection jsonb)`);
        await admin.query('INSERT INTO users VALUES(1,$1,NULL,TRUE,NULL),(2,NULL,NULL,FALSE,1),(3,NULL,NULL,FALSE,1)', [wallet]);
        await require('../migrations/120_credit_recovery_post_mora').up(admin);
        await require('../migrations/128_credit_penalty_episode').up(admin);
        await require('../migrations/138_red_coverage_clock').up(admin);
        await require('../migrations/130_credit_referral_episode_awards').up(admin);
        await require('../migrations/130_credit_referral_episode_awards').up(admin);
        dbPool = new Pool({ ...options, options: `-c search_path=${schema}` });
        jest.doMock('../src/config/db', () => dbPool);
        jest.doMock('../src/services/chainOperationStore', () => ({ locked: async (_pool, _key, callback) => {
            const client = await dbPool.connect();
            const original = client.query.bind(client);
            try {
                const wrapped = { query: (sql, values) => {
                    if (failCureLog && sql.includes('INSERT INTO user_credit_cure_logs')) {
                        failCureLog = false;
                        throw new Error('simulated cure log failure');
                    }
                    return original(sql, values);
                } };
                return await callback(wrapped);
            } finally { client.release(); }
        } }));
        const riskAbi = new Interface(['function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))']);
        const ledgerAbi = new Interface(['function matured(address) view returns(uint256)', 'function firstLotId(address) view returns(uint256)',
            'function lot(address,uint256) view returns(uint256 dueAt,uint256 amount,uint256 fee,uint256 margin,bool active)']);
        const provider = { call: async tx => {
            if (tx.to.toLowerCase() === risk) return riskAbi.encodeFunctionResult('profile', [[chain.limit, 2, true]]);
            const name = ledgerAbi.parseTransaction(tx).name;
            return ledgerAbi.encodeFunctionResult(name, name === 'lot' ? [chain.due, 1000000, 0, 0, true] : [name === 'matured' ? chain.matured : 1]);
        } };
        const write = jest.fn(async (_wallet, amount) => { chain.limit = parseUnits(String(amount), 6); return { success: true }; });
        jest.doMock('../src/services/v6ChainBridge', () => ({
            activeV6Config: () => ({ contracts: { RiskRegistry: risk, CommitmentLedger: ledger } }),
            getUserAuditDetailedV6: async () => ({success:true,blockTimestamp:Math.floor(Date.now()/1000),blockHash:'0x'+'b'.repeat(64),
                credit:{hasMatured:true,isDelinquent:!chain.covered,settlementState:chain.covered?'covered_fifo':'uncovered',
                    isKYCVerified:true,baseLimit:require('ethers').formatUnits(chain.limit,6)},
                debtLots:[{isOverdue:true}]})
        }));
        jest.doMock('../src/services/web3BridgeService', () => ({ provider, setCreditLimit: write }));
        const service = require('../src/services/creditScoringService');
        service.calculateUserScore = async () => score;
        const bonuses = require('../src/services/creditReferralBonuses');
        const approve = async id => {
            await admin.query('BEGIN');
            try {
                await admin.query('UPDATE users SET kyc_verified=TRUE WHERE id=$1', [id]);
                await bonuses.recordVerifiedReferral(admin, id, 1);
                await admin.query('COMMIT');
            } catch (err) { await admin.query('ROLLBACK'); throw err; }
        };
        chain.covered = true;
        expect(await service.syncCreditLimitOnChain(1)).toMatchObject({skipped:true,reason:'covered_fifo'});
        expect(write).not.toHaveBeenCalled();
        chain.covered = false;
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('50', 6));
        await approve(2); score = 104;
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('54', 6));
        await admin.query("UPDATE app_settings SET setting_value='200'");
        await approve(2); // Repeated KYC cannot reprice a recorded award.
        expect((await admin.query('SELECT amount FROM credit_referral_awards WHERE referred_user_id=2')).rows[0].amount).toBe('4.000000');
        score = 300;
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('54', 6));
        clock = jest.spyOn(Date, 'now').mockReturnValue((chain.due + 31 * 86400) * 1000);
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('29', 6));
        chain.covered=true;
        await service.syncCreditLimitOnChain(1);
        clock.mockReturnValue((chain.due + 92 * 86400) * 1000);
        await service.syncCreditLimitOnChain(1);
        chain.covered=false;
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('29',6));
        expect((await admin.query('SELECT until_epoch-since_epoch seconds FROM red_coverage_pauses')).rows[0].seconds).toBe('5270400');
        await admin.query("UPDATE app_settings SET setting_value='4'");
        await approve(3); score = 108; chain.matured = 0n; failCureLog = true;
        await expect(service.syncCreditLimitOnChain(1)).rejects.toThrow('simulated cure log failure');
        let row = (await admin.query('SELECT * FROM users WHERE id=1')).rows[0];
        expect(row.mora_penalty_base_limit).toBe('29.000000');
        expect(row.mora_episode_base_limit).toBe('100.000000');
        expect(row.last_mora_cured_at).toBeNull();
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('33', 6));
        row = (await admin.query('SELECT * FROM users WHERE id=1')).rows[0];
        expect(row.mora_episode_base_limit).toBeNull();
        expect(row.mora_target_limit).toBe('108.000000');
        expect((await admin.query('SELECT COUNT(*) FROM user_credit_cure_logs')).rows[0].count).toBe('1');
        // New episode has no new awards; prior earned score is not a fresh bonus.
        chain.matured = 1n; chain.due = Math.floor(Date.now() / 1000) - 10;
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('16.5', 6));
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('16.5', 6));
        await admin.query('UPDATE users SET kyc_verified=FALSE WHERE id=2');
        await expect(service.syncCreditLimitOnChain(1)).rejects.toThrow('Historial de bonos RED inconsistente');
        expect(chain.limit).toBe(parseUnits('16.5', 6));
        await approve(2);
        await service.syncCreditLimitOnChain(1);
        expect(chain.limit).toBe(parseUnits('16.5', 6));
        expect((await admin.query('SELECT COUNT(*) FROM credit_referral_awards')).rows[0].count).toBe('2');
    } finally {
        if (clock) clock.mockRestore();
        if (dbPool) await dbPool.end();
        if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
    }
}, 30000);
