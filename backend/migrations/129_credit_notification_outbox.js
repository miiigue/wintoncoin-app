'use strict';

exports.up = async client => {
    await client.query(`CREATE TABLE IF NOT EXISTS credit_notification_outbox (
        operation_id uuid PRIMARY KEY REFERENCES chain_operations(id),
        user_id integer NOT NULL REFERENCES users(id),
        confirmed_limit numeric(24,6) NOT NULL CHECK (confirmed_limit >= 0),
        tx_hash text NOT NULL,
        block_hash text NOT NULL,
        payload jsonb NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','unsubscribed')),
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS credit_notification_outbox_pending
        ON credit_notification_outbox(next_attempt_at) WHERE status='pending';`);
};
