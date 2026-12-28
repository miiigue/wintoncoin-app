'use strict';

const { Interface, parseUnits } = require('ethers');
const migration149 = require('../migrations/149_account_operation_notification_outbox');
const {
  enqueueAccountOperationNotifications,
  extractWalletConfirmedEffects,
  buildInAppMessage,
  buildDiscreetPush,
  buildOperationEmail,
  sanitizePayload,
  deliver,
  dispatchBatch
} = require('../src/services/accountOperationNotificationOutbox');
const { ChainOperationStore } = require('../src/services/chainOperationStore');

const DEMO_ENV = { IS_DEMO_ENV: 'true', WINTON_ENVIRONMENT_ID: 'demo' };
const PROD_ENV = { IS_DEMO_ENV: 'false', WINTON_ENVIRONMENT_ID: 'production' };

const EVENT_IFACE = new Interface([
  'event Deposited(address indexed user, uint256 amount)',
  'event Withdrawn(address indexed user, uint256 amount)',
  'event DebtAmortized(address indexed user, uint256 amount, bool maturedOnly)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
  'event CollateralReturned(address indexed user, uint64 indexed orderId, uint128 amount)',
  'event ExistingOrderCollateralReleased(address indexed user, uint64 indexed orderId, uint128 amount)'
]);

/**
 * Simulador SQL transaccional en memoria para probar BEGIN/COMMIT/ROLLBACK,
 * unicidad de deduplicación, prioridad SECURITY y recuperación ante reinicios.
 */
function createInMemoryOutboxDb({ users = [], pushDevices = [] } = {}) {
  let committedOutbox = [];
  let committedInApp = [];
  let txOutbox = null;
  let txInApp = null;
  let nextId = 1;

  const getOutbox = () => (txOutbox !== null ? txOutbox : committedOutbox);
  const getInApp = () => (txInApp !== null ? txInApp : committedInApp);

  const query = async (sql, params = []) => {
    const q = String(sql).trim();
    if (q === 'BEGIN') {
      txOutbox = committedOutbox.map(r => ({ ...r, payload: { ...r.payload } }));
      txInApp = committedInApp.map(r => ({ ...r }));
      return { rows: [], rowCount: 0 };
    }
    if (q === 'COMMIT') {
      if (txOutbox !== null) committedOutbox = txOutbox;
      if (txInApp !== null) committedInApp = txInApp;
      txOutbox = null;
      txInApp = null;
      return { rows: [], rowCount: 0 };
    }
    if (q === 'ROLLBACK') {
      txOutbox = null;
      txInApp = null;
      return { rows: [], rowCount: 0 };
    }

    // INSERT in_app outbox (aplica restricción FK recipient_user_id -> users(id) igual que PostgreSQL)
    if (q.includes('INSERT INTO account_operation_notification_outbox') && q.includes("'in_app'")) {
      const [environment, event_type, category, priority, transition_reference, recipient_user_id, payloadJson, statusParam] = params;
      if (!users.some(u => u.id === recipient_user_id)) {
        const fkErr = new Error('insert or update on table "account_operation_notification_outbox" violates foreign key constraint "account_operation_notification_outbox_recipient_user_id_fkey"');
        fkErr.code = '23503';
        throw fkErr;
      }
      const resolvedStatus = statusParam || 'sent';
      const list = getOutbox();
      const dup = list.find(r =>
        r.environment === environment
        && r.event_type === event_type
        && r.transition_reference === transition_reference
        && r.recipient_user_id === recipient_user_id
        && r.channel === 'in_app'
        && r.device_id === 0
      );
      if (dup) return { rows: [], rowCount: 0 };
      const row = {
        id: nextId++,
        environment,
        event_type,
        category,
        priority,
        transition_reference,
        recipient_user_id,
        channel: 'in_app',
        device_id: 0,
        payload: JSON.parse(payloadJson),
        status: resolvedStatus,
        attempts: 0,
        next_attempt_at: new Date(),
        last_error: null,
        locked_at: null,
        sent_at: resolvedStatus === 'sent' ? new Date() : null,
        created_at: new Date()
      };
      list.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // INSERT push / email outbox via jsonb_to_recordset (aplica FK recipient_user_id -> users(id))
    if (q.includes('INSERT INTO account_operation_notification_outbox') && q.includes('jsonb_to_recordset')) {
      const [environment, event_type, category, priority, transition_reference, recipient_user_id, rowsJson] = params;
      if (!users.some(u => u.id === recipient_user_id)) {
        const fkErr = new Error('insert or update on table "account_operation_notification_outbox" violates foreign key constraint "account_operation_notification_outbox_recipient_user_id_fkey"');
        fkErr.code = '23503';
        throw fkErr;
      }
      const entries = JSON.parse(rowsJson);
      const list = getOutbox();
      let inserted = 0;
      for (const entry of entries) {
        const deviceIds = entry.channel === 'push'
          ? (pushDevices.filter(d => d.user_id === recipient_user_id).map(d => d.id).length
            ? pushDevices.filter(d => d.user_id === recipient_user_id).map(d => d.id)
            : [0])
          : [0];
        for (const device_id of deviceIds) {
          const dup = list.find(r =>
            r.environment === environment
            && r.event_type === event_type
            && r.transition_reference === transition_reference
            && r.recipient_user_id === recipient_user_id
            && r.channel === entry.channel
            && r.device_id === device_id
          );
          if (dup) continue;
          list.push({
            id: nextId++,
            environment,
            event_type,
            category,
            priority,
            transition_reference,
            recipient_user_id,
            channel: entry.channel,
            device_id,
            payload: entry.payload,
            status: 'pending',
            attempts: 0,
            next_attempt_at: new Date(Date.now() - 1000),
            last_error: null,
            locked_at: null,
            sent_at: null,
            created_at: new Date()
          });
          inserted++;
        }
      }
      return { rows: [], rowCount: inserted };
    }

    // SELECT username, account_status / username / email from users
    if (q.includes('SELECT username, account_status FROM users')) {
      const u = users.find(x => x.id === params[0]);
      return { rows: u ? [{ username: u.username, account_status: u.account_status }] : [], rowCount: u ? 1 : 0 };
    }
    if (q.includes('SELECT username FROM users')) {
      const u = users.find(x => x.id === params[0] && x.account_status === 'active');
      return { rows: u ? [{ username: u.username }] : [], rowCount: u ? 1 : 0 };
    }
    if (q.includes('SELECT email FROM users')) {
      const u = users.find(x => x.id === params[0] && x.account_status === 'active');
      return { rows: u ? [{ email: u.email }] : [], rowCount: u ? 1 : 0 };
    }

    // INSERT INTO notifications (in-app inbox)
    if (q.includes('INSERT INTO notifications')) {
      getInApp().push({ recipient_username: params[0], message: params[1] });
      return { rows: [], rowCount: 1 };
    }

    // Recover expired sending locks
    if (q.includes("SET status = 'uncertain'") && q.includes("WHERE status = 'sending'")) {
      const cutoff = Date.now() - 5 * 60 * 1000;
      let count = 0;
      for (const r of getOutbox()) {
        if (r.status === 'sending' && r.locked_at && r.locked_at.getTime() < cutoff) {
          r.status = 'uncertain';
          r.locked_at = null;
          r.last_error = 'delivery_unknown';
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    // Claim batch
    if (q.includes('WITH candidates AS') && q.includes('FOR UPDATE SKIP LOCKED')) {
      const limit = params[0];
      const now = Date.now();
      const cutoff = now - 5 * 60 * 1000;
      const eligible = getOutbox()
        .filter(r => ['push', 'email'].includes(r.channel) && (
          (r.status === 'pending' && r.next_attempt_at.getTime() <= now)
          || (r.status === 'processing' && r.locked_at && r.locked_at.getTime() < cutoff)
        ))
        .sort((a, b) => (a.priority - b.priority) || (a.next_attempt_at - b.next_attempt_at) || (a.id - b.id))
        .slice(0, limit);
      for (const r of eligible) {
        r.status = 'processing';
        r.locked_at = new Date();
        r.attempts += 1;
      }
      return { rows: eligible.map(r => ({ ...r })), rowCount: eligible.length };
    }

    // Transition processing -> sending
    if (q.includes("SET status = 'sending'") && q.includes("status = 'processing'")) {
      const [id, attempts] = params;
      const r = getOutbox().find(x => x.id === id && x.attempts === attempts && x.status === 'processing');
      if (!r) return { rows: [], rowCount: 0 };
      r.status = 'sending';
      r.locked_at = new Date();
      return { rows: [{ id: r.id }], rowCount: 1 };
    }

    // Finalize sending -> status
    if (q.includes('SET status = $3') && q.includes("status = 'sending'")) {
      const [id, attempts, status, lastError, delaySec] = params;
      const r = getOutbox().find(x => x.id === id && x.attempts === attempts && x.status === 'sending');
      if (!r) return { rows: [], rowCount: 0 };
      r.status = status;
      if (status === 'sent') r.sent_at = new Date();
      r.locked_at = null;
      r.last_error = lastError;
      r.next_attempt_at = new Date(Date.now() + delaySec * 1000);
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Consulta SQL no esperada en simulador: ${q}`);
  };

  return {
    query,
    getCommittedOutbox: () => committedOutbox,
    getCommittedInApp: () => committedInApp
  };
}

describe('Bloque 1 — Outbox aditivo de notificaciones de cuenta y operaciones (CODEX-343)', () => {
  test('Migración 149 crea tabla aditiva con clave única estricta y sin alterar payment_notification_outbox', async () => {
    const queries = [];
    await migration149.up({ query: async sql => { queries.push(sql); } });
    const sql = queries.join('\n');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS account_operation_notification_outbox');
    expect(sql).toContain('UNIQUE (environment, event_type, transition_reference, recipient_user_id, channel, device_id)');
    expect(sql).toContain('idx_acct_op_notif_outbox_dispatch');
    expect(sql).not.toContain('payment_notification_outbox');
  });

  test('Rollback SQL descarta atómicamente outbox y bandeja in-app (cero avisos fantasma)', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }],
      pushDevices: [{ id: 101, user_id: 7 }]
    });

    await db.query('BEGIN');
    const count = await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:op-1',
      recipientUserId: 7,
      channels: ['in_app', 'push', 'email'],
      payload: { reference: 'op-1' }
    }, DEMO_ENV);
    expect(count).toBe(3);
    await db.query('ROLLBACK');

    expect(db.getCommittedOutbox()).toHaveLength(0);
    expect(db.getCommittedInApp()).toHaveLength(0);
  });

  test('Deduplicación estricta: reintentos no duplican in_app, push por dispositivo ni email', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }],
      pushDevices: [{ id: 101, user_id: 7 }, { id: 102, user_id: 7 }]
    });

    await db.query('BEGIN');
    const first = await enqueueAccountOperationNotifications(db, {
      eventType: 'kyc_approved',
      transitionReference: 'kyc:op-22:kyc_approved',
      recipientUserId: 7,
      channels: ['in_app', 'push', 'email'],
      payload: { reference: 'op-22' }
    }, DEMO_ENV);
    const second = await enqueueAccountOperationNotifications(db, {
      eventType: 'kyc_approved',
      transitionReference: 'kyc:op-22:kyc_approved',
      recipientUserId: 7,
      channels: ['in_app', 'push', 'email'],
      payload: { reference: 'op-22' }
    }, DEMO_ENV);
    await db.query('COMMIT');

    // 1 in_app + 2 push devices + 1 email = 4
    expect(first).toBe(4);
    expect(second).toBe(0);
    expect(db.getCommittedOutbox()).toHaveLength(4);
    expect(db.getCommittedInApp()).toHaveLength(1);
  });

  test('Prioridad SECURITY (1) se despacha antes que TRANSACTIONAL (10)', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }]
    });

    await db.query('BEGIN');
    await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_usdt_deposited',
      transitionReference: 'wallet:tx-1',
      recipientUserId: 7,
      channels: ['email'],
      payload: { amount: '50', reference: 'tx-1' }
    }, DEMO_ENV);
    await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:op-9',
      recipientUserId: 7,
      channels: ['email'],
      payload: { reference: 'op-9' }
    }, DEMO_ENV);
    await db.query('COMMIT');

    const sentSubjects = [];
    const stats = await dispatchBatch(db, {
      limit: 1,
      env: DEMO_ENV,
      sendEmail: async msg => {
        sentSubjects.push(msg.subject);
        return { accepted: true };
      }
    });

    expect(stats.sent).toBe(1);
    expect(sentSubjects[0]).toContain('[DEMO] Tu billetera está activa');
  });

  test('Reintento 429, respuesta incierta y recuperación tras reinicio sin reenvío ciego', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }]
    });

    await db.query('BEGIN');
    await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_backup_confirmed',
      transitionReference: 'backup:op-retry',
      recipientUserId: 7,
      channels: ['email'],
      payload: { reference: 'op-retry' }
    }, DEMO_ENV);
    await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_usdt_deposited',
      transitionReference: 'wallet:op-uncertain',
      recipientUserId: 7,
      channels: ['email'],
      payload: { amount: '10', reference: 'op-uncertain' }
    }, DEMO_ENV);
    await db.query('COMMIT');

    // Simular un registro atascado en `sending` tras reinicio (> 5 min)
    const rows = db.getCommittedOutbox();
    rows[1].status = 'sending';
    rows[1].locked_at = new Date(Date.now() - 10 * 60 * 1000);

    // 1er despacho: recupera el atascado como `uncertain` y recibe 429 en el otro -> `pending`
    const s1 = await dispatchBatch(db, {
      env: DEMO_ENV,
      sendEmail: async () => ({ statusCode: 429 })
    });
    expect(s1.uncertain).toBe(1);
    expect(s1.pending).toBe(1);
    expect(rows[1].status).toBe('uncertain');
    expect(rows[0].status).toBe('pending');

    // 2do despacho tras vencer backoff: error incierto de transporte -> `uncertain` (no reenvía)
    rows[0].next_attempt_at = new Date(Date.now() - 1000);
    const s2 = await dispatchBatch(db, {
      env: DEMO_ENV,
      sendEmail: async () => { throw new Error('socket hang up'); }
    });
    expect(s2.uncertain).toBe(1);
    expect(rows[0].status).toBe('uncertain');
  });

  test('Aislamiento estricto Demo (fail-closed): bloquea entorno inválido o cruzado en enqueue y deliver', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }],
      pushDevices: [{ id: 55, user_id: 7 }]
    });

    // Entorno contradictorio en enqueue: no falla ni inserta filas ambiguas
    const badEnqueue = await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:bad',
      recipientUserId: 7,
      channels: ['in_app', 'push', 'email'],
      payload: {}
    }, { IS_DEMO_ENV: 'true', WINTON_ENVIRONMENT_ID: 'production' });
    expect(badEnqueue).toBe(0);

    // Encolado en Demo, pero intento de despacho bajo Producción -> fail-closed (`failed`)
    const sendPush = jest.fn();
    const sendEmail = jest.fn();
    const statusPush = await deliver(db, {
      environment: 'demo',
      event_type: 'wallet_activated',
      category: 'SECURITY',
      recipient_user_id: 7,
      channel: 'push',
      device_id: 55,
      payload: { environment: 'demo' }
    }, { env: PROD_ENV, sendPush, sendEmail });

    const statusEmail = await deliver(db, {
      environment: 'demo',
      event_type: 'wallet_activated',
      category: 'SECURITY',
      recipient_user_id: 7,
      channel: 'email',
      device_id: 0,
      payload: { environment: 'demo' }
    }, { env: PROD_ENV, sendPush, sendEmail });

    expect(statusPush).toBe('failed');
    expect(statusEmail).toBe('failed');
    expect(sendPush).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('Ausencia total de secretos, push discreto rotulado por entorno sin revelar resultado KYC y terminología canónica (compromiso RED)', async () => {
    const clean = sanitizePayload({
      amount: '25.5',
      reference: '0xabc123',
      mnemonic: 'word1 word2',
      privateKey: '0xdeadbeef',
      passkey: '{"rawId":"abc"}',
      signature: '0xsig',
      pin: '123456',
      secretToken: 'top-secret'
    });
    expect(clean).toEqual({ amount: '25.5', reference: '0xabc123' });

    const pushDemo = buildDiscreetPush('wallet_usdt_transferred', 'demo');
    expect(pushDemo.title).toBe('[DEMO] Operación confirmada');
    expect(pushDemo.title).not.toMatch(/USDT|0x|\d/);
    expect(pushDemo.body).not.toMatch(/USDT|0x|\d/);

    const pushProd = buildDiscreetPush('wallet_usdt_transferred', 'production');
    expect(pushProd.title).toBe('Operación confirmada');
    expect(pushProd.title).not.toContain('[DEMO]');

    // Verificar en entrega real (deliver) que TODA decisión KYC usa título/cuerpo genérico
    // rotulado según entorno sin revelar resultado sensible en pantalla bloqueada (CODEX-344).
    const db = createInMemoryOutboxDb({
      users: [{ id: 7, username: 'alice', email: 'alice@example.com', account_status: 'active' }],
      pushDevices: [{ id: 55, user_id: 7 }]
    });
    const deliveredPushes = [];
    const sendPush = async (_uid, payload) => {
      deliveredPushes.push(payload);
      return { sent: 1, failed: 0 };
    };

    for (const kycEvent of ['kyc_approved', 'kyc_revoked', 'kyc_rejected']) {
      await deliver(db, {
        environment: 'demo',
        event_type: kycEvent,
        category: 'SECURITY',
        recipient_user_id: 7,
        channel: 'push',
        device_id: 55,
        payload: { environment: 'demo' }
      }, { env: DEMO_ENV, sendPush });

      await deliver(db, {
        environment: 'production',
        event_type: kycEvent,
        category: 'SECURITY',
        recipient_user_id: 7,
        channel: 'push',
        device_id: 55,
        payload: { environment: 'production' }
      }, { env: PROD_ENV, sendPush });
    }

    expect(deliveredPushes).toHaveLength(6);
    for (let i = 0; i < deliveredPushes.length; i += 2) {
      const demoMsg = deliveredPushes[i];
      const prodMsg = deliveredPushes[i + 1];
      expect(demoMsg.title).toBe('[DEMO] Actualización de tu verificación');
      expect(prodMsg.title).toBe('Actualización de tu verificación');
      expect(demoMsg.body).toBe('Abre WintonCoin para revisar el estado de tu cuenta.');
      expect(prodMsg.body).toBe('Abre WintonCoin para revisar el estado de tu cuenta.');
      for (const m of [demoMsg, prodMsg]) {
        const combined = `${m.title} ${m.body}`.toLowerCase();
        expect(combined).not.toMatch(/verificada|aprobada|rechazada|suspendida|revocada/);
      }
    }

    const amortEmail = buildOperationEmail('user@example.com', 'wallet_blue_amortized', {
      amount: '12.5',
      partial: true,
      reference: '0x1234abcd'
    }, DEMO_ENV);
    const fullText = JSON.stringify(amortEmail).toLowerCase();
    expect(fullText).toContain('compromiso red');
    expect(fullText).not.toContain('deuda');
    expect(amortEmail.subject).toContain('[DEMO]');
  });

  test('Separa usuario inactivo (in_app=skipped sin aviso) de usuario inexistente (retorna 0 sin fila huérfana ni violar FK 23503) (CODEX-345)', async () => {
    const db = createInMemoryOutboxDb({
      users: [{ id: 8, username: 'suspended_user', email: 's@example.com', account_status: 'suspended' }]
    });

    await db.query('BEGIN');
    // 1. Usuario existente pero inactivo -> registra 1 fila `skipped`, sent_at=null, 0 en notifications
    const countInactive = await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:inactive-1',
      recipientUserId: 8,
      channels: ['in_app'],
      payload: { reference: 'inactive-1' }
    }, DEMO_ENV);
    // Reintento deduplicado del mismo usuario inactivo -> 0 nuevas filas
    const countInactiveDup = await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:inactive-1',
      recipientUserId: 8,
      channels: ['in_app'],
      payload: { reference: 'inactive-1' }
    }, DEMO_ENV);
    // 2. Destinatario inexistente (id 999) -> retorna 0 sin insertar fila huérfana ni disparar FK 23503
    const countMissing = await enqueueAccountOperationNotifications(db, {
      eventType: 'wallet_activated',
      transitionReference: 'activation:missing-1',
      recipientUserId: 999,
      channels: ['in_app', 'push', 'email'],
      payload: { reference: 'missing-1' }
    }, DEMO_ENV);
    await db.query('COMMIT');

    expect(countInactive).toBe(1);
    expect(countInactiveDup).toBe(0);
    expect(countMissing).toBe(0);
    const rows = db.getCommittedOutbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient_user_id).toBe(8);
    expect(rows[0].status).toBe('skipped');
    expect(rows[0].sent_at).toBeNull();
    expect(db.getCommittedInApp()).toHaveLength(0);
  });

  test('extractWalletConfirmedEffects: verifica log.address canónico (anti-spoofing), ignora approve intermedio, reporta solo importe ejecutado en amortización parcial e incluye liberación de garantía', () => {
    const account = '0x1111111111111111111111111111111111111111';
    const dest = '0x2222222222222222222222222222222222222222';
    const fakeContract = '0x9999999999999999999999999999999999999999';
    const canonicalContracts = {
      USDT: '0x3333333333333333333333333333333333333333',
      CollateralVaultV6: '0x4444444444444444444444444444444444444444',
      PaymentEngine: '0x5555555555555555555555555555555555555555'
    };

    // 0. Anti log-spoofing (fail-closed): log con firma válida pero emisor falso o ausente es ignorado
    const spoofedTransfer = { ...EVENT_IFACE.encodeEventLog('Transfer', [account, dest, parseUnits('999', 6)]), address: fakeContract };
    const missingEmitter = { ...EVENT_IFACE.encodeEventLog('Deposited', [account, parseUnits('500', 6)]) };
    expect(extractWalletConfirmedEffects(
      { id: 'op-spoof-1', request_key: 'wallet:op-spoof-1', user_id: 7, kind: 'transfer', payload: { account, destination: dest, amount: '999' } },
      { hash: '0x' + '0'.repeat(64), logs: [spoofedTransfer] },
      canonicalContracts
    )).toEqual([]);
    expect(extractWalletConfirmedEffects(
      { id: 'op-spoof-2', request_key: 'wallet:op-spoof-2', user_id: 7, kind: 'deposit', payload: { account, amount: '500' } },
      { hash: '0x' + '0'.repeat(64), logs: [missingEmitter] },
      canonicalContracts
    )).toEqual([]);
    // Sin contratos canónicos -> fail-closed
    expect(extractWalletConfirmedEffects(
      { id: 'op-nocfg', request_key: 'wallet:op-nocfg', user_id: 7, kind: 'deposit', payload: { account, amount: '500' } },
      { hash: '0x' + '0'.repeat(64), logs: [{ ...EVENT_IFACE.encodeEventLog('Deposited', [account, parseUnits('500', 6)]), address: canonicalContracts.CollateralVaultV6 }] },
      null
    )).toEqual([]);

    // 1. Aprobación intermedia: nunca emite notificación
    const approveLog = { ...EVENT_IFACE.encodeEventLog('Approval', [account, dest, parseUnits('100', 6)]), address: canonicalContracts.USDT };
    expect(extractWalletConfirmedEffects(
      { id: 'op-a', request_key: 'wallet:op-a', user_id: 7, kind: 'deposit', payload: { account, amount: '100' } },
      { hash: '0x' + '1'.repeat(64), logs: [approveLog] },
      canonicalContracts
    )).toEqual([]);

    // 2. Amortización parcial: pidió 100 BLUE, on-chain ejecutó 42.5 BLUE -> reporta SOLO 42.5
    const partialLog = { ...EVENT_IFACE.encodeEventLog('DebtAmortized', [account, parseUnits('42.5', 6), false]), address: canonicalContracts.PaymentEngine };
    const partialEffects = extractWalletConfirmedEffects(
      { id: 'op-b', request_key: 'wallet:op-b', user_id: 7, kind: 'amortize', payload: { account, amount: '100' } },
      { hash: '0x' + '2'.repeat(64), logs: [partialLog] },
      canonicalContracts
    );
    expect(partialEffects).toHaveLength(1);
    expect(partialEffects[0].eventType).toBe('wallet_blue_amortized');
    expect(partialEffects[0].payload.amount).toBe('42.5');
    expect(partialEffects[0].payload.partial).toBe(true);

    // 3. Liberación de garantía en cancelación de orden (una orden y múltiples órdenes)
    const releaseLog = { ...EVENT_IFACE.encodeEventLog('ExistingOrderCollateralReleased', [account, 88n, parseUnits('15.25', 6)]), address: canonicalContracts.CollateralVaultV6 };
    const releaseEffects = extractWalletConfirmedEffects(
      { id: 'op-c', request_key: 'wallet:op-c', user_id: 7, kind: 'cancel', payload: { account, orderId: '88' } },
      { hash: '0x' + '3'.repeat(64), logs: [releaseLog] },
      canonicalContracts
    );
    expect(releaseEffects).toHaveLength(1);
    expect(releaseEffects[0].eventType).toBe('wallet_collateral_released');
    expect(releaseEffects[0].payload.amount).toBe('15.25');
    expect(releaseEffects[0].payload.orderId).toBe('88');

    const releaseLog2 = { ...EVENT_IFACE.encodeEventLog('CollateralReturned', [account, 89n, parseUnits('4.75', 6)]), address: canonicalContracts.CollateralVaultV6 };
    const multiReleaseEffects = extractWalletConfirmedEffects(
      { id: 'op-c2', request_key: 'wallet:op-c2', user_id: 7, kind: 'cancel', payload: { account } },
      { hash: '0x' + '3'.repeat(64), logs: [releaseLog, releaseLog2] },
      canonicalContracts
    );
    expect(multiReleaseEffects).toHaveLength(1);
    expect(multiReleaseEffects[0].payload.amount).toBe('20');
    expect(multiReleaseEffects[0].payload.orderId).toBeNull();

    // 4. Transferencia USDT verificada por evento Transfer exacto del contrato USDT canónico
    const transferLog = { ...EVENT_IFACE.encodeEventLog('Transfer', [account, dest, parseUnits('7.5', 6)]), address: canonicalContracts.USDT };
    const transferEffects = extractWalletConfirmedEffects(
      { id: 'op-d', request_key: 'wallet:op-d', user_id: 7, kind: 'transfer', payload: { account, destination: dest, amount: '7.5' } },
      { hash: '0x' + '4'.repeat(64), logs: [transferLog] },
      canonicalContracts
    );
    expect(transferEffects).toHaveLength(1);
    expect(transferEffects[0].eventType).toBe('wallet_usdt_transferred');
    expect(transferEffects[0].payload.amount).toBe('7.5');
    expect(transferEffects[0].payload.destinationMasked).toBe('0x2222…2222');
  });

  test('Hook chainOperationStore: integración de las 4 transiciones KYC (aprobado, revocado, rechazado, no-op) y fallo definitivo wallet:', async () => {
    const outboxEvents = [];
    const txHash = '0x' + 'a'.repeat(64);
    const blockHash = '0x' + 'b'.repeat(64);
    const walletAddr = '0x1111111111111111111111111111111111111111';

    // 1. Fallo definitivo on-chain (CHAIN_REVERT) en operación wallet:
    const queries = [];
    const fakeClient = {
      query: async (sql, params) => {
        const q = String(sql).trim();
        queries.push({ q, params });
        if (q.includes('INSERT INTO account_operation_notification_outbox')) {
          outboxEvents.push({ eventType: params[1], transitionReference: params[4], userId: params[5] });
          return { rows: [{ id: 1 }], rowCount: 1 };
        }
        if (q.includes('SELECT username, account_status FROM users')) {
          return { rows: [{ username: 'alice', account_status: 'active' }], rowCount: 1 };
        }
        if (q.includes('SELECT username FROM users')) {
          return { rows: [{ username: 'alice' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }
    };
    const fakeProvider = {
      getNetwork: async () => ({ chainId: 11155420n }),
      getTransactionReceipt: async () => ({ status: 0, blockHash, blockNumber: 100, hash: txHash, logs: [] }),
      getBlock: async () => ({ number: 105, hash: blockHash })
    };

    const store = new ChainOperationStore(null, fakeProvider, {
      confirmations: 1,
      finality: null,
      env: DEMO_ENV
    });

    const failedResult = await store.advanceLocked({
      id: 'op-fail-1',
      user_id: 7,
      request_key: 'wallet:op-fail-1',
      chain_id: '11155420',
      sender: '0x' + '9'.repeat(40),
      kind: 'withdraw',
      state: 'pending',
      steps: [{ hash: txHash, raw: '0x' }],
      payload: { account: walletAddr, amount: '20', planLength: 1 },
      projection: {}
    }, fakeClient);

    expect(failedResult.state).toBe('failed');
    expect(outboxEvents.some(e => e.eventType === 'wallet_operation_failed')).toBe(true);
    expect(queries.some(x => x.q === 'BEGIN')).toBe(true);
    expect(queries.some(x => x.q === 'COMMIT')).toBe(true);

    // 2. Las 4 transiciones KYC reales a través de advanceLocked -> project()
    async function runKycTransition({ id, previousKyc, nextValue, decision }) {
      const emitted = [];
      const kycClient = {
        query: async (sql, params) => {
          const q = String(sql).trim();
          if (q.startsWith('UPDATE users SET kyc_verified=')) {
            return { rows: [{ id: 7, referrer_id: null, previous_kyc_verified: previousKyc }], rowCount: 1 };
          }
          if (q.includes('INSERT INTO account_operation_notification_outbox') && q.includes("'in_app'")) {
            emitted.push(params[1]);
            return { rows: [{ id: 1 }], rowCount: 1 };
          }
          if (q.includes('SELECT username, account_status FROM users')) {
            return { rows: [{ username: 'alice', account_status: 'active' }], rowCount: 1 };
          }
          if (q.includes('SELECT username FROM users')) {
            return { rows: [{ username: 'alice' }], rowCount: 1 };
          }
          if (q.includes('credit_policy_versions')) {
            return { rows: [{ id: 1 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        }
      };
      const okProvider = {
        getNetwork: async () => ({ chainId: 11155420n }),
        getTransactionReceipt: async () => ({ status: 1, blockHash, blockNumber: 100, hash: txHash, logs: [] }),
        getBlock: async () => ({ number: 105, hash: blockHash })
      };
      const kycStore = new ChainOperationStore(null, okProvider, { confirmations: 1, finality: null, env: DEMO_ENV });
      await kycStore.advanceLocked({
        id,
        user_id: null,
        request_key: `kyc:${id}`,
        chain_id: '11155420',
        sender: '0x' + '9'.repeat(40),
        kind: 'owner:kyc',
        state: 'pending',
        steps: [{ hash: txHash, raw: '0x' }],
        payload: { planLength: 1 },
        projection: { type: 'kyc', wallet: walletAddr, value: nextValue, ...(decision ? { decision } : {}) }
      }, kycClient);
      return emitted;
    }

    expect(await runKycTransition({ id: 'kyc-1', previousKyc: false, nextValue: true })).toEqual(['kyc_approved']);
    expect(await runKycTransition({ id: 'kyc-2', previousKyc: true, nextValue: false })).toEqual(['kyc_revoked']);
    expect(await runKycTransition({ id: 'kyc-3', previousKyc: false, nextValue: false, decision: 'rejected' })).toEqual(['kyc_rejected']);
    expect(await runKycTransition({ id: 'kyc-4', previousKyc: false, nextValue: false })).toEqual([]);

    expect(buildInAppMessage('kyc_revoked')).toContain('suspendida');
    expect(buildInAppMessage('kyc_rejected')).toContain('no pudo aprobarse');
  });
});

/**
 * Resuelve de forma estrictamente fail-closed una configuración de PostgreSQL de pruebas aislada.
 * - NUNCA usa `DATABASE_URL` general (evita tocar bases Demo/Producción locales o remotas).
 * - Exige `TEST_DATABASE_URL` explícita sin parámetros (`?`) ni fragmentos (`#`) para impedir
 *   sobrescritura de `host` en el parser de `pg` (ej. `?host=example.invalid`).
 * - Devuelve únicamente campos explícitos validados (sin `connectionString`) apuntando a host
 *   loopback (`127.0.0.1`, `localhost`, `::1`) y base `wintoncoin_test` o `*_test`.
 */
function resolveIsolatedTestPgUrl(env = process.env) {
  const raw = String(env?.TEST_DATABASE_URL || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return null;
  // Rechazar cualquier parámetro de consulta o fragmento (evita `?host=example.invalid` en pg)
  if (parsed.search || parsed.hash || raw.includes('?') || raw.includes('#')) return null;

  const rawHost = String(parsed.hostname || '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(rawHost)) return null;
  const host = rawHost === '[::1]' ? '::1' : rawHost;

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const dbName = String(parsed.pathname || '').replace(/^\/+/, '');
  if (!/^(wintoncoin_test|[a-z0-9_]+_test)$/i.test(dbName)) return null;

  return {
    host,
    port,
    database: dbName,
    ...(parsed.username ? { user: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ssl: false
  };
}

describe('Aislamiento fail-closed del destino PostgreSQL de pruebas (CODEX-346/347)', () => {
  test('Sin TEST_DATABASE_URL nunca conecta a DATABASE_URL general (ni local ni remota)', () => {
    expect(resolveIsolatedTestPgUrl({
      DATABASE_URL: 'postgres://user:pass@dpg-demo.oregon-postgres.render.com:5432/wintoncoin_demo'
    })).toBeNull();
    expect(resolveIsolatedTestPgUrl({
      DATABASE_URL: 'postgres://review070:postgrespassword@127.0.0.1:5432/wintoncoin_test'
    })).toBeNull();
  });

  test('Rechaza query params (?host=...), fragmentos (#), host remoto o base sin _test; pg.Client offline resuelve solo destino local explícito', () => {
    const { Client } = require('pg');
    expect(resolveIsolatedTestPgUrl({
      TEST_DATABASE_URL: 'postgres://review070@127.0.0.1:56942/wintoncoin_test?host=example.invalid'
    })).toBeNull();
    expect(resolveIsolatedTestPgUrl({
      TEST_DATABASE_URL: 'postgres://review070@127.0.0.1:56942/wintoncoin_test#frag'
    })).toBeNull();
    expect(resolveIsolatedTestPgUrl({
      TEST_DATABASE_URL: 'postgres://user:pass@db.example.com:5432/wintoncoin_test'
    })).toBeNull();
    expect(resolveIsolatedTestPgUrl({
      TEST_DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/wintoncoin_demo'
    })).toBeNull();

    const cfg = resolveIsolatedTestPgUrl({
      TEST_DATABASE_URL: 'postgres://review070:postgrespassword@127.0.0.1:5432/wintoncoin_test'
    });
    expect(cfg).toEqual({
      host: '127.0.0.1',
      port: 5432,
      database: 'wintoncoin_test',
      user: 'review070',
      password: 'postgrespassword',
      ssl: false
    });
    expect(cfg.connectionString).toBeUndefined();

    // Verificación offline con pg.Client real (sin conectar): destino efectivo estrictamente local
    const offlineClient = new Client(cfg);
    expect(offlineClient.host).toBe('127.0.0.1');
    expect(offlineClient.port).toBe(5432);
    expect(offlineClient.database).toBe('wintoncoin_test');
    expect(offlineClient.ssl).toBe(false);
  });
});

// Integración real con PostgreSQL: solo activa cuando existe TEST_DATABASE_URL local *_test validada.
// Pasa campos explícitos (sin connectionString) y verifica identidad y dirección local antes de escribir.
const isolatedPgTarget = resolveIsolatedTestPgUrl(process.env);
const describePg = isolatedPgTarget ? describe : describe.skip;

describePg('Integración PostgreSQL real aislada — Migración 149 + FK recipient_user_id (CODEX-345/346/347)', () => {
  test('Verifica identidad y dirección loopback antes de escribir; usuario inactivo -> skipped y destinatario inexistente -> 0 sin error 23503', async () => {
    const { Pool } = require('pg');
    const pool = new Pool(isolatedPgTarget);
    const client = await pool.connect();
    try {
      const idCheck = await client.query(
        "SELECT current_database() AS db, host(inet_server_addr()) AS server_ip, current_setting('data_directory') AS data_dir"
      );
      const actualDb = String(idCheck.rows?.[0]?.db || '');
      const serverIp = idCheck.rows?.[0]?.server_ip ?? null;
      const dataDir = String(idCheck.rows?.[0]?.data_dir || '').replaceAll('\\', '/');
      const isIsolatedLocalTarget = serverIp === null
        || serverIp === '127.0.0.1'
        || serverIp === '::1'
        || dataDir.endsWith('/pg-review-070');
      if (actualDb !== isolatedPgTarget.database || !/^(wintoncoin_test|[a-z0-9_]+_test)$/i.test(actualDb) || !isIsolatedLocalTarget) {
        throw new Error(`Abortado fail-closed: destino conectado (${actualDb} @ ${serverIp}) no es base local de pruebas aislada.`);
      }

      await client.query('BEGIN');
      await migration149.up(client);
      const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const insertedUser = await client.query(
        `INSERT INTO users (username, email, password_hash, account_status)
         VALUES ($1, $2, 'hash_test', 'suspended') RETURNING id`,
        [`inactive_notif_${uniqueSuffix}`, `inactive_${uniqueSuffix}@example.com`]
      );
      const inactiveId = insertedUser.rows[0].id;
      const missingId = 2147483000;

      const c1 = await enqueueAccountOperationNotifications(client, {
        eventType: 'wallet_activated',
        transitionReference: `pg-inactive:${uniqueSuffix}`,
        recipientUserId: inactiveId,
        channels: ['in_app'],
        payload: { reference: uniqueSuffix }
      }, DEMO_ENV);
      const c2 = await enqueueAccountOperationNotifications(client, {
        eventType: 'wallet_activated',
        transitionReference: `pg-inactive:${uniqueSuffix}`,
        recipientUserId: inactiveId,
        channels: ['in_app'],
        payload: { reference: uniqueSuffix }
      }, DEMO_ENV);
      const cMissing = await enqueueAccountOperationNotifications(client, {
        eventType: 'wallet_activated',
        transitionReference: `pg-missing:${uniqueSuffix}`,
        recipientUserId: missingId,
        channels: ['in_app', 'push', 'email'],
        payload: { reference: uniqueSuffix }
      }, DEMO_ENV);

      expect(c1).toBe(1);
      expect(c2).toBe(0);
      expect(cMissing).toBe(0);

      const outboxRes = await client.query(
        'SELECT status, sent_at FROM account_operation_notification_outbox WHERE recipient_user_id = $1',
        [inactiveId]
      );
      expect(outboxRes.rowCount).toBe(1);
      expect(outboxRes.rows[0].status).toBe('skipped');
      expect(outboxRes.rows[0].sent_at).toBeNull();

      const notifRes = await client.query(
        'SELECT id FROM notifications WHERE recipient_username = $1',
        [`inactive_notif_${uniqueSuffix}`]
      );
      expect(notifRes.rowCount).toBe(0);

      // Confirmar que la transacción SQL sigue sana tras el destinatario inexistente
      const probe = await client.query('SELECT 1 AS ok');
      expect(probe.rows[0].ok).toBe(1);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
      await pool.end();
    }
  });
});
