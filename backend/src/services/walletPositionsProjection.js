'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - PROYECCIÓN RECONSTRUIBLE DE LOTES BLUE Y RED (CODEX-389/390)
 * ============================================================================
 * Responsabilidades:
 *  1. Indexar recibos confirmados y eventos canónicos (CommitmentCreated,
 *     CommitmentExtended, ParkingCreated, TermCredited) validando red,
 *     despliegue, contrato emisor, cuenta, status === 1 y bloque canónico.
 *  2. Persistir cobertura y reanudación real de backfill por
 *     (chain_id, fingerprint, wallet_address, asset_type, event_name) sin
 *     marcar tramos parciales como completos (`backfill_cursor_to_block`,
 *     `backfill_complete`, `forward_cursor_block`).
 *  3. Permitir ejecución de backfill por lotes fuera de la petición HTTP
 *     (`runBackfillPassForWallet`) y reanudación incremental ante límites RPC.
 *  4. Reconciliar reorganizaciones marcando registros anteriores como
 *     `orphaned = TRUE` fuera del saldo e incrementando `projection_version`.
 * ============================================================================
 */

const { Interface, getAddress, zeroPadValue } = require('ethers');

const INITIAL_LOG_WINDOW_BLOCKS = 10000;
const MIN_LOG_WINDOW_BLOCKS = 500;
const MAX_ADAPTIVE_REQUESTS = 40;
const MAX_RETRIES_PER_WINDOW = 2;
const MAX_RECEIPTS_PER_PASS = 25;

const COMMITMENT_EVENTS_ABI = [
  'event CommitmentCreated(address indexed account, uint256 indexed lotId, uint256 amount, uint256 dueAt, uint256 fee, uint256 margin)',
  'event CommitmentExtended(address indexed account, uint256 indexed lotId, uint256 newDueAt, uint256 addedFee, uint256 addedMargin)'
];

const BLUE_EVENTS_ABI = [
  'event ParkingCreated(address indexed user, uint256 indexed index, uint256 amount, uint256 releaseAt)',
  'event TermCredited(address indexed user, uint256 amount, uint256 parkingAt, uint256 releaseAt)'
];

const COMMITMENT_IFACE = new Interface(COMMITMENT_EVENTS_ABI);
const BLUE_IFACE = new Interface(BLUE_EVENTS_ABI);

const TOPIC_COMMITMENT_CREATED = COMMITMENT_IFACE.getEvent('CommitmentCreated').topicHash;
const TOPIC_COMMITMENT_EXTENDED = COMMITMENT_IFACE.getEvent('CommitmentExtended').topicHash;
const TOPIC_PARKING_CREATED = BLUE_IFACE.getEvent('ParkingCreated').topicHash;
const TOPIC_TERM_CREDITED = BLUE_IFACE.getEvent('TermCredited').topicHash;

function normalizeAddr(addr) {
  if (!addr) return '';
  try {
    return getAddress(String(addr)).toLowerCase();
  } catch {
    return String(addr).trim().toLowerCase();
  }
}

function safeErrorCode(err) {
  const code = err?.code ?? err?.error?.code ?? err?.info?.error?.code ?? 'RPC_ERROR';
  return String(code).slice(0, 48);
}

function isRangeLimitError(err) {
  const msg = String(err?.message || err?.shortMessage || err?.error?.message || '').toLowerCase();
  const code = String(err?.code || err?.error?.code || '');
  return (
    msg.includes('block range') ||
    msg.includes('range') ||
    msg.includes('limit') ||
    msg.includes('too many') ||
    msg.includes('10000') ||
    msg.includes('log response size') ||
    msg.includes('could not coalesce') ||
    code === '-32005' ||
    code === '-32602' ||
    code === 'UNKNOWN_ERROR'
  );
}

function isMissingRelationError(err) {
  return err?.code === '42P01' || /relation "wallet_position_/i.test(String(err?.message || ''));
}

function parseCanonicalEventsFromLogs({ logs, wallet, config, operationId = null, blockNumber = null, blockHash = null, txHash = null }) {
  const targetWallet = normalizeAddr(wallet);
  const ledgerAddr = normalizeAddr(config?.contracts?.CommitmentLedger);
  const blueAddr = normalizeAddr(config?.contracts?.BlueTokenV6);
  const createdRed = [];
  const extendedRed = [];
  const blueEvents = [];

  for (const rawLog of logs || []) {
    const emitter = normalizeAddr(rawLog?.address);
    const topic0 = String(rawLog?.topics?.[0] || '').toLowerCase();
    const resolvedTxHash = String(rawLog?.transactionHash || txHash || '').toLowerCase();
    const resolvedBlockHash = String(rawLog?.blockHash || blockHash || '').toLowerCase();
    const resolvedBlockNumber = Number(rawLog?.blockNumber ?? blockNumber ?? 0);
    const resolvedLogIndex = Number(rawLog?.index ?? rawLog?.logIndex ?? 0);

    if (!/^0x[0-9a-f]{64}$/.test(resolvedTxHash) || !Number.isInteger(resolvedLogIndex) || resolvedLogIndex < 0) {
      continue;
    }

    if (emitter === ledgerAddr && topic0 === TOPIC_COMMITMENT_CREATED.toLowerCase()) {
      try {
        const parsed = COMMITMENT_IFACE.parseLog(rawLog);
        if (normalizeAddr(parsed?.args?.account) !== targetWallet) continue;
        createdRed.push({
          contractAddress: ledgerAddr,
          walletAddress: targetWallet,
          assetType: 'RED_LOT',
          lotId: BigInt(parsed.args.lotId).toString(),
          operationId,
          txHash: resolvedTxHash,
          logIndex: resolvedLogIndex,
          blockNumber: resolvedBlockNumber,
          blockHash: resolvedBlockHash,
          originalUnits: BigInt(parsed.args.amount).toString(),
          dueOrReleaseAt: Number(parsed.args.dueAt),
          parkingAt: null,
          feeUnits: BigInt(parsed.args.fee || 0n).toString(),
          marginUnits: BigInt(parsed.args.margin || 0n).toString()
        });
      } catch {
        // Ignorar log malformado.
      }
      continue;
    }

    if (emitter === ledgerAddr && topic0 === TOPIC_COMMITMENT_EXTENDED.toLowerCase()) {
      try {
        const parsed = COMMITMENT_IFACE.parseLog(rawLog);
        if (normalizeAddr(parsed?.args?.account) !== targetWallet) continue;
        extendedRed.push({
          contractAddress: ledgerAddr,
          walletAddress: targetWallet,
          lotId: BigInt(parsed.args.lotId).toString(),
          txHash: resolvedTxHash,
          logIndex: resolvedLogIndex,
          blockNumber: resolvedBlockNumber,
          blockHash: resolvedBlockHash,
          newDueAt: Number(parsed.args.newDueAt),
          addedFeeUnits: BigInt(parsed.args.addedFee || 0n).toString(),
          addedMarginUnits: BigInt(parsed.args.addedMargin || 0n).toString()
        });
      } catch {
        // Ignorar log malformado.
      }
      continue;
    }

    if (emitter === blueAddr && topic0 === TOPIC_PARKING_CREATED.toLowerCase()) {
      try {
        const parsed = BLUE_IFACE.parseLog(rawLog);
        if (normalizeAddr(parsed?.args?.user) !== targetWallet) continue;
        blueEvents.push({
          contractAddress: blueAddr,
          walletAddress: targetWallet,
          assetType: 'BLUE_PARKING',
          lotId: BigInt(parsed.args.index).toString(),
          operationId,
          txHash: resolvedTxHash,
          logIndex: resolvedLogIndex,
          blockNumber: resolvedBlockNumber,
          blockHash: resolvedBlockHash,
          originalUnits: BigInt(parsed.args.amount).toString(),
          dueOrReleaseAt: Number(parsed.args.releaseAt),
          parkingAt: null,
          feeUnits: '0',
          marginUnits: '0'
        });
      } catch {
        // Ignorar log malformado.
      }
      continue;
    }

    if (emitter === blueAddr && topic0 === TOPIC_TERM_CREDITED.toLowerCase()) {
      try {
        const parsed = BLUE_IFACE.parseLog(rawLog);
        if (normalizeAddr(parsed?.args?.user) !== targetWallet) continue;
        blueEvents.push({
          contractAddress: blueAddr,
          walletAddress: targetWallet,
          assetType: 'BLUE_TERM',
          lotId: null,
          operationId,
          txHash: resolvedTxHash,
          logIndex: resolvedLogIndex,
          blockNumber: resolvedBlockNumber,
          blockHash: resolvedBlockHash,
          originalUnits: BigInt(parsed.args.amount).toString(),
          dueOrReleaseAt: Number(parsed.args.releaseAt),
          parkingAt: Number(parsed.args.parkingAt),
          feeUnits: '0',
          marginUnits: '0'
        });
      } catch {
        // Ignorar log malformado.
      }
    }
  }

  return { createdRed, extendedRed, blueEvents };
}

/**
 * Lee el cursor persistente para un (chainId, fingerprint, wallet, asset, eventName).
 */
async function readSyncCursor(pool, { chainId, fingerprint, wallet, asset, eventName = 'ALL' }) {
  try {
    const res = await pool.query(
      `SELECT forward_cursor_block, forward_cursor_hash, backfill_cursor_to_block,
              backfill_complete, projection_version
       FROM wallet_position_sync_cursors
       WHERE chain_id = $1 AND fingerprint = $2 AND wallet_address = $3
         AND asset_type = $4 AND event_name = $5`,
      [String(chainId), String(fingerprint), normalizeAddr(wallet), asset, String(eventName)]
    );
    if (res.rows && res.rows.length > 0) {
      const r = res.rows[0];
      return {
        available: true,
        forwardCursorBlock: Number(r.forward_cursor_block || 0),
        forwardCursorHash: r.forward_cursor_hash || null,
        backfillCursorToBlock: r.backfill_cursor_to_block != null ? Number(r.backfill_cursor_to_block) : null,
        backfillComplete: Boolean(r.backfill_complete),
        projectionVersion: Number(r.projection_version || 1)
      };
    }
    return {
      available: true,
      forwardCursorBlock: 0,
      forwardCursorHash: null,
      backfillCursorToBlock: null,
      backfillComplete: false,
      projectionVersion: 1
    };
  } catch (err) {
    if (isMissingRelationError(err)) {
      return {
        available: false,
        forwardCursorBlock: 0,
        forwardCursorHash: null,
        backfillCursorToBlock: null,
        backfillComplete: false,
        projectionVersion: 1
      };
    }
    throw err;
  }
}

/**
 * Actualiza atómicamente el cursor de cobertura/reanudación y/o `projection_version`.
 * Nunca marca `backfill_complete = TRUE` salvo cuando el escaneo llegó con éxito a `startBlock`.
 */
async function saveSyncCursor(pool, {
  chainId,
  fingerprint,
  wallet,
  asset,
  eventName = 'ALL',
  forwardCursorBlock = 0,
  forwardCursorHash = null,
  backfillCursorToBlock = null,
  backfillComplete = false,
  resetBackfill = false,
  incrementVersion = false
}) {
  try {
    const res = await pool.query(
      `INSERT INTO wallet_position_sync_cursors
         (chain_id, fingerprint, wallet_address, asset_type, event_name,
          forward_cursor_block, forward_cursor_hash, backfill_cursor_to_block,
          backfill_complete, projection_version, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,NOW())
       ON CONFLICT (chain_id, fingerprint, wallet_address, asset_type, event_name)
       DO UPDATE SET
         forward_cursor_block = CASE
           WHEN $10::boolean THEN $6
           ELSE GREATEST(wallet_position_sync_cursors.forward_cursor_block, EXCLUDED.forward_cursor_block)
         END,
         forward_cursor_hash = CASE
           WHEN $10::boolean THEN $7
           WHEN EXCLUDED.forward_cursor_block >= wallet_position_sync_cursors.forward_cursor_block
             THEN COALESCE(EXCLUDED.forward_cursor_hash, wallet_position_sync_cursors.forward_cursor_hash)
           ELSE wallet_position_sync_cursors.forward_cursor_hash
         END,
         backfill_cursor_to_block = CASE
           WHEN $10::boolean THEN $8
           WHEN EXCLUDED.backfill_cursor_to_block IS NOT NULL THEN
             CASE
               WHEN wallet_position_sync_cursors.backfill_cursor_to_block IS NULL THEN EXCLUDED.backfill_cursor_to_block
               ELSE LEAST(wallet_position_sync_cursors.backfill_cursor_to_block, EXCLUDED.backfill_cursor_to_block)
             END
           ELSE wallet_position_sync_cursors.backfill_cursor_to_block
         END,
         backfill_complete = CASE
           WHEN $10::boolean THEN FALSE
           ELSE (wallet_position_sync_cursors.backfill_complete OR EXCLUDED.backfill_complete)
         END,
         projection_version = wallet_position_sync_cursors.projection_version + $11,
         updated_at = NOW()
       RETURNING projection_version, backfill_cursor_to_block, backfill_complete`,
      [
        String(chainId),
        String(fingerprint),
        normalizeAddr(wallet),
        asset,
        String(eventName),
        Math.max(0, Number(forwardCursorBlock || 0)),
        forwardCursorHash || null,
        backfillCursorToBlock != null ? Math.max(0, Number(backfillCursorToBlock)) : null,
        Boolean(backfillComplete),
        Boolean(resetBackfill),
        incrementVersion ? 1 : 0
      ]
    );
    return {
      projectionVersion: Number(res.rows?.[0]?.projection_version || 1),
      backfillCursorToBlock: res.rows?.[0]?.backfill_cursor_to_block != null ? Number(res.rows[0].backfill_cursor_to_block) : null,
      backfillComplete: Boolean(res.rows?.[0]?.backfill_complete)
    };
  } catch (err) {
    if (isMissingRelationError(err)) {
      return { projectionVersion: 1, backfillCursorToBlock: null, backfillComplete: false };
    }
    throw err;
  }
}

async function persistCanonicalEvents(pool, { chainId, fingerprint, wallet, asset, events = [], extensions = [], scannedBlock = 0, scannedHash = null }) {
  const normalizedWallet = normalizeAddr(wallet);
  let mutated = false;

  try {
    for (const ev of events) {
      if (!ev.blockHash) continue;
      const orphanRes = await pool.query(
        `UPDATE wallet_position_lot_links
         SET orphaned = TRUE, updated_at = NOW()
         WHERE chain_id = $1 AND fingerprint = $2 AND contract_address = $3
           AND tx_hash = $4 AND log_index = $5 AND block_hash <> $6 AND orphaned = FALSE`,
        [String(chainId), String(fingerprint), ev.contractAddress, ev.txHash, ev.logIndex, ev.blockHash]
      );
      if (orphanRes.rowCount > 0) mutated = true;

      const upsertRes = await pool.query(
        `INSERT INTO wallet_position_lot_links
           (chain_id, fingerprint, contract_address, wallet_address, asset_type, lot_id, operation_id,
            tx_hash, log_index, block_number, block_hash, original_units, due_or_release_at, parking_at,
            fee_units, margin_units, orphaned, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,FALSE,NOW())
         ON CONFLICT (chain_id, fingerprint, contract_address, tx_hash, log_index, block_hash)
         DO UPDATE SET
           operation_id = COALESCE(wallet_position_lot_links.operation_id, EXCLUDED.operation_id),
           orphaned = FALSE,
           updated_at = NOW()`,
        [
          String(chainId),
          String(fingerprint),
          ev.contractAddress,
          normalizedWallet,
          ev.assetType,
          ev.lotId,
          ev.operationId,
          ev.txHash,
          ev.logIndex,
          ev.blockNumber,
          ev.blockHash,
          ev.originalUnits,
          ev.dueOrReleaseAt,
          ev.parkingAt,
          ev.feeUnits,
          ev.marginUnits
        ]
      );
      if (upsertRes.rowCount > 0) mutated = true;
    }

    if (extensions.length > 0) {
      const byLot = new Map();
      for (const ext of extensions) {
        const list = byLot.get(ext.lotId) || [];
        list.push(ext);
        byLot.set(ext.lotId, list);
      }
      for (const [lotId, list] of byLot.entries()) {
        const dedup = new Map();
        for (const item of list) {
          dedup.set(`${item.txHash}:${item.logIndex}`, item);
        }
        const ordered = Array.from(dedup.values()).sort((a, b) =>
          a.blockNumber !== b.blockNumber ? a.blockNumber - b.blockNumber : a.logIndex - b.logIndex
        );
        let totalAddedFee = 0n;
        let totalAddedMargin = 0n;
        let latestDueAt = null;
        for (const item of ordered) {
          totalAddedFee += BigInt(item.addedFeeUnits || '0');
          totalAddedMargin += BigInt(item.addedMarginUnits || '0');
          latestDueAt = item.newDueAt;
        }
        const extRes = await pool.query(
          `UPDATE wallet_position_lot_links
           SET added_fee_units = $1,
               added_margin_units = $2,
               due_or_release_at = COALESCE($3, due_or_release_at),
               updated_at = NOW()
           WHERE chain_id = $4 AND fingerprint = $5 AND wallet_address = $6
             AND asset_type = 'RED_LOT' AND lot_id = $7 AND orphaned = FALSE`,
          [
            totalAddedFee.toString(),
            totalAddedMargin.toString(),
            latestDueAt,
            String(chainId),
            String(fingerprint),
            normalizedWallet,
            String(lotId)
          ]
        );
        if (extRes.rowCount > 0) mutated = true;
      }
    }

    const saved = await saveSyncCursor(pool, {
      chainId,
      fingerprint,
      wallet: normalizedWallet,
      asset,
      eventName: 'ALL',
      forwardCursorBlock: scannedBlock,
      forwardCursorHash: scannedHash,
      incrementVersion: mutated
    });
    return { mutated, projectionVersion: saved.projectionVersion };
  } catch (err) {
    if (isMissingRelationError(err)) {
      return { mutated: false, projectionVersion: 1 };
    }
    throw err;
  }
}

async function loadProjectedLinks(pool, { chainId, fingerprint, wallet, assetTypes }) {
  try {
    const res = await pool.query(
      `SELECT id, contract_address, wallet_address, asset_type, lot_id, operation_id,
              tx_hash, log_index, block_number, block_hash, original_units,
              added_fee_units, added_margin_units, due_or_release_at, parking_at,
              fee_units, margin_units, orphaned
       FROM wallet_position_lot_links
       WHERE chain_id = $1 AND fingerprint = $2 AND wallet_address = $3
         AND asset_type = ANY($4::text[])
         AND orphaned = FALSE
       ORDER BY block_number ASC, log_index ASC`,
      [String(chainId), String(fingerprint), normalizeAddr(wallet), assetTypes]
    );
    return { available: true, rows: res.rows || [] };
  } catch (err) {
    if (isMissingRelationError(err)) {
      return { available: false, rows: [] };
    }
    throw err;
  }
}

async function reconcileRecentProjectionBlocks(pool, provider, { chainId, fingerprint, wallet, asset, links, headBlockNumber }) {
  if (!provider || typeof provider.getBlock !== 'function' || !links.length) return false;
  const recentWindowFloor = Math.max(0, Number(headBlockNumber) - 128);
  const blockHashesByNumber = new Map();
  for (const row of links) {
    const bn = Number(row.block_number);
    if (bn >= recentWindowFloor && row.block_hash) {
      const set = blockHashesByNumber.get(bn) || new Set();
      set.add(String(row.block_hash).toLowerCase());
      blockHashesByNumber.set(bn, set);
    }
  }
  if (blockHashesByNumber.size === 0) return false;

  let anyOrphaned = false;
  let minReorgBlock = null;
  for (const [bn, hashes] of blockHashesByNumber.entries()) {
    const canonical = await provider.getBlock(bn).catch(() => null);
    if (!canonical || !canonical.hash) continue;
    const canonicalHash = String(canonical.hash).toLowerCase();
    for (const storedHash of hashes) {
      if (storedHash !== canonicalHash) {
        try {
          const res = await pool.query(
            `UPDATE wallet_position_lot_links
             SET orphaned = TRUE, updated_at = NOW()
             WHERE chain_id = $1 AND fingerprint = $2 AND wallet_address = $3
               AND block_number = $4 AND block_hash = $5 AND orphaned = FALSE`,
            [String(chainId), String(fingerprint), normalizeAddr(wallet), bn, storedHash]
          );
          if (res.rowCount > 0) {
            anyOrphaned = true;
            minReorgBlock = minReorgBlock === null ? bn : Math.min(minReorgBlock, bn);
          }
        } catch (err) {
          if (!isMissingRelationError(err)) throw err;
        }
      }
    }
  }

  if (anyOrphaned) {
    const rewindBlock = Math.max(0, (minReorgBlock || 1) - 1);
    await saveSyncCursor(pool, {
      chainId,
      fingerprint,
      wallet,
      asset,
      eventName: 'ALL',
      forwardCursorBlock: rewindBlock,
      forwardCursorHash: null,
      resetBackfill: true,
      incrementVersion: true
    });
  }
  return anyOrphaned;
}

/**
 * Escaneo adaptativo con reporte exacto del siguiente bloque pendiente (`nextBackfillToBlock`),
 * garantizando que nunca se marca un tramo parcial como completo.
 */
async function scanAccountLogsAdaptive({
  provider,
  contractAddress,
  topics,
  startBlock,
  endBlock,
  initialWindow = INITIAL_LOG_WINDOW_BLOCKS,
  minWindow = MIN_LOG_WINDOW_BLOCKS,
  maxRequests = MAX_ADAPTIVE_REQUESTS,
  logger = console
}) {
  if (!provider || typeof provider.getLogs !== 'function' || endBlock < startBlock) {
    return {
      logs: [],
      complete: endBlock < startBlock,
      requestsMade: 0,
      lowestCoveredBlock: null,
      nextBackfillToBlock: endBlock >= startBlock ? Number(endBlock) : null
    };
  }

  let windowSize = Math.max(minWindow, Number(initialWindow) || INITIAL_LOG_WINDOW_BLOCKS);
  let cursorTo = Number(endBlock);
  let lowestCoveredBlock = null;
  let requestsMade = 0;
  let complete = false;
  const collected = [];

  while (cursorTo >= startBlock && requestsMade < maxRequests) {
    const cursorFrom = Math.max(Number(startBlock), cursorTo - windowSize + 1);
    let success = false;
    let attempt = 0;

    while (!success && attempt <= MAX_RETRIES_PER_WINDOW && requestsMade < maxRequests) {
      attempt += 1;
      requestsMade += 1;
      try {
        const logs = await provider.getLogs({
          address: contractAddress,
          topics,
          fromBlock: cursorFrom,
          toBlock: cursorTo
        });
        if (Array.isArray(logs) && logs.length > 0) {
          collected.push(...logs);
        }
        success = true;
      } catch (err) {
        const errCode = safeErrorCode(err);
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `[walletPositionsProjection] getLogs rechazado rango=[${cursorFrom},${cursorTo}] tamaño=${cursorTo - cursorFrom + 1} code=${errCode}`
          );
        }
        if (isRangeLimitError(err) && windowSize > minWindow) {
          windowSize = Math.max(minWindow, Math.floor(windowSize / 2));
          break;
        }
        if (attempt > MAX_RETRIES_PER_WINDOW) {
          return {
            logs: collected,
            complete: false,
            requestsMade,
            lowestCoveredBlock,
            nextBackfillToBlock: cursorTo
          };
        }
      }
    }

    if (success) {
      lowestCoveredBlock = cursorFrom;
      if (cursorFrom <= startBlock) {
        complete = true;
        cursorTo = cursorFrom - 1;
        break;
      }
      cursorTo = cursorFrom - 1;
    }
  }

  return {
    logs: collected,
    complete,
    requestsMade,
    lowestCoveredBlock,
    nextBackfillToBlock: complete ? null : cursorTo
  };
}

/**
 * Ejecuta una pasada incremental y persistente de cobertura (tramo nuevo forward +
 * siguiente tramo pendiente de backfill hacia atrás) para un evento específico.
 * Puede invocarse tanto en segundo plano fuera de la petición como en recuperación acotada.
 */
async function scanAndPersistEventRange(pool, provider, {
  config,
  wallet,
  asset,
  eventName,
  contractAddress,
  topics,
  deployStartBlock,
  headBlockNumber,
  headBlockHash,
  maxRequests = MAX_ADAPTIVE_REQUESTS,
  logger = console
}) {
  const cursor = await readSyncCursor(pool, {
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    wallet,
    asset,
    eventName
  });

  const allLogs = [];
  let remainingBudget = maxRequests;
  let nextBackfillTo = cursor.backfillCursorToBlock;
  let backfillComplete = cursor.backfillComplete;
  let forwardBlock = cursor.forwardCursorBlock;

  // 1. Tramo nuevo hacia adelante (si ya había escaneo previo y avanzó headBlockNumber)
  if (forwardBlock > 0 && headBlockNumber > forwardBlock && remainingBudget > 0) {
    const fwdScan = await scanAccountLogsAdaptive({
      provider,
      contractAddress,
      topics,
      startBlock: forwardBlock + 1,
      endBlock: headBlockNumber,
      maxRequests: Math.min(remainingBudget, 10),
      logger
    });
    allLogs.push(...fwdScan.logs);
    remainingBudget -= fwdScan.requestsMade;
    if (fwdScan.complete) {
      forwardBlock = headBlockNumber;
    }
  }

  // 2. Reanudar backfill hacia atrás exactamente donde quedó (sin repetir tramos)
  if (!backfillComplete && remainingBudget > 0) {
    const resumeEnd = nextBackfillTo !== null ? nextBackfillTo : headBlockNumber;
    if (resumeEnd >= deployStartBlock) {
      const bfScan = await scanAccountLogsAdaptive({
        provider,
        contractAddress,
        topics,
        startBlock: deployStartBlock,
        endBlock: resumeEnd,
        maxRequests: remainingBudget,
        logger
      });
      allLogs.push(...bfScan.logs);
      if (forwardBlock === 0 && bfScan.lowestCoveredBlock !== null) {
        forwardBlock = headBlockNumber;
      }
      if (bfScan.complete) {
        backfillComplete = true;
        nextBackfillTo = null;
      } else if (bfScan.nextBackfillToBlock !== null) {
        nextBackfillTo = bfScan.nextBackfillToBlock;
      }
    } else {
      backfillComplete = true;
      nextBackfillTo = null;
    }
  }

  const parsed = parseCanonicalEventsFromLogs({ logs: allLogs, wallet, config });
  const eventsToPersist = asset === 'RED' ? parsed.createdRed : parsed.blueEvents;
  const extensionsToPersist = asset === 'RED' ? parsed.extendedRed : [];

  let projectionVersion = cursor.projectionVersion;
  if (eventsToPersist.length > 0 || extensionsToPersist.length > 0) {
    const persisted = await persistCanonicalEvents(pool, {
      chainId: config.chainId,
      fingerprint: config.fingerprint || '',
      wallet,
      asset,
      events: eventsToPersist,
      extensions: extensionsToPersist,
      scannedBlock: headBlockNumber,
      scannedHash: headBlockHash
    });
    projectionVersion = persisted.projectionVersion;
  }

  if (cursor.available) {
    await saveSyncCursor(pool, {
      chainId: config.chainId,
      fingerprint: config.fingerprint || '',
      wallet,
      asset,
      eventName,
      forwardCursorBlock: forwardBlock,
      forwardCursorHash: headBlockHash,
      backfillCursorToBlock: nextBackfillTo,
      backfillComplete,
      incrementVersion: false
    });
  }

  return {
    parsed,
    backfillComplete,
    nextBackfillToBlock: nextBackfillTo,
    projectionVersion
  };
}

/**
 * Helper desacoplado para ejecutar pasadas de backfill por lotes fuera de la petición HTTP.
 */
async function runBackfillPassForWallet(pool, provider, {
  config,
  wallet,
  asset = 'RED',
  deployStartBlock,
  headBlockNumber,
  headBlockHash,
  maxRequests = MAX_ADAPTIVE_REQUESTS,
  logger = console
}) {
  const accountTopic = zeroPadValue(getAddress(wallet), 32);
  if (asset === 'RED') {
    const created = await scanAndPersistEventRange(pool, provider, {
      config,
      wallet,
      asset: 'RED',
      eventName: 'CommitmentCreated',
      contractAddress: config.contracts.CommitmentLedger,
      topics: [TOPIC_COMMITMENT_CREATED, accountTopic],
      deployStartBlock,
      headBlockNumber,
      headBlockHash,
      maxRequests,
      logger
    });
    const extended = await scanAndPersistEventRange(pool, provider, {
      config,
      wallet,
      asset: 'RED',
      eventName: 'CommitmentExtended',
      contractAddress: config.contracts.CommitmentLedger,
      topics: [TOPIC_COMMITMENT_EXTENDED, accountTopic],
      deployStartBlock,
      headBlockNumber,
      headBlockHash,
      maxRequests: Math.max(4, Math.floor(maxRequests / 2)),
      logger
    });
    return {
      backfillComplete: created.backfillComplete && extended.backfillComplete,
      nextBackfillToBlock: created.nextBackfillToBlock,
      createdCount: created.parsed.createdRed.length,
      extendedCount: extended.parsed.extendedRed.length
    };
  }
  const parking = await scanAndPersistEventRange(pool, provider, {
    config,
    wallet,
    asset: 'BLUE',
    eventName: 'ParkingCreated',
    contractAddress: config.contracts.BlueTokenV6,
    topics: [TOPIC_PARKING_CREATED, accountTopic],
    deployStartBlock,
    headBlockNumber,
    headBlockHash,
    maxRequests,
    logger
  });
  const term = await scanAndPersistEventRange(pool, provider, {
    config,
    wallet,
    asset: 'BLUE',
    eventName: 'TermCredited',
    contractAddress: config.contracts.BlueTokenV6,
    topics: [TOPIC_TERM_CREDITED, accountTopic],
    deployStartBlock,
    headBlockNumber,
    headBlockHash,
    maxRequests: Math.max(4, Math.floor(maxRequests / 2)),
    logger
  });
  return {
    backfillComplete: parking.backfillComplete && term.backfillComplete,
    nextBackfillToBlock: parking.nextBackfillToBlock,
    parkingCount: parking.parsed.blueEvents.length,
    termCount: term.parsed.blueEvents.length
  };
}

async function indexReceiptsForOperations(pool, provider, { config, wallet, asset, operations = [], maxReceipts = MAX_RECEIPTS_PER_PASS }) {
  if (!provider || typeof provider.getTransactionReceipt !== 'function' || !operations.length) {
    return { indexedCount: 0, events: [], extensions: [] };
  }

  const normalizedWallet = normalizeAddr(wallet);
  const allEvents = [];
  const allExtensions = [];
  let indexedCount = 0;

  const uniqueOps = [];
  const seenTx = new Set();
  for (const op of operations) {
    const txHash = String(op?.txHash || '').toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash) || seenTx.has(txHash)) continue;
    seenTx.add(txHash);
    uniqueOps.push({ operationId: op.operationId || null, txHash });
    if (uniqueOps.length >= maxReceipts) break;
  }

  for (const item of uniqueOps) {
    let receipt;
    try {
      receipt = await provider.getTransactionReceipt(item.txHash);
    } catch {
      continue;
    }
    if (!receipt || Number(receipt.status) !== 1 || !receipt.blockHash || !Number.isSafeInteger(Number(receipt.blockNumber))) {
      continue;
    }
    if (typeof provider.getBlock === 'function') {
      const canonical = await provider.getBlock(Number(receipt.blockNumber)).catch(() => null);
      if (!canonical || String(canonical.hash).toLowerCase() !== String(receipt.blockHash).toLowerCase()) {
        continue;
      }
    }

    const parsed = parseCanonicalEventsFromLogs({
      logs: receipt.logs || [],
      wallet: normalizedWallet,
      config,
      operationId: item.operationId,
      blockNumber: Number(receipt.blockNumber),
      blockHash: receipt.blockHash,
      txHash: item.txHash
    });

    if (asset === 'RED') {
      allEvents.push(...parsed.createdRed);
      allExtensions.push(...parsed.extendedRed);
    } else if (asset === 'BLUE') {
      allEvents.push(...parsed.blueEvents);
    }
    indexedCount += 1;
  }

  if (allEvents.length > 0 || allExtensions.length > 0) {
    await persistCanonicalEvents(pool, {
      chainId: config.chainId,
      fingerprint: config.fingerprint,
      wallet: normalizedWallet,
      asset,
      events: allEvents,
      extensions: allExtensions
    });
  }

  return { indexedCount, events: allEvents, extensions: allExtensions };
}

module.exports = {
  INITIAL_LOG_WINDOW_BLOCKS,
  MIN_LOG_WINDOW_BLOCKS,
  TOPIC_COMMITMENT_CREATED,
  TOPIC_COMMITMENT_EXTENDED,
  TOPIC_PARKING_CREATED,
  TOPIC_TERM_CREDITED,
  normalizeAddr,
  parseCanonicalEventsFromLogs,
  readSyncCursor,
  saveSyncCursor,
  persistCanonicalEvents,
  loadProjectedLinks,
  reconcileRecentProjectionBlocks,
  scanAccountLogsAdaptive,
  scanAndPersistEventRange,
  runBackfillPassForWallet,
  indexReceiptsForOperations,
  buildAccountTopic: (wallet) => zeroPadValue(getAddress(wallet), 32)
};
