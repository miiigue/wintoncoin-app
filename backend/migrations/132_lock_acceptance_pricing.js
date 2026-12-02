'use strict';

/**
 * Migración 132 — Lock-on-Acceptance (Precio Congelado al Aceptar — Estándar Legal Offer & Acceptance / SOC 2)
 *
 * Agrega columnas inmutables de snapshot económico en `publication_acceptances` para congelar
 * el precio base, el multiplicador vigente, el importe final comprometido y la unidad histórica
 * en el instante exacto de la aceptación de una tarea.
 *
 * Garantías contables (CODEX-231):
 * - No modifica ni borra registros históricos previos (quedan en NULL para evitar inventar datos).
 * - No altera `booster_blue_ledger` ni `booster_transactions` ya liquidados (append-only).
 * - Precisión exacta NUMERIC(30,6) alineada con BlueToken.sol / RedToken.sol (6 decimales).
 */
async function up(client) {
    await client.query(`
        ALTER TABLE publication_acceptances
            ADD COLUMN IF NOT EXISTS locked_base_cost NUMERIC(30,6),
            ADD COLUMN IF NOT EXISTS locked_multiplier NUMERIC(10,4),
            ADD COLUMN IF NOT EXISTS locked_reward_amount NUMERIC(30,6),
            ADD COLUMN IF NOT EXISTS locked_unit VARCHAR(24),
            ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ
    `);

    // Integridad atómica a nivel PostgreSQL (CODEX-238 #2):
    // O los 5 campos son NULL (registro histórico pre-132) O los 5 están completos y son válidos.
    // Impide crear snapshots parciales/corruptos sin inventar ni rellenar datos históricos.
    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname = 'chk_publication_acceptances_locked_snapshot_atomic'
            ) THEN
                ALTER TABLE publication_acceptances
                    ADD CONSTRAINT chk_publication_acceptances_locked_snapshot_atomic
                    CHECK (
                        (
                            locked_base_cost IS NULL
                            AND locked_multiplier IS NULL
                            AND locked_reward_amount IS NULL
                            AND locked_unit IS NULL
                            AND locked_at IS NULL
                        )
                        OR (
                            locked_base_cost IS NOT NULL AND locked_base_cost >= 0
                            AND locked_multiplier IS NOT NULL AND locked_multiplier > 0
                            AND locked_reward_amount IS NOT NULL AND locked_reward_amount >= 0
                            AND locked_unit IS NOT NULL AND locked_unit IN ('BLUE', 'BLUE IOU')
                            AND locked_at IS NOT NULL
                        )
                    );
            END IF;
        END $$;
    `);
}

async function down() {
    throw new Error('No se permite eliminar columnas financieras históricas de auditoría Lock-on-Acceptance.');
}

module.exports = { up, down };
