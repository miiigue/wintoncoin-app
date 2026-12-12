'use strict';
const { Contract, Interface, Transaction, getAddress, isAddress, parseUnits, keccak256 }=require('ethers');
const { randomUUID }=require('crypto');
const deployment=require('./chainDeployment');
const { ChainOperationStore, locked, publicResult, error, creditLimitLockKey, findActiveCreditLimitOperation }=require('./chainOperationStore');

const abi=[
  'function owner() view returns(address)',
  'function paused() view returns(bool)',
  'function setCommissionBps(uint256)', 'function setCommitmentDuration(uint256)',
  'function setCreditLimit(address,uint256)', 'function setKYCStatus(address,bool)',
  'function setMaxTransactionAmount(uint256)', 'function setExtensionOption(uint256,uint16,bool)',
  'function setUserBenefits(address,uint8,uint256)', 'function pause()', 'function unpause()'
];
const iface=new Interface(abi);
const decimal=(value,max)=>{
  if(typeof value!=='string'||!/^\d+(?:\.\d{1,6})?$/.test(value))throw error('Importe inválido.',400);
  const amount=parseUnits(value,6);if(amount>BigInt(max)*1000000n)throw error('Importe fuera de límite.',400);return amount;
};
const integer=(v,min,max)=>{if(!/^\d+$/.test(String(v))||Number(v)<min||Number(v)>max||!Number.isSafeInteger(Number(v)))throw error('Parámetro fuera de límite.',400);return Number(v);};
function actionPlan(action,input,contracts) {
  let method,args,projection={},target=contracts.CoreProtocol,resource=action;
  switch(action){
    case 'commission': {
      const pct=String(input.value);
      if(!/^\d+(?:\.\d{1,2})?$/.test(pct)||Number(pct)>10)throw error('Comisión entre 0 y 10%.',400);
      const bps=BigInt(pct.includes('.')?pct.split('.')[0]:pct)*100n+BigInt((pct.split('.')[1]||'').padEnd(2,'0'));
      method='setCommissionBps';args=[bps];projection={type:'setting',key:'platform_commission_percentage',value:pct};break;
    }
    case 'commitment_duration':{
      const days=integer(input.value,1,365);method='setCommitmentDuration';args=[days*86400];projection={type:'setting',key:'debt_cycle_days',value:String(days)};break;
    }
    case 'credit_limit':{
      const wallet=getAddress(input.walletAddress),amount=decimal(String(input.limit),100000000);
      method='setCreditLimit';args=[wallet,amount];projection={type:'credit_manual',wallet,value:String(input.limit)};resource+=':'+wallet.toLowerCase();break;
    }
    case 'kyc':{
      if(typeof input.status!=='boolean')throw error('Estado KYC inválido.',400);
      const wallet=getAddress(input.walletAddress);method='setKYCStatus';args=[wallet,input.status];projection={type:'kyc',wallet,value:input.status};resource+=':'+wallet.toLowerCase();break;
    }
    case 'max_transaction':method='setMaxTransactionAmount';args=[decimal(String(input.amount),100000000)];if(args[0]===0n)throw error('El máximo debe ser mayor que cero.',400);break;
    case 'extension_option':method='setExtensionOption';args=[integer(input.extensionDays,1,365),integer(input.extensionBps,0,10000),input.enabled];if(typeof input.enabled!=='boolean')throw error('Estado de prórroga inválido.',400);resource+=':'+args[0];break;
    case 'user_benefits':{
      const wallet=getAddress(input.walletAddress);method='setUserBenefits';args=[wallet,integer(input.level,0,255),decimal(String(input.margin),100000000)];resource+=':'+wallet.toLowerCase();break;
    }
    case 'pause_protocol':method='pause';args=[];resource='pause:core';break;
    case 'unpause_protocol':method='unpause';args=[];resource='pause:core';break;
    case 'pause_vault':method='pause';args=[];target=contracts.CollateralVault;resource='pause:vault';break;
    case 'unpause_vault':method='unpause';args=[];target=contracts.CollateralVault;resource='pause:vault';break;
    case 'pause_exchange':method='pause';args=[];target=contracts.FifoExchange;resource='pause:exchange';break;
    case 'unpause_exchange':method='unpause';args=[];target=contracts.FifoExchange;resource='pause:exchange';break;
    case 'pause_treasury':method='pause';args=[];target=contracts.ProtocolTreasury;resource='pause:treasury';break;
    case 'unpause_treasury':method='unpause';args=[];target=contracts.ProtocolTreasury;resource='pause:treasury';break;
    default:throw error('Acción administrativa no admitida.',400);
  }
  return {target,method,data:iface.encodeFunctionData(method,args),projection,resource:'external-owner:'+resource};
}
async function validatePausePreparation({contract,provider,owner,plan}) {
  if(!['pause','unpause'].includes(plan.method))return;
  let paused;
  try{paused=await contract.paused();}
  catch{throw error('No se pudo comprobar el estado de pausa del contrato.',503);}
  if(plan.method==='pause'&&paused===true)throw error('El contrato ya está pausado; no se preparó una transacción redundante.',409);
  if(plan.method==='unpause'&&paused!==true)throw error('El contrato ya está activo; no se preparó una transacción redundante.',409);
  try{await provider.call({from:owner,to:plan.target,data:plan.data,value:0n});}
  catch{throw error('La simulación desde la billetera propietaria revertiría; no se preparó la operación.',409);}
}
/**
 * Prepara una operación administrativa firmada por el propietario externo del contrato.
 *
 * Protocolo unificado de exclusión mutua (CODEX-232):
 * - Todos los productores de límite de compromiso RED (`externalOwnerAdministration.prepare` para
 *   `policy_credit_init`/`credit_limit`/`kyc`/`user_benefits` y `creditScoringService.syncCreditLimitOnChain`)
 *   comparten el mismo advisory lock por billetera (`credit:<wallet>` vía `creditLimitLockKey`),
 *   eliminando deadlocks y la ventana TOCTOU de `buildV6OwnerActionPlan` (las lecturas SQL y on-chain
 *   ocurren DENTRO del lock).
 * - Dentro del lock se verifica `findActiveCreditLimitOperation(client, targetWallet, { excludeResource })`
 *   para impedir cualquier intercalado entre `credit:<w>`, `external-owner:credit_limit:<w>` y
 *   `external-owner:policy_credit_init:<userId>:<w>`.
 * - Límite residual declarado: protege todas las operaciones originadas por el backend/panel;
 *   frente a firmas directas del EOA `owner` fuera de la plataforma la garantía es operativa
 *   (ventana contenida sin firmas paralelas), no contractual atómica en `RiskRegistry.sol`.
 */
async function resolvePreLockProfileWallet(pool,action,input){
  if(!['policy_credit_init','credit_limit','kyc','user_benefits'].includes(action))return null;
  if(input?.walletAddress!=null&&isAddress(String(input.walletAddress).trim())){
    return getAddress(String(input.walletAddress).trim());
  }
  if(action==='policy_credit_init'&&pool&&typeof pool.query==='function'){
    const rawUserId=input?.userId;
    if(/^\d+$/.test(String(rawUserId??''))&&Number.isSafeInteger(Number(rawUserId))&&Number(rawUserId)>0){
      const res=await pool.query('SELECT web3_wallet_address FROM users WHERE id = $1',[Number(rawUserId)]);
      const addr=res.rows?.[0]?.web3_wallet_address;
      if(addr&&isAddress(String(addr)))return getAddress(String(addr));
    }
  }
  return null;
}
// The built-in gate verifies the pinned suite (including code, owners, links and
// paired supply) for both NORMAL and PRELAUNCH_FROZEN. Never trust an injected
// gate or an alternative deployment to perform that verification.
function demoKyc(kind,config,injected,customDeployment,customGate,inspector){
  return ['owner:kyc','owner:policy_credit_init'].includes(kind) && config?.epoch==='V6_DEMO' && config.chainId==='11155420'
    && injected===undefined && !customDeployment && !customGate && !inspector;
}
async function prepare({pool,provider,action,input,targetId,creditScoringService=null,v6StatusInspector=null,v6Config:injectedV6Config=undefined,deployment:injectedDeployment=null,writeGate=null,env=process.env}){
  const v6Bridge=require('./v6ChainBridge');
  const v6Config=injectedV6Config!==undefined?injectedV6Config:v6Bridge.activeV6Config(env);
  const v6Deployment=injectedDeployment||require('./marketplaceDeployment');
  const gate=writeGate||require('./economicWriteGate');
  let config;
  const profileGate=demoKyc('owner:'+action,v6Config,injectedV6Config,injectedDeployment,writeGate,v6StatusInspector);
  const kyc=profileGate && action==='kyc';
  if(v6Config){
    if(!profileGate)await v6Deployment.validate(provider,v6Config);
    config=v6Config;
  }else{
    config=await deployment.validate(provider);
  }
  const storeOpts={env,...(v6Config?{deployment:v6Deployment}:{}),...(v6StatusInspector?{v6StatusInspector}:{}),...(creditScoringService?{creditScoringService}:{}),...(writeGate?{writeGate}:{})};
  const store=new ChainOperationStore(pool,provider,storeOpts);

  const checked=profileGate?await gate.assertOperational({pool,env,config,operation:action}):null;
  const executeLocked=async(client,lockedWallet)=>{
    const allowInitialCredit=kyc && checked.enabled===true && checked.preLaunchActive===false && input.status===true;
    const existing=allowInitialCredit && lockedWallet ? (await client.query(
      "SELECT * FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') ORDER BY created_at LIMIT 1",
      [config.chainId,'external-owner:kyc:'+lockedWallet.toLowerCase()])).rows[0] : null;
    const plan=v6Config
      ?await v6Bridge.buildV6OwnerActionPlan(provider,v6Config,action,input,{pool:client,creditScoringService,targetId,
        allowInitialCredit,existingKyc:Boolean(existing && !existing.projection?.initialCredit)})
      :actionPlan(action,input,config.contracts);
    const initial=plan.projection?.initialCredit;
    const details=initial?{initialCreditLimit:initial.expectedLimit,initialCreditLevel:initial.level,policyVersionId:initial.policyVersionId}:{};
    const resolvedWallet=plan.projection?.wallet||(isAddress(String(input?.walletAddress||''))?getAddress(String(input.walletAddress)):null);
    if(lockedWallet&&resolvedWallet&&lockedWallet.toLowerCase()!==resolvedWallet.toLowerCase()){
      throw error('La billetera del usuario cambió concurrentemente; reintenta la preparación.',409);
    }
    if(['policy_credit_init','credit_limit'].includes(action)&&(lockedWallet||resolvedWallet)){
      const crossLimitActive=await findActiveCreditLimitOperation(client,lockedWallet||resolvedWallet,{excludeResource:plan.resource});
      if(crossLimitActive){
        throw error('Existe otra operación de límite de compromiso RED activa sobre esta billetera; concíliala o espera su confirmación antes de preparar una nueva.',409);
      }
    }
    let alreadyApplied=false;
    if(kyc){
      const identity=await client.query(
        `SELECT LOWER(username)=LOWER($1) AND LOWER(web3_wallet_address)=$2 AND id=$4 AS matches,
           (SELECT setting_value FROM app_settings WHERE setting_key=$3) AS launch
         FROM users WHERE LOWER(web3_wallet_address)=$2 OR LOWER(username)=LOWER($1)`,
        [String(input.username||'').trim().replace(/^@/,''),resolvedWallet.toLowerCase(),gate.PRELAUNCH_SETTING,targetId]);
      if(identity.rowCount!==1 || !identity.rows[0].matches || identity.rows[0].launch!==String(checked.preLaunchActive))
        throw error('Cambió la identidad o el estado de Prelanzamiento. Vuelve a consultar la cuenta.',409);
      const modes=new Contract(config.contracts.ProtocolModeController,['function mode() view returns(uint8)'],provider);
      const risk=new Contract(plan.target,['function profile(address) view returns (tuple(uint128 creditLimit,uint8 level,bool kycVerified))'],provider);
      const [mode,profile]=await Promise.all([modes.mode(),risk.profile(resolvedWallet)]);
      if(mode!==(checked.preLaunchActive?1n:0n))throw error('Cambió el modo de V6. Actualiza el panel.',409);
      alreadyApplied=profile.kycVerified===input.status;
      if(initial && (!allowInitialCredit || input.supportsInitialCredit!==true))
        throw error('Actualiza el panel para confirmar KYC y límite RED en una sola firma.',409);
      if(initial && !alreadyApplied && (profile.creditLimit!==0n || Number(profile.level)!==initial.level))
        throw error('El perfil cambió durante la preparación. Actualiza la auditoría antes de firmar.',409);
    }else if(profileGate){
      const settings=await client.query('SELECT setting_value FROM app_settings WHERE setting_key=$1',[gate.PRELAUNCH_SETTING]);
      const modes=new Contract(config.contracts.ProtocolModeController,['function mode() view returns(uint8)'],provider);
      const risk=new Contract(plan.target,['function profile(address) view returns (tuple(uint128 creditLimit,uint8 level,bool kycVerified))'],provider);
      const [mode,profile]=await Promise.all([modes.mode(),risk.profile(resolvedWallet)]);
      if(settings.rowCount!==1 || settings.rows[0].setting_value!==String(checked.preLaunchActive) ||
         mode!==(checked.preLaunchActive?1n:0n))throw error('Cambió el modo de V6. Actualiza el panel.',409);
      if(!profile.kycVerified || profile.creditLimit!==BigInt(plan.projection.previousOnChainLimitUnits))
        throw error('Verifica el KYC y el límite actual antes de proceder.',409);
    }else await gate.assertOperational({pool:client,env,config,operation:action,inspectV6:v6StatusInspector});
    const contract=new Contract(plan.target,abi,provider);
    const owner=getAddress(await contract.owner());
    const accepted=kyc && input.acceptedInitialCredit;
    if(accepted && (!initial || accepted.data!==plan.data || accepted.to!==plan.target ||
       accepted.owner!==owner || accepted.policyVersionId!==initial.policyVersionId))
      throw error('La política o el perfil cambió. Revisa el nuevo límite antes de firmar.',409);
    await validatePausePreparation({contract,provider,owner,plan});
    const active=await client.query("SELECT * FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') ORDER BY created_at LIMIT 1",[config.chainId,plan.resource]);
    if(initial || (action==='user_benefits' && v6Config?.epoch==='V6_DEMO')){
      const other=(await client.query(
        "SELECT id FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') LIMIT 1",
        [config.chainId,'external-owner:'+(initial?'user_benefits':'kyc')+':'+resolvedWallet.toLowerCase()])).rows[0];
      if(other || (initial && await findActiveCreditLimitOperation(client,resolvedWallet,{excludeResource:plan.resource})))
        throw error('Hay un cambio de perfil o límite RED pendiente. Verifica su estado antes de continuar.',409);
    }
    if(active.rows[0]){
      const old=active.rows[0];
      if(kyc && (old.kind!=='owner:kyc' || old.payload.fingerprint!==config.fingerprint ||
        old.projection?.wallet?.toLowerCase()!==resolvedWallet.toLowerCase() || old.projection.value!==input.status ||
        old.sender!==owner.toLowerCase() || old.payload.to.toLowerCase()!==plan.target.toLowerCase() ||
        (old.state==='prepared' && old.steps?.length)))throw error('La solicitud KYC anterior requiere conciliación antes de continuar.',409);
      if(kyc && old.projection?.initialCredit){
        const prior=old.projection.initialCredit;
        const expected=new Interface(['function setProfile(address,bool,uint128,uint8)'])
          .encodeFunctionData('setProfile',[resolvedWallet,true,prior.expectedLimitUnits,prior.level]);
        if(input.status!==true || Number(prior.userId)!==Number(targetId) || prior.wallet?.toLowerCase()!==resolvedWallet.toLowerCase() ||
           old.payload.data!==expected || !prior.policyVersionId)throw error('La aprobación requiere revisión de identidad y política.',409);
        if(alreadyApplied || old.state!=='prepared')return {operationId:old.id,chainId:config.chainId,owner,pending:true,txHash:old.steps?.[0]?.hash||null};
        if(!initial || old.projection.initialCredit.userId!==initial.userId || old.projection.initialCredit.policyVersionId!==initial.policyVersionId)
          throw error('El perfil o la política cambió. Revisa la solicitud '+old.id+' antes de continuar.',409);
      }
      if(old.sender!==owner.toLowerCase()||old.payload.to.toLowerCase()!==plan.target.toLowerCase()||old.payload.data!==plan.data)throw error('Ya existe un cambio pendiente sobre este parámetro (referencia '+old.id+'). Comprueba su estado; si la billetera lo envió, verifica su transacción.',409);
      return {operationId:old.id,chainId:config.chainId,owner,to:plan.target,data:plan.data,pending:alreadyApplied||old.state!=='prepared',txHash:old.steps?.[0]?.hash||null,...details};
    }
    if(alreadyApplied)throw error('La blockchain ya muestra el estado KYC solicitado. No hace falta otra firma.',409);
    if(initial && !accepted)return {preview:true,chainId:config.chainId,owner,to:plan.target,data:plan.data,...details};
    const row=await store.prepare({key:'external-owner:'+randomUUID(),chainId:config.chainId,sender:owner,resource:plan.resource,kind:'owner:'+action,
      payload:{to:plan.target,data:plan.data,value:'0',fingerprint:config.fingerprint},projection:plan.projection,client});
    return {operationId:row.id,chainId:config.chainId,owner,to:plan.target,data:plan.data,pending:false,...details};
  };

  const preLockWallet=await resolvePreLockProfileWallet(pool,action,input);
  if(profileGate && !preLockWallet)throw error('Falta una billetera válida para verificar el perfil.',409);
  if(preLockWallet){
    for(let attempt=0;;attempt++){
      let entered=false;
      try{
        return await locked(pool,creditLimitLockKey(preLockWallet),client=>{
          entered=true;
          return executeLocked(client,preLockWallet);
        });
      }catch(e){
        if(!profileGate || entered || e.code!=='SIGNER_LOCK_BUSY')throw e;
        if(attempt>=10)throw error('La cuenta está en revisión temporal. No se solicitó otra firma. Consulta la actividad de tu billetera antes de reintentar.',409);
        await new Promise(resolve=>setTimeout(resolve,500));
      }
    }
  }
  const plan=v6Config
    ?await v6Bridge.buildV6OwnerActionPlan(provider,v6Config,action,input,{pool,creditScoringService})
    :actionPlan(action,input,config.contracts);
  return locked(pool,plan.resource,async client=>{
    await gate.assertOperational({pool:client,env,config,operation:action,inspectV6:v6StatusInspector});
    const contract=new Contract(plan.target,abi,provider);
    const owner=getAddress(await contract.owner());
    await validatePausePreparation({contract,provider,owner,plan});
    const active=await client.query("SELECT * FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') ORDER BY created_at LIMIT 1",[config.chainId,plan.resource]);
    if(active.rows[0]){
      const old=active.rows[0];
      if(old.sender!==owner.toLowerCase()||old.payload.to.toLowerCase()!==plan.target.toLowerCase()||old.payload.data!==plan.data)throw error('Ya existe un cambio pendiente sobre este parámetro (referencia '+old.id+'). Comprueba su estado; si la billetera lo envió, verifica su transacción.',409);
      return {operationId:old.id,chainId:config.chainId,owner,to:plan.target,data:plan.data,pending:old.state!=='prepared',txHash:old.steps?.[0]?.hash||null};
    }
    const row=await store.prepare({key:'external-owner:'+randomUUID(),chainId:config.chainId,sender:owner,resource:plan.resource,kind:'owner:'+action,
      payload:{to:plan.target,data:plan.data,value:'0',fingerprint:config.fingerprint},projection:plan.projection,client});
    return {operationId:row.id,chainId:config.chainId,owner,to:plan.target,data:plan.data,pending:false};
  });
}
async function confirm({pool,provider,id,hash,creditScoringService=null,v6StatusInspector=null,v6Config:injectedV6Config=undefined,deployment:injectedDeployment=null,writeGate=null,env=process.env}){
  if(!/^0x[0-9a-fA-F]{64}$/.test(String(hash)))throw error('Identificador de transacción inválido.',400);
  const v6Config=injectedV6Config!==undefined?injectedV6Config:require('./v6ChainBridge').activeV6Config(env);
  const v6Deployment=injectedDeployment||require('./marketplaceDeployment');
  const gate=writeGate||require('./economicWriteGate');
  const storeOpts={env,...(v6Config?{deployment:v6Deployment}:{}),...(v6StatusInspector?{v6StatusInspector}:{}),...(creditScoringService?{creditScoringService}:{}),...(writeGate?{writeGate}:{})};
  const store=new ChainOperationStore(pool,provider,storeOpts),initial=await store.get(id);
  if(!initial.kind.startsWith('owner:'))throw error('Operación no admitida.',400);
  let selected;
  if(v6Config){
    if(!demoKyc(initial.kind,v6Config,injectedV6Config,injectedDeployment,writeGate,v6StatusInspector))
      await v6Deployment.validate(provider,v6Config);
    selected=v6Config;
  }else{
    selected=await deployment.validate(provider);
  }
  await gate.assertOperational({pool,env,config:selected,operation:initial.kind,inspectV6:v6StatusInspector});
  if(initial.state==='confirmed'||initial.state==='failed'||initial.state==='conflict')return publicResult(initial);
  return locked(pool,'signer:'+initial.chain_id+':'+initial.sender,async client=>{
    const row=await store.get(id);
    if(row.state==='confirmed'||row.state==='failed'||row.state==='conflict')return publicResult(row);
    if(row.state==='pending'){
      if(row.steps?.[0]?.hash?.toLowerCase()!==hash.toLowerCase())throw error('La firma no corresponde a esta operación.',409);
      return store.advanceLocked(row,client);
    }
    if(row.state!=='prepared'||row.steps?.length)throw error('Operación ya utilizada.',409);
    const config=selected;
    if(config.fingerprint!==row.payload.fingerprint||config.chainId!==row.chain_id)throw error('El despliegue cambió. Prepara la operación nuevamente.',409);
    const tx=await provider.getTransaction(hash);
    if(!tx)return {success:false,pending:true,operationId:id,txHash:hash,message:'La red aún no devuelve la transacción. Consulta de nuevo sin repetir la firma.'};
    if(tx.from?.toLowerCase()!==row.sender||tx.to?.toLowerCase()!==row.payload.to.toLowerCase()||tx.data!==row.payload.data||tx.value!==0n||String(tx.chainId)!==row.chain_id)throw error('Transacción ajena a la solicitud administrativa.',409);
    const raw=Transaction.from(tx).serialized;
    if(keccak256(raw).toLowerCase()!==hash.toLowerCase()||Transaction.from(raw).from.toLowerCase()!==row.sender)
      throw error('Firma administrativa inconsistente.',409);
    const step={raw,hash:hash.toLowerCase(),nonce:tx.nonce,label:row.kind};
    await client.query("UPDATE chain_operations SET steps=$2,state='pending',updated_at=NOW() WHERE id=$1 AND state='prepared'",[id,JSON.stringify([step])]);
    return store.advanceLocked({...row,state:'pending',steps:[step]},client);
  });
}
async function reconcilePolicyInitConflict({pool,provider,operationId,actorId=null,actorUsername='admin',confirmIdentityReconciled=false,v6Config:injectedV6Config=undefined,deployment:injectedDeployment=null,env=process.env}){
  const v6Config=injectedV6Config!==undefined?injectedV6Config:require('./v6ChainBridge').activeV6Config(env);
  const v6Deployment=injectedDeployment||require('./marketplaceDeployment');
  if(v6Config){
    await v6Deployment.validate(provider,v6Config);
  }
  const storeOpts={env,...(v6Config?{deployment:v6Deployment}:{})};
  const store=new ChainOperationStore(pool,provider,storeOpts);
  return store.reconcilePolicyInitConflict({operationId,actorId,actorUsername,confirmIdentityReconciled});
}
module.exports={abi,actionPlan,validatePausePreparation,prepare,confirm,reconcilePolicyInitConflict};
