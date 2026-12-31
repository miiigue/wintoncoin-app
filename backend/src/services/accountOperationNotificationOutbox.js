'use strict';

const { Interface, formatUnits } = require('ethers');
const { resolveReceiptEnvironment, outcome } = require('./paymentNotificationOutbox');

const MAX_ATTEMPTS = 5;

const ALLOWED_EVENT_TYPES = new Set([
  'wallet_backup_confirmed',
  'wallet_activated',
  'kyc_approved',
  'kyc_revoked',
  'kyc_rejected',
  'wallet_usdt_deposited',
  'wallet_collateral_withdrawn',
  'wallet_usdt_transferred',
  'wallet_blue_amortized',
  'wallet_collateral_released',
  'wallet_operation_failed', 'delivery_buyer_review', 'delivery_seller_review'
]);

const SECURITY_EVENT_TYPES = new Set([
  'wallet_backup_confirmed',
  'wallet_activated',
  'kyc_approved',
  'kyc_revoked',
  'kyc_rejected'
]);

const WALLET_ACTION_LABELS = Object.freeze({
  deposit: 'depósito de garantía USDT',
  withdraw: 'retiro de garantía libre',
  transfer: 'envío de USDT',
  amortize: 'amortización con BLUE',
  repayCollateral: 'reserva de garantía para amortizar',
  secureOrder: 'bloqueo de garantía en orden',
  autoCollateral: 'configuración de garantía automática',
  cancel: 'cancelación de orden',
  resume: 'reactivación de orden',
  claim: 'reclamo de devolución',
  buy: 'compra en Exchange',
  sell: 'venta en Exchange'
});

// Interfaces de eventos on-chain verificados en PaymentEngine.sol, CollateralVaultV6.sol y ERC20 (USDT)
const ONCHAIN_EFFECT_IFACE = new Interface([
  'event Deposited(address indexed user, uint256 amount)',
  'event Withdrawn(address indexed user, uint256 amount)',
  'event DebtAmortized(address indexed user, uint256 amount, bool maturedOnly)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event CollateralReturned(address indexed user, uint64 indexed orderId, uint128 amount)',
  'event ExistingOrderCollateralReleased(address indexed user, uint64 indexed orderId, uint128 amount)'
]);

/**
 * Formatea una dirección EVM en versión corta no sensible (0x1234…abcd).
 */
function maskAddress(address) {
  const s = String(address || '').trim();
  if (!/^0x[0-9a-f]{40}$/i.test(s)) return null;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/**
 * Formatea unidades de 6 decimales sin perder precisión ni usar Number().
 */
function formatSixDecimals(units) {
  const raw = formatUnits(units, 6);
  const [intPart, decPart = ''] = raw.split('.');
  const trimmed = decPart.replace(/0+$/, '');
  return trimmed ? `${intPart}.${trimmed}` : intPart;
}

/**
 * Elimina cualquier clave potencialmente sensible antes de persistir el payload en BD.
 * Defensa en profundidad (Zero Hardcoded Secrets / Cero PII sensible).
 */
function sanitizePayload(raw = {}) {
  const forbidden = /secret|private|mnemonic|seed|phrase|passkey|signature|token|password|pin|credential|rawid/i;
  const clean = {};
  for (const [key, value] of Object.entries(raw || {})) {
    if (forbidden.test(key)) continue;
    if (value === undefined) continue;
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Construye el mensaje breve, amable y claro para la bandeja interna (in-app)
 * cumpliendo winton-mensajes-claros y terminología canónica (compromiso RED).
 */
function buildInAppMessage(eventType, payload = {}) {
  switch (eventType) {
    case 'delivery_buyer_review':
      return 'Estamos revisando tu pago de prueba. No vuelvas a pagar. Revisa el historial y comunícate con soporte desde la plataforma para verificar la operación. Cualquier nuevo pago requiere tu autorización. Referencia '+payload.reference;
    case 'delivery_seller_review':
      return 'Abrimos un reclamo por tu cobro de prueba. En Demo no hay fondo de cobertura ni compensación automática. Si ya entregaste, conserva la constancia. Si aún no entregaste, espera la revisión. Referencia '+payload.reference;
    case 'wallet_backup_confirmed':
      return 'Tu respaldo de billetera quedó registrado. Ya puedes continuar con la activación.';
    case 'wallet_activated':
      return 'Tu billetera quedó activa y lista para operar en WintonCoin.';
    case 'kyc_approved':
      return 'Tu verificación de identidad fue aprobada. Ya puedes operar en WintonCoin.';
    case 'kyc_revoked':
      return 'Tu verificación de identidad fue suspendida temporalmente. Revisa tu perfil para más detalles.';
    case 'kyc_rejected':
      return 'Tu verificación de identidad no pudo aprobarse. Revisa tus datos en tu perfil.';
    case 'wallet_usdt_deposited':
      return `Se confirmó tu depósito de garantía por ${payload.amount || '0'} USDT.`;
    case 'wallet_collateral_withdrawn':
      return `Se confirmó el retiro de ${payload.amount || '0'} USDT desde tu garantía libre.`;
    case 'wallet_usdt_transferred':
      return `Se confirmó tu envío de ${payload.amount || '0'} USDT${payload.destinationMasked ? ` hacia ${payload.destinationMasked}` : ''}.`;
    case 'wallet_blue_amortized':
      return payload.partial
        ? `Se aplicó una amortización parcial de ${payload.amount || '0'} BLUE sobre tu compromiso RED.`
        : `Se confirmó tu amortización de ${payload.amount || '0'} BLUE sobre tu compromiso RED.`;
    case 'wallet_collateral_released':
      return `Se liberaron ${payload.amount || '0'} USDT de garantía en tu billetera.`;
    case 'wallet_operation_failed': {
      const label = WALLET_ACTION_LABELS[payload.action] || 'operación de billetera';
      return `Tu ${label} no se pudo completar en la red. Tu saldo no se vio afectado.`;
    }
    default:
      return 'Tienes una actualización confirmada en tu cuenta de WintonCoin.';
  }
}

/**
 * Mensaje push discreto en pantalla bloqueada:
 * - NUNCA expone importes, contrapartes, direcciones ni resultados/motivos de KYC.
 * - Usa el entorno ya validado (`demo` | `production`) para rotular con `[DEMO] ` en Demo.
 */
function buildDiscreetPush(eventType, environment = 'production') {
  const prefix = environment === 'demo' ? '[DEMO] ' : '';
  switch (eventType) {
    case 'wallet_backup_confirmed':
      return {
        title: `${prefix}Respaldo de billetera confirmado`,
        body: 'Abre WintonCoin para revisar el estado de tu billetera.',
        data: { url: '/wallet' }
      };
    case 'wallet_activated':
      return {
        title: `${prefix}Billetera activada`,
        body: 'Abre WintonCoin para ver tu billetera lista.',
        data: { url: '/wallet' }
      };
    case 'kyc_approved':
    case 'kyc_revoked':
    case 'kyc_rejected':
      // Mensaje estrictamente genérico para toda decisión KYC: jamás revelar resultado en pantalla bloqueada.
      return {
        title: `${prefix}Actualización de tu verificación`,
        body: 'Abre WintonCoin para revisar el estado de tu cuenta.',
        data: { url: eventType === 'kyc_approved' ? '/wallet' : '/kyc' }
      };
    case 'wallet_usdt_deposited':
    case 'wallet_collateral_withdrawn':
    case 'wallet_usdt_transferred':
    case 'wallet_blue_amortized':
    case 'wallet_collateral_released':
      return {
        title: `${prefix}Operación confirmada`,
        body: 'Abre WintonCoin para ver tu comprobante.',
        data: { url: '/wallet' }
      };
    case 'delivery_buyer_review':
    case 'delivery_seller_review':
      return {title:'Demo · Operación en revisión',body:'Consulta tu aviso en WintonCoin.',data:{url:'/wallet'}};
    case 'wallet_operation_failed':
      return {
        title: `${prefix}Operación no completada`,
        body: 'Abre WintonCoin para revisar el estado de tu operación.',
        data: { url: '/wallet' }
      };
    default:
      return {
        title: `${prefix}Actualización de cuenta`,
        body: 'Abre WintonCoin para ver los detalles.',
        data: { url: '/dashboard' }
      };
  }
}

/**
 * Construye el correo electrónico con comprobante o confirmación reutilizando
 * el estándar visual de sendTransactionEmail y el aislamiento fail-closed Demo/Prod.
 */
function buildOperationEmail(toEmail, eventType, payload = {}, env = process.env) {
  const mode = resolveReceiptEnvironment(env);
  const isDemo = mode === 'demo';
  const prefix = isDemo ? '[DEMO] ' : '';
  const details = isDemo ? [{ label: 'Entorno', value: 'DEMO · Operación de prueba' }] : [];

  if (payload.reference) {
    details.push({ label: 'Referencia', value: String(payload.reference).slice(0, 64) });
  }
  if (payload.recordedAt) {
    const dt = new Date(payload.recordedAt);
    if (!Number.isNaN(dt.getTime())) {
      details.push({
        label: 'Fecha de registro',
        value: `${dt.toLocaleString('es-ES', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`
      });
    }
  }

  const demoDisclaimer = isDemo
    ? ' Operación de prueba en WintonCoin Demo; los importes no tienen valor monetario.'
    : '';

  switch (eventType) {
    case 'wallet_backup_confirmed':
      details.push({ label: 'Estado', value: 'Respaldo confirmado' });
      return {
        toEmail,
        subject: `${prefix}Respaldo de billetera confirmado — WintonCoin`,
        title: isDemo ? 'DEMO · Respaldo confirmado' : 'Respaldo de billetera confirmado',
        message: `Confirmamos el registro de tu respaldo de billetera.${demoDisclaimer}`,
        amount: 'Seguridad de cuenta',
        details
      };
    case 'wallet_activated':
      details.push({ label: 'Estado', value: 'Billetera activa' });
      if (payload.legacyReplaced) {
        details.push({ label: 'Actualización', value: 'Vinculación completada' });
      }
      return {
        toEmail,
        subject: `${prefix}Tu billetera está activa — WintonCoin`,
        title: isDemo ? 'DEMO · Billetera activada' : 'Tu billetera está activa',
        message: `Tu billetera quedó activada y vinculada correctamente a tu cuenta.${demoDisclaimer}`,
        amount: 'Billetera lista',
        details
      };
    case 'kyc_approved':
      details.push({ label: 'Verificación de identidad', value: 'Aprobada' });
      if (payload.initialLimitAssigned) {
        details.push({ label: 'Capacidad RED inicial', value: 'Habilitada según tu perfil' });
      }
      return {
        toEmail,
        subject: `${prefix}Verificación de identidad aprobada — WintonCoin`,
        title: isDemo ? 'DEMO · Identidad verificada' : 'Identidad verificada',
        message: `Tu verificación de identidad quedó aprobada. Ya puedes operar en WintonCoin.${demoDisclaimer}`,
        amount: 'Cuenta verificada',
        details
      };
    case 'kyc_revoked':
      details.push({ label: 'Verificación de identidad', value: 'Suspendida' });
      return {
        toEmail,
        subject: `${prefix}Actualización en tu verificación de identidad — WintonCoin`,
        title: isDemo ? 'DEMO · Verificación suspendida' : 'Verificación de identidad suspendida',
        message: `Tu verificación de identidad fue suspendida temporalmente. Abre WintonCoin para revisar el estado de tu cuenta.${demoDisclaimer}`,
        amount: 'Revisión requerida',
        details
      };
    case 'kyc_rejected':
      details.push({ label: 'Verificación de identidad', value: 'No aprobada' });
      return {
        toEmail,
        subject: `${prefix}Actualización en tu verificación de identidad — WintonCoin`,
        title: isDemo ? 'DEMO · Verificación no aprobada' : 'Verificación no aprobada',
        message: `Tu verificación de identidad no pudo aprobarse en esta revisión. Abre WintonCoin para revisar los pasos disponibles.${demoDisclaimer}`,
        amount: 'Revisión requerida',
        details
      };
    case 'wallet_usdt_deposited':
      details.push({ label: 'Operación', value: 'Depósito de garantía USDT' });
      details.push({ label: 'Importe confirmado', value: `${payload.amount || '0'} USDT` });
      return {
        toEmail,
        subject: `${prefix}Comprobante de depósito de garantía — WintonCoin`,
        title: isDemo ? 'DEMO · Depósito de garantía confirmado' : 'Depósito de garantía confirmado',
        message: `Tu depósito de garantía en USDT quedó confirmado en la red.${demoDisclaimer}`,
        amount: `${payload.amount || '0'} USDT`,
        details
      };
    case 'wallet_collateral_withdrawn':
      details.push({ label: 'Operación', value: 'Retiro de garantía libre' });
      details.push({ label: 'Importe confirmado', value: `${payload.amount || '0'} USDT` });
      return {
        toEmail,
        subject: `${prefix}Comprobante de retiro de garantía — WintonCoin`,
        title: isDemo ? 'DEMO · Retiro de garantía confirmado' : 'Retiro de garantía confirmado',
        message: `Tu retiro de garantía libre hacia tu billetera quedó confirmado.${demoDisclaimer}`,
        amount: `${payload.amount || '0'} USDT`,
        details
      };
    case 'wallet_usdt_transferred':
      details.push({ label: 'Operación', value: 'Envío de USDT' });
      details.push({ label: 'Importe confirmado', value: `${payload.amount || '0'} USDT` });
      if (payload.destinationMasked) {
        details.push({ label: 'Destino', value: String(payload.destinationMasked) });
      }
      return {
        toEmail,
        subject: `${prefix}Comprobante de envío de USDT — WintonCoin`,
        title: isDemo ? 'DEMO · Envío de USDT confirmado' : 'Envío de USDT confirmado',
        message: `Tu envío de USDT quedó confirmado en la red.${demoDisclaimer}`,
        amount: `${payload.amount || '0'} USDT`,
        details
      };
    case 'wallet_blue_amortized':
      details.push({ label: 'Operación', value: payload.partial ? 'Amortización parcial con BLUE' : 'Amortización con BLUE' });
      details.push({ label: 'Importe ejecutado', value: `${payload.amount || '0'} BLUE` });
      details.push({ label: 'Efecto', value: 'Reducción aplicada a tu compromiso RED' });
      return {
        toEmail,
        subject: `${prefix}Comprobante de amortización de compromiso RED — WintonCoin`,
        title: isDemo ? 'DEMO · Amortización confirmada' : 'Amortización confirmada',
        message: payload.partial
          ? `Se aplicó una amortización parcial sobre tu compromiso RED por el importe efectivamente ejecutado.${demoDisclaimer}`
          : `Tu amortización con BLUE sobre tu compromiso RED quedó confirmada.${demoDisclaimer}`,
        amount: `${payload.amount || '0'} BLUE`,
        details
      };
    case 'wallet_collateral_released':
      details.push({ label: 'Operación', value: 'Liberación de garantía USDT' });
      details.push({ label: 'Importe liberado', value: `${payload.amount || '0'} USDT` });
      if (payload.orderId) {
        details.push({ label: 'Orden', value: `#${String(payload.orderId)}` });
      }
      return {
        toEmail,
        subject: `${prefix}Comprobante de liberación de garantía — WintonCoin`,
        title: isDemo ? 'DEMO · Garantía liberada' : 'Garantía liberada',
        message: `La garantía en USDT fue liberada y quedó reflejada en tu billetera.${demoDisclaimer}`,
        amount: `${payload.amount || '0'} USDT`,
        details
      };
    case 'delivery_buyer_review':
    case 'delivery_seller_review':
      return {toEmail, subject:'[DEMO] Operación en revisión — WintonCoin',title:'Reclamo de prueba abierto',
        message:buildInAppMessage(eventType,payload)+demoDisclaimer, amount:'En revisión',details};
    case 'wallet_operation_failed': {
      const label = WALLET_ACTION_LABELS[payload.action] || 'operación de billetera';
      details.push({ label: 'Operación', value: label });
      details.push({ label: 'Estado', value: 'No completada en la red' });
      return {
        toEmail,
        subject: `${prefix}Tu operación no se pudo completar — WintonCoin`,
        title: isDemo ? 'DEMO · Operación no completada' : 'Operación no completada',
        message: `Tu ${label} no se pudo completar en la red. Tu saldo no fue debitado.${demoDisclaimer}`,
        amount: 'Sin cargo',
        details
      };
    }
    default:
      return {
        toEmail,
        subject: `${prefix}Actualización de tu cuenta — WintonCoin`,
        title: isDemo ? 'DEMO · Actualización de cuenta' : 'Actualización de cuenta',
        message: `Se registró una actualización confirmada en tu cuenta.${demoDisclaimer}`,
        amount: 'Confirmado',
        details
      };
  }
}

/**
 * Normaliza una dirección EVM válida en minúsculas o retorna null (fail-closed).
 */
function normalizeAddress(value) {
  const s = String(value || '').trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(s) ? s : null;
}

/**
 * Extrae únicamente efectos reales on-chain desde el recibo final confirmado de una
 * operación `wallet:*`, exigiendo coincidencia exacta de `log.address` contra los
 * contratos canónicos del despliegue activo (defensa fail-closed contra log spoofing).
 * Nunca notifica aprobaciones intermedias (`approve`) ni importes meramente solicitados.
 *
 * @returns {Array<{eventType: string, payload: Object}>}
 */
function extractWalletConfirmedEffects(row, receipt, contracts = null) {
  if (!row || !String(row.request_key || '').startsWith('wallet:') || !row.user_id) {
    return [];
  }
  const logs = Array.isArray(receipt?.logs) ? receipt.logs : [];
  if (!logs.length || !contracts || typeof contracts !== 'object') return [];

  const account = normalizeAddress(row.payload?.account);
  if (!account) return [];
  const destination = normalizeAddress(row.payload?.destination);

  const usdtAddr = normalizeAddress(contracts.USDT);
  const vaultAddr = normalizeAddress(contracts.CollateralVaultV6 || contracts.CollateralVault);
  const engineAddr = normalizeAddress(contracts.PaymentEngine || contracts.CoreProtocol);

  const requestedAmountStr = typeof row.payload?.amount === 'string' ? row.payload.amount : null;
  const txHash = receipt?.hash || receipt?.transactionHash || row.steps?.at(-1)?.hash || null;
  const shortRef = txHash ? String(txHash).slice(0, 10) : String(row.id || '').slice(0, 8);
  const recordedAt = new Date().toISOString();

  let depositedUnits = 0n;
  let withdrawnUnits = 0n;
  let transferredUnits = 0n;
  let amortizedUnits = 0n;
  let releasedUnits = 0n;
  const releasedOrderIds = new Set();

  for (const log of logs) {
    const emitter = normalizeAddress(log?.address);
    if (!emitter) continue;

    let parsed;
    try {
      parsed = ONCHAIN_EFFECT_IFACE.parseLog({ topics: log.topics, data: log.data });
    } catch {
      continue;
    }
    if (!parsed) continue;
    const name = parsed.name;
    if (name === 'Deposited' && vaultAddr && emitter === vaultAddr && String(parsed.args.user).toLowerCase() === account) {
      depositedUnits += BigInt(parsed.args.amount);
    } else if (name === 'Withdrawn' && vaultAddr && emitter === vaultAddr && String(parsed.args.user).toLowerCase() === account) {
      withdrawnUnits += BigInt(parsed.args.amount);
    } else if (
      name === 'Transfer'
      && usdtAddr
      && emitter === usdtAddr
      && row.kind === 'transfer'
      && String(parsed.args.from).toLowerCase() === account
      && destination
      && String(parsed.args.to).toLowerCase() === destination
    ) {
      transferredUnits += BigInt(parsed.args.value);
    } else if (name === 'DebtAmortized' && engineAddr && emitter === engineAddr && String(parsed.args.user).toLowerCase() === account) {
      amortizedUnits += BigInt(parsed.args.amount);
    } else if (
      (name === 'ExistingOrderCollateralReleased' || name === 'CollateralReturned')
      && vaultAddr
      && emitter === vaultAddr
      && String(parsed.args.user).toLowerCase() === account
    ) {
      releasedUnits += BigInt(parsed.args.amount);
      if (parsed.args.orderId !== undefined) {
        releasedOrderIds.add(String(parsed.args.orderId));
      }
    }
  }

  const effects = [];

  if (row.kind === 'deposit' && depositedUnits > 0n) {
    effects.push({
      eventType: 'wallet_usdt_deposited',
      payload: { amount: formatSixDecimals(depositedUnits), reference: shortRef, recordedAt, action: 'deposit' }
    });
  } else if (row.kind === 'withdraw' && withdrawnUnits > 0n) {
    effects.push({
      eventType: 'wallet_collateral_withdrawn',
      payload: { amount: formatSixDecimals(withdrawnUnits), reference: shortRef, recordedAt, action: 'withdraw' }
    });
  } else if (row.kind === 'transfer' && transferredUnits > 0n) {
    effects.push({
      eventType: 'wallet_usdt_transferred',
      payload: {
        amount: formatSixDecimals(transferredUnits),
        destinationMasked: maskAddress(destination),
        reference: shortRef,
        recordedAt,
        action: 'transfer'
      }
    });
  } else if (row.kind === 'amortize' && amortizedUnits > 0n) {
    let partial = false;
    if (requestedAmountStr && /^\d{1,12}(\.\d{1,6})?$/.test(requestedAmountStr)) {
      const { parseUnits } = require('ethers');
      const requestedUnits = parseUnits(requestedAmountStr, 6);
      if (amortizedUnits < requestedUnits) partial = true;
    }
    effects.push({
      eventType: 'wallet_blue_amortized',
      payload: {
        amount: formatSixDecimals(amortizedUnits),
        partial,
        reference: shortRef,
        recordedAt,
        action: 'amortize'
      }
    });
  }

  // La liberación de garantía puede ocurrir como efecto principal o al cancelar/liberar orden.
  // Si una misma tx libera múltiples órdenes, se omite orderId único para no atribuir el total a una sola orden.
  if (releasedUnits > 0n) {
    const singleOrderId = releasedOrderIds.size === 1
      ? Array.from(releasedOrderIds)[0]
      : (releasedOrderIds.size === 0 ? (row.payload?.orderId || null) : null);
    effects.push({
      eventType: 'wallet_collateral_released',
      payload: {
        amount: formatSixDecimals(releasedUnits),
        orderId: singleOrderId,
        reference: shortRef,
        recordedAt,
        action: row.kind
      }
    });
  }

  return effects;
}

/**
 * Encola de forma atómica dentro de la MISMA transacción SQL que consolida el estado.
 * - `in_app`: se registra deduplicado en el outbox como `sent` y se inserta en `notifications`
 *   únicamente si el registro del outbox fue efectivamente insertado (100% rollback-safe).
 * - `push` y `email`: se insertan como `pending` para ser despachados solo tras COMMIT.
 * - Si el entorno es inválido o contradictorio (fail-closed), no falla la operación financiera
 *   y no inserta filas ambiguas (retorna 0).
 */
async function enqueueAccountOperationNotifications(client, {
  eventType,
  transitionReference,
  recipientUserId,
  channels = ['in_app', 'push', 'email'],
  payload = {},
  category = null
}, env = process.env) {
  if (!ALLOWED_EVENT_TYPES.has(eventType)) return 0;
  if (!transitionReference || !Number.isInteger(Number(recipientUserId)) || Number(recipientUserId) <= 0) return 0;

  let originEnvironment;
  try {
    originEnvironment = resolveReceiptEnvironment(env);
  } catch {
    console.warn('[ACCT-NOTIF-OUTBOX] Entorno inválido o contradictorio: evento omitido (fail-closed):', eventType);
    return 0;
  }

  const resolvedCategory = category || (SECURITY_EVENT_TYPES.has(eventType) ? 'SECURITY' : 'TRANSACTIONAL');
  const priority = resolvedCategory === 'SECURITY' ? 1 : 10;
  const userId = Number(recipientUserId);
  const safePayload = { ...sanitizePayload(payload), environment: originEnvironment };
  const pushPayload = { reference: safePayload.reference || null, environment: originEnvironment };
  const uniqueChannels = Array.from(new Set(channels)).filter(c => ['in_app', 'push', 'email'].includes(c));
  if (!uniqueChannels.length) return 0;

  // 0. Validar existencia real del destinatario antes de cualquier INSERT (preserva FK users(id)
  //    y separa usuario inexistente [retorna 0 sin fila huérfana ni error 23503] de usuario inactivo [skipped]).
  const userLookup = await client.query(
    'SELECT username, account_status FROM users WHERE id = $1',
    [userId]
  );
  if (!userLookup.rows || userLookup.rows.length === 0) {
    return 0;
  }
  const recipientRow = userLookup.rows[0];
  const isActiveUser = recipientRow.account_status === 'active';
  const activeUsername = isActiveUser && recipientRow.username ? recipientRow.username : null;

  let insertedCount = 0;

  // 1. Bandeja interna persistente (in_app):
  //    - Usuario activo: registra `sent` e inserta en `notifications` (100% rollback-safe).
  //    - Usuario existente pero inactivo: registra `skipped` (sin `sent_at` ni inserción en `notifications`).
  if (uniqueChannels.includes('in_app')) {
    const inAppStatus = activeUsername ? 'sent' : 'skipped';

    const inAppOutbox = await client.query(`
      INSERT INTO account_operation_notification_outbox
        (environment, event_type, category, priority, transition_reference, recipient_user_id, channel, device_id, payload, status, sent_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'in_app', 0, $7::jsonb, $8, CASE WHEN $8 = 'sent' THEN NOW() ELSE NULL END)
      ON CONFLICT (environment, event_type, transition_reference, recipient_user_id, channel, device_id) DO NOTHING
      RETURNING id
    `, [originEnvironment, eventType, resolvedCategory, priority, String(transitionReference), userId, JSON.stringify(safePayload), inAppStatus]);

    if (inAppOutbox.rowCount === 1) {
      insertedCount += 1;
      if (activeUsername) {
        const message = buildInAppMessage(eventType, safePayload);
        await client.query(
          'INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)',
          [activeUsername, message]
        );
      }
    }
  }

  // 2. Canales externos (push por dispositivo + email): quedan `pending` para despacho post-COMMIT.
  const externalRows = [];
  if (uniqueChannels.includes('push')) {
    externalRows.push({ channel: 'push', payload: pushPayload });
  }
  if (uniqueChannels.includes('email')) {
    externalRows.push({ channel: 'email', payload: safePayload });
  }

  if (externalRows.length > 0) {
    const res = await client.query(`
      INSERT INTO account_operation_notification_outbox
        (environment, event_type, category, priority, transition_reference, recipient_user_id, channel, device_id, payload)
      SELECT $1, $2, $3, $4, $5, $6, v.channel, COALESCE(ps.id, 0), v.payload
      FROM jsonb_to_recordset($7::jsonb) AS v(channel text, payload jsonb)
      LEFT JOIN push_subscriptions ps ON v.channel = 'push' AND ps.user_id = $6
      ON CONFLICT (environment, event_type, transition_reference, recipient_user_id, channel, device_id) DO NOTHING
    `, [
      originEnvironment,
      eventType,
      resolvedCategory,
      priority,
      String(transitionReference),
      userId,
      JSON.stringify(externalRows)
    ]);
    insertedCount += Number(res.rowCount || 0);
  }

  return insertedCount;
}

/**
 * Entrega un registro individual por push o email validando fail-closed el entorno.
 * Separa fallos del proveedor (retornando estado o lanzando error de transporte) de la persistencia.
 */
async function deliver(pool, row, options = {}) {
  const env = options.env || process.env;
  let serverMode;
  try {
    serverMode = resolveReceiptEnvironment(env);
  } catch {
    return 'failed';
  }
  const rowEnv = typeof row.environment === 'string' ? row.environment.trim().toLowerCase() : null;
  const payloadEnv = typeof row.payload?.environment === 'string' ? row.payload.environment.trim().toLowerCase() : null;
  if (!rowEnv || !payloadEnv || rowEnv !== serverMode || payloadEnv !== serverMode) {
    return 'failed';
  }

  if (row.channel === 'push') {
    if (!Number(row.device_id)) return 'skipped';
    const sendPush = options.sendPush || require('./notificationService').sendNotificationToUser;
    const category = row.category === 'SECURITY' ? 'SECURITY' : 'TRANSACTIONAL';
    const result = await sendPush(row.recipient_user_id, buildDiscreetPush(row.event_type, serverMode), category, row.device_id);
    return outcome(result, 'push');
  }

  if (row.channel === 'email') {
    const user = await pool.query(
      "SELECT email FROM users WHERE id = $1 AND account_status = 'active'",
      [row.recipient_user_id]
    );
    const email = user.rows[0]?.email;
    if (!email) return 'skipped';
    const sendEmail = options.sendEmail || require('./emailService').sendTransactionEmail;
    const message = buildOperationEmail(email, row.event_type, row.payload, env);
    return outcome(await sendEmail({ ...message, paymentReceipt: true }), 'email');
  }

  return 'skipped';
}

/**
 * Despacha un lote de notificaciones pendientes priorizando `SECURITY` (priority = 1)
 * sobre `TRANSACTIONAL` (priority = 10).
 * - Recupera reservas vencidas en `sending` marcándolas como `uncertain` (nunca reenvía ciegamente).
 * - Usa `FOR UPDATE SKIP LOCKED` y validación de propiedad `(id, attempts)` para tolerancia a reinicios.
 */
async function dispatchBatch(pool, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 50) : 10;
  const recovered = await pool.query(`
    UPDATE account_operation_notification_outbox
    SET status = 'uncertain', locked_at = NULL, last_error = 'delivery_unknown'
    WHERE status = 'sending' AND locked_at < NOW() - INTERVAL '5 minutes'
  `);

  const { rows } = await pool.query(`
    WITH candidates AS (
      SELECT id FROM account_operation_notification_outbox
      WHERE channel IN ('push', 'email')
        AND (
          (status = 'pending' AND next_attempt_at <= NOW())
          OR (status = 'processing' AND locked_at < NOW() - INTERVAL '5 minutes')
        )
      ORDER BY priority ASC, next_attempt_at ASC, id ASC
      LIMIT $1 FOR UPDATE SKIP LOCKED
    )
    UPDATE account_operation_notification_outbox o
    SET status = 'processing', locked_at = NOW(), attempts = attempts + 1
    FROM candidates
    WHERE o.id = candidates.id
    RETURNING o.*
  `, [limit]);

  const stats = {
    claimed: rows.length,
    sent: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
    simulated: 0,
    uncertain: recovered.rowCount || 0,
    stale: 0
  };

  // Preservar orden de prioridad SECURITY -> TRANSACTIONAL
  const queue = [...rows].sort((a, b) => (Number(a.priority) - Number(b.priority)) || (Number(a.id) - Number(b.id)));

  async function processOne(row) {
    const key = [row.id, row.attempts];
    const owner = await pool.query(`
      UPDATE account_operation_notification_outbox
      SET status = 'sending', locked_at = NOW()
      WHERE id = $1 AND attempts = $2 AND status = 'processing'
      RETURNING id
    `, key);
    if (!owner.rowCount) {
      stats.stale++;
      return;
    }

    let status;
    let errorCode = null;
    try {
      status = await deliver(pool, row, options);
    } catch (err) {
      const httpCode = err?.$metadata?.httpStatusCode || err?.statusCode;
      status = httpCode === 429 ? 'pending' : 'uncertain';
      errorCode = httpCode === 429 ? 'provider_rate_limited' : 'provider_delivery_error';
    }

    if (status === 'pending' && row.attempts >= MAX_ATTEMPTS) {
      status = 'failed';
      errorCode = errorCode || 'max_attempts_reached';
    }

    const delay = Math.min(3600, 30 * 2 ** Math.min(row.attempts, 7)) + Math.floor(Math.random() * 10);
    const saved = await pool.query(`
      UPDATE account_operation_notification_outbox
      SET status = $3,
          sent_at = CASE WHEN $3 = 'sent' THEN NOW() ELSE sent_at END,
          locked_at = NULL,
          last_error = $4,
          next_attempt_at = NOW() + $5::integer * INTERVAL '1 second'
      WHERE id = $1 AND attempts = $2 AND status = 'sending'
    `, [
      ...key,
      status,
      ['pending', 'failed', 'uncertain'].includes(status) ? (errorCode || status) : null,
      delay
    ]);

    if (saved.rowCount) stats[status]++;
    else stats.stale++;
  }

  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const row = queue.shift();
      try {
        await processOne(row);
      } catch {
        // Error de persistencia separado del fallo de proveedor: la reserva vencida se concilia sin repetir.
        stats.uncertain++;
      }
    }
  }));

  return stats;
}

module.exports = {
  ALLOWED_EVENT_TYPES,
  SECURITY_EVENT_TYPES,
  enqueueAccountOperationNotifications,
  extractWalletConfirmedEffects,
  buildInAppMessage,
  buildDiscreetPush,
  buildOperationEmail,
  sanitizePayload,
  deliver,
  dispatchBatch
};
