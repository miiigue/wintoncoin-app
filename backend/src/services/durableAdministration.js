'use strict';
const {Wallet,parseUnits,Contract}=require('ethers');
const {randomUUID}=require('crypto');
const pool=require('../config/db');
const deployment=require('./marketplaceDeployment');
const {
    ChainOperationStore,
    locked,
    publicResult,
    error,
    creditLimitLockKey,
    findActiveCreditLimitOperation
}=require('./chainOperationStore');
const {signStep}=require('./chainSigning');
const RISK_REGISTRY_V6_ABI=[
    'function profileUpdateVersion() view returns (uint256)',
    'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))',
    'function setCreditLimit(address account, uint128 newCreditLimit)',
    'function owner() view returns (address)'
];
function canonicalJson(val) {
    if (val === null || typeof val !== 'object') return JSON.stringify(val ?? null);
    if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
    const keys = Object.keys(val).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}
function canonicalProjection(proj) {
    if (!proj || typeof proj !== 'object') return canonicalJson({});
    const normalized = { ...proj };
    if (typeof normalized.wallet === 'string') normalized.wallet = normalized.wallet.toLowerCase();
    return canonicalJson(normalized);
}
function matchesPreparedIntent(existing, { chainId, sender, method, target, data, fingerprint, projection }) {
    if (!existing || existing.state !== 'prepared') return false;
    if (Array.isArray(existing.steps) && existing.steps.length > 0) return false;
    if (String(existing.chain_id) !== String(chainId)) return false;
    if (String(existing.sender || '').toLowerCase() !== String(sender || '').toLowerCase()) return false;
    if (existing.kind !== method) return false;
    if (String(existing.payload?.to || '').toLowerCase() !== String(target || '').toLowerCase()) return false;
    if (String(existing.payload?.data || '').toLowerCase() !== String(data || '').toLowerCase()) return false;
    if (String(existing.payload?.fingerprint || '') !== String(fingerprint || '')) return false;
    if (canonicalProjection(existing.projection) !== canonicalProjection(projection)) return false;
    return true;
}
function ownerSignatureRequired(){
    return Object.assign(error('El límite RED requiere la firma de la billetera propietaria desde el panel administrativo.',503),
        {code:'CREDIT_OWNER_SIGNATURE_REQUIRED'});
}
async function validatedCreditDeployment(provider){
    const selected=require('./v6ChainBridge').activeV6Config();
    if(!selected)return deployment.validate(provider);
    if(selected.epoch!=='V6_DEMO'||String(selected.chainId)!=='11155420')throw error('La política RED requiere el despliegue V6 de Demo.',503);
    if(!process.env.ADMIN_CHAIN_PRIVATE_KEY)throw ownerSignatureRequired();
    // Validation returns evidence, not the selected deployment or its fingerprint.
    await deployment.validate(provider,selected);
    return selected;
}
async function execute(bridge,contract,method,args,projection={},resource,options={}) {
    const config=method==='setCreditLimit'?await validatedCreditDeployment(bridge.provider):await deployment.validate(bridge.provider);
    return executeValidated(config,bridge,contract,method,args,projection,resource,options);
}
async function executeValidated(config,bridge,contract,method,args,projection,resource,{client=null,creditWallet=null}={}) {
    const db=client||pool;
    await require('./economicWriteGate').assertOperational({pool,config,operation:method});
    if(!process.env.ADMIN_CHAIN_PRIVATE_KEY)throw Object.assign(new Error('Falta configurar el firmante administrativo de blockchain.'),{status:503});
    if(['RELAYER_PRIVATE_KEY','GAS_SPONSOR_PRIVATE_KEY'].some(key=>process.env[key] && new Wallet(process.env[key]).address===new Wallet(process.env.ADMIN_CHAIN_PRIVATE_KEY).address))
        throw Object.assign(new Error('Administración, pagos y patrocinio requieren firmantes separados.'),{status:503});
    const signer=new Wallet(process.env.ADMIN_CHAIN_PRIVATE_KEY);
    const store=new ChainOperationStore(pool,bridge.provider);
    const target=await contract.getAddress();
    if(method==='setCreditLimit' && config.epoch==='V6_DEMO'){
        if(target.toLowerCase()!==config.contracts.RiskRegistry.toLowerCase())throw error('Destino V6 incorrecto para el límite RED.',409);
        const kyc=await db.query("SELECT id FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') LIMIT 1",
            [config.chainId,'external-owner:kyc:'+args[0].toLowerCase()]);
        if(kyc.rows.length)throw error('Existe una operación KYC activa. Confirma o concilia el cambio antes de actualizar el límite RED.',409);
        const profile=await new Contract(target,RISK_REGISTRY_V6_ABI,bridge.provider).profile(args[0]);
        if(profile.kycVerified!==true && BigInt(args[1])>profile.creditLimit)throw error('El aumento del límite RED requiere KYC verificado.',409);
    }
    const owner=await new Contract(target,['function owner() view returns(address)'],bridge.provider).owner();
    if(method==='setCreditLimit' && config.epoch==='V6_DEMO' && owner.toLowerCase()!==signer.address.toLowerCase())throw ownerSignatureRequired();
    if(owner.toLowerCase()!==signer.address.toLowerCase())throw Object.assign(new Error('El firmante configurado no tiene permiso de administración sobre este contrato.'),{status:503});
    const resourceKey=resource||'admin:'+target.toLowerCase()+':'+method;
    const effectiveCreditWallet=creditWallet
        ||(method==='setCreditLimit'&&typeof args?.[0]==='string'?args[0]:null)
        ||(typeof resourceKey==='string'&&resourceKey.startsWith('credit:')?resourceKey.slice('credit:'.length):null);
    const data=contract.interface.encodeFunctionData(method,args);

    // 1. Verificar operación propia activa: diferenciar `pending`/`conflict` (idempotente) de `prepared` recuperable (CODEX-234).
    const active=await db.query("SELECT * FROM chain_operations WHERE chain_id=$1 AND resource_key=$2 AND state IN ('prepared','pending','conflict') ORDER BY created_at LIMIT 1",[config.chainId,resourceKey]);
    if(active.rowCount) {
        const existing=active.rows[0];
        if(existing.state!=='prepared') {
            return {...publicResult(existing),success:true,pending:true};
        }
        // Si es `prepared` propio, revalidar exclusión cruzada antes de reanudar el MISMO operationId.
        if(effectiveCreditWallet) {
            const conflicting=await findActiveCreditLimitOperation(db,effectiveCreditWallet,{excludeResource:resourceKey});
            if(conflicting) {
                throw error(
                    `Ya existe una operación de límite de compromiso RED activa (${conflicting.kind}, estado ${conflicting.state}) para esta billetera. Confirma o concilia la operación pendiente antes de emitir un nuevo límite.`,
                    409
                );
            }
        }
        // Revalidar 1:1 intención almacenada (calldata, destino, red, fingerprint, firmante, proyección y steps vacío).
        if(!matchesPreparedIntent(existing,{chainId:config.chainId,sender:signer.address,method,target,data,fingerprint:config.fingerprint,projection})) {
            const mismatch=error(
                `Existe una operación preparada previa (${existing.id}) cuya intención, despliegue o importe difiere de la solicitud actual. Revisa o cancela auditadamente la operación no firmada antes de emitir una nueva.`,
                409
            );
            mismatch.code='EXISTING_PREPARED_INTENT_MISMATCH';
            mismatch.operationId=existing.id;
            mismatch.state=existing.state;
            throw mismatch;
        }
        // Reanudación segura sobre el MISMO operationId (sin insertar fila nueva ni sustituir intención).
        const resumed=await store.authorize(existing.id,null,async()=>[await signStep(bridge.provider,signer,{to:target,data,value:'0',label:method},config.chainId,process.env.ADMIN_MAX_STEP_FEE_WEI || '1000000000000000')]);
        return {...resumed,success:resumed.success||resumed.pending,pending:resumed.pending};
    }

    // 2. Exclusión cruzada fail-closed (CODEX-233): cualquier entrada de setCreditLimit / credit:<wallet>
    //    debe verificar reservas activas de TODOS los productores (owner:policy_credit_init, owner:credit_limit, credit:<w>)
    //    ANTES de preparar, autorizar o firmar en blockchain.
    if(effectiveCreditWallet) {
        const conflicting=await findActiveCreditLimitOperation(db,effectiveCreditWallet,{excludeResource:resourceKey});
        if(conflicting) {
            throw error(
                `Ya existe una operación de límite de compromiso RED activa (${conflicting.kind}, estado ${conflicting.state}) para esta billetera. Confirma o concilia la operación pendiente antes de emitir un nuevo límite.`,
                409
            );
        }
    }
    const row=await store.prepare({key:'admin:'+randomUUID(),chainId:config.chainId,sender:signer.address,resource:resourceKey,kind:method,
        payload:{to:target,data,fingerprint:config.fingerprint},projection,client:db});
    const result=await store.authorize(row.id,null,async()=>[await signStep(bridge.provider,signer,{to:target,data,value:'0',label:method},config.chainId,process.env.ADMIN_MAX_STEP_FEE_WEI || '1000000000000000')]);
    return {...result,success:result.success||result.pending,pending:result.pending};
}
async function credit(bridge,wallet,amount,{manual=true,alreadyLocked=false,client:externalClient=null}={}) {
    const lockKey=creditLimitLockKey(wallet);
    const act=async(lockClient=null)=>{
        const config=await validatedCreditDeployment(bridge.provider);
        const projection={type:manual?'credit_manual':'credit_auto',value:String(amount),wallet};
        const resource=lockKey;
        const execOpts={client:lockClient||externalClient||null,creditWallet:wallet};
        if(deployment.isV6Epoch(config.epoch)) {
            const risk=new Contract(config.contracts.RiskRegistry,RISK_REGISTRY_V6_ABI,bridge.provider);
            if (await risk.profileUpdateVersion() !== 1n) throw new Error('RiskRegistry requiere la versión con cambios independientes de perfil.');
            return executeValidated(
                config,
                bridge,
                risk,
                'setCreditLimit',
                [wallet,parseUnits(String(amount),6)],
                projection,
                resource,
                execOpts
            );
        }
        return executeValidated(config,bridge,bridge._getProtocol(),'setCreditLimit',[wallet,parseUnits(String(amount),6)],projection,resource,execOpts);
    };
    return alreadyLocked?act(externalClient):locked(pool,lockKey,act);
}
const ALLOWED_CANCEL_PROJECTIONS=new Set(['credit_auto','credit_manual']);
function isServerManagedCreditOperation(row) {
    if(!row||row.user_id!=null)return false;
    if(row.kind!=='setCreditLimit')return false;
    if(typeof row.resource_key!=='string'||!row.resource_key.startsWith('credit:'))return false;
    if(!ALLOWED_CANCEL_PROJECTIONS.has(row.projection?.type))return false;
    return true;
}
/**
 * Cancela auditadamente una operación de límite de compromiso RED autogestionada por el servidor
 * (`kind='setCreditLimit'`, `resource_key='credit:<wallet>'`, `projection.type IN ('credit_auto','credit_manual')`)
 * que quedó en `prepared` SIN pasos firmados.
 * - Rechaza fail-closed (409) cualquier `owner:*` externo aunque `steps` esté vacío.
 * - Respeta el DAG estricto de locks `credit:<wallet>` -> `signer:<chainId>:<sender>` (mismo orden que `credit()` -> `authorize()`, cero deadlock).
 * - Jamás borra el historial ni atribuye cancelación a una transacción ya firmada o emitida.
 */
async function cancelUnsentPreparedAdminOperation({operationId,actor='admin',reason='ADMIN_PREPARED_UNSENT_CANCELLED',alreadyLocked=false,client:externalClient=null}={}) {
    if(!operationId||typeof operationId!=='string')throw error('Identificador de operación inválido.',400);
    const reader=externalClient||pool;
    const initial=await reader.query('SELECT * FROM chain_operations WHERE id=$1',[operationId]);
    if(!initial.rowCount)throw error('Operación no encontrada.',404);
    const op=initial.rows[0];
    if(!isServerManagedCreditOperation(op)) {
        throw error('Solo se pueden cancelar operaciones de límite de compromiso RED autogestionadas por el servidor (se rechazan operaciones owner:* o externas).',409);
    }
    const walletPart=op.resource_key.slice('credit:'.length);
    const creditLockKey=creditLimitLockKey(walletPart);
    const signerLockKey='signer:'+op.chain_id+':'+String(op.sender||'').toLowerCase();

    const runUnderSignerLock=async()=>locked(pool,signerLockKey,async(signerClient)=>{
        await signerClient.query('BEGIN');
        let txOpen=true;
        try {
            const currentRes=await signerClient.query('SELECT * FROM chain_operations WHERE id=$1 FOR UPDATE',[operationId]);
            const row=currentRes.rows[0];
            if(!row)throw error('Operación no encontrada.',404);
            if(!isServerManagedCreditOperation(row)) {
                throw error('La operación no cumple la allowlist de crédito autogestionado por el servidor.',409);
            }
            if(row.state!=='prepared') {
                throw error(`Solo se pueden cancelar operaciones en estado prepared sin firma (estado actual: ${row.state}).`,409);
            }
            if(Array.isArray(row.steps)&&row.steps.length>0) {
                throw error('La operación ya contiene pasos firmados y no puede cancelarse como no emitida.',409);
            }
            const updated=await signerClient.query(
                `UPDATE chain_operations
                 SET state='abandoned', error_code='ADMIN_PREPARED_UNSENT_CANCELLED', updated_at=NOW()
                 WHERE id=$1 AND state='prepared' AND COALESCE(jsonb_array_length(steps), 0) = 0
                 RETURNING *`,
                [operationId]
            );
            if(!updated.rowCount) {
                throw error('No se pudo cancelar la operación preparada; su estado cambió concurrentemente.',409);
            }
            await signerClient.query(
                `INSERT INTO audit_log (event_type, actor_id, actor_username, target_username, publication_id, category, ip_address, user_agent, metadata)
                 VALUES ($1, NULL, $2, NULL, NULL, 'WEB3_ADMIN', NULL, NULL, $3::jsonb)`,
                [
                    'ADMIN_PREPARED_UNSENT_CANCELLED',
                    String(actor||'admin'),
                    JSON.stringify({
                        operationId:row.id,
                        resourceKey:row.resource_key,
                        kind:row.kind,
                        projectionType:row.projection?.type||null,
                        reason:String(reason||'ADMIN_PREPARED_UNSENT_CANCELLED'),
                        onChainEffect:'never_signed_never_broadcast'
                    })
                ]
            );
            await signerClient.query('COMMIT');
            txOpen=false;
            return {
                ...publicResult(updated.rows[0]),
                cancelledUnsent:true,
                onChainEffect:'never_signed_never_broadcast'
            };
        } finally {
            if(txOpen)await signerClient.query('ROLLBACK');
        }
    });

    return alreadyLocked?runUnderSignerLock():locked(pool,creditLockKey,runUnderSignerLock);
}
const DEMO_FAST_FINALITY_SWEEP_KINDS=Object.freeze(['accountActivation']);

async function reconcile() {
    const rpc=deployment.provider();
    try {
        // Las operaciones administrativas, KYC y límites conservan siempre finalidad estricta (`safe`).
        // Únicamente en época explícita V6_DEMO sobre chainId 11155420 se acelera `accountActivation`
        // con 2 confirmaciones (alineado con RecoverableAccounts), sin debilitar ninguna otra ruta.
        const cfg=deployment.configuration();
        const isExplicitDemoEpoch=String(cfg?.chainId)==='11155420' && String(cfg?.epoch||'').toUpperCase()==='V6_DEMO';
        const fastActivation=isExplicitDemoEpoch
            ? await new ChainOperationStore(pool,rpc,{finality:null,confirmations:2}).sweep(25,{kinds:DEMO_FAST_FINALITY_SWEEP_KINDS})
            : {checked:0,confirmed:0};
        // Barrido general estrictamente disjunto en V6_DEMO (CODEX-258): excluye los tipos ya
        // procesados por fastActivation para no re-seleccionar activaciones `pending` con finalidad
        // `safe` ni re-competir por el lock del firmante.
        const result=isExplicitDemoEpoch
            ? await new ChainOperationStore(pool,rpc).sweep(25,{excludeKinds:DEMO_FAST_FINALITY_SWEEP_KINDS})
            : await new ChainOperationStore(pool,rpc).sweep();
        const migrations=await require('./legacyMigrationExecution').sweep(pool,rpc);
        return {...result,fastActivation,migrations};
    }finally{rpc.destroy();}
}
module.exports={execute,credit,reconcile,cancelUnsentPreparedAdminOperation};
