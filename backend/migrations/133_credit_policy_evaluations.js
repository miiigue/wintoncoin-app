'use strict';

/**
 * Migración 133 — Registro Durable de Evaluaciones de Política de Compromiso RED (CODEX-249)
 *
 * Modela explícitamente por `(version_id, user_id)` la evaluación completada de cada cuenta
 * junto con la billetera y el `smart_account_state` observado en ese instante.
 *
 * Propósito FinTech / SOC 2:
 * - Elimina heurísticas basadas en marcas de tiempo mutables (`credit_policy_jobs.updated_at`
 *   o `smart_accounts.backup_confirmed_at`) en la recuperación `ACTIVE_WALLET_POLICY_RECOVERY`.
 * - Permite que cuentas ya evaluadas y omitidas (`already_current` / `individual_exception`)
 *   con billetera activa NO sean re-encoladas en bucle ni desplacen reintentos manuales (`retryIssue`).
 * - Garantiza que cuentas nuevas o cuentas previamente inactivas (`none`/`prepared`/`deployed`)
 *   que pasen a `state = 'active'` después del recorrido del cursor sean recuperadas en múltiples
 *   lotes (`LIMIT 5`) sin pérdida de cobertura.
 */
async function up(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS credit_policy_evaluations (
            version_id BIGINT NOT NULL REFERENCES credit_policy_versions(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            wallet_address TEXT NOT NULL CHECK (wallet_address = LOWER(wallet_address)),
            smart_account_state TEXT NOT NULL CHECK (smart_account_state IN ('none', 'prepared', 'deployed', 'active', 'review_required')),
            outcome TEXT NOT NULL,
            evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (version_id, user_id)
        );
    `);

    await client.query(`
        CREATE INDEX IF NOT EXISTS idx_credit_policy_evaluations_active_lookup
            ON credit_policy_evaluations (version_id, user_id, wallet_address)
            WHERE smart_account_state = 'active';
    `);
}

async function down() {
    throw new Error('No se permite eliminar la tabla de auditoría credit_policy_evaluations.');
}

module.exports = { up, down };
