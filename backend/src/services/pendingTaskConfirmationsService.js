'use strict';

/**
 * ============================================================================
 * [WINTONCOIN] - SERVICIO DE TAREAS COMPLETADAS PENDIENTES DE CONFIRMACIÓN
 * ============================================================================
 * Devuelve al solicitante autenticado las tareas de solicitud (category='request')
 * que un trabajador ya marcó como culminadas (pa.status = 'completed') y que
 * esperan revisión de evidencias y confirmación de pago.
 *
 * Seguridad y cumplimiento:
 *  - SQL 100% parametrizada ($1 = userId del JWT autenticado, $2 = límite acotado).
 *  - Zero-Trust: falla cerrado (401/503) ante identidad inválida o BD indisponible.
 *  - Cero PII/secretos expuestos: solo devuelve alias público, título, conteo de
 *    evidencias e importe acordado.
 * ============================================================================
 */

const MAX_PENDING_TASK_CONFIRMATIONS = 20;

const PENDING_TASK_CONFIRMATIONS_SQL = `
    SELECT
        pa.id AS acceptance_id,
        p.id AS publication_id,
        p.title AS title,
        pa.acceptor_username AS worker_username,
        COALESCE(p.requires_evidence, FALSE) AS requires_evidence,
        COALESCE(array_length(pa.evidence_urls, 1), 0)::int AS evidence_count,
        COALESCE(pa.locked_reward_amount, p.blue_cost)::text AS amount,
        COALESCE(pa.form_responses_submitted_at, pa.created_at, p.created_at) AS submitted_at
    FROM publication_acceptances pa
    JOIN publications p ON p.id = pa.publication_id
    WHERE p.author_id = $1
      AND pa.status = 'completed'
      AND p.deleted_at IS NULL
      AND COALESCE(p.is_sell_post, FALSE) = FALSE
      AND COALESCE(p.is_booster_task, FALSE) = FALSE
      AND p.category = 'request'
    ORDER BY COALESCE(pa.form_responses_submitted_at, pa.created_at, p.created_at) DESC, pa.id DESC
    LIMIT $2
`;

function buildPendingTaskConfirmationItem(row) {
    const acceptanceId = Number(row?.acceptance_id);
    const publicationId = Number(row?.publication_id);
    const workerUsername = typeof row?.worker_username === 'string' ? row.worker_username.trim() : '';
    const title = typeof row?.title === 'string' ? row.title.trim() : '';

    if (
        !Number.isSafeInteger(acceptanceId) || acceptanceId <= 0 ||
        !Number.isSafeInteger(publicationId) || publicationId <= 0 ||
        !workerUsername || !title
    ) {
        return null;
    }

    const rawEvidenceCount = Number(row?.evidence_count);
    const evidenceCount = Number.isSafeInteger(rawEvidenceCount) && rawEvidenceCount > 0 ? rawEvidenceCount : 0;
    const rawAmount = row?.amount !== null && row?.amount !== undefined ? String(row.amount).trim() : '';
    const amount = /^\d+(?:\.\d{1,6})?$/.test(rawAmount) && Number(rawAmount) > 0 ? rawAmount : null;

    const item = {
        acceptanceId,
        publicationId,
        title,
        workerUsername,
        requiresEvidence: Boolean(row?.requires_evidence),
        evidenceCount,
        ...(amount ? { amount } : {})
    };

    if (row?.submitted_at) {
        const dt = new Date(row.submitted_at);
        if (!Number.isNaN(dt.getTime())) {
            item.submittedAt = dt.toISOString();
        }
    }

    return item;
}

async function listPendingTaskConfirmationsForUser(db, user, options = {}) {
    if (!db || typeof db.query !== 'function') {
        const err = new Error('Servicio de datos no disponible.');
        err.status = 503;
        throw err;
    }

    const userId = Number(user?.userId ?? user?.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        const err = new Error('No autenticado.');
        err.status = 401;
        throw err;
    }

    const requestedLimit = Number(options.limit ?? MAX_PENDING_TASK_CONFIRMATIONS);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, MAX_PENDING_TASK_CONFIRMATIONS)
        : MAX_PENDING_TASK_CONFIRMATIONS;

    const result = await db.query(PENDING_TASK_CONFIRMATIONS_SQL, [userId, limit]);
    const rows = Array.isArray(result?.rows) ? result.rows : [];

    return rows
        .map(buildPendingTaskConfirmationItem)
        .filter(Boolean);
}

module.exports = {
    MAX_PENDING_TASK_CONFIRMATIONS,
    PENDING_TASK_CONFIRMATIONS_SQL,
    buildPendingTaskConfirmationItem,
    listPendingTaskConfirmationsForUser
};
