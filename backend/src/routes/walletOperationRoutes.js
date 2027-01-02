'use strict';
const express=require('express');
const {rateLimit}=require('express-rate-limit');
const {authenticateToken}=require('../middleware/authMiddleware');
const {trustedOrigin}=require('../middleware/adminSession');
const {WalletOperations}=require('../services/walletOperations');
const router=express.Router();
let instance;
const service=()=>instance ||= new WalletOperations(require('../config/db'));
const consent=require('../services/exchangeCollateralConsent');
const pool=require('../config/db');
const idValid=id=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
router.use(authenticateToken,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.method!=='GET'&&!trustedOrigin(req))return res.status(403).json({message:'Origen no autorizado.'});
    next();
});
const limit=rateLimit({windowMs:15*60*1000,limit:60,keyGenerator:req=>String(req.user.userId),standardHeaders:true,legacyHeaders:false});
const run=fn=>async(req,res)=>{
    try {const result=await fn(req);res.status(result.success?200:202).json(result);}
    catch(e){res.status(e.status || 503).json({success:false,accepted:e.status===202,message:e.status?e.message:'No se pudo comprobar la operación. Consulta su estado antes de repetirla.',operationId:e.operationId,fundingOperationId:e.fundingOperationId});}
};
router.get('/publication-access',async(req,res)=>{
 let hasWallet=false;
 try{
  const result=await require('../config/db').query('SELECT web3_wallet_address FROM users WHERE id = $1',[req.user.userId]);
  if(!result.rows[0])return res.status(404).json({message:'No se encontró tu cuenta.'});
  const wallet=result.rows[0].web3_wallet_address;
  const {isAddress,ZeroAddress}=require('ethers');
  hasWallet=Boolean(wallet&&isAddress(wallet)&&wallet.toLowerCase()!==ZeroAddress);
  await require('../services/publicationKyc').requirePublicationKyc(result.rows[0]);
  return res.json({success:true,hasWallet,approved:true});
 }catch(error){
  if(error.code==='PUBLICATION_KYC_REQUIRED')return res.json({success:true,hasWallet,approved:false,message:error.message});
  return res.status(error.status||503).json({success:false,hasWallet,message:'No pudimos comprobar tu verificación de identidad. Intenta nuevamente.'});
 }
});
const sales=action=>run(req=>require('../services/saleCheckout').handle(pool,action,req.user.userId,req.params.id,req.body,req.query));
router.get('/sales',limit,sales('list'));
router.get('/sales/:id',limit,sales('review'));
for(const action of ['quote','sign','resume','withdraw'])router.post('/sales/:id/'+action,limit,sales(action));
router.get('/incoming-payments',require('../services/incomingPayments').stream);
const pendingRatingsLimit=rateLimit({windowMs:15*60*1000,limit:120,keyGenerator:req=>String(req.user.userId),standardHeaders:true,legacyHeaders:false});
router.get('/pending-ratings',pendingRatingsLimit,async(req,res)=>{
 try{
  const items=await require('../services/pendingRatingsService').listPendingRatingsForUser(pool,req.user);
  return res.status(200).json({success:true,items});
 }catch(error){
  if(error?.status===401||error?.status===503){
   return res.status(error.status).json({success:false,message:error.message});
  }
  console.error('[pending-ratings] error al consultar calificaciones pendientes');
  return res.status(500).json({success:false,message:'No se pudieron cargar las calificaciones pendientes.'});
 }
});
router.get('/rating-status',pendingRatingsLimit,async(req,res)=>{
 try{
  const rated=await require('../services/pendingRatingsService').hasSubmittedRating(pool,req.user,{
   publicationId:req.query.publicationId,
   counterpartyUsername:req.query.counterparty
  });
  return res.status(200).json({success:true,rated});
 }catch(error){
  if(error?.status===400||error?.status===401||error?.status===503){
   return res.status(error.status).json({success:false,message:error.message});
  }
  console.error('[rating-status] error al consultar estado de calificación');
  return res.status(500).json({success:false,message:'No se pudo comprobar el estado de la calificación.'});
 }
});
const pendingTaskConfirmationsLimit=rateLimit({windowMs:15*60*1000,limit:120,keyGenerator:req=>String(req.user.userId),standardHeaders:true,legacyHeaders:false});
router.get('/pending-task-confirmations',pendingTaskConfirmationsLimit,async(req,res)=>{
 try{
  const items=await require('../services/pendingTaskConfirmationsService').listPendingTaskConfirmationsForUser(pool,req.user);
  return res.status(200).json({success:true,items});
 }catch(error){
  if(error?.status===401||error?.status===503){
   return res.status(error.status).json({success:false,message:error.message});
  }
  console.error('[pending-task-confirmations] error al consultar tareas pendientes de confirmación');
  return res.status(500).json({success:false,message:'No se pudieron cargar las tareas pendientes de confirmar.'});
 }
});
const walletPositionsLimit=rateLimit({windowMs:15*60*1000,limit:60,keyGenerator:req=>String(req.user.userId),standardHeaders:true,legacyHeaders:false});
function buildWalletPositionsEtag(asset,data){
 return `W/"${asset}:${data.chainId||'0'}:${data.wallet||'none'}:${data.blockHash||'none'}:${data.projectionVersion||1}:${data.filter||'all'}:${data.pagination?.offset||0}:${data.pagination?.limit||50}:${data.totalItemsCount||0}:${data.reconciledExact?1:0}:${data.backfillInProgress?1:0}:${data.historyStatus||'ok'}"`;
}
router.get('/red-commitments',walletPositionsLimit,async(req,res)=>{
 try{
  const pagination={};
  if(req.query.offset!==undefined)pagination.offset=req.query.offset;
  if(req.query.limit!==undefined)pagination.limit=req.query.limit;
  if(req.query.atBlock!==undefined)pagination.atBlock=req.query.atBlock;
  if(req.query.filter!==undefined)pagination.filter=req.query.filter;
  const data=await require('../services/walletPositionsService').getRedCommitmentsForUser(pool,req.user,{pagination});
  const etag=buildWalletPositionsEtag('red',data);
  res.setHeader('Cache-Control','private, no-cache');
  res.setHeader('Vary','Authorization, Cookie');
  if(data.historyStatus!=='unavailable'){
   res.setHeader('ETag',etag);
   res.setHeader('Access-Control-Expose-Headers','ETag');
   if(req.headers['if-none-match']===etag){return res.status(304).end();}
  }
  return res.status(200).json({success:true,...data});
 }catch(error){
  if(error?.status===400||error?.status===401||error?.status===404||error?.status===503){
   return res.status(error.status).json({success:false,message:error.message});
  }
  console.error('[red-commitments] error al consultar compromisos RED');
  return res.status(503).json({success:false,message:'No pudimos verificar tus compromisos RED en este momento.'});
 }
});
router.get('/blue-positions',walletPositionsLimit,async(req,res)=>{
 try{
  const pagination={};
  if(req.query.offset!==undefined)pagination.offset=req.query.offset;
  if(req.query.limit!==undefined)pagination.limit=req.query.limit;
  if(req.query.atBlock!==undefined)pagination.atBlock=req.query.atBlock;
  if(req.query.filter!==undefined)pagination.filter=req.query.filter;
  const data=await require('../services/walletPositionsService').getBluePositionsForUser(pool,req.user,{pagination});
  const etag=buildWalletPositionsEtag('blue',data);
  res.setHeader('Cache-Control','private, no-cache');
  res.setHeader('Vary','Authorization, Cookie');
  if(data.historyStatus!=='unavailable'){
   res.setHeader('ETag',etag);
   res.setHeader('Access-Control-Expose-Headers','ETag');
   if(req.headers['if-none-match']===etag){return res.status(304).end();}
  }
  return res.status(200).json({success:true,...data});
 }catch(error){
  if(error?.status===400||error?.status===401||error?.status===404||error?.status===503){
   return res.status(error.status).json({success:false,message:error.message});
  }
  console.error('[blue-positions] error al consultar posiciones BLUE');
  return res.status(503).json({success:false,message:'No pudimos verificar tu detalle de BLUE en este momento.'});
 }
});
router.get('/sponsorship-quota',run(async req=>{
 const config=require('../services/marketplaceDeployment').configuration();
 const settingsRows=(await pool.query("SELECT setting_key,setting_value FROM app_settings WHERE setting_key IN ('gas_sponsor_enabled','gas_sponsor_daily_user_operations','gas_sponsor_daily_budget_wei','gas_sponsor_max_topup_wei')")).rows;
 const settings=Object.fromEntries(settingsRows.map(x=>[x.setting_key,x.setting_value]));
 const enabled=settings.gas_sponsor_enabled==='true';
 const valid=['gas_sponsor_daily_user_operations','gas_sponsor_daily_budget_wei','gas_sponsor_max_topup_wei']
  .every(key=>/^[0-9]{1,78}$/.test(String(settings[key]??'')));
 if(!enabled||!valid)return {success:true,enabled:false,used:0,limit:0,remaining:0,globalExhausted:true};
 const limit=Number(settings.gas_sponsor_daily_user_operations);
 const cap=BigInt(settings.gas_sponsor_daily_budget_wei||'0');
 const max=BigInt(settings.gas_sponsor_max_topup_wei||'0');
 if(!enabled||!Number.isSafeInteger(limit)||limit<1||cap<=0n||max<=0n){
  return {success:true,enabled:false,used:0,limit:0,remaining:0,globalExhausted:true};
 }
 const usage=await require('../services/gasBudgetUsage').usage(pool,String(config.chainId),req.user.userId,null);
 const used=Math.max(0,Number(usage?.user_count||0));
 const globalExhausted=BigInt(usage?.total||'0')+max>cap;
 return {success:true,enabled:true,used,limit,remaining:globalExhausted?0:Math.max(0,limit-used),globalExhausted};
}));
router.get('/marketplace/terms',run(async()=>({success:true,...await require('../services/marketplacePayments').service().terms()})));
router.get('/automatic-collateral-consent',run(async req=>({success:true,...await consent.getStatus(pool,req.user.userId)})));
router.post('/automatic-collateral-consent/accept',limit,run(async req=>{
    const client=await pool.connect();
    try{return {success:true,...await consent.accept(client,req.user.userId,req.body,req)};}
    finally{client.release();}
}));
router.post('/automatic-collateral-consent/revoke',limit,run(async req=>{
    const client=await pool.connect();
    try{return {success:true,...await consent.revoke(client,req.user.userId,req)};}
    finally{client.release();}
}));
router.get('/marketplace/:id',run(req=>{
 if(!idValid(req.params.id))throw Object.assign(new Error('Referencia inválida.'),{status:400});
 return require('../services/marketplacePayments').service().status(req.user.userId,req.params.id);
}));
router.post('/marketplace/:id/authorize',limit,run(req=>{
 if(!idValid(req.params.id))throw Object.assign(new Error('Referencia inválida.'),{status:400});
 return require('../services/marketplacePayments').service().authorize(req.user.userId,req.params.id,req.body.signature);
}));
router.post('/prepare',limit,run(req=>service().prepare(req.user.userId,req.body)));
router.post('/:id/authorize',limit,run(req=>{
    if(!idValid(req.params.id))throw Object.assign(new Error('Referencia inválida.'),{status:400});
    if(req.body.pin||req.body.passphrase)throw Object.assign(new Error('Nunca envíes tu frase al servidor. Actualiza la aplicación.'),{status:400});
    return service().authorize(req.user.userId,req.params.id,req.body.authorization);
}));
router.post('/:id/abandon',limit,run(req=>{
    if(!idValid(req.params.id))throw Object.assign(new Error('Referencia inválida.'),{status:400});
    return service().abandon(req.user.userId,req.params.id);
}));
router.get('/:id',run(req=>{
    if(!idValid(req.params.id))throw Object.assign(new Error('Referencia inválida.'),{status:400});
    return service().status(req.user.userId,req.params.id);
}));
module.exports=router;
