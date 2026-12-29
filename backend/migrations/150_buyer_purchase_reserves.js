'use strict';

/**
 * Migración 150: Reservas de capacidad/cobertura del comprador al aceptar compras (Opción 2).
 * - Vinculada 1:1 a `publication_acceptances(id)` para impedir que un comprador acepte múltiples
 *   compras simultáneas reutilizando la misma capacidad RED o saldo BLUE libre/en parking.
 * - Se libera automáticamente al confirmarse el pago (`settled`), cancelarse/rechazarse (`released`)
 *   o expirar la publicación.
 * - Se excluye automáticamente cualquier `acceptance_id` que ya esté reservado en
 *   `term_sale_acceptances` para evitar doble conteo.
 */
exports.up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS buyer_purchase_reserves (
      id BIGSERIAL PRIMARY KEY,
      acceptance_id INTEGER NOT NULL UNIQUE REFERENCES publication_acceptances(id) ON DELETE CASCADE,
      publication_id INTEGER NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
      buyer_user_id INTEGER NOT NULL REFERENCES users(id),
      responsible_user_id INTEGER NOT NULL REFERENCES users(id),
      wallet_address TEXT NOT NULL,
      amount_units BIGINT NOT NULL CHECK (amount_units > 0),
      status TEXT NOT NULL DEFAULT 'locked' CHECK (status IN ('locked', 'released', 'settled')),
      release_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      released_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_buyer_purchase_reserves_wallet_locked
      ON buyer_purchase_reserves (LOWER(wallet_address), status)
      WHERE status = 'locked';

    CREATE INDEX IF NOT EXISTS idx_buyer_purchase_reserves_responsible_locked
      ON buyer_purchase_reserves (responsible_user_id, status)
      WHERE status = 'locked';
  `);
};
