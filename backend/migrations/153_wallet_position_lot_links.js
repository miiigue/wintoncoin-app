'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - MIGRACIÓN 153: PROYECCIÓN RECONSTRUIBLE DE LOTES BLUE Y RED
 * ============================================================================
 * Índice SQL reconstruible para enlazar eventos canónicos on-chain
 * (CommitmentCreated, CommitmentExtended, ParkingCreated, TermCredited) con
 * operaciones confirmadas, soportando:
 *  - Múltiples eventos por transacción (tx_hash, log_index, block_hash).
 *  - Conservación auditable de filas huérfanas (`orphaned = TRUE`) ante reorgs.
 *  - Cursor persistente de cobertura y reanudación de backfill por
 *    (chain_id, fingerprint, wallet_address, asset_type, event_name) sin marcar
 *    tramos parciales como completos, más `projection_version` multi-instancia
 *    (CODEX-389 / CODEX-390).
 * ============================================================================
 */

exports.up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS wallet_position_lot_links (
      id BIGSERIAL PRIMARY KEY,
      chain_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      contract_address TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      asset_type TEXT NOT NULL CHECK (asset_type IN ('RED_LOT', 'BLUE_PARKING', 'BLUE_TERM')),
      lot_id TEXT,
      operation_id TEXT,
      tx_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL CHECK (log_index >= 0),
      block_number BIGINT NOT NULL CHECK (block_number >= 0),
      block_hash TEXT NOT NULL,
      original_units TEXT NOT NULL,
      added_fee_units TEXT NOT NULL DEFAULT '0',
      added_margin_units TEXT NOT NULL DEFAULT '0',
      due_or_release_at BIGINT,
      parking_at BIGINT,
      fee_units TEXT NOT NULL DEFAULT '0',
      margin_units TEXT NOT NULL DEFAULT '0',
      orphaned BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_wpll_canonical_event
        UNIQUE (chain_id, fingerprint, contract_address, tx_hash, log_index, block_hash)
    );

    CREATE INDEX IF NOT EXISTS idx_wpll_wallet_active
      ON wallet_position_lot_links (chain_id, fingerprint, wallet_address, asset_type, orphaned, block_number DESC);

    CREATE INDEX IF NOT EXISTS idx_wpll_operation
      ON wallet_position_lot_links (chain_id, fingerprint, operation_id)
      WHERE operation_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_wpll_lot_lookup
      ON wallet_position_lot_links (chain_id, fingerprint, wallet_address, asset_type, lot_id)
      WHERE lot_id IS NOT NULL AND orphaned = FALSE;

    CREATE TABLE IF NOT EXISTS wallet_position_sync_cursors (
      chain_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      asset_type TEXT NOT NULL CHECK (asset_type IN ('RED', 'BLUE')),
      event_name TEXT NOT NULL DEFAULT 'ALL',
      forward_cursor_block BIGINT NOT NULL DEFAULT 0 CHECK (forward_cursor_block >= 0),
      forward_cursor_hash TEXT,
      backfill_cursor_to_block BIGINT CHECK (backfill_cursor_to_block IS NULL OR backfill_cursor_to_block >= 0),
      backfill_complete BOOLEAN NOT NULL DEFAULT FALSE,
      projection_version BIGINT NOT NULL DEFAULT 1 CHECK (projection_version >= 1),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chain_id, fingerprint, wallet_address, asset_type, event_name)
    );
  `);
};
