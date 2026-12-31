const jwt = require('jsonwebtoken');
const {publicationEligibility}=require('../services/publicationEligibility');
const {requirePublicationKyc}=require('../services/publicationKyc');
// ============================================================================
// src/controllers/publicationController.js
// ============================================================================

/**
 * Extrae y verifica criptográficamente el username autenticado desde cookie HttpOnly
 * o cabecera Authorization Bearer (Zero-Trust: nunca confía en req.query.user para datos privados).
 * Además consulta `users` para validar `account_status` y `password_invalidate_before`
 * (idéntico al estándar de `authMiddleware.js`, fallando cerrado ante cualquier anomalía).
 */
async function resolveVerifiedJwtUsername(req, dbClient) {
    try {
        if (!process.env.JWT_SECRET || !dbClient) return null;
        let token = req.cookies ? req.cookies.auth_token : null;
        if (!token) {
            const authHeader = req.headers && req.headers['authorization'];
            if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
                token = authHeader.slice(7).trim();
            }
        }
        if (!token) return null;
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded || decoded.tokenType !== 'access' || !decoded.userId || typeof decoded.username !== 'string') {
            return null;
        }
        const userRes = await dbClient.query(
            'SELECT username, password_invalidate_before, account_status FROM users WHERE id = $1',
            [decoded.userId]
        );
        if (userRes.rowCount === 0) return null;
        const row = userRes.rows[0];
        if (!['active', 'pending_tutor', 'pending_tutor_approval'].includes(row.account_status)) {
            return null;
        }
        if (row.password_invalidate_before) {
            const invalidateBefore = new Date(row.password_invalidate_before);
            const tokenIssuedAt = new Date((decoded.iat || 0) * 1000);
            if (tokenIssuedAt < invalidateBefore) return null;
        }
        return row.username ? row.username.trim() : null;
    } catch {
        return null;
    }
}

/**
 * Valida en backend que cada URL de imagen/evidencia use únicamente https://
 * (sin credenciales embebidas) o ruta local estricta /uploads/ sin path traversal,
 * backslashes ni caracteres de control — defensa en profundidad anti-XSS / URL smuggling.
 */
function isSafeEvidenceUrlServer(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.length > 2048) return false;
    if (/[\u0000-\u001F\u007F\\]/.test(trimmed)) return false;
    if (trimmed.startsWith('/uploads/')) {
        const lower = trimmed.toLowerCase();
        if (lower.includes('..') || lower.includes('//') || lower.includes('%2e') || lower.includes('%5c')) {
            return false;
        }
        return /^\/uploads\/[a-zA-Z0-9._/-]+$/.test(trimmed);
    }
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

const {
    resolveRepeatCooldownHours,
    updateUserBoosterLevel,
    processRequestPayment,
    processDirectPaymentCompletion,
    processRequestCompletion
} = require('../services/publicationService');

const notificationService = require('../services/notificationService');

module.exports = function (router, pool, requireAcceptedLegalByUsernameField, verifyAdminToken, logAuditEvent) {
    /**
     * Resuelve el actor canónico para auditoría/autorización.
     * - Usuario final: req.user.username (JWT) es la fuente de verdad.
     * - Admin: usamos fallback explícito para compatibilidad con flujos legacy.
     */
    function resolveActorUsername(req, fallbackUsername) {
        const isAdmin = req.user && req.user.role === 'admin';
        if (!isAdmin) {
            return (req.user?.username || fallbackUsername || '').trim();
        }
        return (fallbackUsername || process.env.PLATFORM_USERNAME || 'Plataforma WintonCoin').trim();
    }

    /**
     * Calcula el costo efectivo y el multiplicador aplicado para una publicación.
     * REGLA CRÍTICA (Truth-in-Pricing / FinTech Compliance):
     * Esta función DEBE replicar exactamente la misma lógica de decisión
     * que publicationService.processRequestPayment() (líneas 200-214)
     * para que el precio mostrado al usuario SIEMPRE coincida con el
     * precio que se cobrará en el motor de pagos.
     *
     * Regla de negocio:
     * - preLaunchMode === true  → multiplicador de etapa activo (BLUE IOU)
     * - is_booster_task === true → multiplicador de etapa activo (BLUE IOU)
     * - Cualquier otro caso       → multiplicador = 1.0 (precio base directo, BLUE real)
     *
     * @param {Object} publication - Row de la publicación (debe incluir is_booster_task)
     * @param {boolean} preLaunchMode - Estado global del modo pre-lanzamiento
     * @param {number} activeMultiplier - Multiplicador de etapa vigente (ej: 9.0)
     * @returns {{ baseCost: number, multiplierUsed: number, finalBlueCost: number, isBoosterTx: boolean }}
     */
    function calculatePublicationEffectiveCost(publication, preLaunchMode, activeMultiplier) {
        // Fuente Única de Verdad (CODEX-238 #1): delega en publicationPricing.js (BigInt 6 decimales)
        // para que feed, detalle, panel admin y motor de pagos coincidan 1:1 incluso en microimportes (0.000001).
        const { resolveEffectivePublicationPricing } = require('../services/publicationPricing');
        const resolved = resolveEffectivePublicationPricing(publication, { preLaunchMode, activeMultiplier });
        return {
            baseCost: resolved.baseCostNumber,
            baseCostExact: resolved.baseCost,
            multiplierUsed: resolved.appliedMultiplierNumber,
            finalBlueCost: resolved.effectiveCostNumber,
            finalBlueCostExact: resolved.effectiveCost,
            unit: resolved.unit,
            isBoosterTx: resolved.isBoosterTx
        };
    }

    router.post('/api/publications/term-quote', requireAcceptedLegalByUsernameField(['authorUsername']), async (req,res)=>{
        res.set('Cache-Control','no-store');
        try {
            const {offer,currentPolicy}=require('../services/saleOffer');
            const policy=await currentPolicy();
            if(!policy)return res.json({enabled:false});
            return res.json({enabled:true,quote:offer(req.body.authorUsername,req.body.blueSell,policy,Date.now()+300000)});
        }catch{return res.status(422).json({message:'No se pudo verificar el importe o el plazo de la venta.'});}
    });
    // Ruta para crear una nueva Publicación
    router.post('/publish', requireAcceptedLegalByUsernameField(['authorUsername']), async (req, res) => {
        const {
            title, description, blueCost, blueSell, authorUsername,
            availableSlots, autoApprove, publicationType,
            duration_days, duration_hours, duration_minutes,
            allowRepeatParticipation, maxRepeatPerUser, repeatCooldownHours,
            repeatCooldownDays, repeatCooldownMinutes,
            goalAmount, // Nuevo campo recogido del frontend
            beneficiaryReferralCode, // CÓDIGO DE REFERIDO: Recibido en campañas de donación
            image_urls, // [NUEVO] Arreglo de URLs de fotos subidas
            requires_evidence // [NUEVO] Booleano para requerir pruebas de culminación
        } = req.body;

        if (!title || !description || !authorUsername || (!blueCost && !blueSell && !goalAmount) || !publicationType) {
            return res.status(400).json({ message: "Faltan datos requeridos para la publicación." });
        }

        let selected=null;
        if(req.body.saleTerm!=null){
            if(publicationType!=='sell')return res.status(400).json({message:'El plazo se ofrece únicamente en ventas.'});
            try{
                const {currentPolicy,selectedOffer}=require('../services/saleOffer');
                selected=selectedOffer(authorUsername,blueSell,req.body.saleTerm,await currentPolicy());
            }catch{return res.status(409).json({message:'Actualiza el precio y vuelve a confirmar las condiciones de la venta.'});}
        }
        const client = await pool.connect();
        try {
            // --- INICIO DE LA TRANSACCIÓN ---
            await client.query('BEGIN');

            // --- VALIDACIÓN DE REFERIDO DE BENEFICIARIO PARA DONACIONES ---
            // Asegurar que el código ingresado por el influencer pertenezca a un usuario registrado
            // y activo antes de proceder con el guardado de la publicación.
            let beneficiaryUser = null;
            if (publicationType === 'donation') {
                if (!beneficiaryReferralCode || !beneficiaryReferralCode.trim()) {
                    throw { status: 400, message: "El código de referido del beneficiario es requerido para campañas de donación." };
                }
                const cleanRefCode = beneficiaryReferralCode.trim().toUpperCase();
                const beneficiaryRes = await client.query('SELECT id, username, referral_code, web3_wallet_address FROM users WHERE referral_code = $1', [cleanRefCode]);
                if (beneficiaryRes.rowCount === 0) {
                    throw { status: 400, message: "El código de referido del beneficiario no es válido o no está registrado." };
                }
                beneficiaryUser = beneficiaryRes.rows[0];
            }

            // 1. VERIFICAR PERMISOS DE PUBLICACIÓN Y CARGAR CONFIGURACIÓN ECONÓMICA
            // Se cargan tanto los permisos de tipo de publicación como los parámetros
            // económicos necesarios para el cálculo de solvencia y Escrow Web3.
            const settingsKeys = [
                'allow_request_publications',
                'allow_sell_publications',
                'allow_donation_publications',
                'platform_commission_percentage',
                'pre_launch_mode_enabled',
                'platform_username',
                'max_images_request',
                'max_images_sell',
                'max_images_donation'
            ];
            const settingsResult = await client.query(`SELECT setting_key, setting_value FROM app_settings WHERE setting_key = ANY($1::text[])`, [settingsKeys]);
            // Almacenar valores crudos (string) para poder convertir a boolean o número según contexto.
            const settings = settingsResult.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});

            const typePermissionMap = {
                'request': settings.allow_request_publications === 'true',
                'sell': settings.allow_sell_publications === 'true',
                'donation': settings.allow_donation_publications === 'true'
            };

            if (!Object.hasOwn(typePermissionMap, publicationType) || !typePermissionMap[publicationType]) {
                throw { status: 403, message: `La creación de publicaciones de tipo "${publicationType}" está desactivada temporalmente.` };
            }

            // === VALIDACIÓN DE IMÁGENES ===
            const limitKey = `max_images_${publicationType}`;
            const maxAllowedImages = parseInt(settings[limitKey] || '1', 10);
            const rawImageUrls = Array.isArray(image_urls) ? image_urls.slice(0, maxAllowedImages) : [];
            const validImageUrls = rawImageUrls
                .map(u => (typeof u === 'string' ? u.trim() : ''))
                .filter(isSafeEvidenceUrlServer);
            if (validImageUrls.length !== rawImageUrls.length) {
                throw { status: 400, message: 'Una o más URLs de imagen no cumplen los requisitos de seguridad.' };
            }
            const urlsToSave = [...new Set(validImageUrls)];
            const demandsEvidence = !!requires_evidence;

            // === SEGURIDAD Y CONTROL DE PRE-LANZAMIENTO ===
            // En modo de pre-lanzamiento, absolutamente nadie excepto la cuenta oficial de la plataforma
            // está autorizada a crear publicaciones de cualquier tipo (request, sell o donation).
            if (settings.pre_launch_mode_enabled === 'true') {
                const envPlatformUser = (process.env.PLATFORM_USERNAME || 'Plataforma WintonCoin').toLowerCase();
                const platformUser = (settings.platform_username || envPlatformUser).toLowerCase();
                const currentActor = authorUsername.toLowerCase();
                if (currentActor !== platformUser && currentActor !== envPlatformUser && currentActor !== 'plataforma' && currentActor !== 'wintoncoin') {
                    throw { status: 403, message: "La creación de publicaciones generales está restringida durante la fase de pre-lanzamiento." };
                }
            }

            const isSellPost = publicationType === 'sell' || publicationType === 'donation';
            if(publicationType==='sell' && settings.pre_launch_mode_enabled!=='true' && !selected && require('../services/saleOffer').checkout())
                throw {status:409,message:'Confirma el precio y las comisiones antes de publicar la venta.'};

            // Lógica de costo: 
            // - Si es donación, usamos goalAmount (la meta).
            // - Si es venta o solicitud, usamos blueSell o blueCost.
            let cost = 0;
            let goal = null;
            const positiveAmount = value => {
                const raw = String(value ?? '').trim().replace(',', '.');
                if (!/^\d+(?:\.\d{1,6})?$/.test(raw) || !/[1-9]/.test(raw)) {
                    throw { status: 400, message: 'El importe debe ser positivo y tener como máximo seis decimales.' };
                }
                return raw;
            };
            const positiveCount = value => {
                const raw = String(value);
                const count = Number(raw);
                if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 1 || count > 2147483647) {
                    throw { status: 400, message: 'La cantidad debe ser un número entero positivo válido.' };
                }
                return count;
            };

            if (publicationType === 'donation') {
                goal = positiveAmount(goalAmount);
                if (isNaN(goal) || goal <= 0) {
                    throw { status: 400, message: "La meta de recaudación debe ser un número positivo." };
                }
                // Para donaciones, el blue_cost de la tabla lo usamos como el "monto sugerido" o 0
                // Pero para mantener compatibilidad con el sistema de slots, podemos poner un número simbólico
                cost = 0;
            } else {
                cost = positiveAmount(publicationType === 'sell' ? blueSell : blueCost);
                if (isNaN(cost) || cost <= 0) {
                    throw { status: 400, message: "El costo o recompensa debe ser un número positivo." };
                }
            }

            // Para donaciones profesionales, permitimos "infinitos" cupos (slots) 
            // porque la limitación será el goal_amount, no las personas.
            let slots = availableSlots == null ? 1 : positiveCount(availableSlots);
            if (publicationType === 'donation') {
                slots = 999999; // Prácticamente infinito
            } else if (isNaN(slots) || slots < 1) {
                throw { status: 400, message: "La cantidad de cupos disponibles debe ser mayor a 0." };
            }

            // En publicaciones de Venta ('sell'), el estándar de la industria (MercadoLibre/Rappi/Fiverr)
            // permite recompras automáticas mientras haya stock disponible (available_slots > 0),
            // manteniendo en publicationEligibility el candado de máximo 1 orden activa a la vez por comprador.
            const isAutoRepeatableSale = publicationType === 'sell';
            const allowRepeat = isAutoRepeatableSale ? true : !!allowRepeatParticipation;
            let maxRepeat = null;
            let repeatCooldown = isAutoRepeatableSale ? 0 : 24;
            if (allowRepeat && !isAutoRepeatableSale) {
                maxRepeat = positiveCount(maxRepeatPerUser);
                if (!Number.isFinite(maxRepeat) || maxRepeat < 2) {
                    throw { status: 400, message: "Indica el máximo de repeticiones por usuario (mínimo 2)." };
                }
                // Evitar configuraciones inconsistentes donde el límite por persona supera los cupos globales.
                if (publicationType !== 'donation' && maxRepeat > slots) {
                    throw { status: 400, message: "El máximo de repeticiones por usuario no puede superar la cantidad total de cupos disponibles." };
                }
                repeatCooldown = resolveRepeatCooldownHours({
                    repeatCooldownDays,
                    repeatCooldownHours,
                    repeatCooldownMinutes
                });
            } else if (!isAutoRepeatableSale) {
                maxRepeat = 1;
                repeatCooldown = 24;
            }

            const userResult = await client.query(`SELECT id, is_minor, tutor_user_id, account_status, web3_wallet_address, kyc_verified FROM users WHERE username = $1`, [authorUsername]);
            if (userResult.rowCount === 0) {
                throw { status: 404, message: "El autor de la publicación no existe." };
            }
            const author = userResult.rows[0];
            const authorId = author.id;


            // Verificar si es menor sin tutor
            if (author.is_minor) {
                if (!author.tutor_user_id || author.account_status === 'pending_tutor') {
                    await client.query('ROLLBACK');
                    return res.status(403).json({
                        message: "Por ser menor de edad, necesitas la autorización de un tutor para crear publicaciones. Por favor, agrega un tutor a tu cuenta primero.",
                        requires_tutor: true,
                        is_minor: true
                    });
                }

            }

            // Toda publicación exige KYC del autor, incluidas ventas y donaciones.
            // Una aprobación SQL o la identidad del tutor no sustituye la de su billetera.
            await requirePublicationKyc(author);
            if (beneficiaryUser) await requirePublicationKyc(beneficiaryUser);

            // --- NUEVO: Lógica para calcular la fecha de expiración ---
            let expiresAt = null;
            const days = parseInt(duration_days, 10) || 0;
            const hours = parseInt(duration_hours, 10) || 0;
            const minutes = parseInt(duration_minutes, 10) || 0;

            if (days > 0 || hours > 0 || minutes > 0) {
                expiresAt = new Date();
                expiresAt.setDate(expiresAt.getDate() + days);
                expiresAt.setHours(expiresAt.getHours() + hours);
                expiresAt.setMinutes(expiresAt.getMinutes() + minutes);
            }

            // --- Freno de Solvencia (Pre-autorización) ---
            // Solo aplica a publicaciones tipo 'request' (solicitud de trabajo) en modo normal Web3.
            // En modo pre-lanzamiento, no se generan compromisos RED circulantes ni transferencias Web3 inmediatas.
            const isPreLaunch = settings.pre_launch_mode_enabled === 'true';
            let preAuthLockAmount = null;
            let preAuthCommissionPct = 0;
            let preAuthResponsibleUserId = null;
            if (publicationType === 'request' && !isPreLaunch) {
                const { parseUnits, formatUnits } = require('ethers');
                const toMicroUnits = (val) => {
                    try {
                        const units = parseUnits(String(val ?? '0'), 6);
                        if (units < 0n) throw new Error('Importe negativo');
                        return units;
                    } catch {
                        throw { status: 400, message: 'El importe debe ser válido y tener como máximo seis decimales.' };
                    }
                };
                preAuthCommissionPct = parseFloat(settings.platform_commission_percentage || '0') || 0;
                const commissionBps = BigInt(Math.max(0, Math.round(preAuthCommissionPct * 100)));
                const costUnits = toMicroUnits(cost);
                const costPerTaskUnits = (costUnits * (10000n + commissionBps) + 9999n) / 10000n;
                // Riesgo máximo real por cupos totales:
                // Cada aceptación (incluida una repetición del mismo usuario) descuenta
                // 1 de `available_slots` y `publicationEligibility` bloquea al llegar a 0.
                // `maxRepeat` solo limita cuántos de esos `slots` totales puede tomar un
                // mismo usuario; NO multiplica el total de pagos posibles.
                let totalRiskUnits = costPerTaskUnits * BigInt(slots);

                const { getDebtResponsibleUserById } = require('../services/publicationService');
                const creditScoringService = require('../services/creditScoringService');

                const debtResponsible = await getDebtResponsibleUserById(client, authorId, { useTutor: true });
                preAuthResponsibleUserId = debtResponsible.user_id;
                preAuthLockAmount = formatUnits(totalRiskUnits, 6);
                // FOR UPDATE: Bloqueo pesimista sobre la fila del responsable (o tutor en caso de tutelados)
                // para prevenir doble gasto concurrente. Estándar bancario (ISO 27001).
                const currentRedRes = await client.query(
                    'SELECT red_balance, liquid_blue_balance, web3_wallet_address FROM users WHERE id = $1 FOR UPDATE',
                    [debtResponsible.user_id]
                );
                const userFinRow = currentRedRes.rows[0] || {};
                const currentRedUnits = toMicroUnits(userFinRow.red_balance);
                const liquidBlueUnits = toMicroUnits(userFinRow.liquid_blue_balance);

                // ═══════════════════════════════════════════════════════════════
                // CÁLCULO DE PODER ADQUISITIVO (PRECISIÓN EXACTA 6 DECIMALES):
                // Agrega todas las reservas activas por responsable (incluidos tutelados
                // mediante COALESCE(responsible_user_id, author_id)) y las descuenta
                // sobre la cobertura total elegible sin doble conteo de activos.
                // ═══════════════════════════════════════════════════════════════
                const escrowLockedRes = await client.query(
                    `SELECT COALESCE(SUM(amount_locked), 0) AS total_locked
                     FROM web3_escrow_holds
                     WHERE COALESCE(responsible_user_id, author_id) = $1
                       AND status = 'locked'`,
                    [debtResponsible.user_id]
                );
                let alreadyLockedUnits = toMicroUnits(escrowLockedRes.rows[0]?.total_locked);

                const v6Bridge = require('../services/v6ChainBridge');
                const v6Config = v6Bridge.activeV6Config();
                let totalEligibleUnits;
                if (v6Config) {
                    if (!userFinRow.web3_wallet_address) {
                        throw { status: 412, message: 'Activa tu billetera Web3 antes de publicar una solicitud de pago.' };
                    }
                    const web3Bridge = require('../services/web3BridgeService');
                    if (v6Config.contracts?.SaleTermsV61) {
                        alreadyLockedUnits += await require('../services/termSaleAcceptance').getActiveTermReserveUnits(
                            client, {walletAddress: userFinRow.web3_wallet_address}
                        );
                    }
                    alreadyLockedUnits += await require('../services/buyerCoverageService').getActiveBuyerReserveUnits(
                        client, { walletAddress: userFinRow.web3_wallet_address }
                    );
                    const onChainAudit = await web3Bridge.getUserAuditDetailed(userFinRow.web3_wallet_address, 0, 1, 'latest');
                    if (!onChainAudit?.success) {
                        throw { status: 503, message: 'No se pudo confirmar tu capacidad on-chain en V6. Intenta nuevamente.' };
                    }
                    if (onChainAudit.credit?.paymentCapacity == null || !onChainAudit.paymentTerms) {
                        throw { status: 503, message: 'No se pudo verificar la capacidad de pago y comisión vigentes de V6.' };
                    }
                    totalEligibleUnits = toMicroUnits(onChainAudit.credit.paymentCapacity);
                    const feeBps = BigInt(onChainAudit.paymentTerms.commissionBps);
                    if (feeBps < 0n || feeBps > 10000n) throw { status: 503, message: 'Comisión V6 no verificable.' };
                    if (costUnits > toMicroUnits(onChainAudit.paymentTerms.maxPayment)) {
                        throw { status: 402, message: 'El importe por tarea supera el máximo de pago del protocolo.' };
                    }
                    // Same per-payment integer division as PaymentEngine. Parking
                    // is eligible for paired burning; matured commitments settle first.
                    // Multiplicar solo por `slots` (tope global de aceptaciones reales;
                    // `maxRepeat` limita únicamente cuántas veces puede repetir un mismo usuario).
                    totalRiskUnits = (costUnits + costUnits * feeBps / 10000n) * BigInt(slots);
                    preAuthLockAmount = formatUnits(totalRiskUnits, 6);
                    preAuthCommissionPct = Number(feeBps) / 100;
                } else {
                    const scoreLimitUnits = toMicroUnits(await creditScoringService.calculateUserScore(debtResponsible.user_id));
                    const grossCreditUnits = scoreLimitUnits > currentRedUnits ? (scoreLimitUnits - currentRedUnits) : 0n;
                    totalEligibleUnits = grossCreditUnits + liquidBlueUnits;
                }

                const totalAvailableUnits = totalEligibleUnits > alreadyLockedUnits
                    ? (totalEligibleUnits - alreadyLockedUnits)
                    : 0n;

                // El usuario puede publicar si tiene suficiente capacidad confirmada
                // (descontando lo que ya tiene bloqueado en otras publicaciones activas).
                if (totalRiskUnits > totalAvailableUnits) {
                    const riskFmt = Number(formatUnits(totalRiskUnits, 6)).toFixed(4);
                    const availFmt = Number(formatUnits(totalAvailableUnits, 6)).toFixed(2);
                    const lockedFmt = Number(formatUnits(alreadyLockedUnits, 6)).toFixed(2);
                    throw { status: 402, message: `Fondos Insuficientes para publicar. Esta tarea requiere garantizar ${riskFmt} BLUE/RED. Tu capacidad disponible confirmada es ${availFmt} (ya tienes ${lockedFmt} bloqueados en otras publicaciones).` };
                }
            }
            // ----------------------------------------------------

            const sql = `
                        INSERT INTO publications
                            (title, description, blue_cost, base_blue_cost, is_sell_post, author_id, available_slots, auto_approve, category, expires_at, allow_repeat_participation, max_repeat_per_user, repeat_cooldown_hours, show_preflight_modal, goal_amount, beneficiary_referral_code, image_urls, requires_evidence, is_booster_task)
                        VALUES
                            ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
                        RETURNING id
                    `;
            const result = await client.query(sql, [
                title,
                description,
                cost,
                cost,
                isSellPost,
                authorId,
                slots,
                !!autoApprove,
                publicationType,
                expiresAt,
                allowRepeat,
                maxRepeat,
                repeatCooldown,
                !!req.body.show_preflight_modal,
                goal,
                beneficiaryUser ? beneficiaryUser.referral_code : null,
                urlsToSave,
                demandsEvidence,
                isPreLaunch
            ]);
            if(selected){
                if(isPreLaunch || require('ethers').parseUnits(String(cost),6)!==BigInt(selected.priceUnits))
                    throw {status:409,message:'No se puede registrar la venta con estas condiciones.'};
                await client.query('UPDATE publications SET sale_terms=$1 WHERE id=$2',[selected,result.rows[0].id]);
            }

            await logAuditEvent(client, req, {
                eventType: 'publication.created',
                actorUsername: authorUsername,
                publicationId: result.rows[0].id,
                category: publicationType,
                metadata: {
                    blue_cost: cost,
                    available_slots: slots,
                    auto_approve: !!autoApprove,
                    allow_repeat_participation: allowRepeat,
                    max_repeat_per_user: maxRepeat,
                    repeat_cooldown_hours: repeatCooldown,
                    expires_at: expiresAt ? expiresAt.toISOString() : null
                }
            });

            // ═══════════════════════════════════════════════════════════════
            // ESCROW WEB3: Bloquear fondos al momento de crear la publicación.
            // Se ejecuta DENTRO de la transacción principal (antes del COMMIT)
            // para eliminar la ventana de race condition donde un segundo
            // request podría leer escrow = 0 entre el COMMIT y el INSERT.
            // La FK a publications(id) funciona porque la publicación ya fue
            // insertada en esta misma transacción (aún no commiteada).
            // Solo aplica en modo Web3 real (NO en pre-lanzamiento).
            // ═══════════════════════════════════════════════════════════════
            if (publicationType === 'request' && !isPreLaunch && cost > 0 && preAuthLockAmount && preAuthResponsibleUserId) {
                // Insertar el bloqueo de fondos en la tabla web3_escrow_holds reutilizando exactamente
                // el importe de 6 decimales y el responsable validados en la pre-autorización (cero deriva flotante).
                await client.query(
                    `INSERT INTO web3_escrow_holds
                        (publication_id, author_id, responsible_user_id, amount_locked, commission_rate_locked, status)
                     VALUES ($1, $2, $3, $4, $5, 'locked')`,
                    [result.rows[0].id, authorId, preAuthResponsibleUserId, preAuthLockAmount, preAuthCommissionPct]
                );
                console.log(`[ESCROW WEB3] ✅ Bloqueados ${Number(preAuthLockAmount).toFixed(4)} BLUE/RED para publicación #${result.rows[0].id}`);
            }

            await client.query('COMMIT');
            console.log(`[ROUTE DIAGNOSTIC] ✅ Transacción de publicación confirmada. ID: ${result.rows[0].id}`);

            res.status(201).json({ message: "Publicación creada exitosamente.", publicationId: result.rows[0].id,
                ...(selected?{saleTerm:{quoteId:selected.quoteId,extensionDays:selected.extensionDays}}:{}) });

            // No se envía push masivo (broadcast) por publicaciones de usuarios para evitar spam.
            // Las alertas por categoría/preferencia se implementarán como opt-in (ver docs/IMPROVEMENTS.md, Sección 9).
            console.log(`[ROUTE DIAGNOSTIC] Publicación ${result.rows[0].id} creada (sin broadcast push masivo).`);

        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error al guardar la publicación:", error);
            res.status(error.status || 500).json({ requires_kyc:error.requires_kyc===true,code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error interno del servidor." });
        } finally {
            client.release();
        }
    });

    // Ruta para obtener publicaciones activas (y opcionalmente las que el usuario ha ocultado)
    router.get('/publications/active', async (req, res) => {
        // Extraemos 'user', 'search', 'filter' y los parámetros opcionales de filtro/orden/paginación.
        const {
            user: requestingUser,
            search,
            filter,
            category,
            sort,
            limit: rawLimit,
            offset: rawOffset,
            includeMeta
        } = req.query;

        // Validación estricta del parámetro requerido para la consulta.
        if (!requestingUser) return res.status(400).json({ message: "Es necesario especificar un usuario." });

        // Evaluamos si el filtro solicitado es específicamente para publicaciones ocultas.
        const isHiddenFilter = filter === 'hidden';

        // Zero-Trust (Cierre P1 IDOR): solo confiamos en el usuario de sesión verificado por JWT.
        // Si no coincide con req.query.user, no se exponen datos privados ni ocultos de terceros.
        const verifiedUser = await resolveVerifiedJwtUsername(req, pool);
        const isVerifiedSelf = Boolean(
            verifiedUser &&
            String(verifiedUser).toLowerCase() === String(requestingUser).toLowerCase()
        );

        if (isHiddenFilter && !isVerifiedSelf) {
            return res.status(401).json({ message: "Inicia sesión para ver tus publicaciones ocultas." });
        }

        // Identidad efectiva para la consulta SQL ($1): cadena vacía si no hay sesión verificada,
        // devolviendo únicamente publicaciones públicas activas (sin participants ni ventas dirigidas).
        const effectiveQueryUser = isVerifiedSelf ? verifiedUser : '';

        // Allowlist estricta de paginación (previene descargas masivas y offsets inválidos).
        const parsedLimit = Number.parseInt(String(rawLimit ?? ''), 10);
        const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, 200) : 200;
        const parsedOffset = Number.parseInt(String(rawOffset ?? ''), 10);
        const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

        // Allowlist estricta de categoría/filtro aplicado ANTES de LIMIT/OFFSET.
        const ALLOWED_CATEGORIES = new Set(['all', 'sell', 'request', 'donation', 'mine', 'pending']);
        const normalizedCategory = typeof category === 'string' && ALLOWED_CATEGORIES.has(category)
            ? category
            : 'all';

        // Si un cliente solicita filtros estrictamente personales sin sesión verificada, responder 401 sin exponer datos.
        if ((normalizedCategory === 'mine' || normalizedCategory === 'pending') && !isVerifiedSelf) {
            return res.status(401).json({ message: "Inicia sesión para ver tus publicaciones." });
        }

        // Estándar de Ciberseguridad: La consulta SQL se arma dinámicamente seleccionando 
        // una de dos opciones estáticas pre-codificadas en Javascript.
        const hiddenSubquery = isHiddenFilter
            ? `p.id IN (SELECT hp.publication_id FROM hidden_publications hp WHERE hp.hider_username = $1)`
            : `p.id NOT IN (SELECT hp.publication_id FROM hidden_publications hp WHERE hp.hider_username = $1)`;

        // Cargar configuración de pre-lanzamiento y usuario institucional de la plataforma
        const settingsRes = await pool.query(`SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('pre_launch_mode_enabled', 'platform_username')`);
        const settingsMap = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
        const preLaunchMode = settingsMap.pre_launch_mode_enabled === 'true';
        const platformUser = (settingsMap.platform_username || process.env.PLATFORM_USERNAME || 'Plataforma WintonCoin').toLowerCase();

        // Parámetros seguros para la consulta SQL parametrizada.
        const queryParams = [effectiveQueryUser];
        let searchCondition = "";

        // Sanitización y armado dinámico de la búsqueda (longitud acotada + comodines ILIKE escapados).
        if (typeof search === 'string' && search.trim()) {
            const escapedSearch = search.trim().slice(0, 100).replace(/[\\%_]/g, '\\$&');
            searchCondition = ` AND (p.title ILIKE $${queryParams.length + 1} ESCAPE '\\' OR p.description ILIKE $${queryParams.length + 1} ESCAPE '\\' OR u.username ILIKE $${queryParams.length + 1} ESCAPE '\\')`;
            queryParams.push(`%${escapedSearch}%`);
        }

        // Filtro por categoría/estado (solo fragmentos SQL estáticos allowlisted, cero interpolación de usuario).
        let categoryCondition = "";
        if (!isHiddenFilter) {
            if (normalizedCategory === 'sell') {
                categoryCondition = ` AND (COALESCE(p.is_sell_post, FALSE) = TRUE OR p.category = 'sell') AND p.category <> 'donation'`;
            } else if (normalizedCategory === 'request') {
                categoryCondition = ` AND COALESCE(p.is_sell_post, FALSE) = FALSE AND COALESCE(p.category, 'request') <> 'donation' AND COALESCE(p.category, 'request') <> 'sell'`;
            } else if (normalizedCategory === 'donation') {
                categoryCondition = ` AND p.category = 'donation'`;
            } else if (normalizedCategory === 'mine') {
                categoryCondition = ` AND u.username = $1`;
            } else if (normalizedCategory === 'pending') {
                categoryCondition = ` AND (
                    EXISTS (
                        SELECT 1 FROM publication_acceptances pa_pend
                        WHERE pa_pend.publication_id = p.id
                          AND pa_pend.acceptor_username = $1
                          AND pa_pend.status IN ('approved', 'pending_approval', 'completed')
                    )
                    OR (
                        u.username = $1 AND EXISTS (
                            SELECT 1 FROM publication_acceptances pa_auth
                            WHERE pa_auth.publication_id = p.id
                              AND pa_auth.status IN ('approved', 'pending_approval', 'completed')
                        )
                    )
                )`;
            }
        }

        // REGLA PROTOCOLAR FINTECH:
        let preLaunchFilterCondition = "";
        if (!preLaunchMode) {
            const platformParamIdx = queryParams.length + 1;
            preLaunchFilterCondition = ` AND NOT (LOWER(u.username) IN ($${platformParamIdx}, 'plataforma', 'wintoncoin', 'plataforma wintoncoin') AND p.is_booster_task = FALSE)`;
            queryParams.push(platformUser);
        }

        // Allowlist estricta de ordenamiento con desempate determinista por p.id
        // para garantizar paginación sin pérdidas ni duplicados ante fechas/valores empatados.
        const ORDER_BY_MAP = {
            recent: 'p.created_at DESC, p.id DESC',
            oldest: 'p.created_at ASC, p.id ASC',
            reward_desc: 'COALESCE(p.blue_cost, p.goal_amount, 0) DESC, p.created_at DESC, p.id DESC',
            reward_asc: 'COALESCE(p.blue_cost, p.goal_amount, 0) ASC, p.created_at DESC, p.id DESC',
            rating_desc: 'COALESCE(u.average_rating, 0) DESC, COALESCE(u.ratings_count, 0) DESC, p.created_at DESC, p.id DESC'
        };
        const orderByClause = (typeof sort === 'string' && Object.hasOwn(ORDER_BY_MAP, sort))
            ? ORDER_BY_MAP[sort]
            : ORDER_BY_MAP.recent;

        const whereClause = `
                WHERE
                    ${hiddenSubquery}
                    AND p.deleted_at IS NULL
                    AND COALESCE(p.is_paused, FALSE) = FALSE
                    AND NOT (
                        (
                            COALESCE(p.allow_repeat_participation, FALSE) = FALSE
                            AND EXISTS (
                                SELECT 1
                                FROM publication_acceptances pa_done
                                WHERE pa_done.publication_id = p.id
                                  AND pa_done.acceptor_username = $1
                                  AND pa_done.status = 'confirmed_paid'
                            )
                        )
                        OR
                        (
                            COALESCE(p.allow_repeat_participation, FALSE) = TRUE
                            AND p.max_repeat_per_user IS NOT NULL
                            AND (
                                SELECT COUNT(*)
                                FROM publication_acceptances pa_done
                                WHERE pa_done.publication_id = p.id
                                  AND pa_done.acceptor_username = $1
                                  AND pa_done.status = 'confirmed_paid'
                            ) >= p.max_repeat_per_user
                        )
                        OR
                        (
                            COALESCE(p.allow_repeat_participation, FALSE) = TRUE
                            AND p.repeat_cooldown_hours IS NOT NULL
                            AND p.repeat_cooldown_hours > 0
                            AND EXISTS (
                                SELECT 1
                                FROM publication_acceptances pa_cool
                                WHERE pa_cool.publication_id = p.id
                                  AND pa_cool.acceptor_username = $1
                                  AND pa_cool.status = 'confirmed_paid'
                                  AND (pa_cool.paid_recorded_at IS NULL OR pa_cool.paid_recorded_at > NOW() - (p.repeat_cooldown_hours * INTERVAL '1 hour'))
                            )
                            AND (
                                p.max_repeat_per_user IS NULL
                                OR (
                                    SELECT COUNT(*)
                                    FROM publication_acceptances pa_max
                                    WHERE pa_max.publication_id = p.id
                                      AND pa_max.acceptor_username = $1
                                      AND pa_max.status = 'confirmed_paid'
                                ) < p.max_repeat_per_user
                            )
                        )
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM publication_acceptances pa_rej
                        WHERE pa_rej.publication_id = p.id
                          AND pa_rej.acceptor_username = $1
                          AND pa_rej.status = 'rejected'
                    )
                    AND (
            (
                p.is_quick_sale = false 
                AND (p.target_username IS NULL OR p.target_username = $1)
                AND (
                    (p.available_slots > 0 AND (p.expires_at IS NULL OR p.expires_at > NOW()))
                    OR 
                    (u.username = $1 AND EXISTS (SELECT 1 FROM publication_acceptances pa WHERE pa.publication_id = p.id AND pa.status != 'confirmed_paid'))
                    OR 
                    (p.id IN (SELECT pa.publication_id FROM publication_acceptances pa WHERE pa.acceptor_username = $1 AND pa.status != 'confirmed_paid'))
                )
            )
            OR
            (
                p.is_quick_sale = true 
                AND (p.target_username = $1 OR u.username = $1)
                AND p.available_slots > 0 
                AND p.expires_at IS NOT NULL AND p.expires_at > NOW()
            )
        )
                    ${searchCondition}
                    ${categoryCondition}
                    ${preLaunchFilterCondition}
        `;

        const countSql = `
                SELECT COUNT(*)::int AS total
                FROM publications p
                JOIN users u ON p.author_id = u.id
                ${whereClause}
        `;

        // Pedimos limit + 1 para saber con certeza si existen más filas incluso si falla countSql.
        const dataParams = [...queryParams, limit + 1, offset];
        const limitParamIdx = queryParams.length + 1;
        const offsetParamIdx = queryParams.length + 2;

        // Estructura de consulta SQL optimizada con índices y subqueries.
        const sql = `
                SELECT
            p.id, p.title, p.description, p.blue_cost, p.base_blue_cost, p.created_at, p.status, p.category,
            p.is_booster_task, p.is_sell_post, p.available_slots,
            (p.available_slots + COALESCE((
                SELECT COUNT(*)::int
                FROM publication_acceptances pa_count
                WHERE pa_count.publication_id = p.id
                AND pa_count.status NOT IN ('rejected', 'cancelled')
            ), 0)) as total_slots,
            p.expires_at, p.allow_repeat_participation, p.max_repeat_per_user, p.repeat_cooldown_hours,
            p.goal_amount, p.current_amount, p.image_urls, p.requires_evidence,
                    u.username as author_username,
            u.average_rating as author_average_rating,
            u.ratings_count as author_ratings_count,
                    (
                        SELECT pa.status
                        FROM publication_acceptances pa
                        WHERE pa.publication_id = p.id AND pa.acceptor_username = $1
                        ORDER BY created_at DESC LIMIT 1
                    ) as user_acceptance_status,
                    (
                        SELECT COUNT(*)
                        FROM publication_acceptances pa
                        WHERE pa.publication_id = p.id
                        AND pa.acceptor_username = $1
                        AND pa.status = 'confirmed_paid'
                    ) as successful_participations,
                    (CASE
                        WHEN u.username = $1 THEN (
                            SELECT json_agg(json_build_object(
                                'username', participant_user.username,
                                'status', pa.status,
                                'accepted_at', pa.created_at,
                                'blue_cost', pa.blue_cost,
                                'average_rating', participant_user.average_rating,
                                'ratings_count', participant_user.ratings_count
                            ) ORDER BY pa.created_at)
                            FROM publication_acceptances pa
                            JOIN users participant_user ON pa.acceptor_username = participant_user.username
                            WHERE pa.publication_id = p.id
                        )
                        ELSE NULL
                    END) as participants
                FROM
                    publications p
                JOIN
                    users u on p.author_id = u.id
                ${whereClause}
                        ORDER BY
                            ${orderByClause}
                        LIMIT $${limitParamIdx}
                        OFFSET $${offsetParamIdx}
                    `;

        try {
            const result = await pool.query(sql, dataParams);
            const pageHasMore = result.rows.length > limit;
            const pageRows = pageHasMore ? result.rows.slice(0, limit) : result.rows;
            let total = null;
            if (includeMeta === '1' || pageHasMore || offset > 0) {
                try {
                    const countRes = await pool.query(countSql, queryParams);
                    const parsedTotal = Number(countRes?.rows?.[0]?.total);
                    if (Number.isFinite(parsedTotal) && parsedTotal >= 0) total = parsedTotal;
                } catch (countError) {
                    console.warn('[PUBLICATIONS] Error al calcular total de publicaciones activas:', countError?.message || countError);
                    total = null;
                }
            }
            if (total === null) {
                total = offset + pageRows.length + (pageHasMore ? 1 : 0);
            }
            const hasMore = pageHasMore || (offset + pageRows.length < total);
            res.set('X-Total-Count', String(total));

            const boosterService = require('../services/boosterService');
            const currentMultiplierInfo = await boosterService.calculateMultipliedAmount(1);
            const activeMultiplier = currentMultiplierInfo.multiplier || 1.0;
            const activeStageName = currentMultiplierInfo.stageName || 'Sin etapa activa';

            // REGLA PROTOCOLAR (DEFENSE IN DEPTH):
            // Si el modo pre-lanzamiento está desactivado, excluimos cualquier publicación
            // institucional de la plataforma que no sea explícitamente is_booster_task = TRUE.
            const visibleRows = pageRows.filter(p => {
                if (!preLaunchMode) {
                    const authorLower = (p.author_username || '').toLowerCase();
                    const isPlatformPub = authorLower === platformUser || authorLower === 'plataforma' || authorLower === 'wintoncoin' || authorLower === 'plataforma wintoncoin';
                    if (isPlatformPub && !p.is_booster_task) {
                        return false;
                    }
                }
                return true;
            });

            // AUDITORÍA FINTECH: Garantizar coherencia inmutable entre la consulta del feed y el pago final.
            const publications = visibleRows.map(p => {
                const { baseCost, multiplierUsed, finalBlueCost, isBoosterTx } = calculatePublicationEffectiveCost(p, preLaunchMode, activeMultiplier);
                const authorLower = (p.author_username || '').toLowerCase();
                const isPlatformPub = authorLower === platformUser || authorLower === 'plataforma' || authorLower === 'wintoncoin' || authorLower === 'plataforma wintoncoin';
                const isOffChainPlatformTask = isPlatformPub && !!p.is_booster_task;
                const requiresKycToAccept = !preLaunchMode && !isOffChainPlatformTask;

                return {
                    ...p,
                    base_blue_cost: baseCost,
                    current_multiplier: multiplierUsed,
                    current_stage_name: activeStageName,
                    blue_cost: finalBlueCost,
                    is_booster_tx: isBoosterTx,
                    requires_kyc_to_accept: requiresKycToAccept,
                    participants: p.participants || [],
                };
            });
            if (includeMeta === '1') {
                return res.status(200).json({ publications, total, hasMore, limit, offset });
            }
            res.status(200).json(publications);
        } catch (error) {
            console.error("Error al obtener las publicaciones activas:", error);
            return res.status(500).json({ message: "Error interno del servidor." });
        }
    });

    // NUEVO: Endpoint para crear una Venta Rápida
    router.post('/api/quick-sale', requireAcceptedLegalByUsernameField(['authorUsername']), async (req, res) => {
        let { title, amount, authorUsername, targetUsername } = req.body;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // 0. VERIFICAR PERMISO GLOBAL Y MODO PRE-LANZAMIENTO
            const settingsResult = await client.query("SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('allow_quick_sale_publications', 'pre_launch_mode_enabled')");
            const settings = settingsResult.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});

            if (settings.pre_launch_mode_enabled === 'true') {
                throw { status: 403, message: "La creación de Ventas Rápidas está desactivada durante la fase de pre-lanzamiento." };
            }

            const allowQuickSale = settings.allow_quick_sale_publications === 'true';
            if (!allowQuickSale) {
                throw { status: 403, message: "La creación de Ventas Rápidas está desactivada temporalmente." };
            }

            // 1. Validaciones de entrada básicas
            if (!amount || !authorUsername) {
                throw { status: 400, message: "Faltan datos requeridos: el monto y el autor son obligatorios." };
            }

            // Si el título viene vacío, se le asigna un valor por defecto.
            if (!title || title.trim() === '') {
                title = 'Venta Rápida';
            }

            const cost = parseFloat(String(amount).replace(',', '.'));
            if (isNaN(cost) || cost <= 0) {
                throw { status: 400, message: "El monto debe ser un número positivo." };
            }

            // Sanitización simple del título para prevenir XSS básico.
            const sanitizedTitle = title.replace(/</g, "&lt;").replace(/>/g, "&gt;");

            // 2. Verificar que el autor existe y obtener su ID
            const authorResult = await client.query('SELECT id, web3_wallet_address FROM users WHERE username = $1', [authorUsername]);
            if (authorResult.rowCount === 0) {
                throw { status: 404, message: 'El usuario autor no existe.' };
            }
            await requirePublicationKyc(authorResult.rows[0]);
            const authorId = authorResult.rows[0].id;

            // 3. (OPCIONAL) Verificar que el comprador objetivo existe, si se especificó
            if (targetUsername && targetUsername.trim() !== '') {
                if (targetUsername === authorUsername) {
                    throw { status: 400, message: 'No puedes crearte una venta rápida a ti mismo.' };
                }
                const targetUserResult = await client.query('SELECT id FROM users WHERE username = $1', [targetUsername]);
                if (targetUserResult.rowCount === 0) {
                    throw { status: 404, message: 'El usuario comprador especificado no existe.' };
                }
            }

            // 4. Crear la publicación de Venta Rápida
            const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutos desde ahora

            const insertQuery = `
            INSERT INTO publications 
            (author_id, title, description, blue_cost, status, is_sell_post, is_quick_sale, target_username, expires_at, category) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) 
            RETURNING id;
        `;
            const values = [
                authorId,
                sanitizedTitle,
                'Venta Rápida', // Descripción genérica
                cost,
                'open',       // Estado inicial
                true,         // Es un post de venta
                true,         // Es una Venta Rápida
                targetUsername && targetUsername.trim() !== '' ? targetUsername.trim() : null,
                expiresAt,
                'sell'        // Categoría
            ];

            const publicationResult = await client.query(insertQuery, values);
            const newPublicationId = publicationResult.rows[0].id;

            await logAuditEvent(client, req, {
                eventType: 'quick_sale.created',
                actorUsername: authorUsername,
                targetUsername: targetUsername && targetUsername.trim() !== '' ? targetUsername.trim() : null,
                publicationId: newPublicationId,
                category: 'quick_sale',
                metadata: {
                    amount: cost,
                    expires_at: expiresAt.toISOString()
                }
            });

            await client.query('COMMIT');

            // 5. Devolver el ID de la nueva publicación para generar el QR
            res.status(201).json({
                message: 'Venta Rápida creada con éxito.',
                publicationId: newPublicationId
            });

        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('Error al crear la Venta Rápida:', error);
            res.status(error.status || 500).json({ requires_kyc:error.requires_kyc===true,code:error.code,operationId:error.operationId,state:error.state,message: error.message || 'Error interno del servidor.' });
        } finally {
            client.release();
        }
    });

    // NUEVO: Endpoint para PAGAR una Venta Rápida
    router.post('/api/quick-sale/:id/pay', requireAcceptedLegalByUsernameField(['buyerUsername']), async (req, res) => {
        const { id } = req.params;
        const { buyerUsername, pin, expectedFeeBps } = req.body;

        if (!buyerUsername) {
            return res.status(400).json({ message: "Se requiere el nombre de usuario del comprador." });
        }

        // Pre-consulta on-chain V6 FUERA de la transacción SQL (evita retener locks durante RPC)
        const buyerCoverageService = require('../services/buyerCoverageService');
        const quickSalePrefetch = await buyerCoverageService.prefetchBuyerAuditForUsername(pool, buyerUsername);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query("SET LOCAL lock_timeout = '2s'");

            // 1. Obtener los datos de la publicación y bloquear solo la fila de `publications` (OF p evita deadlock AB-BA en users)
            const pubResult = await client.query(
                `SELECT p.*, u.username as author_username 
             FROM publications p
             JOIN users u ON p.author_id = u.id
             WHERE p.id = $1 FOR UPDATE OF p`,
                [id]
            );

            if (pubResult.rowCount === 0) {
                throw { status: 404, message: "Venta Rápida no encontrada." };
            }
            const publication = pubResult.rows[0];

            // Verificar si el comprador es menor sin tutor
            const buyerResult = await client.query(
                `SELECT id, is_minor, tutor_user_id, account_status FROM users WHERE username = $1`,
                [buyerUsername]
            );

            if (buyerResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: "Usuario comprador no encontrado." });
            }

            const buyer = buyerResult.rows[0];

            // Verificar si es menor sin tutor (las ventas rápidas generan deuda RED)
            if (buyer.is_minor && (!buyer.tutor_user_id || buyer.account_status === 'pending_tutor')) {
                await client.query('ROLLBACK');
                return res.status(403).json({
                    message: "Por ser menor de edad, necesitas la autorización de un tutor para realizar pagos que generen compromisos RED. Por favor, agrega un tutor a tu cuenta primero.",
                    requires_tutor: true,
                    is_minor: true
                });
            }

            // --- INICIO DE LAS VALIDACIONES DE PAGO CRÍTICAS ---

            // a. ¿Es realmente una Venta Rápida?
            if (!publication.is_quick_sale) {
                throw { status: 400, message: "Esta acción solo es válida para Ventas Rápidas." };
            }

            // b. ¿Ya ha sido pagada o está cerrada?
            if (publication.status !== 'open') {
                throw { status: 400, message: "Esta venta ya no está disponible para pago." };
            }

            // c. ¿Ha expirado?
            const hasExpired = publication.expires_at && new Date(publication.expires_at) < new Date();
            if (hasExpired) {
                throw { status: 400, message: "Esta Venta Rápida ha expirado." };
            }

            // d. ¿El comprador es el vendedor?
            if (publication.author_username === buyerUsername) {
                throw { status: 400, message: "No puedes comprar tu propia venta." };
            }

            // e. Si es una venta dirigida, ¿es el comprador correcto?
            if (publication.target_username && publication.target_username !== buyerUsername) {
                throw { status: 403, message: "No tienes permiso para comprar esta venta." };
            }

            // --- FIN DE VALIDACIONES ---

            // 2. Obtener configuración del sistema (pre-lanzamiento, comisiones, etc.)
            const settingsResult = await client.query(`
            SELECT setting_key, setting_value 
            FROM app_settings 
            WHERE setting_key IN ('pre_launch_mode_enabled', 'debt_cycle_days', 'debt_cycle_hours', 'debt_cycle_minutes', 'blue_escrow_days', 'blue_escrow_hours', 'blue_escrow_minutes', 'platform_commission_percentage')
        `);
            const settings = {};
            settingsResult.rows.forEach(row => {
                settings[row.setting_key] = row.setting_value;
            });
            const preLaunchMode = settings.pre_launch_mode_enabled === 'true';

            // 3. Validar cobertura neta del comprador en Venta Rápida descontando reservas activas
            //    (tareas + ventas a plazo + compras pendientes) para impedir bypass de reservas (AG-12).
            await buyerCoverageService.verifyBuyerCoverageForAcceptance(client, {
                pub: { ...publication, category: 'sell', is_sell_post: true },
                acceptor: buyer,
                lockedRewardAmount: publication.blue_cost,
                preLaunchMode,
                prefetchedAudit: quickSalePrefetch
            });

            // 4. Procesar el pago usando la misma lógica que las otras publicaciones (cumple reglas económicas)
            // Esto crea tokens RED/BLUE según las reglas, no transfiere tokens existentes
            const cost = parseFloat(publication.blue_cost);
            const sellerUsername = publication.author_username;

            // Crear un objeto acceptance similar al que usa processDirectPaymentCompletion
            // AUDITORÍA FINTECH: Se incluye 'is_booster_task' para propagar correctamente el flag al motor de pagos.
            const acceptance = {
                blue_cost: cost,
                title: publication.title,
                author_username: sellerUsername,
                acceptance_id: null, // No hay acceptance para venta rápida
                category: 'sell',
                completerUsername: buyerUsername,
                is_booster_task: !!publication.is_booster_task
            };

            // Procesar el pago según las reglas económicas
            acceptance.expectedFeeBps=expectedFeeBps;
            const result = await processDirectPaymentCompletion(client, acceptance, id, preLaunchMode, settings, pin);

            // 4. Actualizar el estado de la publicación a 'completed'
            await client.query(`UPDATE publications SET status = 'completed', available_slots = 0 WHERE id = $1`, [id]);

            // 5. Crear notificación para el vendedor
            const notificationMessage = `¡Venta Rápida completada! ${buyerUsername} ha pagado por tu publicación: "${publication.title}".`;
            await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [sellerUsername, notificationMessage]);

            await logAuditEvent(client, req, {
                eventType: 'quick_sale.paid',
                actorUsername: buyerUsername,
                targetUsername: sellerUsername,
                publicationId: parseInt(id, 10),
                category: 'quick_sale',
                metadata: {
                    amount: cost,
                    publication_title: publication.title
                }
            });

            await client.query('COMMIT');

            // ═══════════════════════════════════════════════════════════════
            // OUTBOX PATTERN: DB Confirmada Exitosamente.
            // ═══════════════════════════════════════════════════════════════
            if (result && result.web3IntentId) {
                await pool.query(
                    `UPDATE web3_pending_transactions SET status = 'fully_resolved', resolved_at = NOW() WHERE id = $1`,
                    [result.web3IntentId]
                );
            }

            res.status(200).json({ message: result.message || "Pago realizado con éxito." });

        } catch (error) {
            await client.query('ROLLBACK');
            if (error?.code === 'INSUFFICIENT_BUYER_COVERAGE' || error?.code === 'INSUFFICIENT_BUYER_COVERAGE_OVERDUE' || error?.code === 'PAYMENT_LIMIT_EXCEEDED') {
                try {
                    await logAuditEvent(pool, req, {
                        eventType: 'publication.quick_sale_blocked_insufficient_coverage',
                        actorUsername: buyerUsername,
                        publicationId: parseInt(id, 10),
                        category: 'sell',
                        metadata: { code: error.code, details: error.details || null }
                    });
                } catch (auditErr) {
                    console.error('[QUICK-SALE] No se pudo registrar auditoría de cobertura insuficiente:', auditErr.message);
                }
            }
            console.error(`Error al procesar el pago de la Venta Rápida ${id}:`, error);
            res.status(error.status || 500).json({
                code: error.code,
                operationId: error.operationId,
                state: error.state,
                requires_wallet: error.requires_wallet === true || undefined,
                details: error.details,
                message: error.message || "Error crítico en la transacción."
            });
        } finally {
            client.release();
        }
    });

    // Ruta para Aceptar una publicación
    router.post('/publications/:id/accept', requireAcceptedLegalByUsernameField(['acceptorUsername']), async (req, res) => {
        const { id } = req.params;
        const { acceptorUsername, donationAmount, pin, expectedFeeBps, paymentRequestId } = req.body;

        // Pre-consulta on-chain V6 FUERA del lock SQL (estándar anti-deadlock / pool-safe)
        const buyerCoverageService = require('../services/buyerCoverageService');
        const prefetchedBuyerAudit = await buyerCoverageService.prefetchBuyerAuditForUsername(pool, acceptorUsername);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query("SET LOCAL lock_timeout = '2s'");

            // 1. Verificar existencia del aceptador
            const acceptorResult = await client.query(
                `SELECT id, is_minor, tutor_user_id, account_status, web3_wallet_address, kyc_verified FROM users WHERE username = $1`,
                [acceptorUsername]
            );

            if (acceptorResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: "Usuario no encontrado." });
            }
            const acceptor = acceptorResult.rows[0];

            // 2. Verificar existencia y estado de la publicación
            const pubResult = await client.query(
                `SELECT p.* FROM publications p
                 WHERE p.id = $1 AND p.deleted_at IS NULL FOR UPDATE OF p`,
                [id]
            );
            const pub = pubResult.rows[0];

            if (!pub) {
                throw { status: 404, message: "La publicación ya no existe o ha sido eliminada." };
            }
            // Keep the author stable without serializing independent tasks.
            // Opposite donations must lock both participants in the same order.
            const author = pub.category === 'donation'
                ? await client.query(`WITH participants AS (
                      SELECT id, username FROM users WHERE id IN ($1, $2) ORDER BY id FOR UPDATE
                  ) SELECT username FROM participants WHERE id = $1
                    AND EXISTS (SELECT 1 FROM participants WHERE id = $2 AND username = $3)`,
                  [pub.author_id, acceptor.id, acceptorUsername])
                : pub.category === 'sell' || pub.is_sell_post
                    ? await client.query('SELECT username FROM users WHERE id = $1', [pub.author_id])
                    : await client.query('SELECT username FROM users WHERE id = $1 FOR SHARE', [pub.author_id]);
            if (!author.rows[0]) throw {status:404, message:'Autor no disponible.'};
            pub.author_username = author.rows[0].username;
            if (pub.author_username === acceptorUsername) {
                throw { status: 400, message: "No puedes aceptar o donar a tu propia publicación." };
            }
            if (pub.is_paused) {
                throw { status: 400, message: "Esta publicación está pausada temporalmente." };
            }

            // Cargar configuraciones para el procesamiento de tokens y modo operativo
            const settingsResult = await client.query(`
                SELECT setting_key, setting_value 
                FROM app_settings 
                WHERE setting_key IN ('pre_launch_mode_enabled', 'platform_username', 'debt_cycle_days', 'debt_cycle_hours', 'debt_cycle_minutes', 'blue_escrow_days', 'blue_escrow_hours', 'blue_escrow_minutes', 'platform_commission_percentage')
            `);
            const settings = settingsResult.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
            const preLaunchMode = settings.pre_launch_mode_enabled === 'true';

            // REGLA PROTOCOLAR FINTECH:
            // Si el modo pre-lanzamiento está DESACTIVADO (modo normal Web3 / Blockchain):
            // Las publicaciones de la plataforma que no sean tareas de impulsor (is_booster_task = false)
            // quedan en pausa y no pueden aceptarse para proteger la paridad en la blockchain.
            const platformUser = (settings.platform_username || process.env.PLATFORM_USERNAME || 'Plataforma WintonCoin').toLowerCase();
            const authorLower = (pub.author_username || '').toLowerCase();
            const isPlatformPub = authorLower === platformUser || authorLower === 'plataforma' || authorLower === 'wintoncoin' || authorLower === 'plataforma wintoncoin';
            if (!preLaunchMode && isPlatformPub && !pub.is_booster_task) {
                throw { status: 400, message: "Esta publicación de pre-lanzamiento se encuentra en pausa temporalmente mientras la plataforma opera en modo blockchain." };
            }

            // === FRENO REGULATORIO FINTECH & AML: EXIGENCIA DE KYC PARA TAREAS ON-CHAIN ===
            // Regla Canónica de Cumplimiento:
            // Si el modo pre-lanzamiento está DESACTIVADO y el pago se liquida en la blockchain,
            // ningún usuario puede aceptar la tarea a menos que tenga su verificación de identidad (KYC) aprobada.
            // Excepción ÚNICA permitida: Tareas creadas por la plataforma cuyo pago sea BLUE IOU off-chain (Libro de Impulsores).
            const isPlatformAuthor = isPlatformPub;
            const isPlatformOffChainBooster = isPlatformAuthor && !!pub.is_booster_task;
            const isBlockchainPayment = !preLaunchMode && !isPlatformOffChainBooster;

            if (isBlockchainPayment) {
                let workerKycWallet = acceptor.web3_wallet_address;

                // Si el trabajador es menor de edad, verificamos si usa la wallet de su tutor legal
                if (acceptor.is_minor) {
                    if (!acceptor.tutor_user_id || acceptor.account_status === 'pending_tutor') {
                        await client.query('ROLLBACK');
                        return res.status(403).json({
                            success: false,
                            message: "Por ser menor de edad, necesitas la autorización de un tutor para aceptar trabajos remunerados. Por favor, agrega un tutor a tu cuenta primero.",
                            requires_tutor: true,
                            is_minor: true
                        });
                    }
                    const tutorWalletRes = await client.query(`SELECT web3_wallet_address FROM users WHERE id = $1`, [acceptor.tutor_user_id]);
                    if (tutorWalletRes.rowCount > 0 && tutorWalletRes.rows[0].web3_wallet_address) {
                        workerKycWallet = tutorWalletRes.rows[0].web3_wallet_address;
                    }
                }

                if (!workerKycWallet) {
                    await client.query('ROLLBACK');
                    return res.status(403).json({
                        success: false,
                        message: "Seguridad Financiera: Para aceptar tareas remuneradas en blockchain, debes conectar tu Billetera Web3 a tu cuenta.",
                        requires_wallet: true,
                        code: 'WALLET_REQUIRED_FOR_ONCHAIN_TASKS'
                    });
                }

                const Web3BridgeService = require('../services/web3BridgeService');
                const isWorkerKycVerified = await Web3BridgeService.checkUserKYCStrict(workerKycWallet);
                if (!isWorkerKycVerified) {
                    // AUDITORÍA: primero se revierte la transacción y luego se registra el rechazo
                    // con el pool (fuera de la transacción). Si se registrara con `client` antes del
                    // ROLLBACK, la fila de auditoría se borraría junto con la transacción.
                    await client.query('ROLLBACK');
                    try {
                        await logAuditEvent(pool, req, {
                            eventType: 'publication.accept_blocked_kyc_required',
                            actorUsername: acceptorUsername,
                            targetUsername: pub.author_username,
                            publicationId: parseInt(id, 10),
                            category: pub.category,
                            metadata: { preLaunchMode, isPlatformAuthor, isBoosterTask: !!pub.is_booster_task }
                        });
                    } catch (auditErr) {
                        // Un fallo de auditoría no debe convertir el rechazo en un 500; se reporta en logs.
                        console.error('[PUB ACCEPT] No se pudo registrar el bloqueo KYC en auditoría:', auditErr.message);
                    }
                    return res.status(403).json({
                        success: false,
                        message: "Seguridad y Cumplimiento: Para aceptar tareas con pago en blockchain debes tener tu verificación de identidad (KYC) aprobada. Solo puedes realizar tareas de la plataforma que pagan en BLUE IOU sin KYC.",
                        requires_kyc: true,
                        code: 'KYC_REQUIRED_FOR_ONCHAIN_TASKS'
                    });
                }
            }

            // --- CASO A: DONACIÓN PROFESIONAL ---
            if (pub.category === 'donation') {
                const amount = parseFloat(donationAmount);
                if (isNaN(amount) || amount <= 0) {
                    throw { status: 400, message: "Por favor, indica un monto válido para donar." };
                }

                // Verificar cobertura neta del donante en modo blockchain descontando reservas activas (AG-06 P0-1)
                await buyerCoverageService.verifyBuyerCoverageForAcceptance(client, {
                    pub,
                    acceptor,
                    lockedRewardAmount: String(donationAmount).trim(),
                    preLaunchMode,
                    prefetchedAudit: prefetchedBuyerAudit
                });

                // AUDITORÍA FINTECH: Agregamos el flag 'is_booster_task' para propagar el modo de cobro off-chain.
                const virtualAcceptance = {
                    blue_cost: amount,
                    title: pub.title,
                    author_username: pub.author_username,
                    category: 'donation',
                    completerUsername: acceptorUsername,
                    is_booster_task: !!pub.is_booster_task
                };

                // Procesar pago instantáneo
                virtualAcceptance.expectedFeeBps=expectedFeeBps;virtualAcceptance.paymentRequestId=paymentRequestId;
                const result = await processDirectPaymentCompletion(client, virtualAcceptance, id, preLaunchMode, settings, pin);

                // Registrar la donación confirmada
                await client.query(
                    `INSERT INTO publication_acceptances (publication_id, acceptor_username, status, blue_cost) 
                                 VALUES ($1, $2, 'confirmed_paid', $3)`,
                    [id, acceptorUsername, amount]
                );

                // Actualizar progreso de la campaña
                await client.query(
                    `UPDATE publications SET current_amount = COALESCE(current_amount, 0) + $1 WHERE id = $2`,
                    [amount, id]
                );

                // Notificación al autor (BD)
                await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`,
                    [pub.author_username, `¡${acceptorUsername} ha donado ${amount} BLUE a "${pub.title}"!`]
                );

                // PUSH NOTIFICATION (Donación Recibida)
                await notificationService.sendNotificationToUser(pub.author_id, {
                    title: '¡Donación Recibida! 🎁',
                    body: `${acceptorUsername} ha aportado ${amount.toFixed(2)} BLUE IOU a tu campaña: ${pub.title}`,
                    icon: '/assets/icons/icon-192x192.png',
                    data: { url: '/history.html' }
                }, 'TRANSACTIONAL');

                await logAuditEvent(client, req, {
                    eventType: 'publication.donation_received',
                    actorUsername: acceptorUsername,
                    targetUsername: pub.author_username,
                    publicationId: parseInt(id, 10),
                    category: 'donation',
                    metadata: { amount, new_total: parseFloat(pub.current_amount || 0) + amount }
                });

                await client.query('COMMIT');

                // ═══════════════════════════════════════════════════════════════
                // OUTBOX PATTERN: DB Confirmada Exitosamente.
                // ═══════════════════════════════════════════════════════════════
                if (result && result.web3IntentId) {
                    await pool.query(
                        `UPDATE web3_pending_transactions SET status = 'fully_resolved', resolved_at = NOW() WHERE id = $1`,
                        [result.web3IntentId]
                    );
                }

                return res.status(200).json({ message: `¡Donación de ${amount} BLUE recibida! Gracias por tu apoyo.` });
            }

            // --- CASO B: FLUJO ESTÁNDAR (SOLICITUDES / VENTAS) ---
            if (pub.available_slots <= 0) {
                throw { status: 400, message: "Lo sentimos, ya no quedan cupos disponibles." };
            }

            // Restricción: No aceptar tareas del menor si eres su tutor (Conflict of Interest)
            if (pub.category === 'request') {
                const authorResult = await client.query(`SELECT tutor_user_id FROM users WHERE id = $1`, [pub.author_id]);
                if (authorResult.rows[0]?.tutor_user_id && authorResult.rows[0].tutor_user_id === acceptor.id) {
                    throw { status: 403, message: "No puedes aceptar solicitudes de tu menor representado por conflicto de intereses financieros." };
                }
            }

            const previous = await client.query(
                'SELECT status, paid_recorded_at FROM publication_acceptances WHERE publication_id=$1 AND acceptor_username=$2',
                [id, acceptorUsername]
            );
            const eligibility = publicationEligibility(pub, previous.rows);
            if (!eligibility.allowed) throw eligibility;

            // Restricción para menores en ventas (Generación de deuda)
            if (pub.category === 'sell' && acceptor.is_minor && (!acceptor.tutor_user_id || acceptor.account_status === 'pending_tutor')) {
                throw { status: 403, message: "Como menor sin tutor asignado, no puedes aceptar publicaciones que generen compromisos RED." };
            }

            // Lock-on-Acceptance (CODEX-231): congelar atómicamente precio base, multiplicador vigente,
            // importe comprometido y unidad histórica en el instante exacto de aceptar la tarea.
            const { buildAcceptancePricingSnapshot } = require('../services/publicationPricing');
            const isBoosterAccept = preLaunchMode || !!pub.is_booster_task;
            let acceptMultiplier = 1;
            if (isBoosterAccept) {
                const boosterService = require('../services/boosterService');
                const multInfo = await boosterService.calculateMultipliedAmount(1);
                acceptMultiplier = multInfo?.multiplier ?? 1;
            }
            const lockedSnapshot = buildAcceptancePricingSnapshot(pub, {
                preLaunchMode,
                activeMultiplier: acceptMultiplier
            });

            // ═══════════════════════════════════════════════════════════════════════
            // OPCIÓN 2 — VERIFICACIÓN ESTRICTA DE COBERTURA DEL COMPRADOR (V6):
            // En compras (`sell`: normales, rápidas o a plazo) en modo blockchain,
            // bloquea la aceptación si el comprador (o su tutor) no tiene capacidad RED
            // ni BLUE libre/en parking suficiente para cubrir precio + comisión vigente,
            // y reserva atómicamente ese importe mientras la compra esté pendiente.
            // ═══════════════════════════════════════════════════════════════════════
            const buyerCoverage = await buyerCoverageService.verifyBuyerCoverageForAcceptance(client, {
                pub,
                acceptor,
                lockedRewardAmount: lockedSnapshot.locked_reward_amount,
                preLaunchMode,
                prefetchedAudit: prefetchedBuyerAudit
            });

            // Descontar cupo
            await client.query(`UPDATE publications SET available_slots = available_slots - 1 WHERE id = $1`, [id]);

            if (pub.auto_approve) {
                const acceptedInsert = await client.query(
                    `INSERT INTO publication_acceptances
                        (publication_id, acceptor_username, status, blue_cost, locked_base_cost, locked_multiplier, locked_reward_amount, locked_unit, locked_at)
                     VALUES ($1, $2, 'approved', $3, $4, $5, $6, $7, NOW())
                     RETURNING id`,
                    [
                        id,
                        acceptorUsername,
                        lockedSnapshot.locked_reward_amount,
                        lockedSnapshot.locked_base_cost,
                        lockedSnapshot.locked_multiplier,
                        lockedSnapshot.locked_reward_amount,
                        lockedSnapshot.locked_unit
                    ]
                );
                if (buyerCoverage.shouldReserve) {
                    const acceptanceId = acceptedInsert.rows?.[0]?.id;
                    if (!acceptanceId) {
                        throw { status: 500, code: 'BUYER_RESERVE_FAILED', message: 'No pudimos registrar la reserva de tu compra. Intenta nuevamente.' };
                    }
                    await buyerCoverageService.lockBuyerReserve(client, {
                        acceptanceId,
                        publicationId: id,
                        buyerUserId: acceptor.id,
                        responsibleUserId: buyerCoverage.responsibleUserId,
                        walletAddress: buyerCoverage.walletAddress,
                        amountUnits: buyerCoverage.amountUnits
                    });
                }
                await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [acceptorUsername, `¡Has sido aprobado automáticamente para 🎉 "${pub.title}"!`]);

                // PUSH NOTIFICATION (Auto-Aprobación)
                await notificationService.sendNotificationToUser(acceptor.id, {
                    title: '¡Tarea Aprobada! ✅',
                    body: `Has sido aprobado automáticamente para: ${pub.title}. ¡Empieza ahora!`,
                    icon: '/assets/icons/icon-192x192.png',
                    data: { url: `/publication-detail.html?id=${id}` }
                }, 'SOCIAL');

                await logAuditEvent(client, req, {
                    eventType: 'publication.accepted',
                    actorUsername: acceptorUsername,
                    publicationId: parseInt(id, 10),
                    category: pub.category,
                    metadata: {
                        initial_status: 'approved',
                        auto_approve: true,
                        locked_base_cost: lockedSnapshot.locked_base_cost,
                        locked_multiplier: lockedSnapshot.locked_multiplier,
                        locked_reward_amount: lockedSnapshot.locked_reward_amount,
                        locked_unit: lockedSnapshot.locked_unit
                    }
                });

                await client.query('COMMIT');
                res.status(200).json({ message: "¡Aceptaste y fuiste aprobado automáticamente!" });
            } else {
                const pendingInsert = await client.query(
                    `INSERT INTO publication_acceptances
                        (publication_id, acceptor_username, status, blue_cost, locked_base_cost, locked_multiplier, locked_reward_amount, locked_unit, locked_at)
                     VALUES ($1, $2, 'pending_approval', $3, $4, $5, $6, $7, NOW())
                     RETURNING id`,
                    [
                        id,
                        acceptorUsername,
                        lockedSnapshot.locked_reward_amount,
                        lockedSnapshot.locked_base_cost,
                        lockedSnapshot.locked_multiplier,
                        lockedSnapshot.locked_reward_amount,
                        lockedSnapshot.locked_unit
                    ]
                );
                if (buyerCoverage.shouldReserve) {
                    const acceptanceId = pendingInsert.rows?.[0]?.id;
                    if (!acceptanceId) {
                        throw { status: 500, code: 'BUYER_RESERVE_FAILED', message: 'No pudimos registrar la reserva de tu compra. Intenta nuevamente.' };
                    }
                    await buyerCoverageService.lockBuyerReserve(client, {
                        acceptanceId,
                        publicationId: id,
                        buyerUserId: acceptor.id,
                        responsibleUserId: buyerCoverage.responsibleUserId,
                        walletAddress: buyerCoverage.walletAddress,
                        amountUnits: buyerCoverage.amountUnits
                    });
                }
                await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [pub.author_username, `El usuario ${acceptorUsername} quiere realizar la tarea 📩 "${pub.title}".`]);

                // PUSH NOTIFICATION (Solicitud de Tarea)
                await notificationService.sendNotificationToUser(pub.author_id, {
                    title: 'Nueva Solicitud 📩',
                    body: `${acceptorUsername} quiere participar en: ${pub.title}`,
                    icon: '/assets/icons/icon-192x192.png',
                    data: { url: `/publication-detail.html?id=${id}` }
                }, 'SOCIAL');

                await logAuditEvent(client, req, {
                    eventType: 'publication.accepted',
                    actorUsername: acceptorUsername,
                    publicationId: parseInt(id, 10),
                    category: pub.category,
                    metadata: {
                        initial_status: 'pending_approval',
                        auto_approve: false,
                        locked_base_cost: lockedSnapshot.locked_base_cost,
                        locked_multiplier: lockedSnapshot.locked_multiplier,
                        locked_reward_amount: lockedSnapshot.locked_reward_amount,
                        locked_unit: lockedSnapshot.locked_unit
                    }
                });

                await client.query('COMMIT');
                res.status(200).json({ message: "Solicitud enviada. Esperando aprobación del autor." });
            }
        } catch (error) {
            await client.query('ROLLBACK');
            if (error?.code === 'INSUFFICIENT_BUYER_COVERAGE' || error?.code === 'INSUFFICIENT_BUYER_COVERAGE_OVERDUE') {
                try {
                    await logAuditEvent(pool, req, {
                        eventType: 'publication.accept_blocked_insufficient_coverage',
                        actorUsername: acceptorUsername,
                        publicationId: parseInt(id, 10),
                        category: 'sell',
                        metadata: { code: error.code, details: error.details || null }
                    });
                } catch (auditErr) {
                    console.error('[PUB ACCEPT] No se pudo registrar auditoría de cobertura insuficiente:', auditErr.message);
                }
            }
            console.error("Error en /accept:", error);
            res.status(error.status || 500).json({
                code: error.code,
                operationId: error.operationId,
                state: error.state,
                requires_wallet: error.requires_wallet === true || undefined,
                details: error.details,
                message: error.message || "Error interno al procesar la solicitud."
            });
        } finally {
            client.release();
        }
    });

    // Ruta para que un trabajador/ayudante desista de una tarea o solicitud
    router.post('/publications/:id/desist', requireAcceptedLegalByUsernameField(['acceptorUsername']), async (req, res) => {
        const { id } = req.params;
        if (!/^[1-9]\d*$/.test(id)) return res.status(400).json({message:'Identificador de publicación inválido.'});
        const { acceptorUsername } = req.body;
        const actorUsername = resolveActorUsername(req, acceptorUsername);

        // Seguridad: El usuario que desiste debe coincidir con el actor autenticado
        if (actorUsername !== acceptorUsername) {
            return res.status(403).json({ message: "No estás autorizado para desistir en nombre de otro usuario." });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // 1. Verificar existencia y estado de la publicación (OF p evita lock innecesario en users)
            const pubResult = await client.query(
                `SELECT p.*, u.username as author_username
                 FROM publications p
                 JOIN users u ON p.author_id = u.id
                 WHERE p.id = $1 AND p.deleted_at IS NULL
                 FOR UPDATE OF p`,
                [id]
            );
            const pub = pubResult.rows[0];

            if (!pub) {
                throw { status: 404, message: "La publicación ya no existe o ha sido eliminada." };
            }

            // 2. Buscar si hay una aceptación activa en estado 'pending_approval' o 'approved'
            const acceptanceResult = await client.query(
                `SELECT id, status FROM publication_acceptances 
                 WHERE publication_id = $1 AND acceptor_username = $2 AND status IN ('pending_approval', 'approved')
                 FOR UPDATE`,
                [id, acceptorUsername]
            );

            const acceptance = acceptanceResult.rows[0];
            if (!acceptance) {
                throw { status: 404, message: "No tienes una solicitud activa o aprobada de la cual puedas desistir." };
            }
            // Lock order: publication, acceptance, then a nonblocking signer lock.
            // The cancellation and slot release must commit or roll back together.
            if (pub.is_sell_post) {
                await require('../services/cancelUnsentSale').cancelUnsentSale(client, {
                    publicationId:pub.id, acceptanceId:acceptance.id, payerId:req.user?.userId,
                    username:req.user?.username, acceptorUsername
                });
            }
            await require('../services/marketplacePayments').assertPublicationMutable(client,pub.id);

            // 3. Cambiar el estado de la aceptación a 'cancelled' y liberar reserva de cobertura del comprador
            await client.query(
                `UPDATE publication_acceptances SET status = 'cancelled' WHERE id = $1`,
                [acceptance.id]
            );
            await require('../services/buyerCoverageService').releaseBuyerReserveByAcceptance(
                client,
                acceptance.id,
                { status: 'released', reason: 'buyer_desisted' }
            );

            // 4. Devolver el cupo a la publicación (incrementar slots disponibles)
            await client.query(
                `UPDATE publications SET available_slots = available_slots + 1 WHERE id = $1`,
                [id]
            );

            // 5. Insertar notificación para el autor de la tarea
            const notificationMsg = `El usuario @${acceptorUsername} ha desistido de la tarea "${pub.title}". Su cupo ha sido liberado.`;
            await client.query(
                `INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`,
                [pub.author_username, notificationMsg]
            );

            // 6. Auditoría
            await logAuditEvent(client, req, {
                eventType: 'publication.desisted',
                actorUsername: acceptorUsername,
                targetUsername: pub.author_username,
                publicationId: parseInt(id, 10),
                category: pub.category,
                metadata: {
                    acceptance_id: acceptance.id,
                    previous_status: acceptance.status
                }
            });

            await client.query('COMMIT');
            res.status(200).json({ message: pub.is_sell_post ? 'Compra cancelada. Se liberó el cupo.' : "Has desistido de la tarea exitosamente. El cupo ha sido liberado." });
            // El aviso externo no puede retrasar ni revertir la cancelación confirmada.
            void Promise.resolve().then(() => notificationService.sendNotificationToUser(pub.author_id, {
                title: pub.is_sell_post ? 'Compra cancelada' : 'Participante Desistió ↩️',
                body: `@${acceptorUsername} ha desistido de tu publicación: ${pub.title}`,
                icon: '/assets/icons/icon-192x192.png',
                data: { url: `/publication-detail.html?id=${pub.id}` }
            }, 'TRANSACTIONAL')).catch(() => console.error('[DESIST PUSH] No se pudo enviar el aviso.'));
        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error en /desist:", error);
            res.status(error.status || 500).json({ code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error interno al desistir de la tarea." });
        } finally {
            client.release();
        }
    });

    // Ruta para Descartar/Rechazar a un usuario (Admin o Autor)
    router.post('/publications/:id/discard', verifyAdminToken, requireAcceptedLegalByUsernameField(['discarderUsername']), async (req, res) => {
        const { id } = req.params;
        const { discarderUsername, userToDiscard } = req.body;
        const actorUsername = resolveActorUsername(req, discarderUsername);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await require('../services/marketplacePayments').assertPublicationMutable(client,id);

            // 1. Verificar existencia de la publicación (OF p evita deadlock AB-BA en users)
            const pubResult = await client.query(
                `SELECT p.*, u.username as author_username
                     FROM publications p
                     JOIN users u ON p.author_id = u.id
                     WHERE p.id = $1 AND p.deleted_at IS NULL
                     FOR UPDATE OF p`,
                [id]
            );

            const pub = pubResult.rows[0];
            if (!pub) {
                throw { status: 404, message: "La tarea no existe o ha sido eliminada." };
            }

            // 2. Verificar permisos: Debe ser el autor O un administrador
            // En este contexto, verifyAdminToken asegura que es un admin o el autor autenticado.
            // Pero para ser doblemente seguros en el monolito:
            const isAdmin = req.user && req.user.role === 'admin';
            if (pub.author_username !== actorUsername && !isAdmin) {
                throw { status: 403, message: "No tienes permisos de administración sobre esta tarea." };
            }

            // 3. Ejecutar el rechazo profesional
            // Estados válidos para rechazar: pending (solicitud básica), pending_approval (en espera de autor), completed (culminada pero mal hecha)
            const updateResult = await client.query(
                `UPDATE publication_acceptances
                     SET status = 'rejected'
                     WHERE publication_id = $1
                       AND acceptor_username = $2
                       AND status IN ('pending', 'pending_approval', 'completed')
                     RETURNING *`,
                [id, userToDiscard]
            );

            if (updateResult.rowCount === 0) {
                throw { status: 404, message: "No se encontró una solicitud activa para este usuario en esta tarea." };
            }

            const acceptance = updateResult.rows[0];
            await require('../services/buyerCoverageService').releaseBuyerReserveByAcceptance(
                client,
                acceptance.id,
                { status: 'released', reason: 'discarded' }
            );

            // 4. Devolver el cupo (la solicitud ya no ocupa un slot)
            await client.query(`UPDATE publications SET available_slots = available_slots + 1 WHERE id = $1`, [id]);

            // 5. Notificación Interna (DB)
            const internalMsg = `Tu solicitud/entrega para la tarea "${pub.title}" fue rechazada ❌ por la administración. Revisa los requisitos.`;
            await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [userToDiscard, internalMsg]);

            // 6. NOTIFICACIÓN PUSH (Real-time)
            try {
                // Buscamos el ID del usuario destino para el push
                const targetUserRes = await client.query('SELECT id FROM users WHERE username = $1', [userToDiscard]);
                if (targetUserRes.rowCount > 0) {
                    await notificationService.sendNotificationToUser(targetUserRes.rows[0].id, {
                        title: 'Tarea Rechazada ❌',
                        body: `Tu participación en "${pub.title}" ha sido rechazada. Revisa los detalles en tu perfil.`,
                        icon: '/assets/icons/icon-192x192.png',
                        data: { url: `/publication-detail.html?id=${id}` }
                    }, 'TRANSACTIONAL');
                }
            } catch (pushErr) {
                console.error("[PUSH ERROR] Fallo al notificar rechazo:", pushErr.message);
            }

            // 7. Auditoría Bancaria
            await logAuditEvent(client, req, {
                eventType: 'publication.rejected',
                actorUsername,
                targetUsername: userToDiscard,
                publicationId: parseInt(id, 10),
                category: pub.category,
                metadata: {
                    from_status: acceptance.status,
                    to_status: 'rejected',
                    admin_override: isAdmin && pub.author_username !== discarderUsername
                }
            });

            await client.query('COMMIT');
            res.status(200).json({ message: `Has rechazado la solicitud de ${userToDiscard}.` });

        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error al descartar solicitud:", error);
            res.status(error.status || 500).json({ code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error interno." });
        } finally {
            client.release();
        }
    });

    // Ruta para Aprobar a un usuario
    router.post('/publications/:id/approve', verifyAdminToken, requireAcceptedLegalByUsernameField(['approverUsername']), async (req, res) => {
        const { id } = req.params;
        const { approverUsername, userToApprove } = req.body;
        const actorUsername = resolveActorUsername(req, approverUsername);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const pubResult = await client.query(
                `SELECT p.*, u.username as author_username
                     FROM publications p
                     JOIN users u ON p.author_id = u.id
                     WHERE p.id = $1 AND u.username = $2 AND p.deleted_at IS NULL`,
                [id, actorUsername]
            );
            const pub = pubResult.rows[0];
            if (!pub) throw { status: 403, message: "No tienes permiso para aprobar solicitudes." };

            const updateResult = await client.query(
                `UPDATE publication_acceptances SET status = 'approved' WHERE publication_id = $1 AND acceptor_username = $2 AND status = 'pending_approval' RETURNING *`,
                [id, userToApprove]
            );

            if (updateResult.rowCount === 0) {
                throw { status: 404, message: "No se encontró una solicitud pendiente válida para este usuario." };
            }

            const message = `¡Has sido aprobado para la tarea "${pub.title}"!`;
            await client.query(`INSERT INTO notifications (recipient_username, message) VALUES ($1, $2)`, [userToApprove, message]);

            // PUSH NOTIFICATION (Aprobación Manual)
            // Necesitamos el ID del usuario aprobado, lo buscamos rápido
            const userToApproveRes = await client.query('SELECT id FROM users WHERE username = $1', [userToApprove]);
            if (userToApproveRes.rowCount > 0) {
                await notificationService.sendNotificationToUser(userToApproveRes.rows[0].id, {
                    title: 'Solicitud Aprobada ✅',
                    body: `El autor ha aprobado tu participación en: ${pub.title}`,
                    icon: '/assets/icons/icon-192x192.png',
                    data: { url: `/publication-detail.html?id=${id}` }
                }, 'SOCIAL');
            }

            await logAuditEvent(client, req, {
                eventType: 'publication.approved',
                actorUsername,
                targetUsername: userToApprove,
                publicationId: parseInt(id, 10),
                category: pub.category,
                metadata: {
                    from_status: 'pending_approval',
                    to_status: 'approved'
                }
            });

            await client.query('COMMIT');
            res.status(200).json({ message: `Has aprobado a ${userToApprove}.` });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error al aprobar:", error);
            res.status(error.status || 500).json({ code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error interno." });
        } finally {
            client.release();
        }
    });

    // Ruta para Marcar como Culminada
    router.post('/publications/:id/complete', requireAcceptedLegalByUsernameField(['completerUsername']), async (req, res) => {
        const pubId = req.params.id;
        const { completerUsername, formResponses, evidence_urls, pin, expectedFeeBps } = req.body;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // 1. OBTENER CONFIGURACIONES DE LA PLATAFORMA (incluyendo comisiones y límite de evidencias en una sola consulta)
            const settingsResult = await client.query(`
                    SELECT setting_key, setting_value 
                    FROM app_settings 
                    WHERE setting_key IN ('pre_launch_mode_enabled', 'debt_cycle_days', 'debt_cycle_hours', 'debt_cycle_minutes', 'blue_escrow_days', 'blue_escrow_hours', 'blue_escrow_minutes', 'platform_commission_percentage', 'max_images_evidence')
                `);
            const settings = settingsResult.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
            const preLaunchMode = settings.pre_launch_mode_enabled === 'true';

            // 2. FETCH ACCEPTANCE DATA
            // AUDITORÍA FINTECH: Agregamos 'p.is_booster_task' a la consulta SQL para recuperar el tipo de tarea y modularizar el comportamiento transaccional de pagos.
            const acceptanceResult = await client.query(
                `SELECT p.blue_cost, p.base_blue_cost, p.is_sell_post, p.title, p.category, p.form_fields, p.is_booster_task, p.requires_evidence,
                            u.username as author_username,
                            pa.id as acceptance_id,
                            pa.form_responses_submitted_at,
                            pa.locked_base_cost,
                            pa.locked_multiplier,
                            pa.locked_reward_amount,
                            pa.locked_unit,
                            pa.locked_at
                     FROM publications p
                     JOIN users u ON p.author_id = u.id
                     JOIN publication_acceptances pa ON p.id = pa.publication_id
                     WHERE p.id = $1 AND pa.acceptor_username = $2 AND pa.status = 'approved'
                     FOR UPDATE`,
                [pubId, completerUsername]
            );

            const acceptance = acceptanceResult.rows[0];
            if (!acceptance) {
                throw { status: 404, message: "No se encontró una tarea o compra aprobada para procesar." };
            }

            // --- VALIDACIÓN DE EVIDENCIAS FOTOGRÁFICAS ---
            if (acceptance.requires_evidence) {
                if (!evidence_urls || !Array.isArray(evidence_urls) || evidence_urls.length === 0) {
                    throw { status: 400, message: "Esta tarea exige subir evidencia fotográfica para poder culminarla." };
                }
            }
            
            let urlsToSave = [];
            if (evidence_urls && Array.isArray(evidence_urls)) {
                // Reutilizamos max_images_evidence cargado en la primera consulta (evita 1 round-trip extra dentro del FOR UPDATE)
                const maxAllowedEvidence = parseInt(settings.max_images_evidence || '2', 10);

                if (evidence_urls.length > maxAllowedEvidence) {
                    throw { status: 400, message: `Has excedido el límite máximo de ${maxAllowedEvidence} imágenes de evidencia.` };
                }
                const sanitizedEvidence = evidence_urls
                    .slice(0, maxAllowedEvidence)
                    .map(u => (typeof u === 'string' ? u.trim() : ''))
                    .filter(isSafeEvidenceUrlServer);
                if (sanitizedEvidence.length !== evidence_urls.length) {
                    throw { status: 400, message: 'Alguna URL de evidencia fotográfica no es válida o no cumple los requisitos de seguridad.' };
                }
                urlsToSave = [...new Set(sanitizedEvidence)];
            }

            // ──────────────────────────────────────────────────────────
            // SANITIZACIÓN DE form_responses (NIVEL FINTECH)
            // ──────────────────────────────────────────────────────────
            // Valida las respuestas enviadas por el usuario antes de almacenarlas.
            // Reglas de seguridad:
            //   1. Solo se aceptan claves numéricas de paso (previene inyección de claves JSONB)
            //   2. Máximo 20 pasos, 10 campos por paso (DoS prevention)
            //   3. Valores truncados a 5000 caracteres (previene payload oversize pero permite textareas largos)
            //   4. Solo se guardan valores string (previene inyección de objetos/arrays)
            // ──────────────────────────────────────────────────────────
            const MAX_RESPONSE_STEPS = 20;           // Máximo de pasos en las respuestas
            const MAX_RESPONSE_FIELDS = 10;          // Máximo de campos por paso en las respuestas
            const MAX_RESPONSE_VALUE_LENGTH = 5000;  // Longitud máxima de cada respuesta (textarea)

            let sanitizedFormResponses = null;
            if (formResponses && acceptance.form_fields && typeof formResponses === 'object') {
                const sanitized = {};
                const stepKeys = Object.keys(formResponses).slice(0, MAX_RESPONSE_STEPS);

                for (const stepKey of stepKeys) {
                    // Solo aceptar claves numéricas (previene inyección de claves JSONB)
                    const stepNum = parseInt(stepKey, 10);
                    if (!Number.isFinite(stepNum) || stepNum < 1 || stepNum > MAX_RESPONSE_STEPS) continue;

                    const stepResponses = formResponses[stepKey];
                    if (!stepResponses || typeof stepResponses !== 'object' || Array.isArray(stepResponses)) continue;

                    const sanitizedStep = {};
                    const fieldKeys = Object.keys(stepResponses).slice(0, MAX_RESPONSE_FIELDS);

                    for (const fieldKey of fieldKeys) {
                        const value = stepResponses[fieldKey];
                        // Solo aceptar valores string (previene inyección de objetos/arrays)
                        if (typeof value === 'string') {
                            // Truncar a longitud máxima segura y eliminar caracteres nulos
                            sanitizedStep[fieldKey.substring(0, 200)] = value
                                .replace(/\0/g, '')  // Eliminar caracteres nulos (seguridad PostgreSQL)
                                .substring(0, MAX_RESPONSE_VALUE_LENGTH);
                        }
                    }

                    if (Object.keys(sanitizedStep).length > 0) {
                        sanitized[String(stepNum)] = sanitizedStep;
                    }
                }

                if (Object.keys(sanitized).length > 0) {
                    sanitizedFormResponses = sanitized;
                }
            }

            const shouldSaveResponses = !!sanitizedFormResponses;
            const shouldSaveEvidences = urlsToSave.length > 0;

            if (shouldSaveResponses || shouldSaveEvidences) {
                const updateResponsesResult = await client.query(
                    `UPDATE publication_acceptances
                         SET form_responses = COALESCE($1, form_responses),
                             evidence_urls = COALESCE(NULLIF($3::text[], '{}'), evidence_urls),
                             form_responses_submitted_at = COALESCE(form_responses_submitted_at, NOW())
                         WHERE id = $2
                         RETURNING form_responses_submitted_at`,
                    [sanitizedFormResponses || null, acceptance.acceptance_id, urlsToSave]
                );

                if (shouldSaveResponses && !acceptance.form_responses_submitted_at) {
                    await logAuditEvent(client, req, {
                        eventType: 'publication.form_responses_submitted',
                        actorUsername: completerUsername,
                        targetUsername: acceptance.author_username,
                        publicationId: parseInt(pubId, 10),
                        category: acceptance.category,
                        metadata: {
                            acceptance_id: acceptance.acceptance_id,
                            submitted_at: updateResponsesResult.rows[0]?.form_responses_submitted_at
                        }
                    });
                }

                if (shouldSaveEvidences) {
                    await logAuditEvent(client, req, {
                        eventType: 'publication.evidence_submitted',
                        actorUsername: completerUsername,
                        targetUsername: acceptance.author_username,
                        publicationId: parseInt(pubId, 10),
                        category: acceptance.category,
                        metadata: {
                            acceptance_id: acceptance.acceptance_id,
                            requires_evidence: !!acceptance.requires_evidence,
                            evidence_count: urlsToSave.length,
                            evidence_urls: urlsToSave
                        }
                    });
                }
            }

            // Añadir completerUsername al objeto acceptance para pasarlo a los helpers
            acceptance.completerUsername = completerUsername;
            let result;
            switch (acceptance.category) {
                case 'sell':
                case 'donation':
                    acceptance.expectedFeeBps=expectedFeeBps;acceptance.chainCompletion={formResponses:sanitizedFormResponses||null,evidenceUrls:urlsToSave};
                    result = await processDirectPaymentCompletion(client, acceptance, pubId, preLaunchMode, settings, pin);
                    break;
                case 'request':
                    result = await processRequestCompletion(client, acceptance);
                    break;
                default:
                    throw { status: 400, message: "Categoría de publicación no válida." };
            }

            // PUSH NOTIFICATION (Tarea Culminada - Aviso al Autor)
            const authorData = await client.query('SELECT id FROM users WHERE username = $1', [acceptance.author_username]);
            if (authorData.rowCount > 0) {
                await notificationService.sendNotificationToUser(authorData.rows[0].id, {
                    title: '¡Tarea Terminada! 🚨',
                    body: `${completerUsername} ha culminado: ${acceptance.title}. Revísala ahora.`,
                    icon: '/assets/icons/icon-192x192.png',
                    data: { url: `/publication-detail.html?id=${pubId}` }
                }, 'SOCIAL');
            }

            await logAuditEvent(client, req, {
                eventType: 'publication.completed',
                actorUsername: completerUsername,
                publicationId: parseInt(pubId, 10),
                category: acceptance.category,
                metadata: {
                    acceptance_id: acceptance.acceptance_id,
                    requires_evidence: !!acceptance.requires_evidence,
                    evidence_count: urlsToSave.length,
                    evidence_urls: urlsToSave
                }
            });

            await client.query('COMMIT');

            // ═══════════════════════════════════════════════════════════════
            // OUTBOX PATTERN: DB Confirmada Exitosamente.
            // ═══════════════════════════════════════════════════════════════
            if (result && result.web3IntentId) {
                await pool.query(
                    `UPDATE web3_pending_transactions SET status = 'fully_resolved', resolved_at = NOW() WHERE id = $1`,
                    [result.web3IntentId]
                );
            }

            res.status(200).json({ message: result.message });

        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error al completar tarea/venta:", error);
            res.status(error.status || 500).json({ code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error interno." });
        } finally {
            client.release();
        }
    });

    // Ruta para Confirmar y Pagar (REFACTORIZADA PARA MÁXIMA SEGURIDAD)
    router.post('/publications/:id/confirm-payment', verifyAdminToken, requireAcceptedLegalByUsernameField(['confirmerUsername']), async (req, res) => {
        const pubId = req.params.id;
        const { confirmerUsername, workerUsername, pin, expectedFeeBps } = req.body;
        console.log(`[DEBUG] Recibida petición confirm-payment: pubId=${pubId}, confirmer=${confirmerUsername}, worker=${workerUsername}, hasPin=${!!pin}`);
        const actorUsername = resolveActorUsername(req, confirmerUsername);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            console.log(`[DEBUG] Transacción BEGIN iniciada para pubId=${pubId}`);

            const acceptanceResult = await client.query(
                `SELECT p.blue_cost, p.base_blue_cost, p.title, p.category, p.is_booster_task,
                    u.id as author_id,
                    u.username as author_username,
                    w.id as worker_id,
                    pa.id as acceptance_id,
                    pa.acceptor_username,
                    pa.locked_base_cost,
                    pa.locked_multiplier,
                    pa.locked_reward_amount,
                    pa.locked_unit,
                    pa.locked_at
                     FROM publications p
                     JOIN users u ON p.author_id = u.id
                     JOIN publication_acceptances pa ON p.id = pa.publication_id
                     JOIN users w ON pa.acceptor_username = w.username
             WHERE p.id = $1 AND pa.acceptor_username = $2 AND pa.status = 'completed'
             FOR UPDATE`,
                [pubId, workerUsername]
            );
            console.log(`[DEBUG] FOR UPDATE finalizado. Filas encontradas: ${acceptanceResult.rowCount}`);

            const acceptance = acceptanceResult.rows[0];
            if (!acceptance) {
                throw { status: 404, message: "No se encontró una tarea completada válida para este trabajador." };
            }

            if (acceptance.author_username !== actorUsername) {
                throw { status: 403, message: "No tienes permiso para confirmar el pago de esta tarea." };
            }

            if (workerUsername && acceptance.acceptor_username !== workerUsername) {
                await logAuditEvent(client, req, {
                    eventType: 'publication.confirm_payment.mismatch',
                    actorUsername,
                    targetUsername: workerUsername,
                    publicationId: parseInt(pubId, 10),
                    category: 'request',
                    metadata: {
                        acceptance_id: acceptance.acceptance_id,
                        db_acceptor: acceptance.acceptor_username
                    }
                });
                throw { status: 400, message: "El trabajador indicado no coincide con el registrado en la solicitud." };
            }

            if (acceptance.category !== 'request') {
                throw { status: 400, message: "Esta acción solo es válida para publicaciones de tipo 'solicitud'." };
            }

            const settingsResult = await client.query(`
            SELECT setting_key, setting_value FROM app_settings 
            WHERE setting_key IN ('pre_launch_mode_enabled', 'debt_cycle_days', 'debt_cycle_hours', 'debt_cycle_minutes', 'blue_escrow_days', 'blue_escrow_hours', 'blue_escrow_minutes', 'platform_commission_percentage')
        `);
            const settings = settingsResult.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
            const preLaunchMode = settings.pre_launch_mode_enabled === 'true';
            console.log(`[DEBUG] Settings cargados. preLaunchMode=${preLaunchMode}`);

            acceptance.workerUsername = acceptance.acceptor_username;
            acceptance.workerId = acceptance.worker_id;
            
            console.log(`[DEBUG] Llamando a processRequestPayment...`);
            acceptance.expectedFeeBps=expectedFeeBps;
            const result = await processRequestPayment(client, acceptance, pubId, preLaunchMode, settings, pin);
            console.log(`[DEBUG] processRequestPayment finalizado exitosamente.`);

            await client.query(`UPDATE publication_acceptances SET status = 'confirmed_paid' WHERE id = $1`, [acceptance.acceptance_id]);
            console.log(`[DEBUG] UPDATE publication_acceptances finalizado.`);

            const effectivePaidAmount = result?.paidAmount ?? acceptance.locked_reward_amount ?? acceptance.blue_cost;
            const effectiveUnit = result?.currencyLabel ?? acceptance.locked_unit ?? ((preLaunchMode || acceptance.is_booster_task) ? 'BLUE IOU' : 'BLUE');

            console.log(`[DEBUG] Enviando push notification...`);
            await notificationService.sendNotificationToUser(acceptance.worker_id, {
                title: '¡Pago Recibido! 🏆',
                body: `Tu trabajo en "${acceptance.title}" ha sido pagado. +${parseFloat(effectivePaidAmount).toFixed(2)} ${effectiveUnit} acreditados.`,
                icon: '/assets/icons/icon-192x192.png',
                data: { url: '/history.html' }
            }, 'TRANSACTIONAL');
            console.log(`[DEBUG] Push notification enviada.`);

            await logAuditEvent(client, req, {
                eventType: 'publication.confirmed_paid',
                actorUsername,
                targetUsername: acceptance.acceptor_username,
                publicationId: parseInt(pubId, 10),
                category: 'request',
                metadata: {
                    acceptance_id: acceptance.acceptance_id,
                    blue_cost: effectivePaidAmount,
                    locked_reward_amount: acceptance.locked_reward_amount ?? null,
                    locked_base_cost: acceptance.locked_base_cost ?? null,
                    locked_multiplier: acceptance.locked_multiplier ?? null,
                    locked_unit: acceptance.locked_unit ?? null,
                    pricing_source: result?.pricingSource || null,
                    is_booster_task: !!acceptance.is_booster_task
                }
            });
            console.log(`[DEBUG] logAuditEvent finalizado.`);

            await client.query('COMMIT');
            console.log(`[DEBUG] Transacción COMMIT finalizada.`);

            // ═══════════════════════════════════════════════════════════════
            // OUTBOX PATTERN: DB Confirmada Exitosamente.
            // Si hubo interacción con blockchain, marcamos la intención como
            // 'fully_resolved'. El cron de reconciliación ignorará este registro.
            // ═══════════════════════════════════════════════════════════════
            if (result && result.web3IntentId) {
                await pool.query(
                    `UPDATE web3_pending_transactions SET status = 'fully_resolved', resolved_at = NOW() WHERE id = $1`,
                    [result.web3IntentId]
                );
            }

            res.status(200).json({ message: result.message });

        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error en confirm-payment:", error);
            res.status(error.status || 500).json({ code:error.code,operationId:error.operationId,state:error.state,message: error.message || "Error crítico en la transacción." });
        } finally {
            if (client) client.release();
        }
    });

    // --- NUEVO: Endpoint para obtener los detalles completos de UNA SOLA publicación ---
    router.get('/api/publications/:id', async (req, res) => {
        const { id } = req.params;
        // COMPATIBILIDAD DE INVITADOS: El usuario solicitante es opcional para permitir consultas públicas ( crawlers / SEO / onboarding )
        const requestingUser = req.query.user || null;
        const client = await pool.connect();
        try {
            // ZERO-TRUST (OWASP API1 / Anti-BOLA): los datos privados (evidencias, teléfono, respuestas)
            // SOLO se entregan verificando criptográficamente el JWT + estado/revocación en `users`.
            const verifiedViewer = await resolveVerifiedJwtUsername(req, client);

            // Una única consulta más compleja que reúne toda la información necesaria.
            // Esto es más eficiente que hacer múltiples consultas a la base de datos.
            const query = `
            SELECT
                p.id, p.title, p.description, p.blue_cost, p.base_blue_cost, p.status, p.created_at, p.is_paused, p.is_booster_task,
                p.is_sell_post, p.available_slots, p.allow_repeat_participation, p.max_repeat_per_user, p.repeat_cooldown_hours,
                (p.available_slots + COALESCE((
                    SELECT COUNT(*)::int
                    FROM publication_acceptances pa_count
                    WHERE pa_count.publication_id = p.id
                    AND pa_count.status NOT IN ('rejected', 'cancelled')
                ), 0)) as total_slots,
                p.category, p.expires_at,
                p.is_quick_sale, p.target_username, p.form_fields, p.show_preflight_modal,
                CASE WHEN p.sale_terms IS NOT NULL THEN json_build_object(
                    'extensionDays',p.sale_terms->'extensionDays','buyerFeeBps',p.sale_terms->'buyerFeeBps',
                    'sellerFeeBps',p.sale_terms->'sellerFeeBps') END AS sale_terms,
                p.goal_amount, p.current_amount, p.beneficiary_referral_code,
                p.image_urls, p.requires_evidence,
                u.username as author_username,
                u.average_rating as author_average_rating,
                u.ratings_count as author_ratings_count,
                b.username as beneficiary_username,
                -- Obtenemos el estado de aceptación del usuario que está solicitando la página
                (
                    SELECT pa_user.status 
                    FROM publication_acceptances pa_user
                    WHERE pa_user.publication_id = p.id AND pa_user.acceptor_username = $2
                    ORDER BY pa_user.created_at DESC
                    LIMIT 1
                ) as user_acceptance_status,
                -- Obtenemos un array de objetos JSON con todos los participantes y sus detalles
                (
                    SELECT jsonb_agg(jsonb_build_object(
                        'username', pa_all.acceptor_username,
                        'status', pa_all.status,
                        'accepted_at', pa_all.created_at,
                        'blue_cost', pa_all.blue_cost,
                        'average_rating', p_user.average_rating,
                        'ratings_count', p_user.ratings_count,
                        'phone_number', CASE
                            WHEN (pa_all.status = 'approved' AND $3::text IS NOT NULL AND (u.username = $3 OR pa_all.acceptor_username = $3))
                                THEN p_user.phone_number
                            ELSE NULL
                        END,
                        'form_responses', CASE
                            WHEN ($3::text IS NOT NULL AND (u.username = $3 OR pa_all.acceptor_username = $3))
                                THEN pa_all.form_responses
                            ELSE NULL
                        END,
                        -- Zero-Trust: las evidencias fotográficas solo son visibles para el autor/interesado
                        -- y para el propio participante autenticados con JWT válido y vigente (nunca por query param).
                        'evidence_urls', CASE
                            WHEN ($3::text IS NOT NULL AND (u.username = $3 OR pa_all.acceptor_username = $3))
                                THEN COALESCE(pa_all.evidence_urls, ARRAY[]::text[])
                            ELSE NULL
                        END
                    ) ORDER BY pa_all.created_at)
                    FROM publication_acceptances pa_all
                    JOIN users p_user ON pa_all.acceptor_username = p_user.username
                    WHERE pa_all.publication_id = p.id
                      -- Escalabilidad + Zero-Trust: el autor ve todos los participantes;
                      -- un participante autenticado solo recibe su propio registro; invitados reciben lista vacía.
                      AND ($3::text IS NOT NULL AND (u.username = $3 OR pa_all.acceptor_username = $3))
                ) as participants
            FROM
                publications p
            JOIN
                users u ON p.author_id = u.id
            LEFT JOIN
                users b ON p.beneficiary_referral_code = b.referral_code
            WHERE
                p.id = $1;
        `;

            const result = await client.query(query, [id, requestingUser, verifiedViewer]);

            if (result.rowCount === 0) {
                return res.status(404).json({ message: "Publicación no encontrada." });
            }

            const publication = result.rows[0];
            publication.participants = publication.participants || []; // Asegurarse de que sea un array

            const settingsRes = await client.query(`SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('pre_launch_mode_enabled', 'platform_username')`);
            const settingsMap = settingsRes.rows.reduce((acc, row) => ({ ...acc, [row.setting_key]: row.setting_value }), {});
            const preLaunchMode = settingsMap.pre_launch_mode_enabled === 'true';
            const platformUser = (settingsMap.platform_username || process.env.PLATFORM_USERNAME || 'Plataforma WintonCoin').toLowerCase();

            // REGLA PROTOCOLAR FINTECH:
            // Si el modo pre-lanzamiento está DESACTIVADO (modo normal Web3 / Blockchain):
            // Las publicaciones de la plataforma que no sean tareas de impulsor (is_booster_task = false)
            // se consideran pausadas dinámicamente.
            const authorLower = (publication.author_username || '').toLowerCase();
            const isPlatformPub = authorLower === platformUser || authorLower === 'plataforma' || authorLower === 'wintoncoin' || authorLower === 'plataforma wintoncoin';
            if (!preLaunchMode && isPlatformPub && !publication.is_booster_task) {
                publication.is_paused = true;
                publication.status = 'paused';
                publication.pause_reason = 'prelaunch_disabled';
            }

            const userHistory = await client.query(
                'SELECT status, paid_recorded_at FROM publication_acceptances WHERE publication_id=$1 AND acceptor_username=$2',
                [id, requestingUser]
            );
            publication.acceptance_eligibility = publicationEligibility(publication, userHistory.rows);

            // --- Multiplicador dinámico vigente ---
            const boosterService = require('../services/boosterService');
            const currentMultiplierInfo = await boosterService.calculateMultipliedAmount(1);
            
            // Calcular costo efectivo con la misma regla que el motor de pagos (Truth-in-Pricing)
            const { baseCost, multiplierUsed, finalBlueCost, isBoosterTx } = calculatePublicationEffectiveCost(publication, preLaunchMode, currentMultiplierInfo.multiplier);
            publication.base_blue_cost = baseCost;
            publication.current_multiplier = multiplierUsed;
            publication.current_stage_name = currentMultiplierInfo.stageName || 'Sin etapa activa';
            publication.blue_cost = finalBlueCost;
            publication.is_booster_tx = isBoosterTx; // Frontend: controla si mostrar desglose de multiplicador
            const isOffChainPlatformTask = isPlatformPub && !!publication.is_booster_task;
            publication.requires_kyc_to_accept = !preLaunchMode && !isOffChainPlatformTask; // Cumplimiento AML: tareas on-chain requieren KYC fuera de pre-lanzamiento

            // --- NUEVO: Lógica de Modal Intersticial (Pre-flight) ---
            if (publication.show_preflight_modal) {
                const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
                const currentDay = days[new Date().getDay()];
                const settingsKeys = ['daily_modal_title', `daily_modal_${currentDay}`];

                const settingsResult = await client.query(
                    `SELECT setting_key, setting_value FROM app_settings WHERE setting_key = ANY($1::text[])`,
                    [settingsKeys]
                );

                const settings = settingsResult.rows.reduce((acc, row) => {
                    acc[row.setting_key] = row.setting_value;
                    return acc;
                }, {});

                publication.preflight_modal = {
                    title: settings.daily_modal_title || 'Aviso Importante',
                    message: settings[`daily_modal_${currentDay}`] || 'Mensaje no configurado para hoy.'
                };
            }

            // --- INICIO DE LA LÓGICA DE SEGURIDAD PARA VENTA RÁPIDA ---
            if (publication.is_quick_sale) {
                const isAuthor = publication.author_username === requestingUser;
                const isTargetedUser = publication.target_username === requestingUser;
                const isPublicQuickSale = !publication.target_username;
                const hasExpired = publication.expires_at && new Date(publication.expires_at) < new Date();

                // Si ha expirado, nadie puede verla, ni siquiera el autor, para mantener la consistencia.
                if (hasExpired) {
                    return res.status(404).json({ message: "Esta venta rápida ha expirado." });
                }

                // Reglas de acceso:
                // 1. El autor siempre puede verla (mientras no haya expirado).
                // 2. Si tiene un comprador específico, solo él puede verla.
                // 3. Si es pública (sin comprador específico), cualquier usuario logueado que no sea el autor puede verla.
                if (!isAuthor && !isTargetedUser && !(isPublicQuickSale && !isAuthor)) {
                    // Devolvemos 404 para no revelar la existencia de la venta.
                    return res.status(404).json({ message: "Publicación no encontrada." });
                }
            }
            // --- FIN DE LA LÓGICA DE SEGURIDAD ---

            res.status(200).json(publication);

        } catch (error) {
            console.error(`Error fetching publication details for ID ${id}:`, error);
            res.status(500).json({ message: "Error interno del servidor al obtener los detalles de la publicación." });
        } finally {
            client.release();
        }
    });

    // Ruta para obtener todos los participantes de una publicación
    router.get('/publications/:id/participants', async (req, res) => {
        const { id } = req.params;
        const sql = `
            SELECT pa.acceptor_username, pa.status, pa.created_at as accepted_at, u.average_rating, u.ratings_count
            FROM publication_acceptances pa JOIN users u ON pa.acceptor_username = u.username
            WHERE pa.publication_id = $1 ORDER BY pa.created_at
        `;
        try {
            const result = await pool.query(sql, [id]);
            res.status(200).json(result.rows);
        } catch (error) {
            console.error('Error al obtener participantes:', error);
            res.status(500).json({ message: "Error interno del servidor." });
        }
    });

    // Ruta para ELIMINAR una publicación
    router.delete('/publications/:id', requireAcceptedLegalByUsernameField(['deleterUsername']), async (req, res) => {
        const { id } = req.params;
        const { deleterUsername } = req.body;
        if (!deleterUsername) return res.status(400).json({ message: "Se requiere nombre de usuario." });

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await require('../services/marketplacePayments').assertPublicationMutable(client,id);

            const pubResult = await client.query(
                `SELECT p.*, u.username as author_username
                 FROM publications p
                 JOIN users u ON p.author_id = u.id
                 WHERE p.id = $1
                 FOR UPDATE OF p`,
                [id]
            );
            const pub = pubResult.rows[0];

            if (!pub) throw { status: 404, message: "La publicación no existe." };
            if (pub.deleted_at) throw { status: 400, message: "La publicación ya fue eliminada." };
            if (pub.author_username !== deleterUsername) throw { status: 403, message: "No tienes permiso para eliminar esto." };

            const participantsCheck = await client.query(
                `SELECT 1 FROM publication_acceptances WHERE publication_id = $1 AND status IN ('approved', 'completed') LIMIT 1`,
                [id]
            );
            if (participantsCheck.rowCount > 0) {
                throw { status: 403, message: "No se puede eliminar una tarea con participantes activos." };
            }

            // ✅ Soft delete (no rompe FKs y mantiene historial/auditoría)
            await client.query(
                `UPDATE publications
                 SET deleted_at = NOW(), deleted_by_username = $2
                 WHERE id = $1`,
                [id, deleterUsername]
            );

            // Liberar inmediatamente cualquier reserva RED (autor y compradores pendientes) y cancelar pending_approval
            const releasedHoldRes = await client.query(
                `UPDATE web3_escrow_holds
                 SET status = 'released', released_at = NOW()
                 WHERE publication_id = $1 AND status = 'locked'
                 RETURNING id, amount_locked`,
                [id]
            );
            const releasedBuyerRes = await client.query(
                `UPDATE buyer_purchase_reserves
                 SET status = 'released', release_reason = 'publication_deleted', released_at = NOW()
                 WHERE publication_id = $1 AND status = 'locked'
                 RETURNING id, acceptance_id`,
                [id]
            );
            await client.query(
                `UPDATE publication_acceptances
                 SET status = 'cancelled'
                 WHERE publication_id = $1 AND status = 'pending_approval'`,
                [id]
            );

            await logAuditEvent(client, req, {
                eventType: 'publication.deleted',
                actorUsername: deleterUsername,
                publicationId: parseInt(id, 10),
                category: pub.category,
                metadata: {
                    soft_delete: true,
                    escrow_released_count: releasedHoldRes.rowCount,
                    escrow_released_ids: releasedHoldRes.rows.map(r => r.id),
                    buyer_reserves_released_count: releasedBuyerRes.rowCount,
                    buyer_reserves_released_ids: releasedBuyerRes.rows.map(r => r.id)
                }
            });

            await client.query('COMMIT');
            res.status(200).json({ message: "Publicación eliminada (soft delete) correctamente." });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error("Error al eliminar publicación:", err.message);
            res.status(err.status || 500).json({ message: err.message || "Error interno." });
        } finally {
            client.release();
        }
    });

    // Ruta para PAUSAR/REANUDAR una publicación (REFACTORIZADA PARA MÁXIMA SEGURIDAD)
    router.post('/publications/:id/toggle-pause', requireAcceptedLegalByUsernameField(['username']), async (req, res) => {
        const { id } = req.params;
        const { username } = req.body;

        if (!username) {
            return res.status(400).json({ message: "Se requiere nombre de usuario." });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await require('../services/marketplacePayments').assertPublicationMutable(client,id);

            // 1. OBTENER la publicación y VERIFICAR permisos explícitamente.
            const pubResult = await client.query(
                `SELECT p.is_paused, u.username as author_username FROM publications p JOIN users u ON p.author_id = u.id WHERE p.id = $1 FOR UPDATE`,
                [id]
            );

            if (pubResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: "La publicación no existe." });
            }

            const publication = pubResult.rows[0];

            // 2. Fallar rápido si el usuario no es el autor.
            if (publication.author_username !== username) {
                await client.query('ROLLBACK');
                return res.status(403).json({ message: "No tienes permiso para modificar esta publicación." });
            }

            // 3. Si los permisos son correctos, proceder con la actualización.
            const newPausedState = !publication.is_paused;
            await client.query(
                `UPDATE publications SET is_paused = $1 WHERE id = $2`,
                [newPausedState, id]
            );

            await client.query('COMMIT');

            const message = newPausedState ? "Publicación pausada." : "Publicación reanudada.";
            res.status(200).json({ message, isPaused: newPausedState });

        } catch (error) {
            await client.query('ROLLBACK');
            console.error("Error en toggle-pause:", error);
            res.status(500).json({ message: "Error interno del servidor." });
        } finally {
            if (client) client.release();
        }
    });

    // Ruta para OCULTAR una publicación
    router.post('/publications/:id/hide', requireAcceptedLegalByUsernameField(['username']), async (req, res) => {
        const { id } = req.params;
        const { username } = req.body;

        try {
            const sql = `INSERT INTO hidden_publications (publication_id, hider_username) VALUES ($1, $2) ON CONFLICT DO NOTHING`;
            await pool.query(sql, [id, username]);
            res.status(200).json({ message: "Publicación ocultada de tu vista." });
        } catch (error) {
            console.error("Error en /hide:", error);
            res.status(500).json({ message: "Error interno del servidor." });
        }
    });

    // Ruta para DESHACER OCULTAR (Unhide)
    router.post('/publications/:id/unhide', requireAcceptedLegalByUsernameField(['username']), async (req, res) => {
        const { id } = req.params;
        const { username } = req.body;

        try {
            const sql = `DELETE FROM hidden_publications WHERE publication_id = $1 AND hider_username = $2`;
            await pool.query(sql, [id, username]);
            res.status(200).json({ message: "Publicación restaurada." });
        } catch (error) {
            console.error("Error en /unhide:", error);
            res.status(500).json({ message: "Error interno del servidor." });
        }
    });

};
