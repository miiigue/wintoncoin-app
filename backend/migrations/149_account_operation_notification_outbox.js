'use strict';

/**
 * Migración 149: Outbox aditivo de notificaciones de cuenta y operaciones (in_app + push + email).
 * - Preserva intacta la tabla payment_notification_outbox (migración 148) para pagos de marketplace.
 * - Identidad única de deduplicación estricta:
 *   (environment, event_type, transition_reference, recipient_user_id, channel, device_id).
 * - Prioridad explícita para eventos SECURITY (priority = 1) sobre TRANSACTIONAL (priority = 10).
 * - Encolado atómico en la misma transacción SQL que consolida el estado; despacho externo tras COMMIT.
 */
exports.up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS account_operation_notification_outbox (
      id BIGSERIAL PRIMARY KEY,
      environment TEXT NOT NULL CHECK (environment IN ('demo', 'production')),
      event_type TEXT NOT NULL CHECK (event_type IN (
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
        'wallet_operation_failed'
      )),
      category TEXT NOT NULL DEFAULT 'TRANSACTIONAL' CHECK (category IN ('SECURITY', 'TRANSACTIONAL')),
      priority SMALLINT NOT NULL DEFAULT 10 CHECK (priority >= 1 AND priority <= 100),
      transition_reference TEXT NOT NULL,
      recipient_user_id INTEGER NOT NULL REFERENCES users(id),
      channel TEXT NOT NULL CHECK (channel IN ('in_app', 'push', 'email')),
      device_id BIGINT NOT NULL DEFAULT 0,
      payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'processing', 'sending', 'sent', 'failed', 'skipped', 'simulated', 'uncertain'
      )),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT,
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (environment, event_type, transition_reference, recipient_user_id, channel, device_id)
    );

    CREATE INDEX IF NOT EXISTS idx_acct_op_notif_outbox_dispatch
      ON account_operation_notification_outbox (status, priority, next_attempt_at, id)
      WHERE status IN ('pending', 'processing', 'sending');
  `);
};
