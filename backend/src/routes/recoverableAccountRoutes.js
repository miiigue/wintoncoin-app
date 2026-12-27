'use strict';
const router=require('express').Router();
const {rateLimit}=require('express-rate-limit');
const {authenticateToken}=require('../middleware/authMiddleware');
const {trustedOrigin}=require('../middleware/adminSession');
const {resolveWebAuthnRpContext}=require('../services/webauthnService');
const {RecoverableAccounts}=require('../services/recoverableAccounts');
const follow=require('../services/activationFollow');
async function resumeAfter(userId,operation,id) {
    const result=await operation;
    follow.wake(service(),userId,id||result.operationId);
    return result;
}
let instance;
const service=()=>instance ||= new RecoverableAccounts(require('../config/db'));
router.use(authenticateToken,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.method!=='GET'&&!trustedOrigin(req))return res.status(403).json({message:'Origen no autorizado.'});
    if(req.body&&['phrase','seed','mnemonic','pin','privateKey','passphrase'].some(k=>Object.hasOwn(req.body,k)))return res.status(400).json({message:'No envíes frases ni claves al servidor.'});
    next();
});
router.use(rateLimit({windowMs:15*60*1000,limit:120,keyGenerator:req=>String(req.user.userId),standardHeaders:true,legacyHeaders:false}));
const PUBLIC_ERROR_CODES=new Set([
    'SIGNER_LOCK_BUSY','SIGNER_QUEUE_BLOCKED','ACTIVATION_AUTO_STEP_CONFLICT','ACTIVATION_AUTO_STEP_FAILED',
    'ECONOMIC_WRITE_GATE_CONFLICT','PRELAUNCH_ACTIVE','V6_WRITES_NOT_ENABLED',
    'MORA_CHANGED_POST_CONFIRMATION','EXISTING_PREPARED_INTENT_MISMATCH'
]);
const ACTIVATION_MESSAGES=Object.freeze({
    SIGNER_LOCK_BUSY:'Otra operación está confirmándose. Vuelve a comprobar en unos segundos.',
    SIGNER_QUEUE_BLOCKED:'La activación espera la conciliación de otra operación. Contacta con soporte y conserva la referencia de esta activación.',
    ACTIVATION_AUTO_STEP_CONFLICT:'La activación requiere revisión del equipo. Conserva la referencia de esta activación.',
    ACTIVATION_AUTO_STEP_FAILED:'No se pudo continuar la activación en este momento. Intenta nuevamente más tarde.',
    ECONOMIC_WRITE_GATE_CONFLICT:'La activación requiere revisión del equipo. Conserva la referencia de esta activación.',
    PRELAUNCH_ACTIVE:'La activación no está disponible en la fase actual.',
    V6_WRITES_NOT_ENABLED:'La activación no está disponible en la fase actual.',
    MORA_CHANGED_POST_CONFIRMATION:'La activación requiere revisión del equipo. Conserva la referencia de esta activación.',
    EXISTING_PREPARED_INTENT_MISMATCH:'La activación requiere revisión del equipo. Conserva la referencia de esta activación.'
});
const run=(fn,{activation=false}={})=>async(req,res)=>{try{res.json(await fn(req));}catch(e){
    const status=Number.isInteger(e.status)&&e.status>=400&&e.status<=599?e.status:503;
    const safeCode=PUBLIC_ERROR_CODES.has(e.code)?e.code:null;
    const payload=activation
        ? {success:false,message:(safeCode&&ACTIVATION_MESSAGES[safeCode])||
            (status>=500?'No se pudo comprobar la activación. Intenta nuevamente más tarde.':'La activación requiere revisión. Conserva su referencia y contacta con soporte.')}
        : {success:false,message:e.status?e.message:'No se pudo verificar la cuenta. No se ha reemplazado su dirección.'};
    if(safeCode)payload.code=safeCode;
    if(activation&&typeof req.params.id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id))payload.operationId=req.params.id;
    res.status(status).json(payload);
}};
router.get('/activation-readiness',run(req=>service().activationReadiness(req.user.userId)));
router.get('/status',run(req=>service().status(req.user.userId)));
router.post('/registration/options',run(req=>service().options(req.user.userId,resolveWebAuthnRpContext(req))));
router.post('/registration/verify',run(req=>resumeAfter(req.user.userId,service().register(req.user.userId,req.body))));
router.get('/activation/:id',run(req=>follow.enabled()
    ?service().readActivation(req.user.userId,req.params.id)
    :service().activationStatus(req.user.userId,req.params.id),{activation:true}));
router.post('/activation/:id',run(req=>resumeAfter(req.user.userId,service().activate(req.user.userId,req.params.id,req.body,true),req.params.id),{activation:true}));
const recovery=()=>new (require('../services/personalRecovery').PersonalRecovery)(service());
router.get('/recovery/status',run(req=>recovery().status(req.user.userId)));
router.post('/recovery/options',run(req=>recovery().options(req.user.userId,resolveWebAuthnRpContext(req))));
router.post('/recovery/prepare',run(req=>recovery().prepare(req.user.userId,req.body)));
router.post('/recovery/submit',run(req=>recovery().submit(req.user.userId,req.body)));
router.post('/recovery/:id/advance',run(req=>recovery().advance(req.user.userId,req.params.id)));
router.post('/recovery/:id/finalize',run(req=>recovery().finalize(req.user.userId,req.params.id)));
router.get('/recovery/:id/cancel',run(req=>recovery().cancelQuote(req.user.userId,req.params.id)));
router.post('/recovery/:id/cancel',run(req=>recovery().cancel(req.user.userId,req.params.id,req.body)));
module.exports=router;
