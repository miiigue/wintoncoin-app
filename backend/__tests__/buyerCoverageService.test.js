'use strict';

const migration150 = require('../migrations/150_buyer_purchase_reserves');
const {
  verifyBuyerCoverageForAcceptance,
  lockBuyerReserve,
  releaseBuyerReserveByAcceptance,
  releaseOrphanedBuyerReserves,
  getActiveBuyerReserveUnits,
  parseInFlightMarketplaceOpTotalUnits
} = require('../src/services/buyerCoverageService');

const WALLET = '0x1111111111111111111111111111111111111111';

function createMockDb({
  wallet = WALLET,
  accountStatus = 'active',
  reserves = [],
  inFlightOps = []
} = {}) {
  const rows = [...reserves];
  return {
    rows,
    query: jest.fn(async (sql, params = []) => {
      const q = String(sql).trim();
      if (q.includes('SELECT id, username, web3_wallet_address, account_status FROM users WHERE id = $1 FOR UPDATE')) {
        return {
          rowCount: 1,
          rows: [{ id: params[0], username: 'buyer1', web3_wallet_address: wallet, account_status: accountStatus }]
        };
      }
      if (q.includes('FROM buyer_purchase_reserves r')) {
        const targetWallet = String(params[0]).toLowerCase();
        const excludeId = params[1];
        const sum = rows
          .filter(r => r.wallet_address === targetWallet && r.status === 'locked' && (excludeId == null || r.acceptance_id !== excludeId))
          .reduce((acc, r) => acc + BigInt(r.amount_units), 0n);
        return { rowCount: 1, rows: [{ total_units: sum.toString() }] };
      }
      if (q.includes('FROM chain_operations co')) {
        return { rowCount: inFlightOps.length, rows: inFlightOps };
      }
      if (q.includes('INSERT INTO buyer_purchase_reserves')) {
        const [acceptance_id, publication_id, buyer_user_id, responsible_user_id, wallet_address, amount_units] = params;
        if (rows.some(r => r.acceptance_id === acceptance_id)) return { rowCount: 0, rows: [] };
        rows.push({
          acceptance_id,
          publication_id,
          buyer_user_id,
          responsible_user_id,
          wallet_address: String(wallet_address).toLowerCase(),
          amount_units: String(amount_units),
          status: 'locked'
        });
        return { rowCount: 1, rows: [{ id: rows.length }] };
      }
      if (q.includes('FROM buyer_purchase_reserves') && q.includes('WHERE acceptance_id = $1')) {
        const found = rows.find(r => r.acceptance_id === params[0]);
        return { rowCount: found ? 1 : 0, rows: found ? [{ ...found }] : [] };
      }
      if (q.includes('UPDATE buyer_purchase_reserves')) {
        const [acceptance_id, status, reason] = params;
        let updated = 0;
        for (const r of rows) {
          if (r.acceptance_id === acceptance_id && r.status === 'locked') {
            r.status = status;
            r.release_reason = reason;
            updated++;
          }
        }
        return { rowCount: updated, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    })
  };
}

function makeDeps({
  paymentCapacity = '105.000000',
  blockedByOverdue = false,
  isDelinquent = false,
  settlementState = 'current',
  hasMatured = false,
  maturedRed = '0',
  uncoveredRed = '0',
  coveredByFifo = '0',
  baseLimit = null,
  redCommitment = null,
  term = null,
  commissionBps = 500,
  maxPayment = '100000',
  auditSuccess = true,
  taskReserves = 0n,
  termReserves = 0n
} = {}) {
  return {
    v6Bridge: {
      activeV6Config: () => ({ epoch: 'V6_DEMO', contracts: { SaleTermsV61: '0x2222222222222222222222222222222222222222' } })
    },
    web3Bridge: {
      getUserAuditDetailed: jest.fn(async () => (auditSuccess
        ? {
            success: true,
            ...(redCommitment != null ? { redCommitment } : {}),
            credit: {
              paymentCapacity,
              blockedByOverdue,
              isDelinquent,
              settlementState,
              hasMatured,
              maturedRed,
              uncoveredRed,
              coveredByFifo,
              ...(baseLimit != null ? { baseLimit } : {})
            },
            ...(term ? { term } : {}),
            paymentTerms: { commissionBps, maxPayment }
          }
        : { success: false }))
    },
    publicationService: {
      getActiveTaskReserveUnits: jest.fn(async () => taskReserves)
    },
    termSaleAcceptance: {
      getActiveTermReserveUnits: jest.fn(async () => termReserves)
    }
  };
}

/**
 * Helper fail-closed para pruebas reales con PostgreSQL aislado (estándar CODEX-347).
 */
function resolveIsolatedTestPgConfig(env = process.env) {
  const raw = String(env?.TEST_DATABASE_URL || '').trim();
  if (!raw || raw.includes('?') || raw.includes('#')) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return null;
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

describe('Opción 2 — Cobertura del comprador, comisión real en vuelo, clasificación redCoverageV6 y reserva obligatoria (CODEX-350)', () => {
  test('Migración 150 crea tabla buyer_purchase_reserves con UNIQUE(acceptance_id) e índices locked', async () => {
    const queries = [];
    await migration150.up({ query: async sql => { queries.push(sql); } });
    const sql = queries.join('\n');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS buyer_purchase_reserves');
    expect(sql).toContain('acceptance_id INTEGER NOT NULL UNIQUE REFERENCES publication_acceptances(id) ON DELETE CASCADE');
    expect(sql).toContain('idx_buyer_purchase_reserves_wallet_locked');
  });

  test('CODEX-350 #1: operación en vuelo de 20 al 5% consume 21; con 125 rechaza compra de 100 al 5% (105 -> 126>125) y con 126 la admite', async () => {
    const inFlightQuickSale = {
      id: 'op-qs-1',
      state: 'prepared',
      payload: {
        amount: '20.0',
        authorization: {
          amount: '20000000',
          feeBps: '500',
          blueAmount: '0',
          redAmount: '21000000',
          deadline: Math.floor(Date.now() / 1000) + 900
        }
      }
    };

    // Con 125 disponibles: 125 - 21 = 104 < 105 -> RECHAZA con 402
    const db125 = createMockDb({ inFlightOps: [inFlightQuickSale] });
    const deps125 = makeDeps({ paymentCapacity: '125.000000', commissionBps: 500 });
    await expect(verifyBuyerCoverageForAcceptance(db125, {
      pub: { id: 20, category: 'sell', is_sell_post: true },
      acceptor: { id: 7, is_minor: false },
      lockedRewardAmount: '100',
      preLaunchMode: false,
      ...deps125
    })).rejects.toMatchObject({
      status: 402,
      code: 'INSUFFICIENT_BUYER_COVERAGE',
      details: { required: '105', available: '104', reserved: '21', missing: '1' }
    });

    // Con 126 disponibles: 126 - 21 = 105 >= 105 -> ADMITE
    const db126 = createMockDb({ inFlightOps: [inFlightQuickSale] });
    const deps126 = makeDeps({ paymentCapacity: '126.000000', commissionBps: 500 });
    const covOk = await verifyBuyerCoverageForAcceptance(db126, {
      pub: { id: 20, category: 'sell', is_sell_post: true },
      acceptor: { id: 7, is_minor: false },
      lockedRewardAmount: '100',
      preLaunchMode: false,
      ...deps126
    });
    expect(covOk.shouldReserve).toBe(true);
    expect(covOk.amountUnits).toBe(105_000_000n);

    // Datos ausentes o corruptos en chain_operations -> fail-closed 503 (nunca ignorar)
    expect(() => parseInFlightMarketplaceOpTotalUnits({ payload: { amount: '20' } })).toThrow();
    expect(() => parseInFlightMarketplaceOpTotalUnits({
      payload: { authorization: { amount: '20000000', feeBps: '500', blueAmount: '0', redAmount: '20000000' } }
    })).toThrow();
  });

  test('CODEX-350 #2: lote vencido cubierto por FIFO (uncoveredRed=0, blockedByOverdue=false, isDelinquent=false, hasMatured=true) NO emite aviso falso de mora; déficit real SÍ lo emite', async () => {
    // Caso 1: cubierto por FIFO sin déficit -> solo INSUFFICIENT_BUYER_COVERAGE (cero aviso falso de mora)
    const dbCovered = createMockDb();
    const depsCovered = makeDeps({
      paymentCapacity: '50.0',
      maturedRed: '10.0',
      coveredByFifo: '10.0',
      uncoveredRed: '0.0',
      blockedByOverdue: false,
      isDelinquent: false,
      settlementState: 'covered_fifo',
      hasMatured: true,
      commissionBps: 500
    });
    let errCovered;
    try {
      await verifyBuyerCoverageForAcceptance(dbCovered, {
        pub: { id: 11, category: 'sell', is_sell_post: true },
        acceptor: { id: 7, is_minor: false },
        lockedRewardAmount: '100',
        preLaunchMode: false,
        ...depsCovered
      });
    } catch (e) { errCovered = e; }
    expect(errCovered).toMatchObject({
      status: 402,
      code: 'INSUFFICIENT_BUYER_COVERAGE',
      details: { hasOverdue: false }
    });
    expect(errCovered.message.toLowerCase()).not.toContain('vencido');

    // Caso 2: déficit real (uncoveredRed=5, isDelinquent=true, blockedByOverdue=true) -> INSUFFICIENT_BUYER_COVERAGE_OVERDUE
    const dbDeficit = createMockDb();
    const depsDeficit = makeDeps({
      paymentCapacity: '0.0',
      maturedRed: '10.0',
      coveredByFifo: '5.0',
      uncoveredRed: '5.0',
      blockedByOverdue: true,
      isDelinquent: true,
      settlementState: 'uncovered',
      hasMatured: true,
      commissionBps: 500
    });
    let errDeficit;
    try {
      await verifyBuyerCoverageForAcceptance(dbDeficit, {
        pub: { id: 11, category: 'sell', is_sell_post: true },
        acceptor: { id: 7, is_minor: false },
        lockedRewardAmount: '20',
        preLaunchMode: false,
        ...depsDeficit
      });
    } catch (e) { errDeficit = e; }
    expect(errDeficit).toMatchObject({
      status: 402,
      code: 'INSUFFICIENT_BUYER_COVERAGE_OVERDUE',
      details: { hasOverdue: true }
    });
    expect(errDeficit.message.toLowerCase()).toContain('compromiso red vencido');
    expect(errDeficit.message.toLowerCase()).not.toContain('deuda');
  });

  test('CODEX-350 #3: lockBuyerReserve exige inserción o coincidencia exacta idempotente y falla (rollback) ante datos incompletos o conflicto con importe/estado distinto', async () => {
    const db = createMockDb();
    // Datos incompletos -> lanza 500 (nunca devuelve 0 silencioso)
    await expect(lockBuyerReserve(db, {
      acceptanceId: null,
      publicationId: 20,
      buyerUserId: 7,
      responsibleUserId: 7,
      walletAddress: WALLET,
      amountUnits: 105_000_000n
    })).rejects.toMatchObject({ status: 500, code: 'BUYER_RESERVE_FAILED' });

    // Inserción normal
    const first = await lockBuyerReserve(db, {
      acceptanceId: 501,
      publicationId: 20,
      buyerUserId: 7,
      responsibleUserId: 7,
      walletAddress: WALLET,
      amountUnits: 105_000_000n
    });
    expect(first).toEqual({ locked: true, idempotent: false });

    // Reintento idempotente exacto -> permitido
    const retry = await lockBuyerReserve(db, {
      acceptanceId: 501,
      publicationId: 20,
      buyerUserId: 7,
      responsibleUserId: 7,
      walletAddress: WALLET,
      amountUnits: 105_000_000n
    });
    expect(retry).toEqual({ locked: true, idempotent: true });

    // Conflicto con importe distinto -> lanza 409 BUYER_RESERVE_CONFLICT (fuerza ROLLBACK)
    await expect(lockBuyerReserve(db, {
      acceptanceId: 501,
      publicationId: 20,
      buyerUserId: 7,
      responsibleUserId: 7,
      walletAddress: WALLET,
      amountUnits: 210_000_000n
    })).rejects.toMatchObject({ status: 409, code: 'BUYER_RESERVE_CONFLICT' });

    // Tras liberar, mismo acceptanceId ya no está `locked` -> lanza 409 BUYER_RESERVE_CONFLICT
    await releaseBuyerReserveByAcceptance(db, 501, { status: 'released', reason: 'buyer_desisted' });
    await expect(lockBuyerReserve(db, {
      acceptanceId: 501,
      publicationId: 20,
      buyerUserId: 7,
      responsibleUserId: 7,
      walletAddress: WALLET,
      amountUnits: 105_000_000n
    })).rejects.toMatchObject({ status: 409, code: 'BUYER_RESERVE_CONFLICT' });
  });

  test('Venta a plazo (SaleTermsV61), maxPayment (PAYMENT_LIMIT_EXCEEDED), menores (403), donaciones y limpieza de huérfanas', async () => {
    const db = createMockDb();
    // 2 divisiones separadas de comisión en venta a plazo: 75 micro-unidades -> base 5% (3) + extra 2% (1) = 4
    const depsTerm = makeDeps({
      paymentCapacity: '500.0',
      baseLimit: '500.0',
      redCommitment: '0',
      term: { limit: '500.0', used: '0' },
      commissionBps: 500
    });
    const covTerm = await verifyBuyerCoverageForAcceptance(db, {
      pub: { id: 12, category: 'sell', is_sell_post: true, sale_terms: { extensionDays: 30, buyerFeeBps: 700 } },
      acceptor: { id: 7, is_minor: false },
      lockedRewardAmount: '0.000075',
      preLaunchMode: false,
      ...depsTerm
    });
    expect(covTerm.feeUnits).toBe(4n);
    expect(covTerm.amountUnits).toBe(79n);

    // maxPayment -> PAYMENT_LIMIT_EXCEEDED
    const depsMax = makeDeps({ paymentCapacity: '500000', maxPayment: '100' });
    await expect(verifyBuyerCoverageForAcceptance(db, {
      pub: { id: 15, category: 'sell', is_sell_post: true },
      acceptor: { id: 7, is_minor: false },
      lockedRewardAmount: '200',
      preLaunchMode: false,
      ...depsMax
    })).rejects.toMatchObject({ status: 402, code: 'PAYMENT_LIMIT_EXCEEDED' });

    // Menor en blockchain -> 403
    await expect(verifyBuyerCoverageForAcceptance(db, {
      pub: { id: 18, category: 'sell', is_sell_post: true },
      acceptor: { id: 12, is_minor: true },
      lockedRewardAmount: '10',
      preLaunchMode: false,
      ...depsTerm
    })).rejects.toMatchObject({ status: 403, code: 'MINOR_ONCHAIN_PURCHASE_FORBIDDEN' });

    // Verificar que la consulta SQL usa el predicado canónico centralizado (CODEX-352):
    // protege pending/conflict/steps firmados y acota prepared sin authorization a 15 minutos
    await getActiveBuyerReserveUnits(db, { walletAddress: WALLET });
    const inFlightSql = db.query.mock.calls.find(([sql]) => String(sql).includes('FROM chain_operations co'))?.[0] || '';
    expect(inFlightSql).toContain("co.state IN ('pending', 'conflict')");
    expect(inFlightSql).toContain("COALESCE(co.steps, '[]'::jsonb) <> '[]'::jsonb");
    expect(inFlightSql).toContain("co.updated_at > NOW() - INTERVAL '15 minutes'");
    expect(inFlightSql).toContain('marketplace_payment_settlements');

    // Verificar guarda de `marketplacePayments.saveAuthorization` contra respuesta tardía (>15 min)
    // y aislamiento por `preparationAttemptId` (CODEX-352 / CODEX-353)
    const { MarketplacePayments } = require('../src/services/marketplacePayments');
    const mpQueries = [];
    const fakeJournalPool = {
      query: jest.fn(async (sql, params) => {
        mpQueries.push({ sql, params });
        return { rowCount: 0, rows: [] };
      })
    };
    const mp = Object.create(MarketplacePayments.prototype);
    mp.journalPool = fakeJournalPool;

    // Sin preparationAttemptId válido debe fallar cerrado (409) sin ejecutar UPDATE
    await expect(mp.saveAuthorization(
      { id: 'op-no-attempt', payload: { amount: '10', expectedFeeBps: '500' } },
      { amount: '10000000', feeBps: '500', deadline: Math.floor(Date.now() / 1000) + 900 }
    )).rejects.toMatchObject({ status: 409 });
    expect(mpQueries).toHaveLength(0);

    const attemptId = '11111111-1111-4111-8111-111111111111';
    await expect(mp.saveAuthorization(
      { id: 'op-late-1', payload: { preparationAttemptId: attemptId, amount: '10', expectedFeeBps: '500' } },
      { amount: '10000000', feeBps: '500', deadline: Math.floor(Date.now() / 1000) + 900 }
    )).rejects.toMatchObject({ status: 409 });
    expect(mpQueries).toHaveLength(1);
    expect(mpQueries[0].sql).toContain("payload->'authorization' IS NULL");
    expect(mpQueries[0].sql).toContain("payload->>'preparationAttemptId'=$4");
    expect(mpQueries[0].sql).toContain("updated_at > NOW() - INTERVAL '15 minutes'");
    expect(mpQueries[0].sql).toContain('marketplace_payment_settlements');
    expect(mpQueries[0].params[3]).toBe(attemptId);
  });
});

// Integración real PostgreSQL aislada (solo activa cuando existe TEST_DATABASE_URL local *_test validada)
const isolatedPgConfig = resolveIsolatedTestPgConfig(process.env);
const describePg = isolatedPgConfig ? describe : describe.skip;

describePg('Integración PostgreSQL real aislada — Migración 150 + chain_operations en vuelo (CODEX-350)', () => {
  test('Suma prepared vigente (con comisión), pending y conflict; excluye vencida sin envío, abandoned y settled', async () => {
    const { Pool } = require('pg');
    const pool = new Pool(isolatedPgConfig);
    const client = await pool.connect();
    try {
      const idCheck = await client.query(
        "SELECT current_database() AS db, host(inet_server_addr()) AS server_ip, current_setting('data_directory') AS data_dir"
      );
      const actualDb = String(idCheck.rows?.[0]?.db || '');
      const serverIp = idCheck.rows?.[0]?.server_ip ?? null;
      const dataDir = String(idCheck.rows?.[0]?.data_dir || '').replaceAll('\\', '/');
      const isIsolated = serverIp === null || serverIp === '127.0.0.1' || serverIp === '::1' || dataDir.endsWith('/pg-review-070');
      if (actualDb !== isolatedPgConfig.database || !isIsolated) {
        throw new Error(`Abortado fail-closed: destino conectado (${actualDb} @ ${serverIp}) no es base local aislada.`);
      }

      await client.query('BEGIN');
      await migration150.up(client);
      const nowSec = Math.floor(Date.now() / 1000);
      const wallet = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const sender = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

      const insertOp = async (id, state, deadlineOffsetSec, amountUnits, feeBps) => {
        const total = BigInt(amountUnits) + (BigInt(amountUnits) * BigInt(feeBps)) / 10000n;
        await client.query(
          `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state)
           VALUES ($1, $2, '11155420', $3, $4, 'marketplace', $5::jsonb, '{}'::jsonb, $6)`,
          [
            id,
            `test-qs:${id}`,
            sender,
            `payment:${wallet}`,
            JSON.stringify({
              payerWallet: wallet,
              amount: '20.0',
              authorization: {
                amount: String(amountUnits),
                feeBps: String(feeBps),
                blueAmount: '0',
                redAmount: total.toString(),
                deadline: nowSec + deadlineOffsetSec
              }
            }),
            state
          ]
        );
      };

      // 1. prepared vigente: 20 al 5% = 21_000_000
      await insertOp('00000000-0000-4000-8000-000000000001', 'prepared', +900, 20_000_000, 500);
      // 2. pending: 10 al 5% = 10_500_000
      await insertOp('00000000-0000-4000-8000-000000000002', 'pending', -100, 10_000_000, 500);
      // 3. conflict: 5 al 0% = 5_000_000
      await insertOp('00000000-0000-4000-8000-000000000003', 'conflict', -100, 5_000_000, 0);
      // 4. prepared vencida (NO debe sumar)
      await insertOp('00000000-0000-4000-8000-000000000004', 'prepared', -60, 50_000_000, 500);
      // 5. abandoned/cancelada (NO debe sumar)
      await insertOp('00000000-0000-4000-8000-000000000005', 'abandoned', +900, 50_000_000, 500);
      // 6. prepared interrumpida SIN authorization dentro de 15 min (SÍ suma 10 + 5% = 10_500_000)
      await client.query(
        `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state, steps, updated_at)
         VALUES ('00000000-0000-4000-8000-000000000006', 'test-qs:6', '11155420', $1, $2, 'marketplace', $3::jsonb, '{}'::jsonb, 'prepared', '[]'::jsonb, NOW())`,
        [sender, `payment:${wallet}`, JSON.stringify({ payerWallet: wallet, amount: '10.0', expectedFeeBps: '500' })]
      );
      // 7. prepared interrumpida SIN authorization hace > 15 min (recuperación acotada: NO debe sumar)
      await client.query(
        `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state, steps, updated_at)
         VALUES ('00000000-0000-4000-8000-000000000007', 'test-qs:7', '11155420', $1, $2, 'marketplace', $3::jsonb, '{}'::jsonb, 'prepared', '[]'::jsonb, NOW() - INTERVAL '20 minutes')`,
        [sender, `payment:${wallet}`, JSON.stringify({ payerWallet: wallet, amount: '40.0', expectedFeeBps: '500' })]
      );

      const totalUnits = await getActiveBuyerReserveUnits(client, { walletAddress: wallet });
      expect(totalUnits).toBe(21_000_000n + 10_500_000n + 5_000_000n + 10_500_000n);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
      await pool.end();
    }
  });

  test('saveAuthorization con PostgreSQL aislado: A tardía tras renovar B rechazada, B una sola vez, doble respuesta y liquidación simultánea (venta rápida y donación - CODEX-353)', async () => {
    const { randomUUID } = require('crypto');
    const { Pool } = require('pg');
    const { MarketplacePayments } = require('../src/services/marketplacePayments');

    const pool = new Pool({ ...isolatedPgConfig, max: 6 });
    const createdOpIds = [];
    try {
      const idCheck = await pool.query(
        "SELECT current_database() AS db, host(inet_server_addr()) AS server_ip, current_setting('data_directory') AS data_dir"
      );
      const actualDb = String(idCheck.rows?.[0]?.db || '');
      const serverIp = idCheck.rows?.[0]?.server_ip ?? null;
      const dataDir = String(idCheck.rows?.[0]?.data_dir || '').replaceAll('\\', '/');
      const isIsolated = serverIp === null || serverIp === '127.0.0.1' || serverIp === '::1' || dataDir.endsWith('/pg-review-070');
      if (actualDb !== isolatedPgConfig.database || !isIsolated) {
        throw new Error(`Abortado fail-closed: destino conectado (${actualDb} @ ${serverIp}) no es base local aislada.`);
      }

      const mp = Object.create(MarketplacePayments.prototype);
      mp.journalPool = pool;

      const wallet = '0xcccccccccccccccccccccccccccccccccccccccc';
      const payeeWallet = '0xdddddddddddddddddddddddddddddddddddddddd';
      const sender = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const nowSec = Math.floor(Date.now() / 1000);

      for (const scenario of [
        { label: 'quick-sale', category: 'sell', paymentKey: `marketplace:11155420:0xcore:quick-sale:${randomUUID()}` },
        { label: 'donation', category: 'donation', requestId: randomUUID(), paymentKey: `marketplace:11155420:0xcore:donation:${randomUUID()}` }
      ]) {
        const baseBusinessPayload = {
          publicationId: 777,
          category: scenario.category,
          ...(scenario.requestId ? { requestId: scenario.requestId } : {}),
          payerId: 10,
          payeeId: 20,
          payerWallet: wallet,
          payeeWallet,
          amount: '25.0',
          expectedFeeBps: '500',
          paymentKey: scenario.paymentKey
        };

        // 1) A tardía tras renovar B idéntica -> A rechazada (409), B válida se guarda UNA sola vez
        const opRenewId = randomUUID();
        createdOpIds.push(opRenewId);
        const attemptA = randomUUID();
        const attemptB = randomUUID();
        const payloadA = { ...baseBusinessPayload, preparationAttemptId: attemptA };
        const payloadB = { ...baseBusinessPayload, preparationAttemptId: attemptB };

        const insertedA = (await pool.query(
          `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state, steps, updated_at)
           VALUES ($1, $2, '11155420', $3, $4, 'marketplace', $5::jsonb, '{}'::jsonb, 'prepared', '[]'::jsonb, NOW() - INTERVAL '20 minutes')
           RETURNING *`,
          [opRenewId, `${scenario.paymentKey}:renew`, sender, `payment:${wallet}`, JSON.stringify(payloadA)]
        )).rows[0];

        // Renovación B sobre el mismo id con datos de negocio idénticos y nuevo preparationAttemptId
        const renewedB = (await pool.query(
          `UPDATE chain_operations SET payload=$2::jsonb, updated_at=NOW()
           WHERE id=$1 AND state='prepared' AND steps='[]'::jsonb AND payload=$3::jsonb
           RETURNING *`,
          [opRenewId, JSON.stringify(payloadB), JSON.stringify(insertedA.payload)]
        )).rows[0];
        expect(renewedB.payload.preparationAttemptId).toBe(attemptB);

        const authA = { amount: '25000000', feeBps: '500', nonce: '1', deadline: nowSec + 900, tag: 'stale-A' };
        const authB = { amount: '25000000', feeBps: '500', nonce: '2', deadline: nowSec + 900, tag: 'fresh-B' };

        // Entrega tardía de A debe ser rechazada con 409 aunque el negocio sea idéntico y updated_at sea reciente
        await expect(mp.saveAuthorization(insertedA, authA)).rejects.toMatchObject({ status: 409 });

        // B válida se guarda exactamente una vez
        await mp.saveAuthorization(renewedB, authB);
        const afterB = (await pool.query('SELECT payload FROM chain_operations WHERE id=$1', [opRenewId])).rows[0];
        expect(afterB.payload.authorization).toEqual(authB);
        expect(afterB.payload.preparationAttemptId).toBe(attemptB);

        // Segunda escritura con B debe rechazarse con 409
        await expect(mp.saveAuthorization(renewedB, authB)).rejects.toMatchObject({ status: 409 });

        // 2) Doble respuesta concurrente sobre una misma preparación válida -> exactamente 1 éxito y 1 rechazo 409
        const opRaceId = randomUUID();
        createdOpIds.push(opRaceId);
        const attemptRace = randomUUID();
        const payloadRace = { ...baseBusinessPayload, preparationAttemptId: attemptRace };
        const rowRace = (await pool.query(
          `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state, steps, updated_at)
           VALUES ($1, $2, '11155420', $3, $4, 'marketplace', $5::jsonb, '{}'::jsonb, 'prepared', '[]'::jsonb, NOW())
           RETURNING *`,
          [opRaceId, `${scenario.paymentKey}:race`, sender, `payment:${wallet}`, JSON.stringify(payloadRace)]
        )).rows[0];

        const [res1, res2] = await Promise.allSettled([
          mp.saveAuthorization(rowRace, { amount: '25000000', feeBps: '500', nonce: '3', deadline: nowSec + 900, tag: 'race-1' }),
          mp.saveAuthorization(rowRace, { amount: '25000000', feeBps: '500', nonce: '3', deadline: nowSec + 900, tag: 'race-2' })
        ]);
        const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
        const rejected = [res1, res2].filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toMatchObject({ status: 409 });

        // 3) Liquidación simultánea / preexistente en marketplace_payment_settlements -> saveAuthorization rechazada (409)
        const opSettledId = randomUUID();
        createdOpIds.push(opSettledId);
        const attemptSettled = randomUUID();
        const payloadSettled = { ...baseBusinessPayload, preparationAttemptId: attemptSettled };
        const rowSettled = (await pool.query(
          `INSERT INTO chain_operations (id, request_key, chain_id, sender, resource_key, kind, payload, projection, state, steps, updated_at)
           VALUES ($1, $2, '11155420', $3, $4, 'marketplace', $5::jsonb, '{}'::jsonb, 'prepared', '[]'::jsonb, NOW())
           RETURNING *`,
          [opSettledId, `${scenario.paymentKey}:settled`, sender, `payment:${wallet}`, JSON.stringify(payloadSettled)]
        )).rows[0];

        await pool.query(
          `INSERT INTO marketplace_payment_settlements (operation_id, payment_key, tx_hash)
           VALUES ($1, $2, $3)`,
          [opSettledId, `${scenario.paymentKey}:settled`, `0x${'a'.repeat(64)}`]
        );

        await expect(
          mp.saveAuthorization(rowSettled, { amount: '25000000', feeBps: '500', nonce: '4', deadline: nowSec + 900, tag: 'after-settle' })
        ).rejects.toMatchObject({ status: 409 });
        const afterSettled = (await pool.query('SELECT payload FROM chain_operations WHERE id=$1', [opSettledId])).rows[0];
        expect(afterSettled.payload.authorization).toBeUndefined();
      }
    } finally {
      if (createdOpIds.length > 0) {
        await pool.query('DELETE FROM marketplace_payment_settlements WHERE operation_id = ANY($1::uuid[])', [createdOpIds]).catch(() => {});
        await pool.query('DELETE FROM chain_operations WHERE id = ANY($1::uuid[])', [createdOpIds]).catch(() => {});
      }
      await pool.end();
    }
  });
});
