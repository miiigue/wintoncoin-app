'use strict';

exports.up=async client=>client.query(`
    CREATE TABLE IF NOT EXISTS red_coverage_notices (
        chain_id bigint NOT NULL, ledger text NOT NULL, wallet text NOT NULL,
        user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        due_at timestamptz NOT NULL, block_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(chain_id, ledger, wallet, due_at)
    )`);
