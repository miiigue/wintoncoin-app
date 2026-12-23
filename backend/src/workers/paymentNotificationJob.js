'use strict';

const { dispatchBatch } = require('../services/paymentNotificationOutbox');

/**
 * Worker periódico de despacho del outbox de notificaciones de pagos confirmados.
 * Solo despacha registros confirmados previamente mediante COMMIT en BD.
 */
async function paymentNotificationJob(pool) {
  try {
    const result = await dispatchBatch(pool, { limit: 10 });
    if (result.claimed > 0 || result.uncertain > 0) {
      console.info('[PAYMENT-NOTIF-OUTBOX]', result);
    }
    return result;
  } catch {
    console.warn('[PAYMENT-NOTIF-OUTBOX] Reintento pendiente en próximo ciclo');
    return { claimed: 0, sent: 0, failed: 0 };
  }
}

module.exports = paymentNotificationJob;
