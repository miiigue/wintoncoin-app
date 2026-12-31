'use strict';
// Preserve the existing event allowlist. Only the Demo environment accepts these events.
exports.up=client=>client.query(`
    ALTER TABLE account_operation_notification_outbox
      DROP CONSTRAINT IF EXISTS account_operation_notification_outbox_event_type_check,
      ADD CONSTRAINT account_operation_notification_outbox_event_type_check CHECK (
        event_type IN ('wallet_backup_confirmed','wallet_activated','kyc_approved','kyc_revoked','kyc_rejected',
          'wallet_usdt_deposited','wallet_collateral_withdrawn','wallet_usdt_transferred','wallet_blue_amortized',
          'wallet_collateral_released','wallet_operation_failed')
        OR (environment='demo' AND event_type IN ('delivery_buyer_review','delivery_seller_review'))
      )`);
