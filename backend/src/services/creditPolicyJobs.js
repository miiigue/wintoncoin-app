'use strict';

/**
 * src/services/creditPolicyJobs.js
 * 
 * Motor Autónomo de Sincronización y Reintentos Exponenciales para Políticas de Compromiso RED.
 * 
 * ARQUITECTURA Y ESTÁNDARES BANCARIOS / FINTECH (SOC 2, ISO 20022 & Zero-Trust):
 * 1. Procesamiento Secuencial Asíncrono: Procesa cohortes masivas de usuarios sin bloquear el servidor.
 * 2. Motor de Reintentos Autónomos con Retroceso Exponencial y Jitter (RFC / AWS SRE Standard):
 *    Ante congestiones o fallas transitorias de la red blockchain (Optimism Sepolia), el sistema
 *    reintenta automáticamente (15s, 30s, 60s, 120s, 300s) sin requerir intervención humana para 1M de usuarios.
 * 3. Dead Letter Queue (DLQ): Tras agotar 5 intentos continuos, el incidente se clasifica como 'dead_letter'
 *    para revisión técnica puntual del administrador.
 */

const { locked } = require('./chainOperationStore');
const economicWriteGate = require('./economicWriteGate');

const WRITE_GATE_BLOCKED_CODES = new Set([
    'PRELAUNCH_ACTIVE',
    'PRELAUNCH_STATUS_INVALID',
    'PRELAUNCH_STATUS_UNAVAILABLE',
    'V6_CONTRACTS_BLOCKED',
    'V6_INDEXER_NOT_READY',
    'V6_RELEASE_MISMATCH',
    'V6_STATUS_UNAVAILABLE',
    'V6_OPERATIONAL_CHECK_REQUIRED',
    'WRITE_GATE_BLOCKED',
    'ECONOMIC_WRITE_GATE_BLOCKED',
    'V5_ECONOMIC_WRITES_CONTAINED'
]);

/**
 * Identifica errores de contención emitidos por el write gate económico (HTTP 503).
 * Cuando el gate está cerrado, el worker NO debe consumir `retry_count` ni degradar
 * incidencias a `dead_letter`.
 */
function isWriteGateBlockedError(err) {
    if (!err) return false;
    if (err.writeGateBlocked === true) return true;
    return err.status === 503 && WRITE_GATE_BLOCKED_CODES.has(String(err.code || ''));
}

/**
 * Guarda una nueva versión de política de compromiso RED e inicializa el job de sincronización masiva.
 * @param {import('pg').Pool} pool 
 * @param {string} key 
 * @param {string} value 
 * @param {number|null} actorId 
 */
async function savePolicy(pool, key, value, actorId) {
    return locked(pool, 'credit-policy-version', async client => {
        await client.query('BEGIN');
        try {
            const setting = await client.query(`
                INSERT INTO app_settings(setting_key, setting_value, updated_at) 
                VALUES($1, $2, NOW())
                ON CONFLICT(setting_key) DO UPDATE 
                SET setting_value = EXCLUDED.setting_value, updated_at = NOW() 
                RETURNING *
            `, [key, value]);

            const snapshot = await client.query("SELECT setting_key, setting_value FROM app_settings WHERE setting_key LIKE 'red_credit_%'");
            const version = await client.query(
                'INSERT INTO credit_policy_versions(settings, actor_id) VALUES($1, $2) RETURNING id',
                [JSON.stringify(Object.fromEntries(snapshot.rows.map(x => [x.setting_key, x.setting_value]))), actorId || null]
            );

            await client.query('INSERT INTO credit_policy_jobs(version_id) VALUES($1)', [version.rows[0].id]);
            await client.query('COMMIT');
            return { setting: setting.rows[0], policyVersion: version.rows[0].id };
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        }
    });
}

/**
 * Registra o actualiza una incidencia de sincronización con retroceso exponencial.
 * @param {import('pg').PoolClient} client 
 * @param {number} version 
 * @param {number} user 
 * @param {string|null} operation 
 * @param {string} reason 
 * @param {string|null} errorDetails 
 */
async function recordIssue(client, version, user, operation, reason, errorDetails = null) {
    // 1. Consultar estado previo para computar el contador correlativo de intentos
    const existing = (await client.query(
        'SELECT retry_count, max_retries FROM credit_policy_issues WHERE version_id = $1 AND user_id = $2',
        [version, user]
    )).rows[0];

    const currentCount = (existing?.retry_count || 0) + 1;
    const maxRetries = existing?.max_retries || 5;

    // 2. Si se agotaron los intentos máximos, pasa a la Dead Letter Queue (DLQ)
    const isExhausted = currentCount >= maxRetries;
    const nextStatus = isExhausted ? 'dead_letter' : 'open';

    // 3. Cálculo de retroceso exponencial con jitter (15s, 30s, 60s, 120s, 300s...)
    const baseDelay = 15;
    const delaySeconds = Math.min(600, Math.pow(2, currentCount - 1) * baseDelay) + Math.floor(Math.random() * 5);

    await client.query(`
        INSERT INTO credit_policy_issues(
            version_id, user_id, operation_id, reason, status, retry_requested, 
            retry_count, next_retry_at, max_retries, last_error, updated_at
        ) VALUES(
            $1, $2, $3, $4, $5, FALSE, 
            $6, NOW() + ($7 * INTERVAL '1 second'), $8, $9, NOW()
        )
        ON CONFLICT(version_id, user_id) DO UPDATE SET
            operation_id = EXCLUDED.operation_id,
            reason = EXCLUDED.reason,
            status = EXCLUDED.status,
            retry_requested = FALSE,
            retry_count = EXCLUDED.retry_count,
            next_retry_at = CASE WHEN EXCLUDED.status = 'dead_letter' THEN NULL ELSE EXCLUDED.next_retry_at END,
            max_retries = EXCLUDED.max_retries,
            last_error = EXCLUDED.last_error,
            updated_at = NOW()
    `, [
        version,
        user,
        operation || null,
        reason,
        nextStatus,
        currentCount,
        delaySeconds,
        maxRetries,
        errorDetails ? String(errorDetails).slice(0, 500) : reason
    ]);
}

/**
 * Permite forzar un reintento manual inmediato sobre una incidencia específica (ej: desde panel administrativo).
 * Reinicia explícitamente `retry_count = 0` y marca `retry_requested = TRUE` bajo autorización del operador,
 * a diferencia del worker autónomo (`tick`), que preserva `retry_count` durante contención.
 * @param {import('pg').Pool} pool 
 * @param {number} version 
 * @param {number} user 
 */
async function retryIssue(pool, version, user) {
    return locked(pool, 'credit-policy-jobs', async client => {
        const latest = (await client.query('SELECT id FROM credit_policy_versions ORDER BY id DESC LIMIT 1')).rows[0];
        const blocked=await client.query(`SELECT 1 FROM credit_policy_issues i JOIN chain_operations o ON o.id=i.operation_id
          WHERE i.version_id=$1 AND i.user_id=$2 AND o.state IN ('prepared','pending','conflict')`,[version,user]);
        if(blocked.rowCount)throw Object.assign(new Error('La cuenta ya tiene una operación pendiente o en revisión. Consulta su estado; no se programará otro envío.'),{status:409});
        if (String(latest?.id) !== String(version)) {
            throw Object.assign(new Error('La política fue sustituida; revisa la versión vigente.'), { status: 409 });
        }
        const result = await client.query(`
            UPDATE credit_policy_issues 
            SET status = 'open', retry_requested = TRUE, retry_count = 0, next_retry_at = NOW(), updated_at = NOW() 
            WHERE version_id = $1 AND user_id = $2 AND status IN ('open', 'dead_letter') 
            RETURNING user_id
        `, [version, user]);

        if (!result.rowCount) {
            throw Object.assign(new Error('No hay una incidencia pendiente para esa cuenta.'), { status: 404 });
        }
        return { success: true, message: 'Revisión programada con los parámetros vigentes. No se repetirá una transacción pendiente.' };
    });
}

/**
 * Captura de forma inmutable (antes de invocar operaciones asíncronas) la billetera vigente y el
 * `smart_account_state` asociado exactamente a esa dirección en `smart_accounts`.
 * Evita la condición de carrera TOCTOU (CODEX-252): si la billetera del usuario cambia durante el
 * `await syncCreditLimitOnChain`, nunca se etiqueta la billetera nueva con un resultado anterior.
 * @param {import('pg').PoolClient} client
 * @param {number} userId
 * @returns {Promise<{ wallet_address: string, smart_account_state: string } | null>}
 */
async function readUserEvaluationSnapshot(client, userId) {
    const stateRow = (await client.query(`
        SELECT LOWER(u.web3_wallet_address) AS wallet_address,
               COALESCE(
                   (
                       SELECT sa.state
                       FROM account_identities ai
                       JOIN smart_accounts sa ON sa.identity_id = ai.id
                       WHERE ai.user_id = u.id
                         AND sa.address = LOWER(u.web3_wallet_address)
                       ORDER BY CASE sa.state
                           WHEN 'active' THEN 0
                           WHEN 'deployed' THEN 1
                           WHEN 'prepared' THEN 2
                           ELSE 3
                       END, sa.created_at DESC
                       LIMIT 1
                   ),
                   'none'
               ) AS smart_account_state
        FROM users u
        WHERE u.id = $1
    `, [userId])).rows[0];

    if (!stateRow?.wallet_address) return null;
    return {
        wallet_address: stateRow.wallet_address,
        smart_account_state: stateRow.smart_account_state || 'none'
    };
}

/**
 * Registra de forma durable la evaluación completada de una cuenta para una versión de política RED,
 * utilizando exclusivamente el snapshot capturado ANTES de la evaluación (o la billetera explícita
 * devuelta por el scorer). Jamás relee `users.web3_wallet_address` tras el `await` cuando se provee
 * snapshot (cierre TOCTOU CODEX-252).
 * @param {import('pg').PoolClient} client
 * @param {number} versionId
 * @param {number} userId
 * @param {string} outcome
 * @param {{ wallet_address?: string, smart_account_state?: string } | null} [preSnapshot]
 */
async function recordEvaluation(client, versionId, userId, outcome = 'skipped', preSnapshot = undefined) {
    const stateRow = preSnapshot !== undefined
        ? preSnapshot
        : await readUserEvaluationSnapshot(client, userId);

    if (!stateRow?.wallet_address) return;

    await client.query(`
        INSERT INTO credit_policy_evaluations(
            version_id, user_id, wallet_address, smart_account_state, outcome, evaluated_at
        ) VALUES($1, $2, $3, $4, $5, NOW())
        ON CONFLICT(version_id, user_id) DO UPDATE SET
            wallet_address = EXCLUDED.wallet_address,
            smart_account_state = EXCLUDED.smart_account_state,
            outcome = EXCLUDED.outcome,
            evaluated_at = NOW()
    `, [
        versionId,
        userId,
        String(stateRow.wallet_address).toLowerCase(),
        stateRow.smart_account_state || 'none',
        String(outcome || 'skipped').slice(0, 120)
    ]);
}

/**
 * Encola de forma durable la sincronización de política RED para un usuario específico
 * (ej. al activar una billetera nueva o recuperar una cuenta ya activa sin perfil on-chain).
 * Se ejecuta dentro de la misma transacción SQL del llamador para garantizar atomicidad.
 */
async function enqueueUserSync(client, userId, reason = 'WALLET_ACTIVATED') {
    let version = (await client.query('SELECT id FROM credit_policy_versions ORDER BY id DESC LIMIT 1')).rows[0];
    if (!version) {
        const snapshot = await client.query("SELECT setting_key, setting_value FROM app_settings WHERE setting_key LIKE 'red_credit_%'");
        version = (await client.query(
            'INSERT INTO credit_policy_versions(settings, actor_id) VALUES($1, NULL) RETURNING id',
            [JSON.stringify(Object.fromEntries(snapshot.rows.map(x => [x.setting_key, x.setting_value])))]
        )).rows[0];
        await client.query(
            "INSERT INTO credit_policy_jobs(version_id, state) VALUES($1, 'complete_with_issues') ON CONFLICT DO NOTHING",
            [version.id]
        );
    }
    await client.query(`
        INSERT INTO credit_policy_issues(
            version_id, user_id, operation_id, reason, status, retry_requested,
            retry_count, next_retry_at, max_retries, last_error, updated_at
        ) VALUES(
            $1, $2, NULL, $3, 'open', TRUE,
            0, NOW(), 5, NULL, NOW()
        )
        ON CONFLICT(version_id, user_id) DO UPDATE SET
            reason = EXCLUDED.reason,
            status = CASE WHEN credit_policy_issues.status = 'retrying' THEN 'retrying' ELSE 'open' END,
            retry_requested = TRUE,
            next_retry_at = NOW(),
            updated_at = NOW()
    `, [version.id, userId, reason]);
    await client.query(
        "UPDATE credit_policy_jobs SET state = 'complete_with_issues', updated_at = NOW() WHERE version_id = $1 AND state = 'complete'",
        [version.id]
    );
    return { versionId: version.id, userId };
}

/**
 * Ciclo periódico del Worker de Políticas de Compromiso RED (invocado por cron en server.js).
 * Evalúa el write gate económico antes de cualquier lectura/mutación de incidencias o firma on-chain.
 * @param {import('pg').Pool} pool 
 * @param {any} scoreService 
 * @param {{ writeGate?: typeof economicWriteGate }} [options]
 */
async function tick(pool, scoreService, { writeGate = economicWriteGate } = {}) {
    return locked(pool, 'credit-policy-jobs', async client => {
        // Contención fail-closed (CODEX-221 Bloqueo #1): si el write gate económico no está
        // habilitado, pausar el tick sin invocar firmas ni consumir retry_count/status.
        let gateStatus;
        if (typeof writeGate?.operationalStatus === 'function') {
            gateStatus = await writeGate.operationalStatus({ pool: client });
        } else if (typeof writeGate?.assertOperational === 'function') {
            try {
                gateStatus = await writeGate.assertOperational({ pool: client });
            } catch (err) {
                if (isWriteGateBlockedError(err)) {
                    return { paused: true, reason: err.code || 'WRITE_GATE_BLOCKED' };
                }
                throw err;
            }
        } else {
            return { paused: true, reason: 'WRITE_GATE_UNAVAILABLE' };
        }
        if (gateStatus?.enabled !== true) {
            return { paused: true, reason: gateStatus?.reason || 'WRITE_GATE_CLOSED' };
        }

        const job = (await client.query('SELECT * FROM credit_policy_jobs ORDER BY version_id DESC LIMIT 1')).rows[0];
        if (!job) return;

        // 1. Marcar como obsoletos trabajos anteriores si existe una versión más reciente
        await client.query(
            "UPDATE credit_policy_jobs SET state = 'superseded' WHERE state IN ('pending', 'complete_with_issues') AND version_id < $1",
            [job.version_id]
        );

        // 2. ATENCIÓN AUTÓNOMA DE INCIDENCIAS (REINTENTOS AUTOMÁTICOS EXPONENCIALES):
        // Selecciona incidencias pendientes por reintento manual, en curso de confirmación,
        // o listas para reintento automático por vencimiento del temporizador de retroceso.
        const issue = (await client.query(`
            SELECT * FROM credit_policy_issues 
            WHERE version_id = $1 
              AND (
                retry_requested = TRUE 
                OR status = 'retrying' 
                OR (status = 'open' AND next_retry_at <= NOW() AND retry_count < max_retries)
              )
            ORDER BY updated_at LIMIT 1
        `, [job.version_id])).rows[0];

        if (issue) {
            let wait = false;
            if (issue.operation_id) {
                const op = (await client.query('SELECT state FROM chain_operations WHERE id = $1', [issue.operation_id])).rows[0];
                wait = ['pending', 'prepared', 'conflict'].includes(op?.state);
                if (issue.status === 'retrying' && ['failed', 'abandoned'].includes(op?.state)) {
                    await recordIssue(client, job.version_id, issue.user_id, issue.operation_id, 'CHAIN_REVERT', 'Transacción revertida en blockchain');
                    return;
                }
            }

            if (!wait) {
                try {
                    const preSnapshot = await readUserEvaluationSnapshot(client, issue.user_id);
                    const result = await scoreService.syncCreditLimitOnChain(issue.user_id);
                    if (result?.skipped) {
                        const evalSnapshot = result.walletAddress
                            ? {
                                wallet_address: String(result.walletAddress).toLowerCase(),
                                smart_account_state:
                                    preSnapshot && preSnapshot.wallet_address === String(result.walletAddress).toLowerCase()
                                        ? preSnapshot.smart_account_state
                                        : 'none'
                            }
                            : preSnapshot;
                        await recordEvaluation(client, job.version_id, issue.user_id, result.reason || 'skipped', evalSnapshot);
                        await client.query(
                            "UPDATE credit_policy_issues SET status = 'resolved', retry_requested = FALSE, updated_at = NOW() WHERE version_id = $1 AND user_id = $2",
                            [job.version_id, issue.user_id]
                        );
                    } else if (result?.operationId) {
                        await client.query(
                            "UPDATE credit_policy_issues SET status = 'retrying', retry_requested = FALSE, operation_id = $3, updated_at = NOW() WHERE version_id = $1 AND user_id = $2",
                            [job.version_id, issue.user_id, result.operationId]
                        );
                    } else {
                        await recordIssue(client, job.version_id, issue.user_id, null, 'NO_CONFIRMED_RESULT', 'Respuesta no confirmada');
                    }
                } catch (err) {
                    if (isWriteGateBlockedError(err)) {
                        return { paused: true, reason: err.code || 'WRITE_GATE_BLOCKED' };
                    }
                    const reason=err.code==='CREDIT_OWNER_SIGNATURE_REQUIRED'?err.code:'RETRY_UNAVAILABLE';
                    await recordIssue(client, job.version_id, issue.user_id, issue.operation_id, reason, err.message);
                }
            } else {
                await client.query('UPDATE credit_policy_issues SET updated_at = NOW() WHERE version_id = $1 AND user_id = $2', [job.version_id, issue.user_id]);
            }
        }

        // 3. Si el job principal ya culminó su recorrido inicial, recuperar cuentas activas que aún
        //    no fueron evaluadas en estado 'active' para esta versión ni tienen incidencia u operación
        //    crediticia vigente. No depende de fechas mutables (`updated_at` / `backup_confirmed_at`),
        //    por lo que múltiples lotes `LIMIT 5` y activaciones tardías conservan 100% de cobertura (CODEX-249).
        if (job.state !== 'pending') {
            if (!issue) {
                const unassigned = await client.query(`
                    SELECT u.id
                    FROM users u
                    JOIN account_identities ai ON ai.user_id = u.id
                    JOIN smart_accounts sa ON sa.identity_id = ai.id AND sa.state = 'active'
                    WHERE u.web3_wallet_address IS NOT NULL
                      AND u.red_credit_limit_override IS NULL
                      AND NOT EXISTS (
                          SELECT 1 FROM credit_policy_issues i
                          WHERE i.version_id = $1 AND i.user_id = u.id AND i.status <> 'resolved'
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM credit_policy_evaluations e
                          WHERE e.version_id = $1
                            AND e.user_id = u.id
                            AND e.wallet_address = LOWER(u.web3_wallet_address)
                            AND e.smart_account_state = 'active'
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM chain_operations o
                          WHERE o.resource_key = 'credit:' || LOWER(u.web3_wallet_address)
                            AND o.state IN ('confirmed', 'pending', 'prepared')
                      )
                    ORDER BY u.id
                    LIMIT 5
                `, [job.version_id]);
                for (const row of unassigned.rows) {
                    await enqueueUserSync(client, row.id, 'ACTIVE_WALLET_POLICY_RECOVERY');
                }
            }
            await client.query(`
                UPDATE credit_policy_jobs 
                SET state = 'complete' 
                WHERE version_id = $1 
                  AND state = 'complete_with_issues' 
                  AND NOT EXISTS(SELECT 1 FROM credit_policy_issues WHERE version_id = $1 AND status <> 'resolved')
            `, [job.version_id]);
            return;
        }

        // 4. Procesar el cursor secuencial de cuentas ordinarias
        let cursor = job.cursor_id;
        if (job.operation_id) {
            const op = (await client.query('SELECT state, resource_key FROM chain_operations WHERE id = $1', [job.operation_id])).rows[0];
            if (['pending', 'prepared'].includes(op?.state)) return;
            if (op?.state === 'confirmed' && job.pending_user_id) {
                const opWallet = typeof op.resource_key === 'string' && op.resource_key.startsWith('credit:')
                    ? op.resource_key.slice('credit:'.length).toLowerCase()
                    : null;
                if (opWallet) {
                    const saStateRow = (await client.query(`
                        SELECT sa.state
                        FROM account_identities ai
                        JOIN smart_accounts sa ON sa.identity_id = ai.id
                        WHERE ai.user_id = $1 AND sa.address = $2
                        LIMIT 1
                    `, [job.pending_user_id, opWallet])).rows[0];
                    await recordEvaluation(client, job.version_id, job.pending_user_id, 'confirmed', {
                        wallet_address: opWallet,
                        smart_account_state: saStateRow?.state || 'none'
                    });
                }
            } else if (op?.state !== 'confirmed') {
                await recordIssue(
                    client,
                    job.version_id,
                    job.pending_user_id,
                    job.operation_id,
                    op?.state === 'conflict' ? 'CHAIN_CONFLICT' : 'CHAIN_REJECTED',
                    'Operación previa no confirmada'
                );
            }
            cursor = job.pending_user_id;
            await client.query(
                'UPDATE credit_policy_jobs SET cursor_id = $2, operation_id = NULL, pending_user_id = NULL WHERE version_id = $1',
                [job.version_id, cursor]
            );
        }

        // Bound the read-only catch-up work; stop immediately on any transaction or failure.
        const started=Date.now();
        for(let processed=0;processed<20 && Date.now()-started<5000;processed++){
        // 5. Seleccionar la siguiente cuenta con billetera Web3 registrada
        const user = (await client.query(
            'SELECT id FROM users WHERE id > $1 AND web3_wallet_address IS NOT NULL ORDER BY id LIMIT 1',
            [cursor]
        )).rows[0];

        if (!user) {
            await client.query(`
                UPDATE credit_policy_jobs 
                SET state = CASE WHEN EXISTS(SELECT 1 FROM credit_policy_issues WHERE version_id = $1 AND status <> 'resolved') 
                    THEN 'complete_with_issues' ELSE 'complete' END,
                    updated_at = NOW() 
                WHERE version_id = $1
            `, [job.version_id]);
            return;
        }

        // 6. Ejecutar sincronización de límite on-chain
        try {
            const preSnapshot = await readUserEvaluationSnapshot(client, user.id);
            const result = await scoreService.syncCreditLimitOnChain(user.id);
            if (result?.operationId) {
                await client.query(
                    'UPDATE credit_policy_jobs SET operation_id = $2, pending_user_id = $3, updated_at = NOW() WHERE version_id = $1',
                    [job.version_id, result.operationId, user.id]
                );
                return;
            } else if (result?.skipped) {
                const evalSnapshot = result.walletAddress
                    ? {
                        wallet_address: String(result.walletAddress).toLowerCase(),
                        smart_account_state:
                            preSnapshot && preSnapshot.wallet_address === String(result.walletAddress).toLowerCase()
                                ? preSnapshot.smart_account_state
                                : 'none'
                    }
                    : preSnapshot;
                await recordEvaluation(client, job.version_id, user.id, result.reason || 'skipped', evalSnapshot);
                await client.query(
                    'UPDATE credit_policy_jobs SET cursor_id = $2, updated_at = NOW() WHERE version_id = $1',
                    [job.version_id, user.id]
                );
                cursor=user.id;
            } else {
                throw new Error('NO_RESULT');
            }
        } catch (err) {
            if (isWriteGateBlockedError(err)) {
                return { paused: true, reason: err.code || 'WRITE_GATE_BLOCKED' };
            }
            await recordIssue(client, job.version_id, user.id, null, 'UPDATE_UNAVAILABLE', err.message);
            await client.query(
                'UPDATE credit_policy_jobs SET cursor_id = $2, updated_at = NOW() WHERE version_id = $1',
                [job.version_id, user.id]
            );
            return;
        }
        }
    });
}

module.exports = { savePolicy, tick, retryIssue, recordIssue, readUserEvaluationSnapshot, recordEvaluation, enqueueUserSync };
