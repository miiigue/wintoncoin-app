'use strict';

// The oldest payable lot comes from the safe-block maintenance projection.
// A changed due date invalidates the outstanding reminder lease.
exports.up = async client => {
    await client.query(`
        ALTER TABLE web3_maintenance_queue
            ADD COLUMN IF NOT EXISTS reminder_at timestamptz,
            ADD COLUMN IF NOT EXISTS reminder_lease uuid;
        CREATE INDEX IF NOT EXISTS web3_red_reminder_ready ON web3_maintenance_queue
            (chain_id,core_address,reminder_at,wallet_address) WHERE reminder_at IS NOT NULL;
        CREATE OR REPLACE FUNCTION plan_red_due_reminder() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP='INSERT' OR NEW.due_at IS DISTINCT FROM OLD.due_at THEN
                NEW.reminder_at = CASE WHEN NEW.due_at > NOW() THEN NEW.due_at - interval '168 hours' END;
                NEW.reminder_lease = NULL;
            END IF;
            RETURN NEW;
        END $$;
        DROP TRIGGER IF EXISTS plan_red_due_reminder ON web3_maintenance_queue;
        CREATE TRIGGER plan_red_due_reminder BEFORE INSERT OR UPDATE OF due_at ON web3_maintenance_queue
            FOR EACH ROW EXECUTE FUNCTION plan_red_due_reminder();
        CREATE TABLE IF NOT EXISTS red_due_preferences (
            user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            push boolean NOT NULL, email boolean NOT NULL,
            version integer NOT NULL, updated_at timestamptz NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS red_due_reminders (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            chain_id numeric NOT NULL, core_address text NOT NULL,
            wallet_address text NOT NULL, user_id integer NOT NULL REFERENCES users(id),
            lot_id numeric(78,0) NOT NULL, due_at timestamptz NOT NULL,
            window_days smallint NOT NULL CHECK (window_days IN (7,3,1)),
            block_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(),
            push_status text NOT NULL DEFAULT 'disabled',
            email_status text NOT NULL DEFAULT 'disabled',
            UNIQUE(chain_id,core_address,wallet_address,due_at,window_days)
        );
        CREATE INDEX IF NOT EXISTS red_due_reminders_recent ON red_due_reminders
            (chain_id,core_address,wallet_address,created_at DESC);
        UPDATE web3_maintenance_queue q SET reminder_at=due_at - interval '168 hours'
            WHERE due_at>NOW() AND reminder_at IS NULL AND NOT EXISTS (
                SELECT 1 FROM red_due_reminders r WHERE (r.chain_id,r.core_address,r.wallet_address,r.due_at)
                =(q.chain_id,q.core_address,q.wallet_address,q.due_at));
    `);
};
