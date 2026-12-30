'use strict';

const { formatUnits } = require('ethers');
const { parseStrictMicroUnits } = require('./publicationService');

const PREFETCH_MAX_AGE_MS = 5000;

/**
 * Predicado SQL canónico (DRY, compartido con `termSaleAcceptance.js` — CODEX-352)
 * para operaciones `chain_operations` (alias `co`) de tipo `marketplace` vigentes/bloqueantes:
 * - Excluye cualquier operación ya liquidada en `marketplace_payment_settlements`.
 * - Protege siempre `pending`, `conflict`, cualquier `prepared` con `steps` firmados/enviados
 *   y cualquier `prepared` con `authorization` vigente (`deadline > NOW()`).
 * - Acota únicamente `prepared` sin `authorization` ni `steps` a 15 minutos (`updated_at`).
 */
const ACTIVE_MARKETPLACE_CHAIN_OP_SQL = `
  NOT EXISTS (
    SELECT 1 FROM marketplace_payment_settlements mps WHERE mps.operation_id = co.id
  )
  AND (
    co.state IN ('pending', 'conflict')
    OR (
      co.state = 'prepared'
      AND (
        COALESCE(co.steps, '[]'::jsonb) <> '[]'::jsonb
        OR (
          co.payload->'authorization' IS NULL
          AND co.updated_at > NOW() - INTERVAL '15 minutes'
        )
        OR (
          co.payload->'authorization' IS NOT NULL
          AND COALESCE((co.payload->'authorization'->>'deadline')::bigint, 0) > EXTRACT(EPOCH FROM NOW())
        )
      )
    )
  )
`;

/**
 * Convierte un valor decimal (string o number) a unidades enteras BigInt de 6 decimales
 * reutilizando `parseStrictMicroUnits` (DRY). Nunca expone nombres internos en inglés al usuario.
 */
function parseMicroUnitsStrict(value, fieldName = 'amount') {
  try {
    return parseStrictMicroUnits(value, fieldName);
  } catch {
    throw { status: 503, message: 'No pudimos comprobar el importe en este momento. Intenta de nuevo en unos segundos.' };
  }
}

/**
 * Formatea BigInt de 6 decimales a texto legible en español (coma decimal, sin perder precisión).
 */
function formatDisplayUnits(units) {
  const raw = formatUnits(units, 6);
  const [intPart, decPart = ''] = raw.split('.');
  const trimmed = decPart.replace(/0+$/, '');
  if (!trimmed) return intPart;
  return `${intPart},${trimmed.length === 1 ? `${trimmed}0` : trimmed}`;
}

/**
 * Calcula de forma estricta (fail-closed) el total comprometido (importe + comisión pactada)
 * de una operación `chain_operations` en vuelo sin `acceptanceId` (Venta Rápida o Donación).
 * Rechaza datos ausentes o corruptos lanzando 503 (nunca los ignora silenciosamente).
 */
function parseInFlightMarketplaceOpTotalUnits(row) {
  const payload = row?.payload;
  if (!payload || typeof payload !== 'object') {
    throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
  }
  const auth = payload.authorization;
  if (auth && typeof auth === 'object') {
    const rawAmount = String(auth.amount ?? '').trim();
    const rawFeeBps = String(auth.feeBps ?? '').trim();
    if (!/^[1-9]\d*$/.test(rawAmount) || !/^\d+$/.test(rawFeeBps)) {
      throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
    }
    const amountUnits = BigInt(rawAmount);
    const feeBps = BigInt(rawFeeBps);
    if (feeBps < 0n || feeBps > 10000n) {
      throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
    }
    const totalUnits = amountUnits + (amountUnits * feeBps) / 10000n;
    if (auth.blueAmount != null || auth.redAmount != null) {
      const rawBlue = String(auth.blueAmount ?? '').trim();
      const rawRed = String(auth.redAmount ?? '').trim();
      if (!/^\d+$/.test(rawBlue) || !/^\d+$/.test(rawRed) || (BigInt(rawBlue) + BigInt(rawRed)) !== totalUnits) {
        throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
      }
    }
    return totalUnits;
  }

  // Operación `prepared` recién creada antes de guardar `authorization`: exige `amount` + `expectedFeeBps` válidos.
  const rawAmountStr = payload.amount;
  const rawFeeBps = String(payload.expectedFeeBps ?? '').trim();
  if (rawAmountStr == null || !/^\d+$/.test(rawFeeBps)) {
    throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
  }
  const amountUnits = parseMicroUnitsStrict(rawAmountStr, 'chain_operations.amount');
  const feeBps = BigInt(rawFeeBps);
  if (amountUnits <= 0n || feeBps < 0n || feeBps > 10000n) {
    throw { status: 503, code: 'INFLIGHT_RESERVE_CORRUPT', message: 'No pudimos verificar tus operaciones en curso. Intenta de nuevo en unos segundos.' };
  }
  return amountUnits + (amountUnits * feeBps) / 10000n;
}

/**
 * Suma exacta (BigInt 6 decimales) de las reservas de compra activas del comprador:
 * 1) `buyer_purchase_reserves` en estado `locked` cuyas aceptaciones siguen activas,
 *    excluyendo publicaciones eliminadas/completadas, solicitudes `pending_approval` expiradas,
 *    ventas a plazo (`sale_terms`) ya expiradas y cualquier `acceptance_id` ya contabilizado
 *    en `term_sale_acceptances` (cero doble conteo).
 * 2) Operaciones de Venta Rápida / Donación activas en `chain_operations` sin `acceptanceId`
 *    en estado `pending`/`conflict` o `prepared` vigente (importe + comisión pactada, fail-closed).
 */
async function getActiveBuyerReserveUnits(queryable, { walletAddress, excludeAcceptanceId = null, includeInFlightOps = true } = {}) {
  if (!queryable || typeof queryable.query !== 'function' || !walletAddress) {
    throw new Error('Parámetros inválidos al consultar reservas activas de compras.');
  }
  const normalizedWallet = String(walletAddress).trim();
  const res = await queryable.query(
    `SELECT COALESCE(SUM(r.amount_units), 0)::text AS total_units
     FROM buyer_purchase_reserves r
     JOIN publication_acceptances pa ON pa.id = r.acceptance_id
     JOIN publications p ON p.id = r.publication_id
     WHERE LOWER(r.wallet_address) = LOWER($1)
       AND r.status = 'locked'
       AND pa.status IN ('pending_approval', 'approved', 'completed')
       AND p.deleted_at IS NULL
       AND COALESCE(p.status, 'open') <> 'completed'
       AND NOT (pa.status = 'pending_approval' AND p.expires_at IS NOT NULL AND p.expires_at < NOW())
       AND NOT (p.sale_terms IS NOT NULL AND p.expires_at IS NOT NULL AND p.expires_at < NOW())
       AND ($2::integer IS NULL OR r.acceptance_id <> $2)
       AND NOT EXISTS (
         SELECT 1
         FROM term_sale_acceptances t
         WHERE t.acceptance_id = r.acceptance_id
           AND t.state IN ('frozen', 'prepared', 'submitted')
       )`,
    [normalizedWallet, excludeAcceptanceId != null ? Number(excludeAcceptanceId) : null]
  );
  const raw = res?.rows?.[0]?.total_units ?? '0';
  if (!/^\d+$/.test(String(raw))) {
    throw new Error('Total de reservas de compra corrupto en base de datos.');
  }
  let total = BigInt(raw);

  // Sumar también ventas rápidas / donaciones en vuelo (`chain_operations` sin acceptanceId),
  // incluyendo comisión pactada y rechazando datos ausentes o corruptos (fail-closed, CODEX-350).
  if (includeInFlightOps) {
    const opsRes = await queryable.query(
      `SELECT co.id, co.state, co.payload
       FROM chain_operations co
       WHERE co.kind = 'marketplace'
         AND LOWER(co.payload->>'payerWallet') = LOWER($1)
         AND (co.payload->>'acceptanceId') IS NULL
         AND (${ACTIVE_MARKETPLACE_CHAIN_OP_SQL})`,
      [normalizedWallet]
    );
    for (const row of opsRes?.rows || []) {
      total += parseInFlightMarketplaceOpTotalUnits(row);
    }
  }

  return total;
}

/**
 * Pre-consulta la auditoría on-chain V6 del comprador FUERA de cualquier transacción
 * o lock SQL (`FOR UPDATE`), evitando retener locks durante esperas RPC.
 * Incluye `fetchedAt` para acotar la ventana TOCTOU (máx. 5 s).
 */
async function prefetchBuyerAuditForUsername(pool, username, {
  v6Bridge = require('./v6ChainBridge'),
  web3Bridge = require('./web3BridgeService')
} = {}) {
  if (!pool || !username) return null;
  const v6Config = v6Bridge.activeV6Config();
  if (!v6Config) return null;
  try {
    const uRes = await pool.query(
      'SELECT id, is_minor, tutor_user_id, web3_wallet_address FROM users WHERE username = $1',
      [String(username)]
    );
    const u = uRes.rows?.[0];
    if (!u || !u.web3_wallet_address) return null;
    const normalizedWallet = String(u.web3_wallet_address).trim();
    const audit = await web3Bridge.getUserAuditDetailed(normalizedWallet, 0, 1, 'latest');
    return { walletAddress: normalizedWallet.toLowerCase(), audit, fetchedAt: Date.now() };
  } catch {
    return null;
  }
}

/**
 * Verifica de forma estricta (Zero-Trust, fail-closed) si el comprador cuenta con cobertura
 * confirmada suficiente (capacidad RED disponible + BLUE libre + BLUE en parking menos todas
 * las reservas activas) para cubrir el precio + comisión vigente de:
 * - Venta normal (`sell`), Venta Rápida (`is_quick_sale`), Venta a Plazo (`sale_terms`) o Donación (`donation`).
 * - En ventas a plazo (`extensionDays > 0`), valida también las reglas reales de `SaleTermsV61.sol`
 *   (`baseLimit` sin BLUE/colateral + `term.limit` + 2 divisiones separadas de comisión).
 */
async function verifyBuyerCoverageForAcceptance(client, {
  pub,
  acceptor,
  lockedRewardAmount,
  preLaunchMode,
  prefetchedAudit = null,
  v6Bridge = require('./v6ChainBridge'),
  web3Bridge = require('./web3BridgeService'),
  publicationService = require('./publicationService'),
  termSaleAcceptance = require('./termSaleAcceptance')
}) {
  const isSellPurchase = pub?.category === 'sell' || pub?.is_sell_post === true;
  const isDonation = pub?.category === 'donation';
  if ((!isSellPurchase && !isDonation) || preLaunchMode || pub?.is_booster_task) {
    return { shouldReserve: false };
  }

  const v6Config = v6Bridge.activeV6Config();
  if (!v6Config) {
    return { shouldReserve: false };
  }

  // En modo blockchain V6, los menores no pueden firmar pagos on-chain propios (marketplacePayments / termSaleAcceptance)
  if (acceptor?.is_minor) {
    throw {
      status: 403,
      code: 'MINOR_ONCHAIN_PURCHASE_FORBIDDEN',
      message: 'Las cuentas de menores no pueden aceptar ni pagar compras en blockchain directamente. Pide ayuda a tu tutor legal.'
    };
  }

  // Bloqueo pesimista FOR UPDATE sobre el comprador para serializar aceptaciones concurrentes
  const respRes = await client.query(
    'SELECT id, username, web3_wallet_address, account_status FROM users WHERE id = $1 FOR UPDATE',
    [acceptor.id]
  );
  const respUser = respRes.rows?.[0];
  if (!respUser || respUser.account_status !== 'active') {
    throw { status: 403, message: 'Tu cuenta no está habilitada para realizar esta operación.' };
  }
  if (!respUser.web3_wallet_address) {
    throw {
      status: 403,
      requires_wallet: true,
      code: 'WALLET_REQUIRED_FOR_ONCHAIN_TASKS',
      message: 'Para continuar necesitas activar tu billetera primero.'
    };
  }

  const walletAddress = String(respUser.web3_wallet_address).trim();
  const priceUnits = parseMicroUnitsStrict(lockedRewardAmount, 'locked_reward_amount');
  if (priceUnits <= 0n) {
    throw { status: 400, message: 'El importe de esta operación no es válido.' };
  }

  // Reutilizar auditoría pre-consultada fuera del lock solo si coincide la billetera y está fresca (<= 5s)
  const prefetchFresh = Boolean(
    prefetchedAudit
    && prefetchedAudit.walletAddress === walletAddress.toLowerCase()
    && (prefetchedAudit.fetchedAt == null || (Date.now() - prefetchedAudit.fetchedAt) <= PREFETCH_MAX_AGE_MS)
  );
  const onChainAudit = prefetchFresh
    ? prefetchedAudit.audit
    : await web3Bridge.getUserAuditDetailed(walletAddress, 0, 1, 'latest');

  if (!onChainAudit?.success || onChainAudit.credit?.paymentCapacity == null || !onChainAudit.paymentTerms) {
    throw {
      status: 503,
      code: 'COVERAGE_UNAVAILABLE',
      message: 'No pudimos comprobar tu saldo y capacidad en este momento. Intenta de nuevo en unos segundos.'
    };
  }

  // Límite máximo por pago del protocolo (código propio: NO confundir con falta de saldo/billetera)
  if (onChainAudit.paymentTerms.maxPayment != null) {
    const maxPaymentUnits = parseMicroUnitsStrict(onChainAudit.paymentTerms.maxPayment, 'maxPayment');
    if (priceUnits > maxPaymentUnits) {
      throw {
        status: 402,
        code: 'PAYMENT_LIMIT_EXCEEDED',
        message: `Este importe (${formatDisplayUnits(priceUnits)} BLUE) supera el máximo permitido por operación (${formatDisplayUnits(maxPaymentUnits)} BLUE).`
      };
    }
  }

  // Comisión exacta:
  // - Ventas a plazo (`extensionDays > 0`): 2 divisiones separadas igual que PaymentEngine.sol:124 y SaleTermsV61.sol:198-201.
  // - Compras ordinarias / ventas rápidas / donaciones: división única igual que PaymentEngine.sol:156.
  const extensionDays = Number(pub.sale_terms?.extensionDays || 0);
  const isTermSale = isSellPurchase && extensionDays > 0;
  const rawBaseBps = onChainAudit.paymentTerms.commissionBps;
  if (!/^\d+$/.test(String(rawBaseBps))) {
    throw { status: 503, message: 'No pudimos verificar la comisión vigente para esta operación.' };
  }
  const baseBps = BigInt(rawBaseBps);
  if (baseBps < 0n || baseBps > 10000n) {
    throw { status: 503, message: 'No pudimos verificar la comisión vigente para esta operación.' };
  }

  let feeUnits;
  if (isSellPurchase && pub.sale_terms && pub.sale_terms.buyerFeeBps != null) {
    if (!/^\d+$/.test(String(pub.sale_terms.buyerFeeBps))) {
      throw { status: 503, message: 'No pudimos verificar la comisión vigente para esta compra.' };
    }
    const buyerFeeBps = BigInt(pub.sale_terms.buyerFeeBps);
    if (buyerFeeBps < 0n || buyerFeeBps > 10000n) {
      throw { status: 503, message: 'No pudimos verificar la comisión vigente para esta compra.' };
    }
    if (isTermSale && buyerFeeBps >= baseBps) {
      const extraBps = buyerFeeBps - baseBps;
      feeUnits = (priceUnits * baseBps) / 10000n + (priceUnits * extraBps) / 10000n;
    } else {
      feeUnits = (priceUnits * buyerFeeBps) / 10000n;
    }
  } else {
    feeUnits = (priceUnits * baseBps) / 10000n;
  }

  const requiredUnits = priceUnits + feeUnits;

  // Sumar TODAS las reservas activas sin doble conteo:
  const taskReserveUnits = await publicationService.getActiveTaskReserveUnits(client, { walletAddress, tasksOnly: true });
  const termReserveUnits = v6Config.contracts?.SaleTermsV61
    ? await termSaleAcceptance.getActiveTermReserveUnits(client, { walletAddress })
    : 0n;
  const buyerReserveUnits = await getActiveBuyerReserveUnits(client, { walletAddress });
  const totalReservedUnits = taskReserveUnits + termReserveUnits + buyerReserveUnits;

  // Clasificación real de mora alineada a redCoverageV6.js (CODEX-350):
  // Un lote vencido (`hasMatured=true` / `maturedRed>0`) cubierto por FIFO o BLUE (`uncoveredRed=0`,
  // `isDelinquent=false`, `blockedByOverdue=false`) NO es mora ni déficit.
  const uncoveredUnits = onChainAudit.credit?.uncoveredRed != null
    ? parseMicroUnitsStrict(onChainAudit.credit.uncoveredRed, 'uncoveredRed')
    : 0n;
  const isBlockedByOverdue = Boolean(
    onChainAudit.credit?.blockedByOverdue === true
    || onChainAudit.credit?.isDelinquent === true
    || onChainAudit.credit?.settlementState === 'uncovered'
    || uncoveredUnits > 0n
  );

  // Cobertura neta elegible:
  // - Venta a plazo (`extensionDays > 0`): SaleTermsV61.sol NO permite BLUE ni colateral USDT;
  //   exige cupo en `baseLimit - uncoveredOutstanding` Y en `term.limit - term.used`.
  // - Compra ordinaria / Venta Rápida / Donación: `paymentCapacity` (capacidad RED + BLUE libre + BLUE en parking).
  const onChainPaymentCapacityUnits = parseMicroUnitsStrict(onChainAudit.credit.paymentCapacity, 'paymentCapacity');
  let netAvailableUnits = onChainPaymentCapacityUnits > totalReservedUnits
    ? (onChainPaymentCapacityUnits - totalReservedUnits)
    : 0n;

  if (isTermSale) {
    if (onChainAudit.credit?.baseLimit != null && onChainAudit.redCommitment != null) {
      const baseLimitUnits = parseMicroUnitsStrict(onChainAudit.credit.baseLimit, 'baseLimit');
      const redCommitUnits = parseMicroUnitsStrict(onChainAudit.redCommitment, 'redCommitment');
      const coveredFifoUnits = onChainAudit.credit?.coveredByFifo != null
        ? parseMicroUnitsStrict(onChainAudit.credit.coveredByFifo, 'coveredByFifo')
        : 0n;
      const uncoveredUnits = redCommitUnits > coveredFifoUnits ? (redCommitUnits - coveredFifoUnits) : 0n;
      const baseFree = baseLimitUnits > uncoveredUnits ? (baseLimitUnits - uncoveredUnits) : 0n;
      const baseNet = baseFree > totalReservedUnits ? (baseFree - totalReservedUnits) : 0n;
      if (baseNet < netAvailableUnits) netAvailableUnits = baseNet;
    }
    if (onChainAudit.term?.limit != null && onChainAudit.term?.used != null) {
      const termLimitUnits = parseMicroUnitsStrict(onChainAudit.term.limit, 'termLimit');
      const termUsedUnits = parseMicroUnitsStrict(onChainAudit.term.used, 'termUsed');
      const termFree = termLimitUnits > termUsedUnits ? (termLimitUnits - termUsedUnits) : 0n;
      const termNet = termFree > termReserveUnits ? (termFree - termReserveUnits) : 0n;
      if (termNet < netAvailableUnits) netAvailableUnits = termNet;
    }
  }

  if (requiredUnits > netAvailableUnits) {
    const missingUnits = requiredUnits - netAvailableUnits;
    const reqStr = formatDisplayUnits(requiredUnits);
    const availStr = formatDisplayUnits(netAvailableUnits);
    const resStr = formatDisplayUnits(totalReservedUnits);
    const missStr = formatDisplayUnits(missingUnits);

    let code = 'INSUFFICIENT_BUYER_COVERAGE';
    let message;
    if (isBlockedByOverdue) {
      code = 'INSUFFICIENT_BUYER_COVERAGE_OVERDUE';
      message = `Tienes un compromiso RED vencido y tu saldo disponible (${availStr} BLUE) no alcanza para cubrir ${reqStr} BLUE. Ponte al día desde tu billetera para continuar.`;
    } else if (isTermSale) {
      message = `Tu capacidad RED disponible para ventas a plazo (${availStr} BLUE) no alcanza para cubrir ${reqStr} BLUE (te faltan ${missStr} BLUE). Libera capacidad RED o cancela otra operación pendiente.`;
    } else if (totalReservedUnits > 0n) {
      message = `No te alcanza el saldo ni la capacidad RED disponible.\nNecesitas ${reqStr} BLUE · Disponible: ${availStr} BLUE · Reservado: ${resStr} BLUE · Te faltan ${missStr} BLUE.`;
    } else {
      message = `No te alcanza el saldo BLUE (libre o en espera) ni tu capacidad RED.\nNecesitas ${reqStr} BLUE · Disponible: ${availStr} BLUE · Te faltan ${missStr} BLUE.`;
    }

    throw {
      status: 402,
      code,
      message,
      details: {
        required: reqStr,
        available: availStr,
        reserved: resStr,
        missing: missStr,
        hasOverdue: isBlockedByOverdue
      }
    };
  }

  return {
    shouldReserve: isSellPurchase,
    responsibleUserId: respUser.id,
    walletAddress: walletAddress.toLowerCase(),
    amountUnits: requiredUnits,
    feeUnits,
    requiredFormatted: formatDisplayUnits(requiredUnits)
  };
}

/**
 * Registra atómicamente la reserva de cobertura del comprador en la misma transacción SQL
 * que crea la aceptación (`publication_acceptances`).
 * Obligatoria y fail-closed (CODEX-350): exige inserción (`rowCount === 1`) o coincidencia
 * exacta con una reserva activa idempotente; en cualquier otro caso lanza error para revertir.
 */
async function lockBuyerReserve(client, {
  acceptanceId,
  publicationId,
  buyerUserId,
  responsibleUserId,
  walletAddress,
  amountUnits
}) {
  const accId = Number(acceptanceId);
  const pubId = Number(publicationId);
  const buyerId = Number(buyerUserId);
  const respId = Number(responsibleUserId);
  const normalizedWallet = String(walletAddress || '').trim().toLowerCase();

  if (
    !Number.isInteger(accId) || accId <= 0
    || !Number.isInteger(pubId) || pubId <= 0
    || !Number.isInteger(buyerId) || buyerId <= 0
    || !Number.isInteger(respId) || respId <= 0
    || !/^0x[0-9a-f]{40}$/.test(normalizedWallet)
    || typeof amountUnits !== 'bigint' || amountUnits <= 0n
  ) {
    throw {
      status: 500,
      code: 'BUYER_RESERVE_FAILED',
      message: 'No pudimos registrar la reserva de tu compra. Intenta nuevamente.'
    };
  }

  const res = await client.query(
    `INSERT INTO buyer_purchase_reserves
      (acceptance_id, publication_id, buyer_user_id, responsible_user_id, wallet_address, amount_units, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'locked')
     ON CONFLICT (acceptance_id) DO NOTHING
     RETURNING id`,
    [accId, pubId, buyerId, respId, normalizedWallet, amountUnits.toString()]
  );

  if (res.rowCount === 1) {
    return { locked: true, idempotent: false };
  }

  // Conflicto: solo se admite si ya existe una reserva activa idempotente con coincidencia exacta
  const existingRes = await client.query(
    `SELECT acceptance_id, publication_id, buyer_user_id, responsible_user_id,
            LOWER(wallet_address) AS wallet_address, amount_units::text AS amount_units, status
     FROM buyer_purchase_reserves
     WHERE acceptance_id = $1
     FOR UPDATE`,
    [accId]
  );
  const existing = existingRes.rows?.[0];
  const exactMatch = Boolean(
    existing
    && existing.status === 'locked'
    && Number(existing.publication_id) === pubId
    && Number(existing.buyer_user_id) === buyerId
    && Number(existing.responsible_user_id) === respId
    && existing.wallet_address === normalizedWallet
    && String(existing.amount_units) === amountUnits.toString()
  );
  if (!exactMatch) {
    throw {
      status: 409,
      code: 'BUYER_RESERVE_CONFLICT',
      message: 'No pudimos confirmar la reserva de tu compra. Vuelve a consultar la publicación.'
    };
  }

  return { locked: true, idempotent: true };
}

/**
 * Libera una reserva de compra por `acceptanceId` (al pagar, cancelar/desistir o rechazar).
 */
async function releaseBuyerReserveByAcceptance(client, acceptanceId, { status = 'released', reason = 'cancelled' } = {}) {
  if (!acceptanceId) return 0;
  const targetStatus = status === 'settled' ? 'settled' : 'released';
  const res = await client.query(
    `UPDATE buyer_purchase_reserves
     SET status = $2,
         release_reason = $3,
         released_at = NOW()
     WHERE acceptance_id = $1 AND status = 'locked'`,
    [Number(acceptanceId), targetStatus, String(reason).slice(0, 120)]
  );
  return res.rowCount || 0;
}

/**
 * Libera todas las reservas de compra huérfanas (aceptación cancelada/pagada/rechazada,
 * publicación eliminada/completada, solicitud `pending_approval` expirada o venta a plazo expirada).
 * Usado por `escrowCleanupService`.
 */
async function releaseOrphanedBuyerReserves(client) {
  const res = await client.query(
    `UPDATE buyer_purchase_reserves r
     SET status = CASE WHEN pa.status = 'confirmed_paid' THEN 'settled' ELSE 'released' END,
         release_reason = CASE WHEN pa.status = 'confirmed_paid' THEN 'payment_settled_cleanup' ELSE 'acceptance_closed_or_expired' END,
         released_at = NOW()
     FROM publication_acceptances pa
     JOIN publications p ON p.id = pa.publication_id
     WHERE r.acceptance_id = pa.id
       AND r.status = 'locked'
       AND (
         pa.status NOT IN ('pending_approval', 'approved', 'completed')
         OR p.deleted_at IS NOT NULL
         OR p.status = 'completed'
         OR (pa.status = 'pending_approval' AND p.expires_at IS NOT NULL AND p.expires_at < NOW())
         OR (p.sale_terms IS NOT NULL AND p.expires_at IS NOT NULL AND p.expires_at < NOW())
       )
     RETURNING r.id, r.acceptance_id, r.publication_id, r.buyer_user_id, r.amount_units`
  );
  return res.rows || [];
}

module.exports = {
  PREFETCH_MAX_AGE_MS,
  ACTIVE_MARKETPLACE_CHAIN_OP_SQL,
  parseMicroUnitsStrict,
  parseInFlightMarketplaceOpTotalUnits,
  formatDisplayUnits,
  getActiveBuyerReserveUnits,
  prefetchBuyerAuditForUsername,
  verifyBuyerCoverageForAcceptance,
  lockBuyerReserve,
  releaseBuyerReserveByAcceptance,
  releaseOrphanedBuyerReserves
};
