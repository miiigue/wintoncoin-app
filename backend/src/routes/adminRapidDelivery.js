'use strict';
// Mounted behind the existing web3 admin session, trusted origin and governance controls.
const router = require('express').Router();
const { rateLimit } = require('express-rate-limit');
const { assertDemoDatabase } = require('../services/demoEnvironmentGuard');

router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.IS_DEMO_ENV !== 'true' || process.env.WINTON_ENVIRONMENT_ID !== 'demo') return res.sendStatus(404);
    if (!req.user?.userId) return res.sendStatus(401);
    if (!['superadmin', 'admin', 'auditor'].includes(req.user.role) ||
        (req.user.role === 'auditor' && !['GET', 'HEAD'].includes(req.method))) return res.sendStatus(403);
    try { assertDemoDatabase(); }
    catch { return res.status(503).json({success:false, message:'No se pudo verificar la base de datos de Demo.'}); }
    next();
});
router.use(rateLimit({
    windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false,
    keyGenerator: req => String(req.user.userId)
}));

function handle(run) {
    return async (req, res) => {
        try {
            const result = await run(require('../services/rapidDeliveryPolicy'), require('../config/db'), req, String(req.user.userId));
            return res.json({success:true, ...result});
        } catch (err) {
            const status = [400, 404, 409, 422].includes(err?.status) ? err.status : 503;
            const messages = {
                400:'Revisa los límites, las opciones y el motivo indicado.',
                404:'No se encontró el reclamo pendiente.',
                409:'Los datos cambiaron. Actualiza el panel antes de continuar.',
                422:'Los valores no cumplen las condiciones de la política.'
            };
            return res.status(status).json({success:false, message:messages[status] || 'No se pudo confirmar el resultado. Actualiza el panel antes de volver a intentar.'});
        }
    };
}

// El historial del reclamo y el registro central deben confirmar juntos.
async function audited(pool, req, mutate) {
    const { logAuditEvent } = require('../services/auditService');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const {result, eventType, metadata} = await mutate(client);
        const audit = await logAuditEvent(client, req, {
            // audit_log.actor_id referencia users, mientras la sesión pertenece a admin_users.
            eventType, actorId:null, actorUsername:req.user.username, category:'rapid_delivery',
            metadata:{...metadata, adminUserId:req.user.userId, actorType:'admin_users'}
        });
        if (!audit?.recorded) throw Error('No se pudo registrar la auditoría.');
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// Solo lectura fuera de la transacción. Un fallo de diagnóstico no invalida una escritura confirmada.
async function snapshot(service, pool, req) {
    const [exposure, providerStatus] = await Promise.all([
        service.getExposure(pool).catch(() => null),
        require('../services/deliveryVerification').providerStatus().catch(() => 'unavailable')
    ]);
    return {exposure, providerStatus, dualAvailable:providerStatus==='match', canEdit:req.user.role!=='auditor'};
}

router.get('/', handle(async (service, pool, req) => {
    const [policy, claims, status] = await Promise.all([
        service.getPolicy(pool), service.listClaims(pool), snapshot(service, pool, req)
    ]);
    return {policy, claims, ...status};
}));
router.post('/policy', handle(async (service, pool, req, actor) => {
    const policy = await audited(pool, req, async client => {
        const saved = await service.setPolicy(client, req.body, actor);
        const {version: _prevVersion, ...settings} = saved;
        return {result:saved, eventType:'rapid_delivery_policy_changed',
            metadata:{version:saved.version, previousVersion:req.body.version, settings}};
    });
    return {policy, ...await snapshot(service, pool, req)};
}));
router.post('/claims/:id', handle(async (service, pool, req, actor) => {
    const claim = await audited(pool, req, async client => {
        const saved = await service.reviewClaim(client, req.params.id, req.body?.action, req.body?.reason, actor);
        return {result:saved, eventType:'rapid_delivery_claim_updated',
            metadata:{operationId:saved.operationId, action:saved.reviewAction, state:saved.state}};
    });
    return {claim, ...await snapshot(service, pool, req)};
}));

module.exports = router;
