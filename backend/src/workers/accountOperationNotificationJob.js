'use strict';

const { dispatchBatch } = require('../services/accountOperationNotificationOutbox');

/**
 * Worker periódico de despacho del outbox de notificaciones de cuenta y operaciones.
 * Solo despacha registros confirmados previamente mediante COMMIT en BD,
 * priorizando alertas SECURITY sobre TRANSACTIONAL.
 */
async function accountOperationNotificationJob(pool) {
  try {
    const result = await dispatchBatch(pool, { limit: 10 });
    if (result.claimed > 0 || result.uncertain > 0) {
      console.info('[ACCT-NOTIF-OUTBOX]', result);
    }
    return result;
  } catch {
    console.warn('[ACCT-NOTIF-OUTBOX] Reintento pendiente en próximo ciclo');
    return { claimed: 0, sent: 0, failed: 0 };
  }
}

module.exports = accountOperationNotificationJob;
