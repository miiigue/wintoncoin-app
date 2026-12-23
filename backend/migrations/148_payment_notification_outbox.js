'use strict';

/**
 * Migración 148: Outbox transaccional de notificaciones de pagos confirmados (push + correo).
 * - Se inserta en la misma transacción SQL que liquida el pago (marketplacePayments y termSaleAcceptance).
 * - Clave única por (operation_key, event_type, recipient_user_id, channel, device_id) para idempotencia estricta.
 * - Los envíos ocurren desde un worker separado solo después del COMMIT.
 */
exports.up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS payment_notification_outbox (
      id BIGSERIAL PRIMARY KEY,
      operation_key TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('payment_sent', 'payment_received')),
      recipient_user_id INTEGER NOT NULL REFERENCES users(id),
      channel TEXT NOT NULL CHECK (channel IN ('push', 'email')),
      payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sending', 'sent', 'failed', 'skipped', 'simulated', 'uncertain')),
      device_id BIGINT NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT,
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (operation_key, event_type, recipient_user_id, channel, device_id)
    );

    CREATE INDEX IF NOT EXISTS idx_payment_notif_outbox_pending
      ON payment_notification_outbox (status, next_attempt_at, id)
      WHERE status IN ('pending', 'processing','sending');
  `);
};
