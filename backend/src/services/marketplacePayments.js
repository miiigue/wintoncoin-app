'use strict';
const {Contract,Interface,parseUnits,formatUnits,id:hash}=require('ethers');
const deployment=require('./marketplaceDeployment');
const v6=require('./marketplacePaymentV6');
const {paymentBlocker}=require('./marketplaceKycV6');
const {ChainOperationStore,locked,publicResult,error}=require('./chainOperationStore');
const {confirmedReceipt}=require('./chainConfirmation');
const {canRenewUnsentPayment}=require('./marketplaceExpiry');
const {paymentSigner}=require('./paymentRelayers');
const signerKey=row=>'signer:'+row.chain_id+':'+row.sender;
// El gate operativo de Demo ya ejecutó validateV6Demo contra el manifiesto fijado.
function verifiedDemo(gate,config){
 return config.epoch==='V6_DEMO' && gate?.epoch===config.epoch && gate.enabled===true &&
  gate.indexerReady===true && gate.fingerprint===config.fingerprint && !!config.fingerprint;
}
const simulationErrors=new Map(Object.entries({
 InvalidSignature:'La cuenta no validó la firma. Revisa tu método de acceso.',
 InsufficientCapacity:'El límite disponible no cubre el compromiso RED de este pago.',
 InsufficientBlue:'Tu saldo BLUE cambió. Revisa el saldo antes de volver a autorizar.',
 KycNotVerified:'El contrato no pudo validar a los participantes o a la tesorería. Consulta nuevamente el estado.',
 OverdueCommitments:'Tienes compromisos vencidos pendientes.',
 AuthorizationExpired:'El resumen venció. Vuelve a solicitarlo desde la publicación.',
 AuthorizationStateChanged:'Tu saldo o las condiciones cambiaron. Necesitas un resumen actualizado.',
 InvalidNonce:'La autorización quedó desactualizada. Necesitas un nuevo resumen.'
}).map(([name,message])=>[hash(name+'()').slice(0,10),message]));
const {randomUUID}=require('crypto');
const safeExecution=require('./safeExecution');
const safePolicy=require('./safeAccountPolicy');
const abi=[
 'function quoteMixedPayment(address payer,uint256 amount) view returns(uint256 fee,uint256 blueAmount,uint256 redAmount,uint256 duration)',
 'function processAuthorizedMixedPayment((address payer,address payee,uint256 amount,uint256 feeBps,uint256 blueAmount,uint256 redAmount,uint256 duration,uint256 nonce,uint256 deadline,bytes32 agreementHash,bytes32 payerStateHash) auth,bytes signature)',
 'event PaymentFunding(address indexed payer,address indexed payee,uint256 blueConsumed,uint256 redCreated)',
 'event PairedPaymentFunding(address indexed payer,address indexed payee,uint256 redIssued,uint256 redAmortized,uint256 netRedIncrease,uint256 finalRedBalance)',
 'function treasury() view returns(address)',
 'function isKYCVerified(address) view returns(bool)',
 'function paymentNonces(address) view returns(uint256)',
 'function commissionBps() view returns(uint256)',
 'function COMMITMENT_DURATION() view returns(uint256)',
 'function paymentStateHash(address) view returns(bytes32)',
 'event PaymentProcessed(address indexed payer,address indexed payee,uint256 netAmount,uint256 fee,uint256 lotId,uint256 dueAt)',
 'event DebtAmortized(address indexed user,uint256 amountAmortized,uint256 remainingTotalDebt)'
];
const {assertTreasuryReady}=require('./marketplacePreflight');
const mixedTypes={MixedPayment:['payer:address','payee:address','amount:uint256','feeBps:uint256','blueAmount:uint256','redAmount:uint256','duration:uint256','nonce:uint256','deadline:uint256','agreementHash:bytes32','payerStateHash:bytes32'].map(s=>{const [name,type]=s.split(':');return {name,type};})};
const uuid=s=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(s||'');

function expiredPayment(row){
 return {...publicResult(row),state:'expired',authorization:null,success:false,requiresSignature:false,settled:false,canRetryAuthorization:false,canRenew:true,message:'El resumen venció sin registrar un envío. Vuelve a confirmar el pago desde la publicación para revisar un resumen actualizado.'};
}
class MarketplacePayments {
 constructor(pool,rpc=deployment.provider(),config=deployment.configuration(),options={}) {
  this.pool=pool;this.rpc=rpc;this.config=config;this.options=options;
  // Controllers keep a business transaction open. A separate pool prevents
  // concurrent requests from consuming every connection needed to save a signature.
  const extra=config.epoch==='V6_DEMO'&&process.env.IS_DEMO_ENV==='true'&&process.env.WINTON_ENVIRONMENT_ID==='demo'
   ? Math.min(7,process.env.DEMO_PAYMENT_RELAYER_KEYS?.split(',').length||0):0;
  this.journalPool=options.journalPool||new (require('pg').Pool)({...pool.options,max:4+extra,connectionTimeoutMillis:5000});
  this.store=new ChainOperationStore(this.journalPool,rpc,{deployment,...options});
  this.walletService=options.walletService||require('./walletService');
 }
 async terms(){
  await deployment.validate(this.rpc,this.config);
  if(deployment.isV6Epoch(this.config.epoch)){
   const c=new Contract(this.config.contracts.ProtocolConfig,['function activeConfig() view returns(uint128,uint48,uint16)'],this.rpc);
   const [,duration,fee]=await c.activeConfig();
   return {feeBps:String(fee),durationSeconds:String(duration)};
  }
  const c=new Contract(this.config.contracts.CoreProtocol,abi,this.rpc);
  return {feeBps:String(await c.commissionBps()),durationSeconds:String(await c.COMMITMENT_DURATION())};
 }
 async begin(client,p,pin) {
  const gate=await require('./economicWriteGate').assertOperational({pool:this.pool,config:this.config,operation:'marketplace_begin'});
  if(!/^[1-9]\d*$/.test(String(p.publicationId))||!/^\d{1,12}(\.\d{1,6})?$/.test(String(p.amount)))throw error('Publicación o importe inválido.',400);
  if(p.acceptanceId&&!/^[1-9]\d*$/.test(String(p.acceptanceId)))throw error('Participación inválida.',400);
  const publicationSnapshot=(await client.query('SELECT * FROM publications WHERE id=$1 FOR UPDATE',[p.publicationId])).rows[0];
  if(!publicationSnapshot)throw error('Publicación no encontrada.',404);
  if(publicationSnapshot.sale_terms)throw error('Esta venta requiere el acuerdo firmado por ambas partes.',409);
  if(this.config.contracts.SaleTermsV61 && p.acceptanceId){
    const prior=await client.query("SELECT 1 FROM term_sale_acceptances WHERE acceptance_id=$1 AND state<>'withdrawn'",[p.acceptanceId]);
    if(prior.rowCount)throw error('Ya hay un acuerdo para esta compra. Consulta su estado.',409);
  }
  const users=(await client.query('SELECT id,username,web3_wallet_address,account_status,is_minor,has_transaction_pin FROM users WHERE username IN ($1,$2)',[p.payer,p.payee])).rows;
  const payer=users.find(u=>u.username===p.payer),payee=users.find(u=>u.username===p.payee);
  if(!payer||!payee||payer.id===payee.id)throw error('Participantes inválidos.',400);
  if(users.some(u=>u.account_status!=='active'||!u.web3_wallet_address))throw error('Ambas cuentas deben estar activas y tener su billetera asociada.',403);
  if(payer.is_minor)throw error('Este pago requiere una autorización propia del tutor. No se puede cargar un compromiso a otra persona usando el PIN del menor.',403);
  if(this.config.contracts.SaleTermsV61){
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[payer.id]);
    const locked=await require('./termSaleAcceptance').getActiveTermReserveUnits(client,{walletAddress:payer.web3_wallet_address});
    if(locked>0n)throw error('Hay capacidad reservada. Resuelve primero la venta pendiente.',409);
    if(!p.acceptanceId){
      const buyerLocked=await require('./buyerCoverageService').getActiveBuyerReserveUnits(client,{walletAddress:payer.web3_wallet_address,includeInFlightOps:false});
      if(buyerLocked>0n)throw error('Tienes compras pendientes con capacidad reservada. Completa o cancela esas compras primero.',409);
    }
  }
  await safeExecution.account(this.pool,payer.id,this.config.chainId);
  const amount=parseUnits(String(p.amount),6);
  if(amount<=0n)throw error('Importe inválido.',400);
  let reference;
  if(p.acceptanceId)reference='acceptance:'+p.acceptanceId;
  else if(p.category==='donation') {if(!uuid(p.requestId))throw error('Falta una referencia válida para recuperar esta donación.',400);reference='donation:'+payer.id+':'+p.publicationId+':'+p.requestId;}
  else reference='quick-sale:'+p.publicationId;
  const coreAddress=deployment.isV6Epoch(this.config.epoch)?this.config.contracts.PaymentEngine:this.config.contracts.CoreProtocol;
  const key=['marketplace',this.config.chainId,coreAddress.toLowerCase(),reference].join(':');
  const signer=paymentSigner(this.config,payer.id,null,this.options);
  const payload={...p,preparationAttemptId:randomUUID(),epoch:this.config.epoch,publicationTitle:publicationSnapshot.title||null,publicationSnapshot:hash(JSON.stringify(publicationSnapshot)),paymentKey:key,amount:formatUnits(amount,6),payerId:payer.id,payeeId:payee.id,payerWallet:payer.web3_wallet_address.toLowerCase(),payeeWallet:payee.web3_wallet_address.toLowerCase(),fingerprint:this.config.fingerprint,core:coreAddress};
  // The controller holds the publication lock. Persist outside its transaction;
  // user_id is intentionally NULL to avoid waiting on its users FK row locks.
  {
   const previous=(await this.journalPool.query("SELECT * FROM chain_operations WHERE request_key=$1 OR (kind='marketplace' AND payload->>'paymentKey'=$1) ORDER BY created_at DESC LIMIT 1",[key])).rows[0];
   let row=previous;
   if(row?.state==='abandoned')throw error('La compra fue cancelada. Vuelve a la publicación.',409);
   if(row?.state==='prepared'&&row.steps.length===0&&(!row.payload.authorization||
      canRenewUnsentPayment(row,(await this.rpc.getBlock('latest'))?.timestamp,false))){
    // La publicación ya está bloqueada. pg_try_advisory_lock nunca espera al firmante.
    row=await locked(this.journalPool,signerKey(row),async db=>{
     const updated=await db.query(`UPDATE chain_operations SET payload=$2,sender=$3,resource_key=$4,updated_at=NOW()
      WHERE id=$1 AND state='prepared' AND steps='[]'::jsonb AND payload=$5::jsonb
      AND NOT EXISTS (SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1)
      RETURNING *`,[row.id,JSON.stringify(payload),signer.address.toLowerCase(),'payment:'+payload.payerWallet,JSON.stringify(row.payload)]);
     if(!updated.rowCount)throw error('El pago cambió. Consulta su estado.',409);
     return updated.rows[0];
    });
   }
   if(row) {
    for(const field of ['payerId','payeeId','amount','publicationId','acceptanceId','category'])if(row.payload[field]!==payload[field])throw error('Esta publicación ya tiene otro pago registrado; consulta su estado.',409);
    if(row.state==='failed'){
     const receipt=await confirmedReceipt(this.rpc,row.steps[0]?.hash,this.options);
     if(!receipt||receipt.status!==0)throw error('Primero debe verificarse el rechazo del intento anterior.');
     // New PIN consent starts a distinct attempt only after a proven revert.
     row=null;
    }
   }
   if(!row) {
    // Authorization is signed in the client after preparation.
    row=await this.store.prepare({key:previous?key+':retry:'+randomUUID():key,chainId:this.config.chainId,sender:signer.address,resource:'payment:'+payload.payerWallet,kind:'marketplace',payload});
   }
   if(row.state==='prepared'&&!row.payload.authorization && deployment.isV6Epoch(payload.epoch)) {
    if(!verifiedDemo(gate,this.config))await deployment.validate(this.rpc,this.config);
    const q=await v6.quotePayment(this.rpc,this.config.contracts,payload.payerWallet,amount);
    if(String(q.feeBps)!==String(p.expectedFeeBps))throw error('La comisión cambió. Revisa el pago.',409);
    const authorization={payer:payload.payerWallet,payee:payload.payeeWallet,amount:String(amount),feeBps:String(q.feeBps),blueAmount:String(q.blueAmount),redAmount:String(q.redAmount),duration:String(q.duration),nonce:String(q.nonce),deadline:q.block.timestamp+900,agreementHash:hash(key),payerStateHash:q.payerStateHash};
    await this.saveAuthorization(row,authorization);
   } else if(row.state==='prepared'&&!row.payload.authorization) {
    await deployment.validate(this.rpc,this.config);
    const core=new Contract(payload.core,abi,this.rpc);
    const [nonce,feeBps,payerStateHash,block]=await Promise.all([core.paymentNonces(payload.payerWallet),core.commissionBps(),core.paymentStateHash(payload.payerWallet),this.rpc.getBlock('latest')]);
    if(String(feeBps)!==String(p.expectedFeeBps))throw error('La comisión cambió. Revisa el pago.',409);
    await assertTreasuryReady(core,amount,feeBps);
    const quote=await core.quoteMixedPayment(payload.payerWallet,amount);
    if(quote.fee!==amount*feeBps/10000n)throw error('Las condiciones cambiaron. Solicita un nuevo resumen.',409);
    const authorization={payer:payload.payerWallet,payee:payload.payeeWallet,amount:amount.toString(),feeBps:feeBps.toString(),blueAmount:quote.blueAmount.toString(),redAmount:quote.redAmount.toString(),duration:quote.duration.toString(),nonce:nonce.toString(),deadline:block.timestamp+900,agreementHash:hash(key),payerStateHash};
    await this.saveAuthorization(row,authorization);
   }
   const result=await this.status(payer.id,row.id);
   // Always unwind the caller's transaction. Only the receipt projector below
   // marks a real payment complete, including recovery after a process crash.
   throw Object.assign(error(result.message,409),{code:result.settled?'PAYMENT_SETTLED':'PAYMENT_PENDING',operationId:row.id,state:result.state});
  }
 }
 async saveAuthorization(row,authorization){
  // Guarda de vigencia e identidad de intento (CODEX-352 / CODEX-353):
  // impide que una respuesta tardía A reactive o sobrescriba una fila `prepared`
  // caducada (>15 min), ya liquidada o renovada por un intento B con payload idéntico.
  const attemptId=row?.payload?.preparationAttemptId;
  if(!uuid(attemptId))throw error('El pago cambió. Consulta su estado.',409);
  const result=await this.journalPool.query(`UPDATE chain_operations SET payload=payload||$2::jsonb, updated_at=NOW()
   WHERE id=$1 AND state='prepared' AND COALESCE(steps,'[]'::jsonb)='[]'::jsonb
     AND payload->'authorization' IS NULL
     AND payload->>'preparationAttemptId'=$4
     AND payload=$3::jsonb
     AND updated_at > NOW() - INTERVAL '15 minutes'
     AND NOT EXISTS (SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1)`,
   [row.id,JSON.stringify({authorization}),JSON.stringify(row.payload),attemptId]);
  if(result.rowCount!==1)throw error('El pago cambió. Consulta su estado.',409);
 }
 async authorize(userId,operationId,signature) {
  const started=Date.now();
  // En Demo, store.authorize verifica el despliegue y el gate bajo el lock del firmante.
  const demo=this.config.epoch==='V6_DEMO'&&String(this.config.chainId)==='11155420';
  if(!demo)await require('./economicWriteGate').assertOperational({pool:this.pool,config:this.config,operation:'marketplace_authorize'});
  const row=await this.store.get(operationId);
  if(row.kind!=='marketplace'||row.payload.payerId!==userId)throw error('Pago no encontrado.',404);
  if(typeof signature!=='string'||!/^0x(?:[0-9a-f]{2}){65,16384}$/i.test(signature))throw error('Autorización inválida.',400);
  await require('./demoPaymentQueue').authorizePayment(this.store,operationId,async fresh=>{
   const p=fresh.payload;
   if(fresh.kind!=='marketplace'||p.payerId!==userId||!p.authorization||fresh.steps.length!==0||
      fresh.sender!==row.sender||!require('util').isDeepStrictEqual(p.authorization,row.payload.authorization))
    throw error('La autorización cambió. Revisa nuevamente el resumen.',409);
   if(!demo)await deployment.validate(this.rpc,this.config);
   else if(p.epoch!==this.config.epoch||p.fingerprint!==this.config.fingerprint||!p.fingerprint||
           String(fresh.chain_id)!==String(this.config.chainId))throw error('El despliegue del pago cambió.',409);
   const a=await safeExecution.account(this.pool,userId,this.config.chainId);
   if(a.address!==p.payerWallet||p.fingerprint!==this.config.fingerprint)throw error('La cuenta o el despliegue cambió.');
   if(demo){
    const blocker=await paymentBlocker(this.rpc,this.config,fresh);
    if(blocker)throw Object.assign(error(blocker.message,blocker.status),{code:blocker.code,operationId});
   }
   if(!deployment.isV6Epoch(p.epoch))await assertTreasuryReady(new Contract(p.core,abi,this.rpc),p.authorization.amount,p.authorization.feeBps);
   await safePolicy.validateAccount(this.rpc,safePolicy.configuration(),a);
   return locked(this.pool,'publication-authorization:'+p.publicationId,async client=>{
    await client.query('BEGIN');
    try {
     const publication=(await client.query('SELECT * FROM publications WHERE id=$1 FOR UPDATE',[p.publicationId])).rows[0];
     if(!publication||hash(JSON.stringify(publication))!==p.publicationSnapshot)throw error('La publicación cambió. Solicita un nuevo resumen.');
     const participants=(await client.query('SELECT account_status FROM users WHERE id IN ($1,$2)',[p.payerId,p.payeeId])).rows;
     if(participants.length!==2||participants.some(u=>u.account_status!=='active'))throw error('Participante no habilitado.',403);
     const call=deployment.isV6Epoch(p.epoch)?v6.paymentCall(this.config.contracts,p.authorization,signature):{to:p.core,value:'0',data:new Interface(abi).encodeFunctionData('processAuthorizedMixedPayment',[p.authorization,signature]),label:'Pago autorizado por el usuario'};
     const signer=paymentSigner(this.config,userId,fresh.sender,this.options);
     const from=signer.address;
     if(from.toLowerCase()!==fresh.sender.toLowerCase())throw error('El operador de pago requiere revisión.',409);
     try {await this.rpc.call({...call,from});}
     catch(err){
      if(!deployment.isV6Epoch(p.epoch)||err.code!=='CALL_EXCEPTION')throw err;
      const selector=typeof err.data==='string'?err.data.slice(0,10):'';
      const reason=simulationErrors.get(selector);
      console.warn('[MARKETPLACE] Simulación rechazada',{operationId,selector:reason?selector:'unknown'});
      throw error((reason||'El contrato rechazó la simulación de este pago.')+' No se envió este intento.',409);
     }
     const step=await safeExecution.sponsoredStep(this.journalPool,this.rpc,this.config.chainId,userId,fresh,call,signer);
     await client.query('COMMIT');
     console.info('[payment-trace]',{phase:'authorized',ms:Date.now()-started,ref:String(operationId).slice(0,8),kind:'marketplace'});
     return [step];
    }catch(e){await client.query('ROLLBACK');throw e;}
   });
  });
  if(demo)console.info('[payment-trace]',{phase:'authorization_returned',ref:String(operationId).slice(0,8),ms:Date.now()-started});
  return this.status(userId,operationId,false);
 }
 async status(userId,operationId,preview=true) {
  const row=await this.store.get(operationId);
  if(row.kind!=='marketplace'||row.payload.payerId!==userId)throw error('Pago no encontrado.',404);
  // Usar la misma instantánea de la operación, nunca los rótulos del navegador.
  const paymentContext={
   publicationId:String(row.payload.publicationId),
   recipient:row.payload.payee,
   address:row.payload.payeeWallet,
   concept:row.payload.publicationTitle||null
  };
  const paymentResult={...publicResult(row),paymentContext};
  const settled=(await this.journalPool.query('SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1',[row.id])).rowCount>0;
  if(row.state==='abandoned'&&row.error_code==='EXPIRED_UNSENT'&&row.steps.length===0&&!settled)
   return {...expiredPayment(row),paymentContext};
  if(row.state==='abandoned'&&row.error_code==='CANCELLED_UNSENT'&&row.steps.length===0&&!settled)
   return {...paymentResult,state:'expired',authorization:null,success:false,settled:false,canRenew:true,cancelled:true,message:'La compra fue cancelada sin envío. Vuelve a la publicación.'};
  if(row.state==='prepared'&&deployment.isV6Epoch(row.payload.epoch)){
   if(row.payload.fingerprint!==this.config.fingerprint)throw error('El despliegue del pago cambió.');
   const waiting={...paymentResult,authorization:null,requiresSignature:false,canRetryAuthorization:false,success:false,settled:false,message:'Estamos comprobando la autorización. Consulta este mismo pago.'};
   if(row.steps.length!==0||!row.payload.authorization||settled)return waiting;
   const block=await this.rpc.getBlock('latest');
   if(!Number.isSafeInteger(block?.timestamp)||block.timestamp<=0||!Number.isSafeInteger(Number(row.payload.authorization.deadline))||Number(row.payload.authorization.deadline)<=0)return waiting;
   // Keep network waits outside the relayer lock. Never ask for another
   // signature until the row and the absence of a settlement are rechecked.
   const expired=canRenewUnsentPayment(row,block.timestamp,settled);
   const blocker=!expired && (row.payload.epoch==='V6_DEMO'||this.config.epoch==='V6_DEMO')
    ? await paymentBlocker(this.rpc,this.config,row,block) : null;
   try {
    return await locked(this.journalPool,signerKey(row),async db=>{
     const check=await db.query(`SELECT 1 FROM chain_operations WHERE id=$1 AND state='prepared'
      AND steps='[]'::jsonb AND payload=$2::jsonb AND sender=$3
      AND NOT EXISTS (SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1)`,[row.id,JSON.stringify(row.payload),row.sender]);
     if(!check.rowCount)return waiting;
     if(expired)return {...expiredPayment(row),paymentContext};
     if(blocker)return {...waiting,code:blocker.code,message:blocker.message};
     return {...paymentResult,authorization:v6.paymentRequest(this.config.contracts,row.payload.authorization),canRetryAuthorization:true,success:false,settled:false,message:'Revisa y autoriza el pago en tu dispositivo.'};
    });
   }catch(err){if(err.code==='SIGNER_LOCK_BUSY')return waiting;throw err;}
  }
  if(row.state==='prepared'&&row.steps.length===0&&row.payload.authorization&&!settled){
   const block=await this.rpc.getBlock('latest');
   if(canRenewUnsentPayment(row,block?.timestamp,settled))return {...expiredPayment(row),paymentContext};
  }
  if(row.state==='prepared'&&row.payload.authorization)await assertTreasuryReady(new Contract(row.payload.core,abi,this.rpc),row.payload.authorization.amount,row.payload.authorization.feeBps);
  if(preview&&!settled&&row.state==='pending'&&row.steps?.length===1&&
     row.payload.fingerprint===this.config.fingerprint&&row.payload.epoch===this.config.epoch&&
     String(row.chain_id)===String(this.config.chainId)&&this.config.epoch==='V6_DEMO'){
   const amount=await require('./incomingPayments').includedAmount({
    kind:row.kind,hash:paymentResult.txHash,authorization:row.payload.authorization,wallet:row.payload.payeeWallet
   },this.rpc,this.config);
   if(amount!==null)return {...paymentResult,included:true,authorization:null,success:false,settled:false,
    message:'La red incluyó tu pago. Falta la confirmación definitiva. Puedes cerrar esta ventana sin repetirlo.'};
  }
  // Solo una liquidación registrada permite emitir el comprobante.
  let receiptSummary=null;
  if(settled){
   const a=row.payload?.authorization||{};
   const amountUnits=a.amount!==undefined?BigInt(a.amount):parseUnits(String(row.payload?.amount||'0'),6);
   const feeUnits=a.feeBps!==undefined?(amountUnits*BigInt(a.feeBps)/10000n):0n;
   const totalUnits=amountUnits+feeUnits;
   const blueUsedUnits=a.blueAmount!==undefined?BigInt(a.blueAmount):0n;
   const redAssumedUnits=a.redAmount!==undefined?BigInt(a.redAmount):totalUnits;
   const durationDays=a.duration!==undefined&&Number.isFinite(Number(a.duration))?Math.round(Number(a.duration)/86400):null;
   let concept=null,amortizedBlue=null,settledAt=null,txHash=row.steps?.[0]?.hash||null;
   try{
    const detail=await this.journalPool.query(
     `SELECT s.tx_hash,s.applied_at,p.title,
             COALESCE((SELECT SUM(ABS(t.blue_change)) FROM transactions t WHERE t.user_id=$2 AND t.type='amortization' AND t.tx_hash=s.tx_hash),0)::text AS amortized_blue
      FROM marketplace_payment_settlements s
      LEFT JOIN publications p ON p.id=NULLIF($3,'')::integer
      WHERE s.operation_id=$1 LIMIT 1`,
     [row.id,userId,String(row.payload?.publicationId||'')]
    );
    const d=detail.rows?.[0];
    if(d){
     if(d.title)concept=d.title;
     if(d.tx_hash)txHash=d.tx_hash;
     if(d.applied_at)settledAt=new Date(d.applied_at).toISOString();
     if(d.amortized_blue)amortizedBlue=d.amortized_blue;
    }
   }catch{console.warn('[payment-trace]',{phase:'receipt_details_unavailable',ref:String(row.id).slice(0,8)});}
   receiptSummary={
    reference:row.id,
    txHash,
    concept,
    recipient:row.payload?.payee||null,
    category:row.payload?.category||null,
    amount:formatUnits(amountUnits,6),
    fee:formatUnits(feeUnits,6),
    total:formatUnits(totalUnits,6),
    blueUsed:formatUnits(blueUsedUnits,6),
    redAssumed:formatUnits(redAssumedUnits,6),
    durationDays,
    amortizedBlue,
    settledAt
   };
  }
  return {...paymentResult,...(receiptSummary?{receipt:receiptSummary}:{}),authorization:row.state==='prepared'?{domain:{name:'WintonCore',version:'5',chainId:this.config.chainId,verifyingContract:row.payload.core},types:mixedTypes,primaryType:'MixedPayment',message:row.payload.authorization}:null,success:settled,settled,message:settled?'Pago confirmado y registrado.':row.state==='failed'?'El contrato rechazó este intento. Puedes abrir el resumen y autorizar otro intento en tu dispositivo.':row.state==='conflict'?'El pago necesita revisión. Conserva esta referencia; no se enviará un pago nuevo automáticamente.':'Pago registrado. Puedes cerrar esta ventana mientras verificamos el resultado. No repitas el pago.'};
 }
 async close(){if(!this.options.journalPool)await this.journalPool.end();}
 async settle(operationId) {
  return locked(this.pool,'marketplace-settlement:'+operationId,async client=>{
   const row=await this.store.get(operationId);
   if(row.kind!=='marketplace'||row.state!=='confirmed')return false;
   if((await client.query('SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1',[row.id])).rowCount)return true;
   // A confirmed V5 operation may still need projecting after the Demo reader
   // changes to V6. Match its original deployment before accepting the receipt.
   if(row.payload.fingerprint!==this.config.fingerprint){
    const previous=deployment.isV6Epoch(this.config.epoch) && !deployment.isV6Epoch(row.payload.epoch)
     ? require('./chainDeployment').configuration() : null;
    if(!previous || row.payload.fingerprint!==previous.fingerprint ||
       String(row.chain_id)!==String(previous.chainId) ||
       row.payload.core.toLowerCase()!==previous.contracts.CoreProtocol.toLowerCase())
      throw error('El pago pertenece a otro despliegue.');
   }
   const reinforced=await require('./deliveryVerification').requiresFinalized(client,this.config,row.steps[0].hash,row.payload.amount);
   const receipt=await confirmedReceipt(this.rpc,row.steps[0].hash,reinforced?{...this.options,finality:'finalized'}:this.options);
   if(reinforced&&!receipt)return false;
   if(!receipt||receipt.status!==1||receipt.blockHash!==row.steps[0].blockHash)throw error('La confirmación del pago requiere revisión.');
   const p=row.payload,iface=deployment.isV6Epoch(p.epoch)?v6.iface:new Interface(abi);
   const events=receipt.logs.filter(l=>l.address.toLowerCase()===p.core.toLowerCase()).map(l=>{try{return iface.parseLog(l);}catch{return null;}});
   const payments=events.filter(e=>e?.name==='PaymentProcessed');
   if(payments.length!==1)throw error('No se encontró un único pago comprobable.');
   const e=deployment.isV6Epoch(p.epoch)?v6.confirmedPayment(receipt,this.config.contracts,p.authorization):payments[0].args;
   if(payments[0].args.payer.toLowerCase()!==p.payerWallet||payments[0].args.payee.toLowerCase()!==p.payeeWallet||e.netAmount!==parseUnits(p.amount,6))throw error('El resultado no corresponde al pago registrado.');
   if(!deployment.isV6Epoch(p.epoch)&&p.authorization.blueAmount!==undefined){
    const funding=events.filter(x=>x?.name==='PairedPaymentFunding');
    const total=BigInt(p.authorization.amount)+BigInt(p.authorization.amount)*BigInt(p.authorization.feeBps)/10000n;
    if(funding.length!==1||funding[0].args.payer.toLowerCase()!==p.payerWallet||funding[0].args.payee.toLowerCase()!==p.payeeWallet||funding[0].args.redIssued!==total||funding[0].args.redAmortized!==BigInt(p.authorization.blueAmount)||funding[0].args.netRedIncrease!==BigInt(p.authorization.redAmount))throw error('La contabilidad pareada confirmada requiere conciliación.');
   }
   await client.query('BEGIN');
   try {
    const publication=(await client.query('SELECT * FROM publications WHERE id=$1 FOR UPDATE',[p.publicationId])).rows[0];
    if(!publication)throw error('La publicación pagada requiere conciliación.');
    if(p.acceptanceId) {
     const r=await client.query("UPDATE publication_acceptances SET status='confirmed_paid' WHERE id=$1 AND publication_id=$2 AND status <> 'confirmed_paid' RETURNING id",[p.acceptanceId,p.publicationId]);
     if(r.rowCount!==1)throw error('La participación pagada requiere conciliación.');
     await require('./buyerCoverageService').releaseBuyerReserveByAcceptance(client,p.acceptanceId,{status:'settled',reason:'marketplace_payment_confirmed'});
     if(p.completion)await client.query("UPDATE publication_acceptances SET form_responses=COALESCE($2,form_responses),evidence_urls=COALESCE(NULLIF($3::text[],'{}'),evidence_urls),form_responses_submitted_at=COALESCE(form_responses_submitted_at,NOW()) WHERE id=$1",[p.acceptanceId,p.completion.formResponses,p.completion.evidenceUrls]);
    } else if(p.category==='donation') {
     await client.query("INSERT INTO publication_acceptances(publication_id,acceptor_username,status,blue_cost) VALUES($1,$2,'confirmed_paid',$3)",[p.publicationId,p.payer,p.amount]);
     await client.query('UPDATE publications SET current_amount=COALESCE(current_amount,0)+$1 WHERE id=$2',[p.amount,p.publicationId]);
    } else await client.query("UPDATE publications SET status='completed',available_slots=0 WHERE id=$1",[p.publicationId]);
    // Amounts come from the receipt. Never recreate balances, parking or RED
    // maturities using wall-clock time or mutable database settings.
    const sent=await client.query("INSERT INTO transactions(user_id,type,description,blue_change,red_change,related_publication_id,platform_fee_blue,tx_hash) VALUES($1,'payment_sent',$2,$3,$4,$5,$6,$7) RETURNING id",[p.payerId,'Pago confirmado: '+publication.title,formatUnits(-BigInt(p.authorization.blueAmount||0),6),formatUnits(p.authorization.redAmount!==undefined?BigInt(p.authorization.redAmount):e.netAmount+e.fee,6),p.publicationId,formatUnits(e.fee,6),receipt.hash]);
    await client.query("INSERT INTO transactions(user_id,type,description,blue_change,red_change,related_publication_id,tx_hash) VALUES($1,'payment_received',$2,$3,0,$4,$5)",[p.payeeId,'Pago recibido: '+publication.title,p.amount,p.publicationId,receipt.hash]);
    for(const amort of events.filter(event=>event?.name==='DebtAmortized')){
     const address=amort.args.user.toLowerCase(),userId=address===p.payerWallet?p.payerId:address===p.payeeWallet?p.payeeId:null;
     if(userId)await client.query("INSERT INTO transactions(user_id,type,description,blue_change,red_change,related_publication_id,tx_hash) VALUES($1,'amortization',$2,$3,$3,$4,$5)",[userId,'Autoamortización confirmada durante el pago',formatUnits(-amort.args.amountAmortized,6),p.publicationId,receipt.hash]);
    }
    await client.query('INSERT INTO platform_commission_log(related_publication_id,related_user_transaction_id,commission_amount_blue) VALUES($1,$2,$3)',[p.publicationId,sent.rows[0].id,formatUnits(e.fee,6)]);
    // Descuento proporcional y liberación condicional de web3_escrow_holds:
    // En tareas multi-cupo no se debe liberar toda la reserva al liquidar un solo cupo.
    const settledAmount=formatUnits(BigInt(e.netAmount)+BigInt(e.fee),6);
    const activeUnpaidRes=await client.query("SELECT COUNT(*)::int AS active_unpaid FROM publication_acceptances WHERE publication_id=$1 AND status IN ('pending_approval','approved','completed')",[p.publicationId]);
    const activeUnpaid=Number(activeUnpaidRes.rows?.[0]?.active_unpaid||0);
    const isDirectClose=!p.acceptanceId&&p.category!=='donation';
    const isNotExpired=!publication.expires_at||new Date(publication.expires_at).getTime()>Date.now();
    const hasOpenSlots=Number(publication.available_slots||0)>0&&!publication.deleted_at&&publication.status!=='completed'&&isNotExpired;
    const hasRemainingExposure=p.category==='request'&&!isDirectClose&&(activeUnpaid>0||hasOpenSlots);
    if(!hasRemainingExposure){
     await client.query("UPDATE web3_escrow_holds SET status='released',released_at=NOW() WHERE publication_id=$1 AND status='locked'",[p.publicationId]);
    }else{
     await client.query(
      `UPDATE web3_escrow_holds
       SET amount_locked = CASE WHEN amount_locked <= $2::numeric(30,6) THEN 0 ELSE amount_locked - $2::numeric(30,6) END,
           status = CASE WHEN amount_locked <= $2::numeric(30,6) THEN 'released' ELSE 'locked' END,
           released_at = CASE WHEN amount_locked <= $2::numeric(30,6) THEN NOW() ELSE released_at END
       WHERE publication_id = $1 AND status = 'locked'`,
      [p.publicationId, settledAmount]
     );
    }
    for(const username of [p.payer,p.payee])await client.query('INSERT INTO notifications(recipient_username,message) VALUES($1,$2)',[username,'Pago de «'+publication.title+'» confirmado en blockchain. Referencia: '+receipt.hash]);
    const settlement=await client.query('INSERT INTO marketplace_payment_settlements(operation_id,payment_key,tx_hash) VALUES($1,$2,$3) RETURNING clock_timestamp() AS registered_at',[row.id,p.paymentKey||row.request_key,receipt.hash]);
    // Outbox transaccional de notificaciones (push discreto + correo con recibo) tras COMMIT.
    const registered={reference:row.id,amount:p.amount,concept:publication.title,settledAt:settlement.rows?.[0]?.registered_at};
    const amortizedFor=wallet=>formatUnits(events.reduce((sum,event)=>
     event?.name==='DebtAmortized'&&event.args.user.toLowerCase()===wallet
      ? sum+BigInt(event.args.amountAmortized):sum,0n),6);
    const outboxFee=formatUnits(e.fee,6);
    const outboxTotal=formatUnits(BigInt(e.netAmount)+BigInt(e.fee),6);
    const outboxBlueUsed=formatUnits(BigInt(p.authorization?.blueAmount||0),6);
    const outboxRedAssumed=formatUnits(p.authorization?.redAmount!==undefined?BigInt(p.authorization.redAmount):BigInt(e.netAmount)+BigInt(e.fee),6);
    const outboxDurationDays=p.authorization?.duration!==undefined&&Number.isFinite(Number(p.authorization.duration))?Math.round(Number(p.authorization.duration)/86400):null;
    await require('./paymentNotificationOutbox').enqueuePaymentNotifications(client,{
     operationKey:'marketplace:'+row.id,
     payerId:p.payerId,
     receiverId:p.payeeId,
     payerReceipt:{...registered,recipient:p.payee,amortizedBlue:amortizedFor(p.payerWallet),fee:outboxFee,total:outboxTotal,blueUsed:outboxBlueUsed,redAssumed:outboxRedAssumed,durationDays:outboxDurationDays},
     receiverReceipt:{...registered,payer:p.payer,amortizedBlue:amortizedFor(p.payeeWallet),netAmount:p.amount}
    });
    await client.query('COMMIT');
    const queueAgeMs=row.created_at?Math.max(0,Date.now()-new Date(row.created_at).getTime()):null;
    console.info('[payment-trace]',{phase:'settled',ref:String(row.id).slice(0,8),kind:'marketplace',queueAgeMs});
    return true;
   } catch(err){await client.query('ROLLBACK');throw err;}
  });
 }
 async sweep(limit=20,parallel=1){
  const rows=await this.pool.query("SELECT o.id FROM chain_operations o LEFT JOIN marketplace_payment_settlements s ON s.operation_id=o.id WHERE o.kind='marketplace' AND o.state='confirmed' AND s.operation_id IS NULL ORDER BY o.updated_at LIMIT $1",[limit]);
  const queue=rows.rows.slice();
  let projected=0;
  const drain=async()=>{
   while(queue.length){
    const row=queue.shift();
    try{if(await this.settle(row.id))projected++;}
    catch(err){
     if(err.status===409 && err.code==='SIGNER_LOCK_BUSY')continue;
     await this.pool.query('UPDATE chain_operations SET updated_at=NOW(),error_code=$2 WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM marketplace_payment_settlements WHERE operation_id=$1)',[row.id,'SETTLEMENT_REQUIRES_REVIEW']);
    }
   }
  };
  await Promise.all(Array.from({length:parallel===2?2:1},drain));
  return projected;
 }
}
let singleton;
const service=()=>singleton ||= new MarketplacePayments(require('../config/db'));
async function assertPublicationMutable(client,publicationId){
 await client.query('SELECT id FROM publications WHERE id=$1 FOR UPDATE',[publicationId]);
 if(require('./saleOffer').checkout()){
  const agreements=await client.query("SELECT 1 FROM term_sale_acceptances WHERE publication_id=$1 AND state IN ('frozen','prepared','submitted') LIMIT 1",[publicationId]);
  if(agreements.rowCount)throw error('La venta tiene una autorización pendiente. Consulta su estado antes de cambiarla.',409);
 }
 const pending=await client.query("SELECT 1 FROM chain_operations o LEFT JOIN marketplace_payment_settlements s ON s.operation_id=o.id WHERE kind='marketplace' AND payload->>'publicationId'=$1 AND (state IN ('pending','conflict') OR (state='prepared' AND (payload->'authorization'->>'deadline')::numeric>EXTRACT(EPOCH FROM NOW())) OR (state='confirmed' AND s.operation_id IS NULL)) LIMIT 1",[String(publicationId)]);
 if(pending.rowCount)throw error('La publicación tiene un pago en curso. Espera su conciliación antes de cambiarla.');
}
module.exports={MarketplacePayments,service,abi,assertPublicationMutable};
