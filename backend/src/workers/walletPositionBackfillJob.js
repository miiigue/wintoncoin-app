'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - WORKER DE BACKFILL DE POSICIONES BLUE/RED (CODEX-391/393)
 * ============================================================================
 * Ejecuta recuperación acotada de eventos canónicos fuera de la petición HTTP:
 *  - Avanza los cursores pendientes (`backfill_complete = FALSE`) en
 *    `wallet_position_sync_cursors` sin repetir tramos ya cubiertos.
 *  - Despierta inmediatamente al encolar (`enqueueWalletBackfill`), tanto si
 *    el bucle estaba en reposo (`30 s`) como si estaba en medio de un ciclo
 *    ocupado (sin solapar ciclos simultáneos).
 *  - 100% SQL parametrizado, fail-safe ante errores RPC/BD y sin secretos.
 * ============================================================================
 */

const { ethers, getAddress } = require('ethers');
const chainDeployment = require('../services/chainDeployment');
const v6ChainBridge = require('../services/v6ChainBridge');
const v6ReleasePin = require('../services/v6ReleasePin');
const projection = require('../services/walletPositionsProjection');

const MAX_WALLETS_PER_TICK = 3;
const WORKER_LOG_REQUESTS_PER_WALLET = 16;
const MAX_PENDING_QUEUE = 100;
const DEFAULT_IDLE_DELAY_MS = 30 * 1000;
const DEFAULT_BUSY_DELAY_MS = 1500;
const DEFAULT_WAKE_DELAY_MS = 50;

const priorityQueue = new Map();
const activeLocks = new Set();
const wakeListeners = new Set();

function resolveDeployStartBlock(config, headBlockNumber) {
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
 * Encola una billetera para continuación inmediata por el worker en segundo plano
 * y despierta de inmediato cualquier bucle ocioso sin esperar 30 s.
 */
function enqueueWalletBackfill({ wallet, asset = 'RED' } = {}) {
  if (!wallet || !ethers.isAddress(wallet)) return false;
  const normalized = getAddress(wallet);
  const safeAsset = asset === 'BLUE' ? 'BLUE' : 'RED';
  const key = `${normalized.toLowerCase()}:${safeAsset}`;
  if (!priorityQueue.has(key)) {
    if (priorityQueue.size >= MAX_PENDING_QUEUE) {
      const oldest = priorityQueue.keys().next().value;
      priorityQueue.delete(oldest);
    }
    priorityQueue.set(key, { wallet: normalized, asset: safeAsset, queuedAt: Date.now() });
  }
  for (const listener of wakeListeners) {
    try {
      listener();
    } catch {
      // Nunca propagar errores de listeners de despertar al caller HTTP.
    }
  }
  return true;
}

function isMissingRelationError(err) {
  return err?.code === '42P01' || /relation "wallet_position_/i.test(String(err?.message || ''));
}

async function selectWalletsForBackfill(pool, { chainId, fingerprint, limit = MAX_WALLETS_PER_TICK }) {
  const targets = [];
  const seen = new Set();
  const pushTarget = (wallet, asset) => {
    if (!wallet || !ethers.isAddress(wallet)) return;
    const checksum = getAddress(wallet);
    const key = `${checksum.toLowerCase()}:${asset}`;
    if (seen.has(key) || activeLocks.has(key) || targets.length >= limit) return;
    seen.add(key);
    targets.push({ wallet: checksum, asset, key });
  };

  for (const [key, item] of Array.from(priorityQueue.entries())) {
    if (targets.length >= limit) break;
    priorityQueue.delete(key);
    pushTarget(item.wallet, item.asset);
  }

  if (targets.length < limit) {
    try {
      const incompleteRes = await pool.query(
        `SELECT wallet_address, asset_type
         FROM wallet_position_sync_cursors
         WHERE chain_id = $1 AND fingerprint = $2
           AND event_name IN ('CommitmentCreated', 'ParkingCreated')
           AND backfill_complete = FALSE
         ORDER BY updated_at ASC, wallet_address ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED`,
        [String(chainId), String(fingerprint), limit - targets.length]
      );
      for (const row of incompleteRes.rows || []) {
        pushTarget(row.wallet_address, row.asset_type === 'BLUE' ? 'BLUE' : 'RED');
      }
    } catch (err) {
      if (!isMissingRelationError(err)) throw err;
    }
  }

  if (targets.length < limit) {
    try {
      const coldRes = await pool.query(
        `SELECT u.web3_wallet_address
         FROM users u
         WHERE u.web3_wallet_address IS NOT NULL
           AND u.web3_wallet_address <> ''
           AND NOT EXISTS (
             SELECT 1 FROM wallet_position_sync_cursors c
             WHERE c.chain_id = $1 AND c.fingerprint = $2
               AND c.wallet_address = LOWER(u.web3_wallet_address)
               AND c.asset_type = 'RED'
               AND c.event_name = 'CommitmentCreated'
               AND c.backfill_complete = TRUE
           )
         ORDER BY u.id DESC
         LIMIT $3`,
        [String(chainId), String(fingerprint), limit - targets.length]
      );
      for (const row of coldRes.rows || []) {
        pushTarget(row.web3_wallet_address, 'RED');
      }
    } catch (err) {
      if (!isMissingRelationError(err)) throw err;
    }
  }

  return targets;
}

async function runBackfillTick(pool, deps = {}) {
  const config = deps.config || v6ChainBridge.activeV6Config();
  const provider = deps.provider || chainDeployment.provider();
  const logger = deps.logger || console;
  const maxWallets = Number(deps.maxWallets || MAX_WALLETS_PER_TICK);
  const maxRequestsPerWallet = Number(deps.maxRequestsPerWallet || WORKER_LOG_REQUESTS_PER_WALLET);

  if (!config?.contracts?.CommitmentLedger || !config?.chainId || !provider) {
    return { processed: 0, hasPendingWork: false, skipped: 'v6_unavailable' };
  }

  const head = await provider.getBlock('latest');
  if (!head || !head.hash || !Number.isSafeInteger(head.number)) {
    return { processed: 0, hasPendingWork: false, skipped: 'rpc_head_unavailable' };
  }

  const targets = await selectWalletsForBackfill(pool, {
    chainId: config.chainId,
    fingerprint: config.fingerprint || '',
    limit: maxWallets
  });

  if (targets.length === 0) {
    return { processed: 0, hasPendingWork: false };
  }

  const deployStartBlock = resolveDeployStartBlock(config, head.number);
  let processed = 0;
  let anyIncomplete = false;

  for (const target of targets) {
    if (activeLocks.has(target.key)) continue;
    activeLocks.add(target.key);
    try {
      const result = await projection.runBackfillPassForWallet(pool, provider, {
        config,
        wallet: target.wallet,
        asset: target.asset,
        deployStartBlock,
        headBlockNumber: head.number,
        headBlockHash: head.hash,
        maxRequests: maxRequestsPerWallet,
        logger
      });
      processed += 1;
      if (!result.backfillComplete) {
        anyIncomplete = true;
        enqueueWalletBackfill({ wallet: target.wallet, asset: target.asset });
      }
    } catch (err) {
      anyIncomplete = true;
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[walletPositionBackfillJob] error en pasada asset=${target.asset} code=${String(err?.code || 'ERR').slice(0, 32)}`);
      }
    } finally {
      activeLocks.delete(target.key);
    }
  }

  return {
    processed,
    hasPendingWork: anyIncomplete || priorityQueue.size > 0
  };
}

/**
 * Inicia el bucle secuencial no solapable con despertar inmediato al encolar
 * (tanto si está en reposo de 30 s como si está ocupado procesando otro ciclo).
 */
function startBackfillLoop(pool, deps = {}) {
  const initialDelayMs = Number(deps.initialDelayMs ?? 15000);
  const idleDelayMs = Number(deps.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS);
  const busyDelayMs = Number(deps.busyDelayMs ?? DEFAULT_BUSY_DELAY_MS);
  const wakeDelayMs = Number(deps.wakeDelayMs ?? DEFAULT_WAKE_DELAY_MS);
  const logger = deps.logger || console;

  let timer = null;
  let stopped = false;
  let running = false;
  let wakeRequested = false;
  let ticksExecuted = 0;
  let maxConcurrentRunning = 0;
  let currentRunning = 0;

  const schedule = (delayMs) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(executeTick, Math.max(0, delayMs));
    if (typeof timer.unref === 'function') timer.unref();
  };

  const executeTick = async () => {
    timer = null;
    if (stopped || running) return;
    running = true;
    currentRunning += 1;
    if (currentRunning > maxConcurrentRunning) maxConcurrentRunning = currentRunning;
    wakeRequested = false;
    let result = { hasPendingWork: false };
    try {
      result = await runBackfillTick(pool, deps);
      ticksExecuted += 1;
    } catch {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('[WALLET-BACKFILL] Reintento en próximo ciclo');
      }
    } finally {
      currentRunning -= 1;
      running = false;
      if (!stopped) {
        if (wakeRequested) {
          schedule(wakeDelayMs);
        } else {
          schedule(result?.hasPendingWork ? busyDelayMs : idleDelayMs);
        }
      }
    }
  };

  const wake = () => {
    if (stopped) return;
    if (running) {
      // Si hay un ciclo en curso, NO solapar: marcar wakeRequested para correr al terminar.
      wakeRequested = true;
      return;
    }
    // Si estaba en reposo (30 s), cancelar la espera y arrancar de inmediato.
    schedule(wakeDelayMs);
  };

  wakeListeners.add(wake);
  schedule(initialDelayMs);

  const stop = () => {
    stopped = true;
    wakeListeners.delete(wake);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    stop,
    wake,
    getState: () => ({ running, stopped, wakeRequested, ticksExecuted, maxConcurrentRunning })
  };
}

function clearQueueForTests() {
  priorityQueue.clear();
  activeLocks.clear();
}

module.exports = runBackfillTick;
module.exports.runBackfillTick = runBackfillTick;
module.exports.startBackfillLoop = startBackfillLoop;
module.exports.enqueueWalletBackfill = enqueueWalletBackfill;
module.exports.clearQueueForTests = clearQueueForTests;
