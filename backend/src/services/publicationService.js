// ============================================================================
// src/services/publicationService.js
// ============================================================================

const { sendTransactionEmail } = require('./emailService');
const logAuditEvent = require('./auditService');

function resolveRepeatCooldownHours(body) {
            const days = parseInt(body.repeatCooldownDays, 10) || 0;
            const hours = parseInt(body.repeatCooldownHours, 10) || 0;
            const minutes = parseInt(body.repeatCooldownMinutes, 10) || 0;
            let totalMinutes = (days * 24 * 60) + (hours * 60) + minutes;
            if (!Number.isFinite(totalMinutes) || totalMinutes < 1) {
                totalMinutes = 12;
            }
            return totalMinutes / 60;
        }

// --- NUEVA FUNCIÓN HELPER PARA ACTUALIZAR EL NIVEL DE UN IMPULSOR ---
// Comentado línea por línea para auditabilidad de grado bancario.
// Optimizada para evaluar las ganancias históricas acumuladas (amount > 0)
// de modo que el nivel del booster nunca descienda al donar a Winton Solidario o gastar.
async function updateUserBoosterLevel(client, userId) {
    // 1. Calcular el total acumulado histórico de BLUE de impulsor (solo créditos/ganancias positivas)
    const totalBlueResult = await client.query(
        'SELECT SUM(amount) as total FROM booster_blue_ledger WHERE user_id = $1 AND amount > 0',
        [userId]
    );
    const totalBoosterBlue = parseFloat(totalBlueResult.rows[0]?.total) || 0;

    // 2. Encontrar el nivel más alto que el usuario ha alcanzado según las configuraciones de nivel
    const levelResult = await client.query(
        'SELECT MAX(level) as current_level FROM booster_level_settings WHERE min_blue_required <= $1',
        [totalBoosterBlue]
    );
    const newLevel = levelResult.rows[0]?.current_level || 0;

    // 3. Actualizar de forma atómica el nivel del usuario en la tabla 'users'
    await client.query('UPDATE users SET booster_level = $1 WHERE id = $2', [newLevel, userId]);
    console.log(`Nivel de impulsor para el usuario ID ${userId} recalculado a ${newLevel} basado en ganancias históricas (${totalBoosterBlue} BLUE).`);
}

/**
 * Helper para determinar el usuario responsable de la deuda RED por username.
 * Valida controles parentales FinTech si el usuario es menor de edad.
 */
async function getDebtResponsibleUser(client, username) {
    const userResult = await client.query(
        `SELECT id, username, is_minor, tutor_user_id, is_suspended_by_tutor, tutor_permissions FROM users WHERE username = $1`,
        [username]
    );

    if (userResult.rowCount === 0) {
        throw new Error(`Usuario no encontrado: ${username}`);
    }

    const user = userResult.rows[0];

    // Validación de controles parentales FinTech si es menor de edad
    if (user.is_minor) {
        // 1. Freno de mano de emergencia: verificar si la cuenta fue congelada por el tutor
        if (user.is_suspended_by_tutor === true) {
            throw { status: 403, message: 'Operación denegada: Tu cuenta ha sido congelada temporalmente por tu tutor legal.' };
        }

        // 2. Permisos granulares JSONB: verificar si el tutor habilitó la contratación
        const perms = typeof user.tutor_permissions === 'string' 
            ? JSON.parse(user.tutor_permissions) 
            : (user.tutor_permissions || {});

        if (perms.allow_contracting === false) {
            throw { status: 403, message: 'Operación denegada: Tu tutor legal no ha habilitado el permiso para contratar tareas.' };
        }
    }

    // Si es menor y tiene tutor legal aprobado, la deuda se asigna al tutor
    if (user.is_minor && user.tutor_user_id) {
        const tutorResult = await client.query(
            `SELECT id, username FROM users WHERE id = $1`,
            [user.tutor_user_id]
        );

        if (tutorResult.rowCount === 0) {
            throw new Error(`Tutor no encontrado para el menor: ${username}`);
        }

        return {
            user_id: tutorResult.rows[0].id,
            username: tutorResult.rows[0].username,
            is_tutor: true,
            minor_username: username
        };
    }

    // Si no es menor o no tiene tutor, la deuda es del usuario mismo
    return {
        user_id: user.id,
        username: user.username,
        is_tutor: false,
        minor_username: null
    };
}

/**
 * Helper para determinar el usuario responsable de la deuda RED por user_id.
 * Valida controles parentales FinTech si el usuario es menor de edad.
 */
async function getDebtResponsibleUserById(client, userId, { useTutor = true } = {}) {
    const userResult = await client.query(
        `SELECT id, username, is_minor, tutor_user_id, is_suspended_by_tutor, tutor_permissions FROM users WHERE id = $1`,
        [userId]
    );

    if (userResult.rowCount === 0) {
        throw new Error(`Usuario no encontrado (id): ${userId}`);
    }

    const user = userResult.rows[0];

    // Validación de controles parentales FinTech si es menor de edad
    if (user.is_minor) {
        // 1. Freno de mano de emergencia: verificar si la cuenta fue congelada por el tutor
        if (user.is_suspended_by_tutor === true) {
            throw { status: 403, message: 'Operación denegada: Tu cuenta ha sido congelada temporalmente por tu tutor legal.' };
        }

        // 2. Permisos granulares JSONB: verificar si el tutor habilitó la contratación
        const perms = typeof user.tutor_permissions === 'string' 
            ? JSON.parse(user.tutor_permissions) 
            : (user.tutor_permissions || {});

        if (perms.allow_contracting === false) {
            throw { status: 403, message: 'Operación denegada: Tu tutor legal no ha habilitado el permiso para contratar tareas.' };
        }
    }

    // Si no usamos tutor (regla económica estricta), la deuda es del autor.
    if (!useTutor) {
        return {
            user_id: user.id,
            username: user.username,
            is_tutor: false,
            minor_username: null
        };
    }

    // Si es menor y tiene tutor, la deuda es del tutor
    if (user.is_minor && user.tutor_user_id) {
        const tutorResult = await client.query(
            `SELECT id, username FROM users WHERE id = $1`,
            [user.tutor_user_id]
        );

        if (tutorResult.rowCount === 0) {
            throw new Error(`Tutor no encontrado para el menor (id): ${userId}`);
        }

        return {
            user_id: tutorResult.rows[0].id,
            username: tutorResult.rows[0].username,
            is_tutor: true,
            minor_username: user.username
        };
    }

    return {
        user_id: user.id,
        username: user.username,
        is_tutor: false,
        minor_username: null
    };
}

/**
 * Procesa la finalización de una publicación de tipo 'solicitud'.
 * Solo actualiza el estado a 'completed' y notifica al autor.
 */
async function processRequestCompletion(client, acceptance) {
    const { title, author_username, acceptance_id, completerUsername } = acceptance;
    await client.query(`UPDATE publication_acceptances SET status = 'completed' WHERE id = $1`, [acceptance_id]);

    const message = `${completerUsername} ha marcado la tarea "${title}" como culminada.`;
    await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [author_username, message]);

    return { success: true, message: "Tarea marcada como culminada. Esperando la confirmación del autor." };
}

/**
 * Procesa el pago final para una publicación de tipo 'solicitud'.
 * Maneja la lógica económica tanto para el modo normal como para el pre-lanzamiento.
 * Soporta autocustodia con PIN de 6 dígitos para autorización de pago Web3.
 */
async function processRequestPayment(client, acceptance, pubId, preLaunchMode, settings, userPin = null) {
    const { resolvePaymentAmountForAcceptance } = require('./publicationPricing');
    const { title, author_username: author, workerUsername } = acceptance;
    let web3IntentId = null;

    // MOTOR TRANSACCIONAL HÍBRIDO CON LOCK-ON-ACCEPTANCE (CODEX-231):
    // 1) Si la aceptación cuenta con un snapshot congelado válido (migración 132: locked_base_cost,
    //    locked_multiplier, locked_reward_amount, locked_unit), se liquida EXCLUSIVAMENTE ese importe exacto.
    // 2) Solo para registros heredados sin snapshot, se calcula vía publicationPricing (fuente única DRY).
    const isBoosterHint = preLaunchMode || !!acceptance.is_booster_task;
    let activeMultiplier = 1;
    if (isBoosterHint) {
        const boosterService = require('./boosterService');
        const currentMultiplierInfo = await boosterService.calculateMultipliedAmount(1);
        activeMultiplier = currentMultiplierInfo?.multiplier ?? 1;
    }

    const resolvedPayment = resolvePaymentAmountForAcceptance(acceptance, {
        preLaunchMode,
        activeMultiplier
    });
    const isBoosterTx = resolvedPayment.isBoosterTx;
    const cost = resolvedPayment.amountNumber;
    const costExact = resolvedPayment.amountExact;

    if (isBoosterTx) {
        // --- MODO PRE-LANZAMIENTO / TAREA DE IMPULSOR (BLUE IOU) ---
        console.log(`MODO PRE-LANZAMIENTO: Acumulando ${costExact} ${resolvedPayment.unit} (${resolvedPayment.source}) para ${workerUsername} en perfil de impulsor.`);
        const workerResult = await client.query('SELECT id FROM users WHERE username = $1', [workerUsername]);
        const workerId = workerResult.rows[0].id;
        await client.query('SELECT record_booster_event($1, \'task_reward\', $2, $3)', [workerId, costExact, pubId]);
        await client.query(
            `INSERT INTO booster_transactions (user_id, type, amount, description, related_publication_id)
             VALUES ($1, 'task_reward', $2, $3, $4)`,
            [workerId, costExact, `Tarea de Impulsor: "${title}"`, pubId]
        );
        await client.query('UPDATE users SET is_booster = TRUE WHERE id = $1', [workerId]);
        await updateUserBoosterLevel(client, workerId);
    } else {
        // Modo Normal Web3 V6: conserva precisión exacta de 6 decimales (amountExact)
        return require('./marketplacePayments').service().begin(client,{
            publicationId:String(pubId),acceptanceId:String(acceptance.acceptance_id),category:'request',
            payer:author,payee:workerUsername,amount:costExact,expectedFeeBps:acceptance.expectedFeeBps
        },userPin);
    }

    // --- NOTIFICACIONES POR CORREO (RECIBOS) ---
    try {
        const emailQuery = await client.query('SELECT username, email FROM users WHERE username IN ($1, $2)', [author, workerUsername]);
        const authorEmail = emailQuery.rows.find(u => u.username === author)?.email;
        const workerEmail = emailQuery.rows.find(u => u.username === workerUsername)?.email;

        // Usar la unidad y el modo autoritativos resueltos por `resolvePaymentAmountForAcceptance` (sin sombrear `isBoosterTx`)
        const currencyLabel = resolvedPayment.unit;

        // 1. Recibo para el TRABAJADOR (Recibió recompensa)
        if (workerEmail) {
            const workerTitle = 'Tarea Completada';
            const workerMessage = isBoosterTx
                ? `Tu participación ha sido validada y los BLUE iou están en tu Perfil de Impulsor.`
                : `Tu participación ha sido validada y los BLUE están en tu Depósito de Garantía.`;

            await sendTransactionEmail({
                toEmail: workerEmail,
                subject: `¡Tarea completada: "${title}"!`,
                title: workerTitle,
                message: workerMessage,
                amount: `${cost.toFixed(4)} ${currencyLabel}`,
                details: [
                    { label: 'Concepto', value: `Tarea: ${title}` },
                    { label: 'Validado por', value: author },
                    { label: 'Fecha', value: new Date().toLocaleDateString('es-ES') },
                    { label: 'Destino', value: isBoosterTx ? 'Perfil de Impulsor' : 'Escrow (Garantía)' }
                ]
            });
        }

        // 2. Comprobante para el AUTOR (Realizó pago)
        // AUDITORÍA FINTECH: Si es una transacción booster, el monto pagado se marca como Subvencionado en BLUE iou
        // para reflejar que no hay costo real en tokens en esta etapa promocional.
        if (authorEmail) {
            let authMsg = '';
            let authAmount = '';
            let authTitle = '';

            if (isBoosterTx) {
                authTitle = 'Tarea Completada';
                authMsg = `El usuario ${workerUsername} completó tu tarea "${title}". La recompensa ha sido contabilizada en el Perfil de Impulsor de ${workerUsername} como BLUE iou.`;
                authAmount = `${cost.toFixed(4)} ${currencyLabel}`;
            } else {
                const totalPaid = cost * (1 + (parseFloat(settings.platform_commission_percentage || '0') / 100));
                authTitle = 'Pago Enviado';
                authMsg = `Has pagado por la tarea "${title}".`;
                authAmount = `${totalPaid.toFixed(4)} RED`;
            }

            await sendTransactionEmail({
                toEmail: authorEmail,
                subject: `Actualización de tarea: "${title}"`,
                title: authTitle,
                message: authMsg,
                amount: authAmount,
                details: [
                    { label: 'Concepto', value: `Tarea: ${title}` },
                    { label: 'Trabajador', value: workerUsername },
                    { label: 'Fecha', value: new Date().toLocaleDateString('es-ES') }
                ]
            });
        }
    } catch (emailError) {
        console.error('Error al enviar correos de transacción (processRequestPayment):', emailError);
    }


    // AUDITORÍA FINTECH: Grabación de notificación adaptada a booster
    const notificationMessage = isBoosterTx
        ? `¡Has acumulado ${cost.toFixed(4)} BLUE IOU en tu Perfil de Impulsor por la tarea "${title}"!`
        : `¡Has recibido ${cost.toFixed(4)} BLUE (en depósito) por la tarea "${title}"!`;
    await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [workerUsername, notificationMessage]);

    return {
        success: true,
        message: "Pago confirmado y tarea finalizada.",
        web3IntentId,
        paidAmount: costExact,
        paidAmountNumber: cost,
        pricingSource: resolvedPayment.source,
        currencyLabel: resolvedPayment.unit
    };
}


/**
 * Procesa la finalización de una publicación de tipo 'sell' o 'donation'.
 * Maneja la lógica económica de pago en un solo paso.
 * Soporta autocustodia con PIN de 6 dígitos para autorización de pago Web3.
 */
async function processDirectPaymentCompletion(client, acceptance, pubId, preLaunchMode, settings, userPin = null) {
    const { resolvePaymentAmountForAcceptance } = require('./publicationPricing');
    const { title, author_username: recipient, acceptance_id, category, completerUsername: payer } = acceptance;
    let resultMessage;
    let web3IntentId = null;

    // Lock-on-Acceptance en ventas/pagos directos (CODEX-238 #3):
    // Si la aceptación tiene snapshot congelado válido (p. ej. venta aceptada a 10 y luego editada a 20),
    // liquida EXCLUSIVAMENTE `locked_reward_amount` y `locked_unit`. En donaciones (sin fila previa)
    // o registros legacy totalmente NULL, usa el importe del request / cálculo canónico.
    let activeMultiplier = 1;
    if (category !== 'donation' && (preLaunchMode || !!acceptance.is_booster_task)) {
        const boosterService = require('./boosterService');
        const multInfo = await boosterService.calculateMultipliedAmount(1);
        activeMultiplier = multInfo?.multiplier ?? 1;
    }
    const resolvedPayment = category === 'donation'
        ? resolvePaymentAmountForAcceptance(
            { base_blue_cost: acceptance.blue_cost, blue_cost: acceptance.blue_cost, is_booster_task: !!acceptance.is_booster_task },
            { preLaunchMode, activeMultiplier: 1 }
        )
        : resolvePaymentAmountForAcceptance(acceptance, { preLaunchMode, activeMultiplier });

    const isBoosterTx = resolvedPayment.isBoosterTx;
    const cost = resolvedPayment.amountNumber;
    const costExact = resolvedPayment.amountExact;

    if (isBoosterTx) {
        // --- MODO PRE-LANZAMIENTO: Transferencia desde el perfil de impulsor ---
        const payerResult = await client.query('SELECT id FROM users WHERE username = $1', [payer]);
        const payerId = payerResult.rows[0].id;
        const recipientResult = await client.query('SELECT id FROM users WHERE username = $1', [recipient]);
        const recipientId = recipientResult.rows[0].id;

        const FinancialCoreService = require('./financialCoreService');
        const balanceInfo = await FinancialCoreService.getUserEligibleBalance(client, payerId);
        const eligibleBalance = balanceInfo.eligibleBalance;

        if (eligibleBalance < cost) {
            throw { status: 400, message: `Saldo elegible insuficiente en tu perfil de impulsor. Dispones de ${eligibleBalance.toFixed(4)} BLUE IOU para transaccionar (excluyendo bonos por referidos sin KYC aprobados).` };
        }

        const negCostExact = costExact === '0.000000' ? '0.000000' : `-${costExact}`;
        await client.query('SELECT record_booster_event($1, \'payment_sent\', $2, $3)', [payerId, negCostExact, pubId]);
        await client.query('SELECT record_booster_event($1, \'payment_received\', $2, $3)', [recipientId, costExact, pubId]);

        await client.query('INSERT INTO booster_transactions (user_id, type, amount, description) VALUES ($1, $2, $3, $4)', [payerId, `${category}_sent`, negCostExact, `Envío para: "${title}"`]);
        await client.query('INSERT INTO booster_transactions (user_id, type, amount, description) VALUES ($1, $2, $3, $4)', [recipientId, `${category}_received`, costExact, `Recibido de ${payer} para: "${title}"`]);

        await client.query('UPDATE users SET is_booster = TRUE WHERE id IN ($1, $2)', [payerId, recipientId]);
        await updateUserBoosterLevel(client, payerId);
        await updateUserBoosterLevel(client, recipientId);

        const payerNotification = `Has transferido ${cost.toFixed(4)} BLUE IOU de tu perfil de impulsor para "${title}".`;
        await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [payer, payerNotification]);
        const recipientNotification = `Has recibido ${cost.toFixed(4)} BLUE IOU en tu perfil de impulsor de ${payer} para "${title}".`;
        await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [recipient, recipientNotification]);

        resultMessage = "Transferencia completada exitosamente desde tu perfil de impulsor.";
    } else {
        return require('./marketplacePayments').service().begin(client,{
            publicationId:String(pubId),acceptanceId:acceptance_id?String(acceptance_id):null,category,
            payer,payee:recipient,amount:costExact,requestId:acceptance.paymentRequestId||null,
            expectedFeeBps:acceptance.expectedFeeBps,completion:acceptance.chainCompletion||null
        },userPin);
    }

    // --- NOTIFICACIONES POR CORREO (RECIBOS) ---
    try {
        const emailQuery = await client.query('SELECT username, email FROM users WHERE username IN ($1, $2)', [payer, recipient]);
        const payerEmail = emailQuery.rows.find(u => u.username === payer)?.email;
        const recipientEmail = emailQuery.rows.find(u => u.username === recipient)?.email;
        const dateStr = new Date().toLocaleDateString('es-ES');

        // 1. Recibo para el COMPRADOR/DONANTE (Pagó)
        // AUDITORÍA FINTECH: Adaptamos el recibo para indicar la moneda (BLUE iou vs RED/BLUE)
        if (payerEmail) {
            let totalPaid = cost;
            let currency = isBoosterTx ? 'BLUE iou' : 'BLUE';
            let status = 'Completado';

            if (!isBoosterTx) {
                totalPaid = cost * (1 + (parseFloat(settings.platform_commission_percentage || '0') / 100));
                currency = 'RED'; // En modo normal genera deuda RED
                status = 'Deuda Generada';
            } else {
                status = 'Transferido (Booster)';
            }

            await sendTransactionEmail({
                toEmail: payerEmail,
                subject: `Recibo de pago: "${title}"`,
                title: 'Pago Realizado',
                message: `Has completado el pago para la publicación "${title}".`,
                amount: `${totalPaid.toFixed(4)} ${currency}`,
                details: [
                    { label: 'Concepto', value: title },
                    { label: 'Beneficiario', value: recipient },
                    { label: 'Fecha', value: dateStr },
                    { label: 'Estado', value: status }
                ]
            });
        }

        // 2. Notificación para el VENDEDOR/RECEPTOR (Recibió)
        // AUDITORÍA FINTECH: Adaptamos el recibo para reflejar el estado del perfil de impulsor
        if (recipientEmail) {
            const receiveStatus = isBoosterTx ? 'Recibido (Booster)' : 'En Depósito (Escrow)';
            const currencyLabel = isBoosterTx ? 'BLUE iou' : 'BLUE';
            await sendTransactionEmail({
                toEmail: recipientEmail,
                subject: `¡Te han pagado por "${title}"!`,
                title: 'Nuevo Pago Recibido',
                message: `${payer} ha pagado por tu publicación "${title}".`,
                amount: `${cost.toFixed(4)} ${currencyLabel}`,
                details: [
                    { label: 'Concepto', value: title },
                    { label: 'Pagador', value: payer },
                    { label: 'Fecha', value: dateStr },
                    { label: 'Estado', value: receiveStatus }
                ]
            });
        }
    } catch (emailError) {
        console.error('Error al enviar correos de transacción (processDirectPaymentCompletion):', emailError);
    }

    // Actualizar el estado de la aceptación a 'confirmed_paid' (solo si existe acceptance_id)
    if (acceptance_id) {
        await client.query(`UPDATE publication_acceptances SET status = 'confirmed_paid' WHERE id = $1`, [acceptance_id]);
        await require('./buyerCoverageService').releaseBuyerReserveByAcceptance(client, acceptance_id, { status: 'settled', reason: 'direct_payment_confirmed' });
    }

    return { success: true, message: resultMessage, web3IntentId };
}

/**
 * Parser fail-closed a micro-unidades enteras (6 decimales).
 * - Rechaza valores negativos, no numéricos o con dígitos significativos más allá del 6.º decimal.
 * - Normaliza únicamente ceros finales redundantes (ej. "28.35000000" -> "28.350000").
 */
function parseStrictMicroUnits(rawValue, fieldName = 'amount') {
    const { parseUnits } = require('ethers');
    if (rawValue === null || rawValue === undefined || rawValue === '') {
        throw new Error(`Valor financiero faltante en ${fieldName}`);
    }
    const text = String(rawValue).trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) {
        throw new Error(`Formato financiero inválido en ${fieldName}: ${text}`);
    }
    const [whole, frac = ''] = text.split('.');
    if (frac.length > 6 && !/^0+$/.test(frac.slice(6))) {
        throw new Error(`Precisión > 6 decimales no soportada en ${fieldName}: ${text}`);
    }
    const normalized = frac ? `${whole}.${frac.slice(0, 6)}` : whole;
    const units = parseUnits(normalized, 6);
    if (units < 0n) {
        throw new Error(`Importe negativo en ${fieldName}: ${text}`);
    }
    return units;
}

/**
 * Consulta la suma exacta (6 decimales en BigInt) de las reservas activas
 * (`web3_escrow_holds.status = 'locked'`) asociadas a la billetera responsable,
 * excluyendo publicaciones eliminadas/completadas/vencidas sin aceptaciones en curso.
 * Fail-closed: propaga error si queryable falla o si BD devuelve un importe corrupto.
 */
async function getActiveTaskReserveUnits(queryable, { walletAddress, tasksOnly = false } = {}) {
    if (!queryable || typeof queryable.query !== 'function' || !walletAddress) {
        throw new Error('Parámetros inválidos al consultar reservas RED activas.');
    }
    const holdRes = await queryable.query(
        `SELECT COALESCE(SUM(h.amount_locked), 0) AS total_locked
         FROM web3_escrow_holds h
         JOIN users u ON u.id = COALESCE(h.responsible_user_id, h.author_id)
         LEFT JOIN publications p ON p.id = h.publication_id
         WHERE LOWER(u.web3_wallet_address) = LOWER($1)
           AND h.status = 'locked'
           AND (
               h.publication_id IS NULL
               OR (
                   p.deleted_at IS NULL
                   AND COALESCE(p.status, 'open') <> 'completed'
                   AND (
                       (
                           (p.expires_at IS NULL OR p.expires_at > NOW())
                           AND COALESCE(p.available_slots, 0) > 0
                       )
                       OR EXISTS (
                           SELECT 1
                           FROM publication_acceptances pa
                           WHERE pa.publication_id = p.id
                             AND pa.status IN ('pending_approval', 'approved', 'completed')
                       )
                   )
               )
           )`,
        [String(walletAddress).trim()]
    );
    const rawLocked = holdRes?.rows?.[0]?.total_locked;
    const tasks = parseStrictMicroUnits(rawLocked ?? '0', 'web3_escrow_holds.amount_locked');
    if (tasksOnly) return tasks;
    const v6Contracts = require('./v6ChainBridge').activeV6Config()?.contracts;
    const termReserves = v6Contracts?.SaleTermsV61
        ? await require('./termSaleAcceptance').getActiveTermReserveUnits(queryable, {walletAddress})
        : 0n;
    const buyerReserves = v6Contracts
        ? await require('./buyerCoverageService').getActiveBuyerReserveUnits(queryable, { walletAddress })
        : 0n;
    return tasks + termReserves + buyerReserves;
}

/**
 * Descuenta de forma determinista (BigInt de 6 decimales, fail-closed) las reservas
 * en publicaciones abiertas sobre `credit.availableCapacity` y `credit.paymentCapacity`,
 * preservando los valores brutos on-chain en `onChainAvailableCapacity` y `onChainPaymentCapacity`.
 */
function applyTaskReserveToCredit(credit, reservedUnits = 0n) {
    if (!credit || typeof credit !== 'object') {
        throw new Error('Objeto credit inválido al aplicar reservas de tareas.');
    }
    const { formatUnits } = require('ethers');
    if (typeof reservedUnits !== 'bigint' || reservedUnits < 0n) {
        throw new Error('reservedUnits debe ser BigInt no negativo.');
    }
    const safeReserved = reservedUnits;
    const rawAvailStr = credit.availableCapacity != null ? String(credit.availableCapacity) : '0';
    const onChainUnits = parseStrictMicroUnits(rawAvailStr, 'credit.availableCapacity');
    const netUnits = onChainUnits > safeReserved ? (onChainUnits - safeReserved) : 0n;

    const result = {
        ...credit,
        onChainAvailableCapacity: rawAvailStr,
        tasksReserved: formatUnits(safeReserved, 6),
        availableCapacity: safeReserved > 0n ? formatUnits(netUnits, 6) : rawAvailStr
    };

    if (credit.paymentCapacity != null) {
        const rawPayStr = String(credit.paymentCapacity);
        const onChainPayUnits = parseStrictMicroUnits(rawPayStr, 'credit.paymentCapacity');
        const netPayUnits = onChainPayUnits > safeReserved ? (onChainPayUnits - safeReserved) : 0n;
        result.onChainPaymentCapacity = rawPayStr;
        result.paymentCapacity = safeReserved > 0n ? formatUnits(netPayUnits, 6) : rawPayStr;
    }

    return result;
}

module.exports = {
    resolveRepeatCooldownHours,
    updateUserBoosterLevel,
    getDebtResponsibleUser,
    getDebtResponsibleUserById,
    parseStrictMicroUnits,
    getActiveTaskReserveUnits,
    applyTaskReserveToCredit,
    processRequestCompletion,
    processRequestPayment,
    processDirectPaymentCompletion
};
