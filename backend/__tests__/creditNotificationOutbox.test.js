'use strict';
const { Interface } = require('ethers');

function fixture() {
    const events = new Map();
    const inbox = [];
    let due = true;
    const db = { release: jest.fn(), query: jest.fn(async (sql, args = []) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
        if (sql.startsWith('SELECT id, username FROM users')) return { rowCount: 1, rows: [{ id: 4, username: 'referrer' }] };
        if (sql.startsWith('INSERT INTO credit_notification_outbox')) {
            if (events.has(args[0])) return { rowCount: 0, rows: [] };
            events.set(args[0], { operation_id: args[0], user_id: args[1], confirmed_limit: args[2],
                payload: JSON.parse(args[5]), status: 'pending', attempts: 0 });
            return { rowCount: 1, rows: [{ operation_id: args[0] }] };
        }
        if (sql.startsWith('INSERT INTO notifications')) inbox.push(args);
        if (sql.startsWith('SELECT operation_id FROM credit_notification_outbox')) return { rows: [...events.values()].filter(x => x.status === 'pending' && due) };
        if (sql.startsWith('SELECT * FROM credit_notification_outbox')) return { rows: [...events.values()].filter(x => x.operation_id === args[0] && x.status === 'pending' && due) };
        if (sql.includes('SET attempts=attempts+1')) { events.get(args[0]).attempts++; due = false; }
        if (sql.includes('SET status=$2')) events.get(args[0]).status = args[1];
        return { rows: [], rowCount: 1 };
    }) };
    return { events, inbox, db, pool: { query: db.query, connect: async () => db }, retry: () => { due = true; } };
}
const operation = () => ({ id: '11111111-1111-4111-8111-111111111111',
    projection: { type: 'credit_auto', wallet: '0x' + '11'.repeat(20), value: '54' },
    payload: { data: new Interface(['function setCreditLimit(address,uint128)']).encodeFunctionData('setCreditLimit', ['0x' + '11'.repeat(20), 54000000n]) },
    steps: [{ hash: '0xtx', blockHash: '0xblock', confirmed: true }] });

beforeEach(() => {
    jest.resetModules();
    jest.doMock('../src/config/db', () => ({}));
});

test('anuncia importe confirmado54, nunca mérito104, con un solo registro interno ante repetición', async () => {
    const f = fixture();
    const service = require('../src/services/creditNotificationOutbox');
    await service.enqueueConfirmed(f.db, operation());
    await service.enqueueConfirmed(f.db, operation());
    expect(f.events.size).toBe(1);
    expect(f.inbox).toHaveLength(1);
    expect(f.inbox[0][1]).toContain('54 RED');
    expect(f.inbox[0][1]).not.toContain('104');
    const send = jest.fn(async () => ({ sent: 1, failed: 0 }));
    await service.tick(f.pool, { send });
    await service.tick(f.pool, { send });
    expect(send).toHaveBeenCalledTimes(1);
    expect([...f.events.values()][0].status).toBe('delivered');
});

test('fallo de proveedor conserva evento y reinicio reintenta con tag estable', async () => {
    const f = fixture();
    let service = require('../src/services/creditNotificationOutbox');
    await service.enqueueConfirmed(f.db, operation());
    const fail = jest.fn(async () => ({ sent: 0, failed: 0, error: 'unavailable' }));
    await service.tick(f.pool, { send: fail });
    expect([...f.events.values()][0].status).toBe('pending');
    jest.resetModules();
    service = require('../src/services/creditNotificationOutbox');
    f.retry();
    const send = jest.fn(async () => ({ sent: 1, failed: 0 }));
    await service.tick(f.pool, { send });
    expect(send.mock.calls[0][1].tag).toBe(fail.mock.calls[0][1].tag);
    expect([...f.events.values()][0].attempts).toBe(2);
    expect(f.inbox).toHaveLength(1);
});

test('fallo parcial se reintenta, sin suscripción conserva registro interno sin afirmar entrega push', async () => {
    const f = fixture();
    const service = require('../src/services/creditNotificationOutbox');
    await service.enqueueConfirmed(f.db, operation());
    await service.tick(f.pool, { send: async () => ({ sent: 1, failed: 1 }) });
    expect([...f.events.values()][0].status).toBe('pending');
    f.retry();
    await service.tick(f.pool, { send: async () => ({ sent: 0, failed: 0 }) });
    expect([...f.events.values()][0].status).toBe('unsubscribed');
    expect(f.inbox).toHaveLength(1);
});

test('sin recibo confirmado nunca crea notificación', async () => {
    const f = fixture();
    const op = operation(); op.steps[0].confirmed = false;
    await expect(require('../src/services/creditNotificationOutbox').enqueueConfirmed(f.db, op)).rejects.toThrow('Falta recibo');
    expect(f.events.size).toBe(0);
});

test('pending no crea outbox; confirmación posterior lo inserta antes del COMMIT de la operación', async () => {
    const f = fixture();
    let verified = null;
    jest.doMock('../src/services/chainConfirmation', () => ({ confirmedReceipt: async () => verified }));
    const { ChainOperationStore } = require('../src/services/chainOperationStore');
    const receipt = { status: 1, blockHash: '0xblock' };
    const provider = { getNetwork: async () => ({ chainId: 11155420n }), getTransactionReceipt: async () => receipt };
    const op = { ...operation(), state: 'pending', chain_id: '11155420', steps: [{ hash: '0xtx', confirmed: false }] };
    const store = new ChainOperationStore(f.pool, provider);
    await store.advanceLocked(op, f.db);
    expect(f.events.size).toBe(0);
    verified = receipt;
    await store.advanceLocked(op, f.db);
    expect(f.events.size).toBe(1);
    const sql = f.db.query.mock.calls.map(x => x[0]);
    expect(sql.findIndex(x => x.startsWith('INSERT INTO credit_notification_outbox'))).toBeGreaterThan(sql.indexOf('BEGIN'));
    expect(sql.indexOf('COMMIT')).toBeGreaterThan(sql.findIndex(x => x.startsWith('INSERT INTO credit_notification_outbox')));
});

test('rechaza discrepancia entre importe de proyección y llamada confirmada', async () => {
    const f = fixture();
    const op = operation(); op.projection.value = '104';
    await expect(require('../src/services/creditNotificationOutbox').enqueueConfirmed(f.db, op)).rejects.toThrow('no coincide');
    expect(f.events.size).toBe(0);
});

test.each([{}, { sent: -1, failed: 0 }, { sent: 1 }, { sent: 1, failed: NaN }])('respuesta push inválida se conserva para reintento: %j', async response => {
    const f = fixture();
    const service = require('../src/services/creditNotificationOutbox');
    await service.enqueueConfirmed(f.db, operation());
    await service.tick(f.pool, { send: async () => response });
    expect([...f.events.values()][0].status).toBe('pending');
});

const pgTest = process.env.WINTON_LOCAL_PG_TEST === '1' ? test : test.skip;
pgTest('PostgreSQL: enqueue concurrente único, rollback interno y dos workers no envían juntos', async () => {
    const { Client, Pool } = require('pg');
    const settings = { host: '127.0.0.1', port: 55471, user: 'v6test', database: 'postgres' };
    const admin = new Client(settings);
    const schema = `notification_test_${process.pid}_${Date.now()}`;
    let pool;
    let created = false;
    await admin.connect();
    try {
        expect((await admin.query('SHOW data_directory')).rows[0].data_directory.replaceAll('\\', '/')).toMatch(/\/v6-pg-isolated$/);
        await admin.query(`CREATE SCHEMA ${schema}`);
        created = true;
        await admin.query(`SET search_path TO ${schema}`);
        await admin.query('CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, web3_wallet_address TEXT)');
        await admin.query('CREATE TABLE chain_operations(id UUID PRIMARY KEY)');
        await admin.query("CREATE TABLE notifications(recipient_username TEXT, message TEXT CHECK(message NOT LIKE '%999 RED%'))");
        const op = operation();
        await admin.query('INSERT INTO users VALUES(4,$1,$2)', ['referrer', op.projection.wallet]);
        await admin.query('INSERT INTO chain_operations VALUES($1)', [op.id]);
        await require('../migrations/129_credit_notification_outbox').up(admin);
        await require('../migrations/129_credit_notification_outbox').up(admin);
        pool = new Pool({ ...settings, max: 8, options: `-c search_path=${schema}` });
        const service = require('../src/services/creditNotificationOutbox');
        await Promise.all(Array.from({ length: 8 }, async () => {
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                await service.enqueueConfirmed(client, op);
                await client.query('COMMIT');
            } catch (e) { await client.query('ROLLBACK'); throw e; }
            finally { client.release(); }
        }));
        expect((await admin.query('SELECT COUNT(*) FROM notifications')).rows[0].count).toBe('1');
        expect((await admin.query('SELECT COUNT(*) FROM credit_notification_outbox')).rows[0].count).toBe('1');
        const failOp = operation();
        failOp.id = '22222222-2222-4222-8222-222222222222';
        failOp.projection.value = '999';
        failOp.payload.data = new Interface(['function setCreditLimit(address,uint128)']).encodeFunctionData('setCreditLimit', [failOp.projection.wallet, 999000000n]);
        await admin.query('INSERT INTO chain_operations VALUES($1)', [failOp.id]);
        await admin.query('BEGIN');
        await expect(service.enqueueConfirmed(admin, failOp)).rejects.toThrow(/check constraint/);
        await admin.query('ROLLBACK');
        expect((await admin.query('SELECT COUNT(*) FROM credit_notification_outbox')).rows[0].count).toBe('1');
        let notifyStarted;
        let releaseSend;
        const started = new Promise(resolve => { notifyStarted = resolve; });
        const released = new Promise(resolve => { releaseSend = resolve; });
        const send = jest.fn(async () => { notifyStarted(); await released; return { sent: 1, failed: 0 }; });
        const firstWorker = service.tick(pool, { send });
        await started;
        try { await service.tick(pool, { send }); }
        finally { releaseSend(); }
        await firstWorker;
        expect(send).toHaveBeenCalledTimes(1);
        expect((await admin.query('SELECT status FROM credit_notification_outbox')).rows[0].status).toBe('delivered');
    } finally {
        if (pool) await pool.end();
        if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
    }
}, 30000);
