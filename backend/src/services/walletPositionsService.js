'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - SERVICIO DE POSICIONES UNIFICADAS BLUE Y RED (V6 On-Chain First)
 * ============================================================================
 * Entrega el desglose auditable unificado de:
 *  1. Compromisos RED (`getRedCommitmentsForUser`): lista única de operaciones
 *     con estado verificado on-chain (`overdue`, `pending`, `partial`,
 *     `fulfilled`, `historical_unlinked`), prórrogas (`CommitmentExtended`)
 *     con recargo separado del original, y conciliación 1:1 en `BigInt`.
 *  2. Posiciones BLUE (`getBluePositionsForUser`): lista única con estado
 *     verificado (`parking`, `partial`, `term_locked`, `released`, `used`,
 *     `historical_unlinked`) sin inventar `parkingIndex` para `TermCredited`
 *     y sin inferir gasto por limpieza de parking (`cleanParking`).
 *
 * Estándares FinTech / SOC 2 / Zero-Trust (CODEX-389):
 *  - Autenticación estricta previa (`req.user.userId`) antes de tocar caché.
 *  - Caché LRU acotada + Single-Flight indexada por
 *    (chainId, fingerprint, wallet, asset, blockHash, projectionVersion, filter, offset, limit).
 *    Nunca reutiliza entre bloques distintos por igualdad de saldos o ledgerVersion.
 *  - Invalidación entre instancias vía `projection_version` en PostgreSQL y
 *    expiración corta (`30s`). Fail-closed (HTTP 503) ante error RPC.
 *  - Consultas PostgreSQL 100% parametrizadas (`$1`, `$2`, ...).
 * ============================================================================
 */

const { Contract, ethers, formatUnits, getAddress } = require('ethers');
const chainDeployment = require('./chainDeployment');
const v6ChainBridge = require('./v6ChainBridge');
const v6ReleasePin = require('./v6ReleasePin');
const projection = require('./walletPositionsProjection');

const MAX_ACCOUNT_RED_LOTS = 200;
const MAX_SCAN_BLUE_PARKING_LOTS = 200;
const MAX_EXTRA_PARKING_LOOKUPS = 50;
const INLINE_HTTP_LOG_REQUESTS = 4;
const INLINE_HTTP_RECEIPTS = 6;
const MAX_HISTORY_ROWS = 100;
const CHUNK_SIZE = 25;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const DEFAULT_CACHE_TTL_MS = 30 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 200;
const DEFAULT_HEAD_CACHE_TTL_MS = 2000;
const DEFAULT_NETWORK_CACHE_TTL_MS = 60 * 1000;

const RED_ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)'
];

const COMMITMENT_LEDGER_ABI = [
  'function outstanding(address) view returns (uint256)',
  'function matured(address) view returns (uint256)',
  'function firstLotId(address) view returns (uint256)',
  'function nextLotId() view returns (uint256)',
  'function lot(address,uint256) view returns (uint256 dueAt, uint256 amount, uint256 fee, uint256 margin, bool active)',
  'event CommitmentCreated(address indexed account, uint256 indexed lotId, uint256 amount, uint256 dueAt, uint256 fee, uint256 margin)',
  'event CommitmentExtended(address indexed account, uint256 indexed lotId, uint256 newDueAt, uint256 addedFee, uint256 addedMargin)'
];

const BLUE_TOKEN_V6_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function availableBalanceOf(address) view returns (uint256)',
  'function lockedBalanceOf(address) view returns (uint256)',
  'function strictLockedBalanceOf(address) view returns (uint256)',
  'function parkingLotsCount(address) view returns (uint256)',
  'function parkingHead(address) view returns (uint256)',
  'function parkingLots(address,uint256) view returns (uint256 remaining, uint256 releaseAt)'
];

function createHttpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Caché LRU acotada con TTL corto + agrupación de solicitudes en vuelo (Single-Flight).
 * Permite crear instancias aisladas para pruebas multi-instancia (CODEX-389).
 */
function createPositionsCache({
  ttlMs = DEFAULT_CACHE_TTL_MS,
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  headTtlMs = DEFAULT_HEAD_CACHE_TTL_MS,
  networkTtlMs = DEFAULT_NETWORK_CACHE_TTL_MS
} = {}) {
  const store = new Map();
  const inFlight = new Map();
  const headCache = new WeakMap();
  const headInFlight = new WeakMap();
  const networkCache = new WeakMap();

  function get(key, nowMs = Date.now()) {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      store.delete(key);
      return null;
    }
    // Refrescar posición LRU
    store.delete(key);
    store.set(key, entry);
    return entry.value;
  }

  function set(key, value, nowMs = Date.now()) {
    if (store.has(key)) store.delete(key);
    store.set(key, { value, expiresAt: nowMs + ttlMs });
    while (store.size > maxEntries) {
      const oldestKey = store.keys().next().value;
      store.delete(oldestKey);
    }
  }

  function invalidateWallet(wallet) {
    const target = projection.normalizeAddr(wallet);
    if (!target) return;
    for (const key of store.keys()) {
      if (key.includes(`"${target}"`)) store.delete(key);
    }
  }

  function clear() {
    store.clear();
    inFlight.clear();
  }

  async function getNetworkCached(provider) {
    const nowMs = Date.now();
    const cached = networkCache.get(provider);
    if (cached && cached.expiresAt > nowMs) return cached.value;
    const net = await provider.getNetwork();
    networkCache.set(provider, { value: net, expiresAt: nowMs + networkTtlMs });
    return net;
  }

  async function getLatestBlockCached(provider, { bypass = false } = {}) {
    const nowMs = Date.now();
    if (!bypass && headTtlMs > 0) {
      const cached = headCache.get(provider);
      if (cached && cached.expiresAt > nowMs) return cached.value;
      const pending = headInFlight.get(provider);
      if (pending) return pending;
    }
    const promise = Promise.resolve()
      .then(() => provider.getBlock('latest'))
      .then((blk) => {
        if (blk && blk.hash && Number.isSafeInteger(blk.timestamp) && headTtlMs > 0) {
          headCache.set(provider, { value: blk, expiresAt: Date.now() + headTtlMs });
        }
        return blk;
      })
      .finally(() => {
        headInFlight.delete(provider);
      });
    headInFlight.set(provider, promise);
    return promise;
  }

  async function runSingleFlight(key, loader) {
    const cached = get(key);
    if (cached) return { value: cached, cacheHit: true };
    if (inFlight.has(key)) {
      const value = await inFlight.get(key);
      return { value, cacheHit: true };
    }
    const promise = Promise.resolve()
      .then(loader)
      .then((result) => {
        set(key, result);
        return result;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, promise);
    const value = await promise;
    return { value, cacheHit: false };
  }

  return {
    get,
    set,
    invalidateWallet,
    clear,
    getNetworkCached,
    getLatestBlockCached,
    runSingleFlight,
    size: () => store.size
  };
}

const defaultCache = createPositionsCache();

function normalizePagination(options = {}) {
  const rawOffset = options.offset ?? 0;
  const rawLimit = options.limit ?? DEFAULT_PAGE_LIMIT;
  const offset = Number(rawOffset);
  const limit = Number(rawLimit);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000) {
    throw createHttpError(400, 'Parámetro offset inválido.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw createHttpError(400, 'Parámetro limit inválido.');
  }
  let atBlock = null;
  if (options.atBlock !== undefined && options.atBlock !== null && String(options.atBlock).trim() !== '') {
    const parsedBlock = Number(options.atBlock);
    if (!Number.isSafeInteger(parsedBlock) || parsedBlock < 1) {
      throw createHttpError(400, 'Parámetro atBlock inválido.');
    }
    atBlock = parsedBlock;
  }
  const rawFilter = options.filter !== undefined && options.filter !== null
    ? String(options.filter).trim().toLowerCase()
    : 'all';
  if (rawFilter !== 'all' && rawFilter !== 'active') {
    throw createHttpError(400, 'Parámetro filter inválido.');
  }
  return { offset, limit, atBlock, filter: rawFilter };
}

function resolveLedgerStartBlock(config, headBlockNumber) {
  const explicit = Number(config?.startBlock ?? config?.manifest?.startBlock);
  if (Number.isInteger(explicit) && explicit >= 0 && explicit <= headBlockNumber) {
    return explicit;
  }
  const pinnedBlocks = Object.values(v6ReleasePin?.startBlocks || {})
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= headBlockNumber);
  if (pinnedBlocks.length > 0) {
    return Math.max(0, Math.min(...pinnedBlocks) - 500);
  }
  return Math.max(0, headBlockNumber - projection.INITIAL_LOG_WINDOW_BLOCKS * 20);
}

/**
 * Valida y obtiene la billetera asociada al usuario autenticado desde PostgreSQL.
 */
async function resolveAuthenticatedWallet(pool, user) {
  const userId = Number(user?.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw createHttpError(401, 'Sesión inválida. Inicia sesión nuevamente.');
  }
  const res = await pool.query(
    'SELECT web3_wallet_address FROM users WHERE id = $1',
    [userId]
  );
  if (!res.rows || res.rows.length === 0) {
    throw createHttpError(404, 'No se encontró tu cuenta.');
  }
  const rawWallet = res.rows[0].web3_wallet_address;
  if (!rawWallet || !ethers.isAddress(rawWallet) || rawWallet.toLowerCase() === ethers.ZeroAddress) {
    return { userId, wallet: null };
  }
  return { userId, wallet: getAddress(rawWallet) };
}

/**
 * Ancla todas las lecturas RPC a un único bloque canónico verificado (anti-reorg).
 */
async function createCanonicalBlockRunner(provider, config, atBlock = null, { cache = null, bypassHeadCache = false } = {}) {
  if (!provider || !config?.contracts || !config?.chainId) {
    throw createHttpError(503, 'El servicio blockchain no está disponible en este momento.');
  }
  const network = cache?.getNetworkCached
    ? await cache.getNetworkCached(provider)
    : await provider.getNetwork();
  if (String(network.chainId) !== String(config.chainId)) {
    throw createHttpError(503, 'La red blockchain no coincide con la configuración esperada.');
  }
  const head = cache?.getLatestBlockCached
    ? await cache.getLatestBlockCached(provider, { bypass: bypassHeadCache || atBlock !== null })
    : await provider.getBlock('latest');
  const nowSec = Math.floor(Date.now() / 1000);
  const age = nowSec - Number(head?.timestamp);
  if (!head || !head.hash || !Number.isSafeInteger(head.timestamp) || age < -60 || age > 300) {
    throw createHttpError(503, 'El nodo blockchain está desactualizado. Intenta nuevamente.');
  }
  let block = head;
  if (atBlock !== null && atBlock <= head.number && head.number - atBlock <= 200) {
    const pinned = await provider.getBlock(atBlock);
    if (pinned && pinned.hash && Number.isSafeInteger(pinned.timestamp)) {
      block = pinned;
    }
  }
  const runner = {
    provider,
    call: (tx) => provider.send('eth_call', [
      { to: tx.to, data: tx.data },
      { blockHash: block.hash, requireCanonical: true }
    ])
  };
  return { block, runner };
}

async function verifyBlockStillCanonical(provider, block) {
  const recheck = await provider.getBlock(block.number);
  if (!recheck || recheck.hash !== block.hash) {
    throw createHttpError(503, 'La información cambió durante la lectura. Intenta nuevamente.');
  }
}

/**
 * Consulta historial auditable de operaciones liquidadas en PostgreSQL.
 */
async function fetchAuditablePaymentHistory(pool, { userId, config, role }) {
  const chainId = String(config.chainId);
  const fingerprint = String(config.fingerprint || '');
  if (!fingerprint) return [];

  const isPayer = role === 'payer';

  const sql = `
    SELECT
      o.id::text AS operation_id,
      o.kind,
      COALESCE(s.tx_hash, a.tx_hash, o.steps->0->>'hash') AS tx_hash,
      COALESCE(s.applied_at, a.closed_at, o.created_at) AS settled_at,
      CASE
        WHEN o.kind = 'sale' THEN a.publication_id
        WHEN (o.payload->>'publicationId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'publicationId')::integer
        ELSE NULL
      END AS publication_id,
      pub.title AS concept,
      counterparty.username AS counterparty_username,
      o.payload->'authorization'->>'amount' AS mp_net_units,
      o.payload->'authorization'->>'redAmount' AS mp_red_units,
      o.payload->'authorization'->>'blueAmount' AS mp_blue_units,
      a.agreement->'quote'->'amounts'->>'net' AS sale_net_units,
      a.agreement->'quote'->'amounts'->>'redAmount' AS sale_red_units,
      a.agreement->'quote'->'request'->'message'->>'extraDays' AS sale_extra_days
    FROM chain_operations o
    LEFT JOIN marketplace_payment_settlements s
      ON o.kind = 'marketplace' AND s.operation_id = o.id
    LEFT JOIN term_sale_acceptances a
      ON o.kind = 'sale'
      AND a.acceptance_id = CASE
        WHEN (o.payload->>'acceptanceId') ~ '^[1-9][0-9]{0,17}$' THEN (o.payload->>'acceptanceId')::bigint
      END
      AND a.digest = o.payload->>'digest'
      AND a.state = 'confirmed'
    LEFT JOIN publications pub
      ON pub.id = CASE
        WHEN o.kind = 'sale' THEN a.publication_id
        WHEN (o.payload->>'publicationId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'publicationId')::integer
      END
    LEFT JOIN users counterparty
      ON counterparty.id = CASE
        WHEN o.kind = 'sale' THEN ${isPayer ? 'a.seller_id' : 'a.buyer_id'}
        ELSE CASE
          WHEN (o.payload->>'${isPayer ? 'payeeId' : 'payerId'}') ~ '^[1-9][0-9]{0,8}$'
            THEN (o.payload->>'${isPayer ? 'payeeId' : 'payerId'}')::integer
        END
      END
    WHERE o.chain_id = $1
      AND o.payload->>'fingerprint' = $2
      AND o.kind IN ('marketplace', 'sale')
      AND (
        (o.kind = 'marketplace' AND s.operation_id IS NOT NULL)
        OR (o.kind = 'sale' AND a.state = 'confirmed')
      )
      AND (
        (o.kind = 'sale' AND ${isPayer ? 'a.buyer_id' : 'a.seller_id'} = $3)
        OR (
          o.kind = 'marketplace'
          AND (o.payload->>'${isPayer ? 'payerId' : 'payeeId'}') ~ '^[1-9][0-9]{0,8}$'
          AND (o.payload->>'${isPayer ? 'payerId' : 'payeeId'}')::integer = $3
        )
      )
    ORDER BY COALESCE(s.applied_at, a.closed_at, o.created_at) DESC, o.id DESC
    LIMIT $4
  `;

  const { rows } = await pool.query(sql, [chainId, fingerprint, userId, MAX_HISTORY_ROWS]);

  return rows.map((row) => {
    const isSale = row.kind === 'sale';
    const rawUnits = isPayer
      ? (isSale ? row.sale_red_units : row.mp_red_units)
      : (isSale ? row.sale_net_units : row.mp_net_units);
    const amountUnits = rawUnits && /^\d+$/.test(String(rawUnits)) ? BigInt(String(rawUnits)) : null;

    return {
      operationId: row.operation_id,
      reference: String(row.operation_id || '').slice(0, 8),
      kind: isSale ? (Number(row.sale_extra_days || 0) > 0 ? 'term_sale' : 'sale') : 'marketplace',
      concept: row.concept || (isSale ? 'Compra en WintonCoin' : 'Operación en WintonCoin'),
      counterpartyUsername: row.counterparty_username || null,
      publicationId: row.publication_id != null ? Number(row.publication_id) : null,
      amount: amountUnits !== null ? formatUnits(amountUnits, 6) : null,
      amountUnits: amountUnits !== null ? amountUnits.toString() : null,
      settledAt: row.settled_at ? new Date(row.settled_at).toISOString() : null,
      txHash: row.tx_hash || null
    };
  });
}

function buildCacheKey({ userId, chainId, fingerprint, wallet, asset, blockHash, projectionVersion, filter, offset, limit }) {
  return JSON.stringify([
    Number(userId),
    String(chainId),
    String(fingerprint || ''),
    projection.normalizeAddr(wallet),
    asset,
    String(blockHash || '').toLowerCase(),
    Number(projectionVersion || 1),
    filter,
    offset,
    limit
  ]);
}

function sortRedUnifiedItems(items) {
  const rank = { overdue: 0, partial: 1, pending: 1, fulfilled: 2, historical_unlinked: 3 };
  return items.sort((a, b) => {
    const ra = rank[a.status] ?? 9;
    const rb = rank[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    if (ra <= 1) {
      const da = Number(a.dueAtEpochSec ?? Number.MAX_SAFE_INTEGER);
      const db = Number(b.dueAtEpochSec ?? Number.MAX_SAFE_INTEGER);
      if (da !== db) return da - db;
    } else {
      const ta = Date.parse(a.settledAt || '') || 0;
      const tb = Date.parse(b.settledAt || '') || 0;
      if (ta !== tb) return tb - ta;
    }
    return String(a.itemKey).localeCompare(String(b.itemKey));
  });
}

function sortBlueUnifiedItems(items) {
  const rank = {
    parking: 0,
    partial: 0,
    term_parking: 0,
    term_locked: 1,
    term_partial: 1,
    pending_verification: 2,
    released: 3,
    used: 4,
    historical_unlinked: 5
  };
  return items.sort((a, b) => {
    const ra = rank[a.status] ?? 9;
    const rb = rank[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    if (ra <= 2) {
      const da = Number(a.releaseAtEpochSec ?? Number.MAX_SAFE_INTEGER);
      const db = Number(b.releaseAtEpochSec ?? Number.MAX_SAFE_INTEGER);
      if (da !== db) return da - db;
    } else {
      const ta = Date.parse(a.settledAt || '') || 0;
      const tb = Date.parse(b.settledAt || '') || 0;
      if (ta !== tb) return tb - ta;
    }
    return String(a.itemKey).localeCompare(String(b.itemKey));
  });
}

/**
 * Obtiene el detalle unificado de compromisos RED del usuario autenticado (On-Chain First).
 */
async function getRedCommitmentsForUser(pool, user, deps = {}) {
  const { offset, limit, atBlock, filter } = normalizePagination(deps.pagination);
  const { userId, wallet } = await resolveAuthenticatedWallet(pool, user);
  if (!wallet) {
    return {
      hasWallet: false,
      wallet: null,
      blockNumber: null,
      blockHash: null,
      projectionVersion: 1,
      totalRed: null,
      maturedRed: null,
      activeRed: null,
      reconciledExact: false,
      unenumeratedRed: '0.0',
      activeCount: 0,
      totalItemsCount: 0,
      filter,
      items: [],
      lots: [],
      pagination: { offset, limit, total: 0, hasMore: false, nextOffset: null },
      historyStatus: 'ok',
      historyError: null,
      history: []
    };
  }

  const config = deps.config || v6ChainBridge.activeV6Config();
  const provider = deps.provider || chainDeployment.provider();
  const cache = deps.cache || defaultCache;
  const logger = deps.logger || console;
  if (!config) {
    throw createHttpError(503, 'El detalle de compromisos RED solo está disponible en la suite V6.');
  }

  const { block, runner } = await createCanonicalBlockRunner(provider, config, atBlock, {
    cache,
    bypassHeadCache: Boolean(deps.bypassHeadCache)
  });
  const initialCursor = await projection.readSyncCursor(pool, {
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    wallet,
    asset: 'RED'
  });

  const cacheKey = buildCacheKey({
    userId,
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    wallet,
    asset: 'RED',
    blockHash: block.hash,
    projectionVersion: initialCursor.projectionVersion,
    filter,
    offset,
    limit
  });

  const { value } = await cache.runSingleFlight(cacheKey, async () => {
    const c = config.contracts;
    const redContract = new Contract(c.RedTokenV6, RED_ERC20_ABI, runner);
    const ledgerContract = new Contract(c.CommitmentLedger, COMMITMENT_LEDGER_ABI, runner);

    const [redBalance, outstanding, matured, firstLotId] = await Promise.all([
      redContract.balanceOf(wallet),
      ledgerContract.outstanding(wallet),
      ledgerContract.matured(wallet),
      ledgerContract.firstLotId(wallet)
    ]);

    const redUnits = BigInt(redBalance);
    const outstandingUnits = BigInt(outstanding);
    const maturedUnits = BigInt(matured);

    if (redUnits !== outstandingUnits || maturedUnits > outstandingUnits) {
      throw createHttpError(503, 'No se pudo conciliar tu compromiso RED en la cadena. Intenta nuevamente.');
    }

    // 1. Leer historial SQL auditable
    let history = [];
    let historyStatus = 'ok';
    let historyError = null;
    try {
      const rawHistory = await fetchAuditablePaymentHistory(pool, { userId, config, role: 'payer' });
      history = rawHistory.filter((item) => item.amountUnits !== null && BigInt(item.amountUnits) > 0n);
    } catch (err) {
      historyStatus = 'unavailable';
      historyError = 'No pudimos cargar tu historial reciente. Tus compromisos en cadena siguen verificados.';
      if (logger && typeof logger.error === 'function') {
        logger.error('[walletPositionsService] error al leer historial RED:', err.message);
      }
    }

    // 2. Cargar proyección SQL existente y reconciliar bloques recientes contra reorganizaciones
    let projState = await projection.loadProjectedLinks(pool, {
      chainId: config.chainId,
      fingerprint: config.fingerprint || '',
      wallet,
      assetTypes: ['RED_LOT']
    });
    let projectedRows = projState.rows;
    let projectionVersion = initialCursor.projectionVersion;

    if (projState.available && projectedRows.length > 0) {
      const reorged = await projection.reconcileRecentProjectionBlocks(pool, provider, {
        chainId: config.chainId,
        fingerprint: config.fingerprint || '',
        wallet,
        asset: 'RED',
        links: projectedRows,
        headBlockNumber: block.number
      });
      if (reorged) {
        projState = await projection.loadProjectedLinks(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          assetTypes: ['RED_LOT']
        });
        projectedRows = projState.rows;
      }
    }

    // 3. Indexar recibos confirmados faltantes de historial en lote acotado (evita getLogs innecesario)
    const linkedTxSet = new Set(projectedRows.map((r) => String(r.tx_hash || '').toLowerCase()));
    const unlinkedHistoryOps = history.filter((h) => h.txHash && !linkedTxSet.has(String(h.txHash).toLowerCase()));
    let transientEvents = [];
    let transientExtensions = [];

    if (unlinkedHistoryOps.length > 0) {
      const indexed = await projection.indexReceiptsForOperations(pool, provider, {
        config,
        wallet,
        asset: 'RED',
        operations: unlinkedHistoryOps,
        maxReceipts: Number(deps.inlineMaxReceipts ?? INLINE_HTTP_RECEIPTS)
      });
      transientEvents.push(...indexed.events);
      transientExtensions.push(...indexed.extensions);
      if (projState.available && (indexed.events.length > 0 || indexed.extensions.length > 0)) {
        projState = await projection.loadProjectedLinks(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          assetTypes: ['RED_LOT']
        });
        projectedRows = projState.rows;
      }
    }

    // 4. Construir mapa de metadatos de lote conocidos (proyección SQL + transitorios en memoria)
    const linkByLotId = new Map();
    const linksByTxHash = new Map();
    const registerLink = (row) => {
      const lotId = String(row.lot_id ?? row.lotId ?? '');
      if (!lotId) return;
      const normalized = {
        lotId,
        operationId: row.operation_id ?? row.operationId ?? null,
        txHash: String(row.tx_hash ?? row.txHash ?? '').toLowerCase(),
        logIndex: Number(row.log_index ?? row.logIndex ?? 0),
        blockNumber: Number(row.block_number ?? row.blockNumber ?? 0),
        blockHash: String(row.block_hash ?? row.blockHash ?? '').toLowerCase(),
        originalUnits: BigInt(row.original_units ?? row.originalUnits ?? '0'),
        addedFeeUnits: BigInt(row.added_fee_units ?? row.addedFeeUnits ?? '0'),
        addedMarginUnits: BigInt(row.added_margin_units ?? row.addedMarginUnits ?? '0'),
        dueOrReleaseAt: Number(row.due_or_release_at ?? row.dueOrReleaseAt ?? 0)
      };
      linkByLotId.set(lotId, normalized);
      if (normalized.txHash) {
        const list = linksByTxHash.get(normalized.txHash) || [];
        if (!list.some((x) => x.lotId === lotId && x.logIndex === normalized.logIndex)) {
          list.push(normalized);
          linksByTxHash.set(normalized.txHash, list);
        }
      }
    };

    for (const r of projectedRows) registerLink(r);
    if (!projState.available) {
      for (const r of transientEvents) registerLink(r);
      for (const ext of transientExtensions) {
        const existing = linkByLotId.get(String(ext.lotId));
        if (existing) {
          existing.addedFeeUnits += BigInt(ext.addedFeeUnits || '0');
          existing.addedMarginUnits += BigInt(ext.addedMarginUnits || '0');
          existing.dueOrReleaseAt = ext.newDueAt;
        }
      }
    }

    // 5. Reunir lotIds candidatos (firstLotId + proyectados) y consultar estado on-chain en bloque canónico
    const candidateLotIds = new Set();
    if (BigInt(firstLotId) > 0n) candidateLotIds.add(BigInt(firstLotId).toString());
    for (const lotId of linkByLotId.keys()) candidateLotIds.add(lotId);

    const onChainLotState = new Map();
    const fetchLotStates = async (idsToQuery) => {
      const pending = idsToQuery.filter((id) => !onChainLotState.has(id)).slice(0, MAX_ACCOUNT_RED_LOTS);
      for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
        const slice = pending.slice(i, i + CHUNK_SIZE);
        const results = await Promise.all(
          slice.map(async (lotId) => {
            const data = await ledgerContract.lot(wallet, BigInt(lotId));
            return { lotId, data };
          })
        );
        for (const { lotId, data } of results) {
          onChainLotState.set(lotId, {
            active: Boolean(data.active),
            amountUnits: BigInt(data.amount || 0n),
            dueAtSec: Number(data.dueAt || 0),
            feeUnits: BigInt(data.fee || 0n),
            marginUnits: BigInt(data.margin || 0n)
          });
        }
      }
    };

    await fetchLotStates(Array.from(candidateLotIds));

    const computeActiveSum = () => {
      let sum = 0n;
      for (const st of onChainLotState.values()) {
        if (st.active && st.amountUnits > 0n) sum += st.amountUnits;
      }
      return sum;
    };

    let sumLotsUnits = computeActiveSum();

    // 6. Si aún faltan lotes RED para conciliar `outstandingUnits` (caso 42 RED),
    //    ejecutar un presupuesto inline rápido (evita bloqueos de >30s en HTTP) y
    //    encolar el resto en el worker automático en segundo plano (CODEX-391).
    const inlineLogBudget = Number(deps.inlineLogRequests ?? INLINE_HTTP_LOG_REQUESTS);
    let backfillInProgress = false;
    if (outstandingUnits > sumLotsUnits) {
      const deployStart = resolveLedgerStartBlock(config, block.number);
      const accountTopic = projection.buildAccountTopic(wallet);
      const createdRes = await projection.scanAndPersistEventRange(pool, provider, {
        config,
        wallet,
        asset: 'RED',
        eventName: 'CommitmentCreated',
        contractAddress: c.CommitmentLedger,
        topics: [projection.TOPIC_COMMITMENT_CREATED, accountTopic],
        deployStartBlock: deployStart,
        headBlockNumber: block.number,
        headBlockHash: block.hash,
        maxRequests: inlineLogBudget,
        logger
      });
      const extendedRes = await projection.scanAndPersistEventRange(pool, provider, {
        config,
        wallet,
        asset: 'RED',
        eventName: 'CommitmentExtended',
        contractAddress: c.CommitmentLedger,
        topics: [projection.TOPIC_COMMITMENT_EXTENDED, accountTopic],
        deployStartBlock: deployStart,
        headBlockNumber: block.number,
        headBlockHash: block.hash,
        maxRequests: Math.max(2, Math.floor(inlineLogBudget / 2)),
        logger
      });

      if (projState.available) {
        const refreshedCursor = await projection.readSyncCursor(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          asset: 'RED',
          eventName: 'ALL'
        });
        projectionVersion = refreshedCursor.projectionVersion;
        projState = await projection.loadProjectedLinks(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          assetTypes: ['RED_LOT']
        });
        for (const r of projState.rows) registerLink(r);
      } else {
        for (const ev of createdRes.parsed.createdRed) registerLink(ev);
        for (const ext of extendedRes.parsed.extendedRed) {
          const existing = linkByLotId.get(String(ext.lotId));
          if (existing) {
            existing.addedFeeUnits += BigInt(ext.addedFeeUnits || '0');
            existing.addedMarginUnits += BigInt(ext.addedMarginUnits || '0');
            existing.dueOrReleaseAt = ext.newDueAt;
          }
        }
      }

      const newlyFoundIds = createdRes.parsed.createdRed.map((e) => e.lotId);
      await fetchLotStates(newlyFoundIds);
      sumLotsUnits = computeActiveSum();

      if (outstandingUnits > sumLotsUnits && !createdRes.backfillComplete) {
        backfillInProgress = true;
        const scheduleBackfill = deps.enqueueBackfill || require('../workers/walletPositionBackfillJob').enqueueWalletBackfill;
        if (typeof scheduleBackfill === 'function') {
          scheduleBackfill({ wallet, asset: 'RED' });
        }
      }
    }

    await verifyBlockStillCanonical(provider, block);

    if (sumLotsUnits > outstandingUnits) {
      throw createHttpError(503, 'Inconsistencia en la suma de lotes RED. Intenta nuevamente.');
    }

    const unenumeratedUnits = outstandingUnits - sumLotsUnits;
    const reconciledExact = unenumeratedUnits === 0n;
    const activeNotMaturedUnits = outstandingUnits - maturedUnits;

    // 7. Construir lista unificada `items` (1 entrada por lote vinculado + no vinculados + lotes sin SQL)
    const historyByOpId = new Map();
    const historyByTxHash = new Map();
    for (const h of history) {
      if (h.operationId) historyByOpId.set(String(h.operationId), h);
      if (h.txHash) historyByTxHash.set(String(h.txHash).toLowerCase(), h);
    }

    const unifiedItems = [];
    const activeLots = [];
    const matchedHistoryKeys = new Set();

    for (const [lotId, st] of onChainLotState.entries()) {
      const link = linkByLotId.get(lotId) || null;
      const op =
        (link?.operationId ? historyByOpId.get(String(link.operationId)) : null) ||
        (link?.txHash ? historyByTxHash.get(link.txHash) : null) ||
        null;

      if (op) matchedHistoryKeys.add(op.operationId || op.txHash);

      const originalUnits = link?.originalUnits && link.originalUnits > 0n
        ? link.originalUnits
        : (op?.amountUnits ? BigInt(op.amountUnits) : st.amountUnits);
      const addedFeeUnits = link?.addedFeeUnits || 0n;
      const expectedTotalUnits = originalUnits + addedFeeUnits;
      const dueAtSec = st.active ? st.dueAtSec : (link?.dueOrReleaseAt || 0);
      const isOverdue = st.active && dueAtSec > 0 && dueAtSec <= block.timestamp;

      let status;
      if (!st.active || st.amountUnits === 0n) {
        // Solo se marca `fulfilled` (Cumplido) cuando existe vínculo confirmado al lote y on-chain active === false.
        if (!link) continue;
        status = 'fulfilled';
      } else if (isOverdue) {
        status = 'overdue';
      } else if (expectedTotalUnits > 0n && st.amountUnits < expectedTotalUnits) {
        status = 'partial';
      } else {
        status = 'pending';
      }

      if (st.active && st.amountUnits > 0n) {
        activeLots.push({
          id: lotId,
          remainingAmount: formatUnits(st.amountUnits, 6),
          remainingUnits: st.amountUnits.toString(),
          feeAmount: formatUnits(st.feeUnits, 6),
          marginAmount: formatUnits(st.marginUnits, 6),
          dueAt: dueAtSec > 0 ? new Date(dueAtSec * 1000).toISOString() : null,
          dueAtEpochSec: dueAtSec,
          isOverdue,
          status: isOverdue ? 'overdue' : 'active'
        });
      }

      unifiedItems.push({
        itemKey: `red-lot-${lotId}-${link?.logIndex ?? 0}`,
        lotId,
        operationId: op?.operationId || link?.operationId || null,
        reference: op?.reference || (link?.txHash ? link.txHash.slice(2, 10) : null),
        concept: op?.concept || `Compromiso registrado #${lotId}`,
        counterpartyUsername: op?.counterpartyUsername || null,
        status,
        isActive: st.active && st.amountUnits > 0n,
        isOverdue,
        originalAmount: formatUnits(originalUnits, 6),
        addedFeeAmount: formatUnits(addedFeeUnits, 6),
        hasExtension: addedFeeUnits > 0n,
        remainingAmount: formatUnits(st.active ? st.amountUnits : 0n, 6),
        remainingUnits: (st.active ? st.amountUnits : 0n).toString(),
        dueAt: dueAtSec > 0 ? new Date(dueAtSec * 1000).toISOString() : null,
        dueAtEpochSec: dueAtSec || null,
        settledAt: op?.settledAt || null,
        txHash: op?.txHash || link?.txHash || null
      });
    }

    // Operaciones históricas confirmadas sin vínculo a lote aún: NUNCA se infiere `fulfilled` (Cumplido).
    for (const h of history) {
      const key = h.operationId || h.txHash;
      if (matchedHistoryKeys.has(key)) continue;
      unifiedItems.push({
        itemKey: `red-hist-${h.operationId}`,
        lotId: null,
        operationId: h.operationId,
        reference: h.reference,
        concept: h.concept,
        counterpartyUsername: h.counterpartyUsername,
        status: 'historical_unlinked',
        isActive: false,
        isOverdue: false,
        originalAmount: h.amount,
        addedFeeAmount: '0.0',
        hasExtension: false,
        remainingAmount: null,
        remainingUnits: null,
        dueAt: null,
        dueAtEpochSec: null,
        settledAt: h.settledAt,
        txHash: h.txHash
      });
    }

    activeLots.sort((a, b) => {
      if (a.dueAtEpochSec !== b.dueAtEpochSec) return a.dueAtEpochSec - b.dueAtEpochSec;
      return Number(BigInt(a.id) - BigInt(b.id));
    });
    sortRedUnifiedItems(unifiedItems);

    const activeItemsCount = unifiedItems.filter((i) => i.isActive).length;
    const filteredItems = filter === 'active'
      ? unifiedItems.filter((i) => i.isActive)
      : unifiedItems;
    const pagedItems = filteredItems.slice(offset, offset + limit);
    const hasMore = offset + limit < filteredItems.length;

    return {
      hasWallet: true,
      wallet,
      chainId: String(config.chainId),
      blockNumber: block.number,
      blockHash: block.hash,
      blockTimestamp: block.timestamp,
      projectionVersion,
      totalRed: formatUnits(outstandingUnits, 6),
      maturedRed: formatUnits(maturedUnits, 6),
      activeRed: formatUnits(activeNotMaturedUnits, 6),
      reconciledExact,
      backfillInProgress,
      unenumeratedRed: formatUnits(unenumeratedUnits, 6),
      activeCount: activeItemsCount,
      totalItemsCount: unifiedItems.length,
      filter,
      items: pagedItems,
      lots: activeLots.slice(offset, offset + limit),
      pagination: {
        offset,
        limit,
        total: filteredItems.length,
        hasMore,
        nextOffset: hasMore ? offset + limit : null
      },
      historyStatus,
      historyError,
      history
    };
  });

  return value;
}

/**
 * Obtiene el detalle unificado de BLUE (disponible + parking + plazo estricto + historial).
 */
async function getBluePositionsForUser(pool, user, deps = {}) {
  const { offset, limit, atBlock, filter } = normalizePagination(deps.pagination);
  const { userId, wallet } = await resolveAuthenticatedWallet(pool, user);
  if (!wallet) {
    return {
      hasWallet: false,
      wallet: null,
      blockNumber: null,
      blockHash: null,
      projectionVersion: 1,
      totalBlue: null,
      availableBlue: null,
      lockedBlue: null,
      ordinaryParkingBlue: null,
      strictLockedBlue: null,
      reconciledExact: false,
      unenumeratedParkingBlue: '0.0',
      activeCount: 0,
      totalItemsCount: 0,
      filter,
      items: [],
      parkingLots: [],
      pagination: { offset, limit, total: 0, hasMore: false, nextOffset: null },
      historyStatus: 'ok',
      historyError: null,
      history: []
    };
  }

  const config = deps.config || v6ChainBridge.activeV6Config();
  const provider = deps.provider || chainDeployment.provider();
  const cache = deps.cache || defaultCache;
  const logger = deps.logger || console;
  if (!config) {
    throw createHttpError(503, 'El detalle de saldos BLUE solo está disponible en la suite V6.');
  }

  const { block, runner } = await createCanonicalBlockRunner(provider, config, atBlock, {
    cache,
    bypassHeadCache: Boolean(deps.bypassHeadCache)
  });
  const initialCursor = await projection.readSyncCursor(pool, {
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    wallet,
    asset: 'BLUE'
  });

  const cacheKey = buildCacheKey({
    userId,
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    wallet,
    asset: 'BLUE',
    blockHash: block.hash,
    projectionVersion: initialCursor.projectionVersion,
    filter,
    offset,
    limit
  });

  const { value } = await cache.runSingleFlight(cacheKey, async () => {
    const c = config.contracts;
    const blueContract = new Contract(c.BlueTokenV6, BLUE_TOKEN_V6_ABI, runner);

    const [totalBal, availableBal, lockedBal, strictBal, lotsCount, headIdx] = await Promise.all([
      blueContract.balanceOf(wallet),
      blueContract.availableBalanceOf(wallet),
      blueContract.lockedBalanceOf(wallet),
      c.SaleTermsV61 ? blueContract.strictLockedBalanceOf(wallet) : 0n,
      blueContract.parkingLotsCount(wallet),
      blueContract.parkingHead(wallet)
    ]);

    const totalUnits = BigInt(totalBal);
    const availableUnits = BigInt(availableBal);
    const lockedUnits = BigInt(lockedBal);
    const strictUnits = BigInt(strictBal);

    if (strictUnits > lockedUnits || lockedUnits > totalUnits || availableUnits + lockedUnits !== totalUnits) {
      throw createHttpError(503, 'No se pudo conciliar tu saldo BLUE en la cadena. Intenta nuevamente.');
    }

    const ordinaryParkingUnits = lockedUnits - strictUnits;
    const parkingLots = [];
    const parkingByIndex = new Map();
    let sumParkingLockedUnits = 0n;

    const head = BigInt(headIdx);
    const count = BigInt(lotsCount);
    if (count > head && totalUnits > 0n) {
      const scanEnd = count - head > BigInt(MAX_SCAN_BLUE_PARKING_LOTS)
        ? head + BigInt(MAX_SCAN_BLUE_PARKING_LOTS)
        : count;

      const indices = [];
      for (let idx = head; idx < scanEnd; idx += 1n) {
        indices.push(idx);
      }

      for (let i = 0; i < indices.length; i += CHUNK_SIZE) {
        const slice = indices.slice(i, i + CHUNK_SIZE);
        const results = await Promise.all(
          slice.map(async (index) => {
            const lot = await blueContract.parkingLots(wallet, index);
            return { index, lot };
          })
        );
        for (const { index, lot } of results) {
          const remainingUnits = BigInt(lot.remaining);
          const releaseAtSec = Number(lot.releaseAt);
          const isReleased = releaseAtSec > 0 && releaseAtSec <= block.timestamp;
          parkingByIndex.set(index.toString(), { remainingUnits, releaseAtSec, isReleased });
          if (remainingUnits <= 0n) continue;
          if (!isReleased) {
            sumParkingLockedUnits += remainingUnits;
          }
          parkingLots.push({
            index: index.toString(),
            amount: formatUnits(remainingUnits, 6),
            amountUnits: remainingUnits.toString(),
            releaseAt: new Date(releaseAtSec * 1000).toISOString(),
            releaseAtEpochSec: releaseAtSec,
            isReleased,
            status: isReleased ? 'available' : 'parking'
          });
        }
      }
    }

    await verifyBlockStillCanonical(provider, block);

    // 1. Historial SQL auditable de cobros BLUE
    let history = [];
    let historyStatus = 'ok';
    let historyError = null;
    try {
      history = await fetchAuditablePaymentHistory(pool, { userId, config, role: 'payee' });
    } catch (err) {
      historyStatus = 'unavailable';
      historyError = 'No pudimos cargar tu historial reciente. Tus saldos en cadena siguen verificados.';
      if (logger && typeof logger.error === 'function') {
        logger.error('[walletPositionsService] error al leer historial BLUE:', err.message);
      }
    }

    // 2. Proyección SQL de ParkingCreated / TermCredited + reconciliación anti-reorg
    let projState = await projection.loadProjectedLinks(pool, {
      chainId: config.chainId,
      fingerprint: config.fingerprint || '',
      wallet,
      assetTypes: ['BLUE_PARKING', 'BLUE_TERM']
    });
    let projectedRows = projState.rows;
    let projectionVersion = initialCursor.projectionVersion;

    if (projState.available && projectedRows.length > 0) {
      const reorged = await projection.reconcileRecentProjectionBlocks(pool, provider, {
        chainId: config.chainId,
        fingerprint: config.fingerprint || '',
        wallet,
        asset: 'BLUE',
        links: projectedRows,
        headBlockNumber: block.number
      });
      if (reorged) {
        projState = await projection.loadProjectedLinks(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          assetTypes: ['BLUE_PARKING', 'BLUE_TERM']
        });
        projectedRows = projState.rows;
      }
    }

    const linkedTxSet = new Set(projectedRows.map((r) => String(r.tx_hash || '').toLowerCase()));
    const unlinkedHistoryOps = history.filter((h) => h.txHash && !linkedTxSet.has(String(h.txHash).toLowerCase()));
    let transientEvents = [];

    if (unlinkedHistoryOps.length > 0) {
      const indexed = await projection.indexReceiptsForOperations(pool, provider, {
        config,
        wallet,
        asset: 'BLUE',
        operations: unlinkedHistoryOps,
        maxReceipts: Number(deps.inlineMaxReceipts ?? INLINE_HTTP_RECEIPTS)
      });
      transientEvents.push(...indexed.events);
      if (projState.available && indexed.events.length > 0) {
        projState = await projection.loadProjectedLinks(pool, {
          chainId: config.chainId,
          fingerprint: config.fingerprint || '',
          wallet,
          assetTypes: ['BLUE_PARKING', 'BLUE_TERM']
        });
        projectedRows = projState.rows;
      }
    }

    const parkingLinksByIndex = new Map();
    const termLinks = [];
    const registerBlueLink = (row) => {
      const assetType = row.asset_type ?? row.assetType;
      const normalized = {
        assetType,
        lotId: row.lot_id ?? row.lotId ?? null,
        operationId: row.operation_id ?? row.operationId ?? null,
        txHash: String(row.tx_hash ?? row.txHash ?? '').toLowerCase(),
        logIndex: Number(row.log_index ?? row.logIndex ?? 0),
        blockNumber: Number(row.block_number ?? row.blockNumber ?? 0),
        originalUnits: BigInt(row.original_units ?? row.originalUnits ?? '0'),
        releaseAtSec: Number(row.due_or_release_at ?? row.dueOrReleaseAt ?? 0),
        parkingAtSec: row.parking_at ?? row.parkingAt ?? null
      };
      if (assetType === 'BLUE_PARKING' && normalized.lotId != null) {
        parkingLinksByIndex.set(String(normalized.lotId), normalized);
      } else if (assetType === 'BLUE_TERM') {
        termLinks.push(normalized);
      }
    };
    for (const r of projectedRows) registerBlueLink(r);
    if (!projState.available) {
      for (const r of transientEvents) registerBlueLink(r);
    }

    // 3. Construir lista unificada `items`
    const historyByOpId = new Map();
    const historyByTxHash = new Map();
    for (const h of history) {
      if (h.operationId) historyByOpId.set(String(h.operationId), h);
      if (h.txHash) historyByTxHash.set(String(h.txHash).toLowerCase(), h);
    }

    const unifiedItems = [];
    const matchedHistoryKeys = new Set();
    const handledParkingIndices = new Set();

    // 3a. Verificar explícitamente índices de parking vinculados que hayan quedado fuera de los primeros 200 escaneados
    //     (CODEX-390 #2: nunca convertir ausencia de lectura en remaining = 0 ni Usado falso).
    const missingParkingIndices = [];
    for (const [idxStr, link] of parkingLinksByIndex.entries()) {
      const idxBig = BigInt(idxStr);
      const alreadyReleased = link.releaseAtSec > 0 && link.releaseAtSec <= block.timestamp;
      if (!parkingByIndex.has(idxStr) && !alreadyReleased && idxBig >= head && idxBig < count) {
        missingParkingIndices.push(idxStr);
      }
    }
    const extraToRead = missingParkingIndices.slice(0, MAX_EXTRA_PARKING_LOOKUPS);
    for (let i = 0; i < extraToRead.length; i += CHUNK_SIZE) {
      const slice = extraToRead.slice(i, i + CHUNK_SIZE);
      const results = await Promise.all(
        slice.map(async (idxStr) => {
          const lot = await blueContract.parkingLots(wallet, BigInt(idxStr));
          return { idxStr, lot };
        })
      );
      for (const { idxStr, lot } of results) {
        const remainingUnits = BigInt(lot.remaining);
        const releaseAtSec = Number(lot.releaseAt);
        const isReleased = releaseAtSec > 0 && releaseAtSec <= block.timestamp;
        parkingByIndex.set(idxStr, { remainingUnits, releaseAtSec, isReleased });
        if (remainingUnits > 0n && !isReleased) {
          sumParkingLockedUnits += remainingUnits;
        }
      }
    }

    let hasUnverifiedBlueItem = false;

    // 3b. Lotes de parking vinculados en proyección
    for (const [idxStr, link] of parkingLinksByIndex.entries()) {
      handledParkingIndices.add(idxStr);
      const op =
        (link.operationId ? historyByOpId.get(String(link.operationId)) : null) ||
        (link.txHash ? historyByTxHash.get(link.txHash) : null) ||
        null;
      if (op) matchedHistoryKeys.add(op.operationId || op.txHash);

      const idxBig = BigInt(idxStr);
      const onChain = parkingByIndex.get(idxStr) || null;
      const releaseAtSec = onChain?.releaseAtSec || link.releaseAtSec || 0;
      const isReleased = releaseAtSec > 0 && releaseAtSec <= block.timestamp;

      // Si el índice está dentro de [head, count) pero no pudo leerse on-chain por límite de escaneo,
      // marcarlo explícitamente como `pending_verification` (NUNCA 0 ni Usado falso).
      const unreadWithinActiveRange = !onChain && !isReleased && idxBig >= head && idxBig < count;
      const remainingUnits = onChain ? onChain.remainingUnits : 0n;

      let status;
      let isActive = false;
      let exposedRemainingAmount = '0.0';
      let exposedRemainingUnits = '0';

      if (unreadWithinActiveRange) {
        status = 'pending_verification';
        isActive = false;
        exposedRemainingAmount = null;
        exposedRemainingUnits = null;
        hasUnverifiedBlueItem = true;
      } else if (isReleased) {
        status = 'released';
      } else if (remainingUnits === 0n) {
        // Consumo atribuible probado: releaseAt está en el futuro y el índice ya fue consumido (idx < head o remaining === 0).
        status = 'used';
      } else if (link.originalUnits > 0n && remainingUnits < link.originalUnits) {
        status = 'partial';
        isActive = true;
        exposedRemainingAmount = formatUnits(remainingUnits, 6);
        exposedRemainingUnits = remainingUnits.toString();
      } else {
        status = 'parking';
        isActive = true;
        exposedRemainingAmount = formatUnits(remainingUnits, 6);
        exposedRemainingUnits = remainingUnits.toString();
      }

      unifiedItems.push({
        itemKey: `blue-parking-${idxStr}-${link.logIndex}`,
        assetType: 'BLUE_PARKING',
        lotIndex: idxStr,
        operationId: op?.operationId || link.operationId || null,
        reference: op?.reference || (link.txHash ? link.txHash.slice(2, 10) : null),
        concept: op?.concept || `Cobro en espera #${Number(idxStr) + 1}`,
        counterpartyUsername: op?.counterpartyUsername || null,
        status,
        isActive,
        originalAmount: formatUnits(link.originalUnits > 0n ? link.originalUnits : remainingUnits, 6),
        remainingAmount: exposedRemainingAmount,
        remainingUnits: exposedRemainingUnits,
        releaseAt: releaseAtSec > 0 ? new Date(releaseAtSec * 1000).toISOString() : null,
        releaseAtEpochSec: releaseAtSec || null,
        settledAt: op?.settledAt || null,
        txHash: op?.txHash || link.txHash || null
      });
    }

    // 3c. Lotes de parking activos on-chain sin vínculo SQL (conciliación 1:1 transparente)
    for (const lot of parkingLots) {
      if (lot.isReleased || handledParkingIndices.has(lot.index)) continue;
      unifiedItems.push({
        itemKey: `blue-parking-unlinked-${lot.index}`,
        assetType: 'BLUE_PARKING',
        lotIndex: lot.index,
        operationId: null,
        reference: null,
        concept: `BLUE en espera #${Number(lot.index) + 1}`,
        counterpartyUsername: null,
        status: 'parking',
        isActive: true,
        originalAmount: lot.amount,
        remainingAmount: lot.amount,
        remainingUnits: lot.amountUnits,
        releaseAt: lot.releaseAt,
        releaseAtEpochSec: lot.releaseAtEpochSec,
        settledAt: null,
        txHash: null
      });
    }

    // 3d. Ventas a plazo (TermCredited) — 3 etapas reales (strict < parkingAt, espera ordinaria [parkingAt, releaseAt),
    //     liberado >= releaseAt). Nunca inventa parkingIndex (lotIndex: null) ni sobre-atribuye consumo parcial (CODEX-390 #3).
    const strictStageLinks = termLinks.filter((link) => {
      const pAt = link.parkingAtSec != null ? Number(link.parkingAtSec) : null;
      const rAt = Number(link.releaseAtSec || 0);
      if (pAt !== null && pAt > 0) return block.timestamp < pAt;
      return rAt > block.timestamp;
    });
    const sumStrictTermOriginals = strictStageLinks.reduce((acc, l) => acc + l.originalUnits, 0n);
    const strictTermsExactMatch = strictUnits > 0n && sumStrictTermOriginals === strictUnits;

    for (const link of termLinks) {
      const op =
        (link.operationId ? historyByOpId.get(String(link.operationId)) : null) ||
        (link.txHash ? historyByTxHash.get(link.txHash) : null) ||
        null;
      if (op) matchedHistoryKeys.add(op.operationId || op.txHash);

      const pAt = link.parkingAtSec != null ? Number(link.parkingAtSec) : null;
      const rAt = Number(link.releaseAtSec || 0);
      const isReleased = rAt > 0 && rAt <= block.timestamp;
      const isInStrictStage = pAt !== null && pAt > 0 ? block.timestamp < pAt : !isReleased;
      const isInTermParkingStage = !isReleased && !isInStrictStage;

      let status;
      let isActive = false;
      let remainingAmount = '0.0';
      let remainingUnits = '0';

      if (isReleased) {
        status = 'released';
      } else if (isInTermParkingStage) {
        // Ya pasó parkingAt pero aún NO llega releaseAt: sigue en espera ordinaria (NO liberado).
        // Sin saldo individual por término en el contrato, no sobre-atribuir importe individual ni emitir sello falso.
        status = 'term_parking';
        isActive = ordinaryParkingUnits > 0n;
        remainingAmount = null;
        remainingUnits = null;
        if (ordinaryParkingUnits > 0n) hasUnverifiedBlueItem = true;
      } else if (strictUnits === 0n) {
        status = 'used';
      } else if (strictTermsExactMatch) {
        status = 'term_locked';
        isActive = true;
        remainingAmount = formatUnits(link.originalUnits, 6);
        remainingUnits = link.originalUnits.toString();
      } else {
        // Consumo parcial o múltiples plazos cuya suma original difiere de strictUnits:
        // NO atribuir el importe original completo a cada fila ni emitir sello de verificación.
        status = 'term_partial';
        isActive = true;
        remainingAmount = null;
        remainingUnits = null;
        hasUnverifiedBlueItem = true;
      }

      unifiedItems.push({
        itemKey: `blue-term-${link.txHash}-${link.logIndex}`,
        assetType: 'BLUE_TERM',
        lotIndex: null,
        operationId: op?.operationId || link.operationId || null,
        reference: op?.reference || (link.txHash ? link.txHash.slice(2, 10) : null),
        concept: op?.concept || 'Venta a plazo',
        counterpartyUsername: op?.counterpartyUsername || null,
        status,
        isActive,
        originalAmount: formatUnits(link.originalUnits, 6),
        remainingAmount,
        remainingUnits,
        parkingAt: pAt && pAt > 0 ? new Date(pAt * 1000).toISOString() : null,
        releaseAt: rAt > 0 ? new Date(rAt * 1000).toISOString() : null,
        releaseAtEpochSec: rAt || null,
        settledAt: op?.settledAt || null,
        txHash: op?.txHash || link.txHash || null
      });
    }

    // 3d. Historial BLUE confirmado sin vínculo a lote aún
    for (const h of history) {
      const key = h.operationId || h.txHash;
      if (matchedHistoryKeys.has(key)) continue;
      unifiedItems.push({
        itemKey: `blue-hist-${h.operationId}`,
        assetType: 'BLUE_HISTORY',
        lotIndex: null,
        operationId: h.operationId,
        reference: h.reference,
        concept: h.concept,
        counterpartyUsername: h.counterpartyUsername,
        status: 'historical_unlinked',
        isActive: false,
        originalAmount: h.amount,
        remainingAmount: null,
        remainingUnits: null,
        releaseAt: null,
        releaseAtEpochSec: null,
        settledAt: h.settledAt,
        txHash: h.txHash
      });
    }

    parkingLots.sort((a, b) => {
      if (a.releaseAtEpochSec !== b.releaseAtEpochSec) return a.releaseAtEpochSec - b.releaseAtEpochSec;
      return Number(BigInt(a.index) - BigInt(b.index));
    });
    sortBlueUnifiedItems(unifiedItems);

    const activeParkingLots = parkingLots.filter((lot) => !lot.isReleased);
    const unenumeratedParkingUnits = ordinaryParkingUnits >= sumParkingLockedUnits
      ? ordinaryParkingUnits - sumParkingLockedUnits
      : 0n;
    const strictReconciled = strictUnits === 0n || strictTermsExactMatch;
    const reconciledExact =
      !hasUnverifiedBlueItem &&
      strictReconciled &&
      availableUnits + lockedUnits === totalUnits &&
      sumParkingLockedUnits === ordinaryParkingUnits;

    const activeItemsCount = unifiedItems.filter((i) => i.isActive).length;
    const filteredItems = filter === 'active'
      ? unifiedItems.filter((i) => i.isActive)
      : unifiedItems;
    const pagedItems = filteredItems.slice(offset, offset + limit);
    const hasMore = offset + limit < filteredItems.length;

    return {
      hasWallet: true,
      wallet,
      chainId: String(config.chainId),
      blockNumber: block.number,
      blockHash: block.hash,
      blockTimestamp: block.timestamp,
      projectionVersion,
      totalBlue: formatUnits(totalUnits, 6),
      availableBlue: formatUnits(availableUnits, 6),
      lockedBlue: formatUnits(lockedUnits, 6),
      ordinaryParkingBlue: formatUnits(ordinaryParkingUnits, 6),
      strictLockedBlue: formatUnits(strictUnits, 6),
      reconciledExact,
      unenumeratedParkingBlue: formatUnits(unenumeratedParkingUnits, 6),
      activeCount: activeItemsCount,
      totalItemsCount: unifiedItems.length,
      filter,
      items: pagedItems,
      parkingLots: activeParkingLots.slice(offset, offset + limit),
      pagination: {
        offset,
        limit,
        total: filteredItems.length,
        hasMore,
        nextOffset: hasMore ? offset + limit : null
      },
      historyStatus,
      historyError,
      history
    };
  });

  return value;
}

module.exports = {
  getRedCommitmentsForUser,
  getBluePositionsForUser,
  createPositionsCache,
  invalidateWalletCache: (wallet) => defaultCache.invalidateWallet(wallet),
  clearPositionsCache: () => defaultCache.clear(),
  MAX_ACCOUNT_RED_LOTS,
  MAX_SCAN_BLUE_PARKING_LOTS
};
