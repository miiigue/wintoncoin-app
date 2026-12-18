'use strict';

async function up(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS web3_maintenance_heads (
            chain_id NUMERIC NOT NULL, core_address TEXT NOT NULL,
            cursor_number BIGINT NOT NULL, cursor_hash TEXT NOT NULL,
            after_user_id BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (chain_id,core_address)
        );
        CREATE TABLE IF NOT EXISTS web3_maintenance_queue (
            chain_id NUMERIC NOT NULL, core_address TEXT NOT NULL,
            wallet_address TEXT NOT NULL CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
            due_at TIMESTAMPTZ, next_check_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            priority SMALLINT NOT NULL DEFAULT 1,
            failures INTEGER NOT NULL DEFAULT 0,
            revision BIGINT NOT NULL DEFAULT 0,
            lease_id UUID, lease_until TIMESTAMPTZ,
            PRIMARY KEY(chain_id,core_address,wallet_address)
        );
        CREATE INDEX IF NOT EXISTS web3_maintenance_ready
            ON web3_maintenance_queue(chain_id,core_address,priority,next_check_at,wallet_address);
        CREATE INDEX IF NOT EXISTS web3_maintenance_due
            ON web3_maintenance_queue(chain_id,core_address,due_at)
            WHERE due_at IS NOT NULL;
        CREATE OR REPLACE FUNCTION web3_maintenance_wallet_changed() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP='UPDATE' AND NEW.web3_wallet_address IS NOT DISTINCT FROM OLD.web3_wallet_address THEN
                RETURN NEW;
            END IF;
            IF NEW.web3_wallet_address ~ '^0x[0-9A-Fa-f]{40}$' THEN
                INSERT INTO web3_maintenance_queue AS q(chain_id,core_address,wallet_address)
                    SELECT chain_id,core_address,lower(NEW.web3_wallet_address) FROM web3_maintenance_heads
                    ON CONFLICT (chain_id,core_address,wallet_address) DO UPDATE
                    SET next_check_at=NOW(),priority=1,revision=q.revision+1;
            END IF;
            RETURN NEW;
        END $$;
        DROP TRIGGER IF EXISTS web3_maintenance_wallet_changed ON users;
        CREATE TRIGGER web3_maintenance_wallet_changed AFTER INSERT OR UPDATE OF web3_wallet_address
          ON users FOR EACH ROW EXECUTE FUNCTION web3_maintenance_wallet_changed();
    `);
}
async function down(client) {
    await client.query(`
        DROP TRIGGER IF EXISTS web3_maintenance_wallet_changed ON users;
        DROP FUNCTION IF EXISTS web3_maintenance_wallet_changed();
        DROP TABLE IF EXISTS web3_maintenance_queue,web3_maintenance_heads;
    `);
}
module.exports={up,down};
