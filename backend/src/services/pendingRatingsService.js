'use strict';

const { formatUnits, parseUnits } = require('ethers');

/**
 * Cantidad máxima de calificaciones pendientes que devolvemos por consulta.
 * Acota el payload y protege el rendimiento de lectura bajo alta concurrencia.
 */
const MAX_PENDING_RATINGS = 20;

/**
 * Fragmento SQL canónico compartido (DRY / fuente única de verdad) que une
 * operaciones comerciales confirmadas y liquidadas con publicaciones y participantes.
 *
 * Incluye guardias regex acotadas antes de cada casteo JSONB para evitar overflow 22003:
 *  - ^[1-9][0-9]{0,8}$  -> integer seguro (<= 999,999,999)
 *  - ^[1-9][0-9]{0,17}$ -> bigint seguro
 */
const ELIGIBLE_OPERATIONS_JOINS_SQL = `
    FROM chain_operations o
    -- Liquidación obligatoria para pagos marketplace
    LEFT JOIN marketplace_payment_settlements s
        ON o.kind = 'marketplace'
       AND s.operation_id = o.id
    -- Liquidación obligatoria para ventas a plazo (con guardia regex acotada para evitar overflow bigint 22003)
    LEFT JOIN term_sale_acceptances a
        ON o.kind = 'sale'
       AND (o.payload->>'acceptanceId') ~ '^[1-9][0-9]{0,17}$'
       AND a.acceptance_id = (o.payload->>'acceptanceId')::bigint
       AND a.digest = o.payload->>'digest'
       AND a.state = 'confirmed'
    -- Publicación válida (se exige existencia mediante INNER JOIN; regex acotada para evitar overflow integer 22003)
    JOIN publications p
        ON p.id = CASE
            WHEN o.kind = 'sale' THEN a.publication_id::integer
            WHEN (o.payload->>'publicationId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'publicationId')::integer
            ELSE NULL
        END
    -- Usuario pagador (comprador en sale, payerId en marketplace; regex acotada para evitar overflow integer 22003)
    JOIN users payer
        ON payer.id = CASE
            WHEN o.kind = 'sale' THEN a.buyer_id::integer
            WHEN (o.payload->>'payerId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payerId')::integer
            ELSE NULL
        END
    -- Usuario receptor/beneficiario (vendedor en sale, payeeId en marketplace; regex acotada para evitar overflow integer 22003)
    JOIN users payee
        ON payee.id = CASE
            WHEN o.kind = 'sale' THEN a.seller_id::integer
            WHEN (o.payload->>'payeeId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payeeId')::integer
            ELSE NULL
        END
    WHERE
        -- Solo operaciones de pago comercial confirmadas on-chain
        o.kind IN ('marketplace', 'sale')
        AND o.state = 'confirmed'
        -- Debe existir registro firme de liquidación (excluye pagos pendientes o sin settlement)
        AND (s.operation_id IS NOT NULL OR a.state = 'confirmed')
        -- Solo publicaciones calificables (excluye donaciones y categorías no calificables)
        AND (p.category IN ('request', 'sell') OR p.is_sell_post = TRUE)
        -- Impide autocalificación o registros inconsistentes sin contraparte real
        AND payer.id <> payee.id
`;

/**
 * Consulta SQL 100% parametrizada de pagos confirmados y liquidados
 * pendientes de calificación para el usuario autenticado (como pagador o receptor).
 *
 * Parámetros:
 *   $1 -> userId (integer) del usuario autenticado
 *   $2 -> username (text) del usuario autenticado
 *   $3 -> límite máximo de resultados (integer, 1..20)
 *
 * Deduplica por (publication_id, counterparty_id) antes de aplicar LIMIT $3
 * para que compras repetidas entre los mismos dos usuarios en la misma publicación
 * nunca devuelvan una segunda solicitud pendiente.
 */
const PENDING_RATINGS_SQL = `
    WITH eligible AS (
        SELECT
            o.id AS operation_id,
            o.kind,
            p.id AS publication_id,
            p.title AS concept,
            -- Determina el rol exacto del usuario autenticado dentro del pago
            CASE WHEN payer.id = $1 THEN 'payer' ELSE 'payee' END AS role,
            -- Identificador interno solo para deduplicar dentro de la consulta (no se devuelve al cliente)
            CASE WHEN payer.id = $1 THEN payee.id ELSE payer.id END AS counterparty_id,
            -- Contraparte a la que el usuario autenticado debe calificar
            CASE WHEN payer.id = $1 THEN payee.username ELSE payer.username END AS counterparty_username,
            -- Campos crudos de marketplace (unidades enteras de 6 decimales en JSONB)
            o.payload->>'amount' AS payload_amount,
            o.payload->'authorization'->>'amount' AS auth_amount_units,
            o.payload->'authorization'->>'feeBps' AS auth_fee_bps,
            o.payload->'authorization'->>'blueAmount' AS auth_blue_units,
            o.payload->'authorization'->>'redAmount' AS auth_red_units,
            o.payload->'authorization'->>'duration' AS auth_duration_seconds,
            -- Campos crudos de venta a plazo / term_sale_acceptances (unidades de 6 decimales)
            a.agreement->'quote'->'amounts'->>'net' AS sale_net_units,
            a.agreement->'quote'->'amounts'->>'payerFee' AS sale_payer_fee_units,
            a.agreement->'quote'->'amounts'->>'publisherFee' AS sale_publisher_fee_units,
            a.agreement->'quote'->'amounts'->>'total' AS sale_total_units,
            a.agreement->'quote'->'amounts'->>'blueAmount' AS sale_blue_units,
            a.agreement->'quote'->'amounts'->>'redAmount' AS sale_red_units,
            a.agreement->'quote'->'request'->'message'->>'extraDays' AS sale_extra_days,
            -- Marca temporal de liquidación real (priorizando settlement / cierre)
            COALESCE(s.applied_at, a.closed_at, o.updated_at, o.created_at) AS settled_at
        ${ELIGIBLE_OPERATIONS_JOINS_SQL}
            -- El usuario autenticado debe ser pagador o receptor del pago
            AND (payer.id = $1 OR payee.id = $1)
            -- No debe existir ya una calificación emitida por este usuario hacia esa contraparte
            AND NOT EXISTS (
                SELECT 1
                FROM ratings r
                WHERE r.publication_id = p.id
                  AND LOWER(r.rater_username) = LOWER($2)
                  AND LOWER(r.ratee_username) = LOWER(
                      CASE WHEN payer.id = $1 THEN payee.username ELSE payer.username END
                  )
            )
    ),
    deduped AS (
        SELECT
            eligible.*,
            ROW_NUMBER() OVER (
                PARTITION BY publication_id, counterparty_id
                ORDER BY settled_at DESC, operation_id DESC
            ) AS rn
        FROM eligible
    )
    SELECT
        operation_id,
        kind,
        publication_id,
        concept,
        role,
        counterparty_username,
        payload_amount,
        auth_amount_units,
        auth_fee_bps,
        auth_blue_units,
        auth_red_units,
        auth_duration_seconds,
        sale_net_units,
        sale_payer_fee_units,
        sale_publisher_fee_units,
        sale_total_units,
        sale_blue_units,
        sale_red_units,
        sale_extra_days,
        settled_at
    FROM deduped
    WHERE rn = 1
    ORDER BY settled_at DESC, operation_id DESC
    LIMIT $3
`;

/**
 * Consulta SQL canónica (sin límite de página) para validar si existe al menos
 * una operación confirmada, liquidada y calificable entre (raterUserId, rateeUserId)
 * en la publicación indicada.
 *
 * Parámetros:
 *   $1 -> publicationId (integer)
 *   $2 -> raterUserId (integer)
 *   $3 -> rateeUserId (integer)
 */
const RATING_ELIGIBILITY_SQL = `
    SELECT 1
    ${ELIGIBLE_OPERATIONS_JOINS_SQL}
        AND p.id = $1
        AND (
            (payer.id = $2 AND payee.id = $3)
            OR (payer.id = $3 AND payee.id = $2)
        )
    LIMIT 1
`;

/**
 * Consulta SQL 100% parametrizada (sin límite de página) para comprobar si el usuario
 * autenticado ya emitió calificación hacia la contraparte en una publicación dada.
 *
 * Parámetros:
 *   $1 -> publicationId (integer)
 *   $2 -> raterUsername (text) del usuario autenticado
 *   $3 -> counterpartyUsername (text) de la contraparte
 */
const RATING_STATUS_SQL = `
    SELECT 1
    FROM ratings
    WHERE publication_id = $1
      AND LOWER(rater_username) = LOWER($2)
      AND LOWER(ratee_username) = LOWER($3)
    LIMIT 1
`;

/**
 * Convierte de forma estricta un string de unidades enteras no negativas a BigInt.
 * Devuelve null si el valor no existe o no cumple formato entero exacto.
 * Evita inventar ceros o usar aritmética de punto flotante.
 */
function toUnits(value) {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) return null;
    try {
        return BigInt(raw);
    } catch {
        return null;
    }
}

/**
 * Convierte un importe decimal legible (hasta 6 decimales exactos) a unidades BigInt.
 * Devuelve null si no es un importe decimal válido no negativo.
 */
function parseDecimalToUnits(value) {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (!/^\d{1,24}(\.\d{1,6})?$/.test(raw)) return null;
    try {
        return parseUnits(raw, 6);
    } catch {
        return null;
    }
}

/**
 * Transforma una fila SQL en el contrato JSON limpio y sin PII/secretos
 * que consume el frontend para mostrar el aviso de calificación pendiente.
 *
 * Reglas estrictas:
 *  - Solo se incluyen campos numéricos que existen realmente en el registro (cero invención de ceros).
 *  - Cuando role === 'payee', por privacidad del pagador se omiten blueUsed, redAssumed y durationDays
 *    tanto para 'marketplace' como para 'sale'.
 *  - Jamás se exponen direcciones 0x, tx_hash, correos, PINs ni secretos.
 */
function buildPendingRatingItem(row) {
    const operationId = String(row.operation_id || '').trim();
    const publicationId = Number(row.publication_id);
    const counterpartyUsername = typeof row.counterparty_username === 'string'
        ? row.counterparty_username.trim()
        : '';

    // Defensa en profundidad: si falta algún identificador esencial, omitimos la fila.
    if (!operationId || !Number.isSafeInteger(publicationId) || publicationId <= 0 || !counterpartyUsername) {
        return null;
    }

    const role = row.role === 'payer' ? 'payer' : 'payee';
    const isPayer = role === 'payer';

    const item = {
        operationId,
        reference: operationId.slice(0, 8),
        publicationId,
        role,
        counterpartyUsername,
        concept: typeof row.concept === 'string' && row.concept.trim() ? row.concept.trim() : null,
    };

    if (row.kind === 'sale') {
        // Comprobante para ventas con acuerdo firmado (term_sale_acceptances).
        // Privacidad y claridad FinTech: cada parte ve únicamente la comisión que le corresponde.
        const netUnits = toUnits(row.sale_net_units);
        const payerFeeUnits = toUnits(row.sale_payer_fee_units);
        const publisherFeeUnits = toUnits(row.sale_publisher_fee_units);
        const totalUnits = toUnits(row.sale_total_units);

        if (isPayer) {
            // El pagador ve el importe de la venta (net + publisherFee cuando existe), su propia comisión (payerFee) y su total.
            const payerItemAmount = (netUnits !== null && publisherFeeUnits !== null)
                ? netUnits + publisherFeeUnits
                : netUnits;
            if (payerItemAmount !== null) item.amount = formatUnits(payerItemAmount, 6);
            if (payerFeeUnits !== null && payerFeeUnits > 0n) {
                item.fee = formatUnits(payerFeeUnits, 6);
            }
            if (totalUnits !== null) item.total = formatUnits(totalUnits, 6);

            const blueUnits = toUnits(row.sale_blue_units);
            const redUnits = toUnits(row.sale_red_units);
            const extraDaysUnits = toUnits(row.sale_extra_days);

            if (blueUnits !== null) item.blueUsed = formatUnits(blueUnits, 6);
            if (redUnits !== null) item.redAssumed = formatUnits(redUnits, 6);
            if (extraDaysUnits !== null) {
                const extraDays = Number(extraDaysUnits);
                if (Number.isSafeInteger(extraDays) && extraDays >= 0) {
                    // Plazo total del compromiso RED: 30 días base + días adicionales pactados (coherente con SaleReview.jsx)
                    item.durationDays = 30 + extraDays;
                }
            }
        } else {
            // El cobrador ve el importe neto recibido y únicamente su propia comisión si aplica (> 0).
            // Nunca se expone la comisión cobrada al pagador ni el total debitado al pagador.
            if (netUnits !== null) item.amount = formatUnits(netUnits, 6);
            if (publisherFeeUnits !== null && publisherFeeUnits > 0n) {
                item.fee = formatUnits(publisherFeeUnits, 6);
            }
        }
    } else {
        // Comprobante para pagos directos marketplace (marketplace_payment_settlements).
        // En pagos directos la comisión de plataforma la asume el pagador; el cobrador recibe el importe neto sin comisión.
        const amountUnits = toUnits(row.auth_amount_units) ?? parseDecimalToUnits(row.payload_amount);
        const feeBpsUnits = toUnits(row.auth_fee_bps);
        const feeUnits = (amountUnits !== null && feeBpsUnits !== null)
            ? (amountUnits * feeBpsUnits) / 10000n
            : null;
        const totalUnits = (amountUnits !== null && feeUnits !== null)
            ? amountUnits + feeUnits
            : null;

        if (amountUnits !== null) item.amount = formatUnits(amountUnits, 6);

        // Privacidad CODEX-359 + separación de comisiones por rol:
        // solo el pagador ve su comisión, total debitado, desglose BLUE/RED y plazo del compromiso RED.
        if (isPayer) {
            if (feeUnits !== null && feeUnits > 0n) item.fee = formatUnits(feeUnits, 6);
            if (totalUnits !== null) item.total = formatUnits(totalUnits, 6);

            const blueUnits = toUnits(row.auth_blue_units);
            const redUnits = toUnits(row.auth_red_units);
            const durationSecondsUnits = toUnits(row.auth_duration_seconds);

            if (blueUnits !== null) item.blueUsed = formatUnits(blueUnits, 6);
            if (redUnits !== null) item.redAssumed = formatUnits(redUnits, 6);
            if (durationSecondsUnits !== null) {
                const seconds = Number(durationSecondsUnits);
                if (Number.isFinite(seconds) && seconds >= 0) {
                    item.durationDays = Math.round(seconds / 86400);
                }
            }
        }
    }

    if (row.settled_at) {
        const settledDate = new Date(row.settled_at);
        if (!Number.isNaN(settledDate.getTime())) {
            item.settledAt = settledDate.toISOString();
        }
    }

    return item;
}

/**
 * Obtiene la lista de calificaciones pendientes del usuario autenticado
 * (tanto cuando pagó y debe calificar al receptor, como cuando cobró y
 * debe calificar al pagador), deduplicada por (publicationId, counterpartyUsername).
 */
async function listPendingRatingsForUser(db, user, options = {}) {
    if (!db || typeof db.query !== 'function') {
        const err = new Error('Servicio de datos no disponible.');
        err.status = 503;
        throw err;
    }

    const userId = Number(user?.userId ?? user?.id);
    const username = typeof user?.username === 'string' ? user.username.trim() : '';

    // Zero-Trust: fallar cerrado si la identidad autenticada está incompleta.
    if (!Number.isSafeInteger(userId) || userId <= 0 || !username) {
        const err = new Error('No autenticado.');
        err.status = 401;
        throw err;
    }

    const requestedLimit = Number(options.limit ?? MAX_PENDING_RATINGS);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, MAX_PENDING_RATINGS)
        : MAX_PENDING_RATINGS;

    const result = await db.query(PENDING_RATINGS_SQL, [userId, username, limit]);
    const rows = Array.isArray(result?.rows) ? result.rows : [];

    return rows
        .map(buildPendingRatingItem)
        .filter(Boolean);
}

/**
 * Verifica si existe al menos una operación confirmada, liquidada y calificable
 * entre dos usuarios en una publicación específica (sin límite de página).
 * Reutilizado por POST /rate (CODEX-359) para impedir calificaciones falsas.
 */
async function hasEligibleSettledOperation(client, { publicationId, raterUserId, rateeUserId }) {
    const pubId = Number(publicationId);
    const raterId = Number(raterUserId);
    const rateeId = Number(rateeUserId);

    if (
        !client || typeof client.query !== 'function' ||
        !Number.isSafeInteger(pubId) || pubId <= 0 ||
        !Number.isSafeInteger(raterId) || raterId <= 0 ||
        !Number.isSafeInteger(rateeId) || rateeId <= 0 ||
        raterId === rateeId
    ) {
        return false;
    }

    const result = await client.query(RATING_ELIGIBILITY_SQL, [pubId, raterId, rateeId]);
    return (result?.rowCount || 0) > 0;
}

/**
 * Comprueba de forma directa en la tabla ratings (sin límite de página) si el
 * usuario autenticado ya calificó a counterpartyUsername en publicationId.
 *
 * Usado por GET /api/me/operations/rating-status (CODEX-361).
 */
async function hasSubmittedRating(db, user, { publicationId, counterpartyUsername } = {}) {
    if (!db || typeof db.query !== 'function') {
        const err = new Error('Servicio de datos no disponible.');
        err.status = 503;
        throw err;
    }

    const userId = Number(user?.userId ?? user?.id);
    let raterUsername = typeof user?.username === 'string' ? user.username.trim() : '';

    // Zero-Trust: fallar cerrado si no hay identidad autenticada válida.
    if (!raterUsername) {
        if (!Number.isSafeInteger(userId) || userId <= 0) {
            const err = new Error('No autenticado.');
            err.status = 401;
            throw err;
        }
        const userRes = await db.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [userId]);
        raterUsername = typeof userRes?.rows?.[0]?.username === 'string'
            ? userRes.rows[0].username.trim()
            : '';
        if (!raterUsername) {
            const err = new Error('No autenticado.');
            err.status = 401;
            throw err;
        }
    }

    const pubIdRaw = publicationId !== undefined && publicationId !== null ? String(publicationId).trim() : '';
    if (!/^[1-9][0-9]{0,8}$/.test(pubIdRaw)) {
        const err = new Error('Publicación inválida.');
        err.status = 400;
        throw err;
    }
    const pubId = Number(pubIdRaw);

    const counterparty = typeof counterpartyUsername === 'string' ? counterpartyUsername.trim() : '';
    if (!counterparty || counterparty.length > 255) {
        const err = new Error('Contraparte inválida.');
        err.status = 400;
        throw err;
    }

    const result = await db.query(RATING_STATUS_SQL, [pubId, raterUsername, counterparty]);
    return Boolean((result?.rowCount || 0) > 0 || (Array.isArray(result?.rows) && result.rows.length > 0));
}

module.exports = {
    MAX_PENDING_RATINGS,
    PENDING_RATINGS_SQL,
    RATING_ELIGIBILITY_SQL,
    RATING_STATUS_SQL,
    buildPendingRatingItem,
    listPendingRatingsForUser,
    hasEligibleSettledOperation,
    hasSubmittedRating,
};
