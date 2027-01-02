'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - SERVICIO DE POSICIONES DETALLADAS BLUE Y RED (V6 On-Chain First)
 * ============================================================================
 * Entrega el desglose auditable de:
 *  1. Compromisos RED activos del usuario (`getRedCommitmentsForUser`),
 *     descubiertos por cuenta vía `CommitmentCreated(account = wallet)`,
 *     verificados al mismo bloque canónico y ordenados por próximo vencimiento.
 *  2. Posiciones BLUE del usuario (`getBluePositionsForUser`): saldo disponible,
 *     lotes en espera (parking) ordenados por fecha de liberación, plazo estricto
 *     e historial auditable de cobros BLUE liquidados.
 *
 * Estándares FinTech / SOC 2 / Zero-Trust:
 *  - Identidad obtenida exclusivamente desde `req.user.userId` (JWT verificado).
 *  - Todas las lecturas on-chain se anclan a un mismo `blockHash` con
 *    `requireCanonical: true` y verificación anti-reorg posterior.
 *  - Conciliación individual exacta en `BigInt` (6 decimales). Sin billetera o
 *    sin lectura completa en cadena, `reconciledExact` siempre es `false`.
 *  - Errores de historial SQL se informan con `historyStatus: 'unavailable'`
 *    sin confundirlos con ausencia de movimientos ni ocultar saldos on-chain.
 *  - Consultas PostgreSQL 100% parametrizadas (`$1`, `$2`, ...).
 * ============================================================================
 */

const { Contract, Interface, ethers, formatUnits, getAddress, zeroPadValue } = require('ethers');
const chainDeployment = require('./chainDeployment');
const v6ChainBridge = require('./v6ChainBridge');
const v6ReleasePin = require('./v6ReleasePin');

const MAX_ACCOUNT_RED_LOTS = 200;
const MAX_SCAN_BLUE_PARKING_LOTS = 200;
const MAX_HISTORY_ROWS = 100;
const MAX_LOG_WINDOWS = 12;
const LOG_WINDOW_BLOCKS = 250000;
const CHUNK_SIZE = 25;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

const RED_ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)'
];

const COMMITMENT_LEDGER_ABI = [
  'function outstanding(address) view returns (uint256)',
  'function matured(address) view returns (uint256)',
  'function firstLotId(address) view returns (uint256)',
  'function nextLotId() view returns (uint256)',
  'function lot(address,uint256) view returns (uint256 dueAt, uint256 amount, uint256 fee, uint256 margin, bool active)',
  'event CommitmentCreated(address indexed account, uint256 indexed lotId, uint256 amount, uint256 dueAt, uint256 fee, uint256 margin)'
];

const COMMITMENT_LEDGER_IFACE = new Interface(COMMITMENT_LEDGER_ABI);
const COMMITMENT_CREATED_TOPIC = COMMITMENT_LEDGER_IFACE.getEvent('CommitmentCreated').topicHash;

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
  return { offset, limit, atBlock };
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
    // Margen conservador de 500 bloques antes del router para cubrir el despliegue del ledger.
    return Math.max(0, Math.min(...pinnedBlocks) - 500);
  }
  return Math.max(0, headBlockNumber - LOG_WINDOW_BLOCKS * MAX_LOG_WINDOWS);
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
async function createCanonicalBlockRunner(provider, config, atBlock = null) {
  if (!provider || !config?.contracts || !config?.chainId) {
    throw createHttpError(503, 'El servicio blockchain no está disponible en este momento.');
  }
  const network = await provider.getNetwork();
  if (String(network.chainId) !== String(config.chainId)) {
    throw createHttpError(503, 'La red blockchain no coincide con la configuración esperada.');
  }
  const head = await provider.getBlock('latest');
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
 * Descubre los lotId pertenecientes exclusivamente a `wallet` mediante ventanas
 * acotadas de `CommitmentCreated(account = wallet)` hasta `block.number`.
 * Nunca lee IDs de otras cuentas ni asume montos a partir de logs (cada lotId
 * se verifica después contra `CommitmentLedger.lot` en el mismo `blockHash`).
 */
async function discoverAccountRedLotIds({ provider, ledgerAddress, wallet, startBlock, endBlock, firstLotId }) {
  const seen = new Set();
  const orderedIds = [];
  const addId = (raw) => {
    const id = BigInt(raw);
    if (id <= 0n) return;
    const key = id.toString();
    if (seen.has(key) || orderedIds.length >= MAX_ACCOUNT_RED_LOTS) return;
    seen.add(key);
    orderedIds.push(id);
  };

  if (BigInt(firstLotId) > 0n) {
    addId(firstLotId);
  }

  if (typeof provider.getLogs !== 'function') {
    return { lotIds: orderedIds, discoveryComplete: false };
  }

  const accountTopic = zeroPadValue(wallet, 32);
  let cursorTo = endBlock;
  let windowsUsed = 0;
  let complete = true;

  while (cursorTo >= startBlock && windowsUsed < MAX_LOG_WINDOWS && orderedIds.length < MAX_ACCOUNT_RED_LOTS) {
    const cursorFrom = Math.max(startBlock, cursorTo - LOG_WINDOW_BLOCKS + 1);
    windowsUsed += 1;
    try {
      const logs = await provider.getLogs({
        address: ledgerAddress,
        topics: [COMMITMENT_CREATED_TOPIC, accountTopic],
        fromBlock: cursorFrom,
        toBlock: cursorTo
      });
      for (const log of logs || []) {
        try {
          const parsed = COMMITMENT_LEDGER_IFACE.parseLog(log);
          if (parsed?.name === 'CommitmentCreated' && parsed.args?.lotId != null) {
            addId(parsed.args.lotId);
          }
        } catch {
          // Ignorar logs no parseables sin contaminar IDs válidos.
        }
      }
    } catch {
      complete = false;
      break;
    }
    if (cursorFrom <= startBlock) break;
    cursorTo = cursorFrom - 1;
  }

  if (cursorTo > startBlock && windowsUsed >= MAX_LOG_WINDOWS) {
    complete = false;
  }

  return { lotIds: orderedIds, discoveryComplete: complete };
}

/**
 * Consulta historial auditable de operaciones liquidadas en PostgreSQL donde el
 * usuario participó como pagador/comprador (compromisos RED) o receptor/vendedor (BLUE).
 */
async function fetchAuditablePaymentHistory(pool, { userId, config, role }) {
  const chainId = String(config.chainId);
  const fingerprint = String(config.fingerprint || '');
  if (!fingerprint) return [];

  const isPayer = role === 'payer';

  // Consulta 100% parametrizada que une pagos de marketplace y ventas liquidadas.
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

/**
 * Obtiene todos los compromisos RED activos del usuario autenticado (On-Chain First).
 */
async function getRedCommitmentsForUser(pool, user, deps = {}) {
  const { offset, limit, atBlock } = normalizePagination(deps.pagination);
  const { userId, wallet } = await resolveAuthenticatedWallet(pool, user);
  if (!wallet) {
    return {
      hasWallet: false,
      wallet: null,
      blockNumber: null,
      blockHash: null,
      totalRed: null,
      maturedRed: null,
      activeRed: null,
      reconciledExact: false,
      unenumeratedRed: '0.0',
      lots: [],
      pagination: { offset, limit, total: 0, hasMore: false, nextOffset: null },
      historyStatus: 'ok',
      historyError: null,
      history: []
    };
  }

  const config = deps.config || v6ChainBridge.activeV6Config();
  const provider = deps.provider || chainDeployment.provider();
  if (!config) {
    throw createHttpError(503, 'El detalle de compromisos RED solo está disponible en la suite V6.');
  }

  const { block, runner } = await createCanonicalBlockRunner(provider, config, atBlock);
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

  // Invariante contable individual: RedTokenV6.balanceOf == CommitmentLedger.outstanding
  if (redUnits !== outstandingUnits || maturedUnits > outstandingUnits) {
    throw createHttpError(503, 'No se pudo conciliar tu compromiso RED en la cadena. Intenta nuevamente.');
  }

  const activeLots = [];
  let sumLotsUnits = 0n;

  if (outstandingUnits > 0n) {
    const startBlock = resolveLedgerStartBlock(config, block.number);
    const { lotIds } = await discoverAccountRedLotIds({
      provider,
      ledgerAddress: c.CommitmentLedger,
      wallet,
      startBlock,
      endBlock: block.number,
      firstLotId
    });

    for (let i = 0; i < lotIds.length; i += CHUNK_SIZE) {
      const slice = lotIds.slice(i, i + CHUNK_SIZE);
      const results = await Promise.all(
        slice.map(async (lotId) => {
          const data = await ledgerContract.lot(wallet, lotId);
          return { lotId, data };
        })
      );
      for (const { lotId, data } of results) {
        if (!data.active) continue;
        const amountUnits = BigInt(data.amount);
        if (amountUnits <= 0n) continue;
        const dueAtSec = Number(data.dueAt);
        sumLotsUnits += amountUnits;
        activeLots.push({
          id: lotId.toString(),
          remainingAmount: formatUnits(amountUnits, 6),
          remainingUnits: amountUnits.toString(),
          feeAmount: formatUnits(BigInt(data.fee || 0n), 6),
          marginAmount: formatUnits(BigInt(data.margin || 0n), 6),
          dueAt: new Date(dueAtSec * 1000).toISOString(),
          dueAtEpochSec: dueAtSec,
          isOverdue: dueAtSec <= block.timestamp,
          status: dueAtSec <= block.timestamp ? 'overdue' : 'active'
        });
      }
      if (sumLotsUnits === outstandingUnits) break;
    }
  }

  await verifyBlockStillCanonical(provider, block);

  // Ordenar estrictamente por vencimiento más próximo (y desempate estable por ID de lote).
  activeLots.sort((a, b) => {
    if (a.dueAtEpochSec !== b.dueAtEpochSec) return a.dueAtEpochSec - b.dueAtEpochSec;
    return Number(BigInt(a.id) - BigInt(b.id));
  });

  if (sumLotsUnits > outstandingUnits) {
    throw createHttpError(503, 'Inconsistencia en la suma de lotes RED. Intenta nuevamente.');
  }

  const unenumeratedUnits = outstandingUnits - sumLotsUnits;
  const reconciledExact = unenumeratedUnits === 0n;
  const activeNotMaturedUnits = outstandingUnits - maturedUnits;
  const pagedLots = activeLots.slice(offset, offset + limit);
  const hasMore = offset + limit < activeLots.length;

  let history = [];
  let historyStatus = 'ok';
  let historyError = null;
  try {
    const rawHistory = await fetchAuditablePaymentHistory(pool, { userId, config, role: 'payer' });
    // Para compromisos RED mostramos únicamente operaciones con evidencia confirmada de redAmount > 0.
    history = rawHistory.filter((item) => item.amountUnits !== null && BigInt(item.amountUnits) > 0n);
  } catch (err) {
    historyStatus = 'unavailable';
    historyError = 'No pudimos cargar tu historial reciente. Tus compromisos en cadena siguen verificados.';
    console.error('[walletPositionsService] error al leer historial RED:', err.message);
  }

  return {
    hasWallet: true,
    wallet,
    chainId: String(config.chainId),
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
    totalRed: formatUnits(outstandingUnits, 6),
    maturedRed: formatUnits(maturedUnits, 6),
    activeRed: formatUnits(activeNotMaturedUnits, 6),
    reconciledExact,
    unenumeratedRed: formatUnits(unenumeratedUnits, 6),
    lots: pagedLots,
    pagination: {
      offset,
      limit,
      total: activeLots.length,
      hasMore,
      nextOffset: hasMore ? offset + limit : null
    },
    historyStatus,
    historyError,
    history
  };
}

/**
 * Obtiene el desglose completo de BLUE (disponible + parking + plazo estricto) e historial auditable.
 */
async function getBluePositionsForUser(pool, user, deps = {}) {
  const { offset, limit, atBlock } = normalizePagination(deps.pagination);
  const { userId, wallet } = await resolveAuthenticatedWallet(pool, user);
  if (!wallet) {
    return {
      hasWallet: false,
      wallet: null,
      blockNumber: null,
      blockHash: null,
      totalBlue: null,
      availableBlue: null,
      lockedBlue: null,
      ordinaryParkingBlue: null,
      strictLockedBlue: null,
      reconciledExact: false,
      unenumeratedParkingBlue: '0.0',
      parkingLots: [],
      pagination: { offset, limit, total: 0, hasMore: false, nextOffset: null },
      historyStatus: 'ok',
      historyError: null,
      history: []
    };
  }

  const config = deps.config || v6ChainBridge.activeV6Config();
  const provider = deps.provider || chainDeployment.provider();
  if (!config) {
    throw createHttpError(503, 'El detalle de saldos BLUE solo está disponible en la suite V6.');
  }

  const { block, runner } = await createCanonicalBlockRunner(provider, config, atBlock);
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

  // Invariante contable individual
  if (strictUnits > lockedUnits || lockedUnits > totalUnits || availableUnits + lockedUnits !== totalUnits) {
    throw createHttpError(503, 'No se pudo conciliar tu saldo BLUE en la cadena. Intenta nuevamente.');
  }

  const ordinaryParkingUnits = lockedUnits - strictUnits;
  const parkingLots = [];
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
        if (remainingUnits <= 0n) continue;
        const releaseAtSec = Number(lot.releaseAt);
        const isReleased = releaseAtSec <= block.timestamp;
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

  // Ordenar lotes en espera por fecha de liberación más próxima primero.
  parkingLots.sort((a, b) => {
    if (a.releaseAtEpochSec !== b.releaseAtEpochSec) return a.releaseAtEpochSec - b.releaseAtEpochSec;
    return Number(BigInt(a.index) - BigInt(b.index));
  });

  const activeParkingLots = parkingLots.filter((lot) => !lot.isReleased);
  const unenumeratedParkingUnits = ordinaryParkingUnits >= sumParkingLockedUnits
    ? ordinaryParkingUnits - sumParkingLockedUnits
    : 0n;
  const reconciledExact =
    availableUnits + lockedUnits === totalUnits &&
    sumParkingLockedUnits === ordinaryParkingUnits;
  const pagedParkingLots = activeParkingLots.slice(offset, offset + limit);
  const hasMore = offset + limit < activeParkingLots.length;

  let history = [];
  let historyStatus = 'ok';
  let historyError = null;
  try {
    history = await fetchAuditablePaymentHistory(pool, { userId, config, role: 'payee' });
  } catch (err) {
    historyStatus = 'unavailable';
    historyError = 'No pudimos cargar tu historial reciente. Tus saldos en cadena siguen verificados.';
    console.error('[walletPositionsService] error al leer historial BLUE:', err.message);
  }

  return {
    hasWallet: true,
    wallet,
    chainId: String(config.chainId),
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
    totalBlue: formatUnits(totalUnits, 6),
    availableBlue: formatUnits(availableUnits, 6),
    lockedBlue: formatUnits(lockedUnits, 6),
    ordinaryParkingBlue: formatUnits(ordinaryParkingUnits, 6),
    strictLockedBlue: formatUnits(strictUnits, 6),
    reconciledExact,
    unenumeratedParkingBlue: formatUnits(unenumeratedParkingUnits, 6),
    parkingLots: pagedParkingLots,
    pagination: {
      offset,
      limit,
      total: activeParkingLots.length,
      hasMore,
      nextOffset: hasMore ? offset + limit : null
    },
    historyStatus,
    historyError,
    history
  };
}

module.exports = {
  getRedCommitmentsForUser,
  getBluePositionsForUser,
  MAX_ACCOUNT_RED_LOTS,
  MAX_SCAN_BLUE_PARKING_LOTS
};
