'use strict';
const {randomUUID}=require('crypto');
const {keccak256,Transaction,Contract,Interface,getAddress,parseUnits,id:signatureId}=require('ethers');
const {confirmedReceipt}=require('./chainConfirmation');
const economicWriteGate=require('./economicWriteGate');
const paymentQueue=require('./demoPaymentQueue');
const marketplaceDeployment=require('./marketplaceDeployment');
const error=(message,status=409)=>Object.assign(new Error(message),{status});
const PRELAUNCH_QUARANTINE='PRELAUNCH_QUARANTINED';
const WRITE_GATE_QUARANTINE='ECONOMIC_WRITE_GATE_QUARANTINED';
const DEPLOYMENT_QUARANTINE='DEPLOYMENT_CHANGED_QUARANTINED';
const CONTAINMENT_INTENT_QUARANTINE='CONTAINMENT_INTENT_INVALID_QUARANTINED';
const POST_CONFIRMATION_POLICY_CONFLICT_CODES=[
    'IDENTITY_CHANGED_POST_CONFIRMATION',
    'POLICY_CHANGED_POST_CONFIRMATION',
    'OVERRIDE_CHANGED_POST_CONFIRMATION',
    'MORA_CHANGED_POST_CONFIRMATION'
];
const RECONCILED_SUPERSEDED_CODE='RECONCILED_SUPERSEDED_POST_CONFIRMATION';
const RECOVERABLE_QUARANTINE_CODES=[PRELAUNCH_QUARANTINE,WRITE_GATE_QUARANTINE];
const REORG_AFTER_CONFIRMATION='REORG_AFTER_CONFIRMATION';
const SIGNER_LOCK_BUSY_CODE='SIGNER_LOCK_BUSY';
const SIGNER_QUEUE_BLOCKED_CODE='SIGNER_QUEUE_BLOCKED';
const SAFE_CONTAINMENT_KINDS=['pause','pause_protocol','pause_vault','pause_exchange','pause_treasury',
    'owner:pause_protocol','owner:pause_vault','owner:pause_exchange','owner:pause_treasury',
    'v6_mode_emergency_exit','v6_mode_freeze_all','v6_mode_normal',
    'owner:v6_mode_emergency_exit','owner:v6_mode_freeze_all','owner:v6_mode_normal',
    'recovery_cancel','accountRecoveryCancel'];

// Session advisory locks survive SQL commits but are released on connection loss.
// Never send a transaction before its exact signed bytes have committed.
async function locked(pool,key,fn,extraKeys=[]) {
    let releaseExtra=[],discard=false;
    const client=await pool.connect(); let acquired=false;
    try {
        acquired=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 778)) AS acquired',[key])).rows[0].acquired;
        if(!acquired)throw Object.assign(error('Ya hay una operación en curso. Espera su confirmación.',409),{code:SIGNER_LOCK_BUSY_CODE});
        if(extraKeys.length){
            discard=true; // Unknown acquisition outcome must not return a locked session to the pool.
            const claims=await client.query('SELECT k,pg_try_advisory_lock(hashtextextended(k,778)) AS acquired FROM unnest($1::text[]) AS keys(k)',[extraKeys]);
            releaseExtra=claims.rows.filter(x=>x.acquired===true).map(x=>x.k);
            discard=claims.rows.length!==extraKeys.length;
            if(discard||releaseExtra.length!==extraKeys.length)
                throw Object.assign(error('Hay un pago simultáneo para esta cuenta o publicación.',409),{code:SIGNER_LOCK_BUSY_CODE});

        }
        return await fn(client);
    } finally {
        if(releaseExtra.length)try{
            const released=await client.query('SELECT pg_advisory_unlock(hashtextextended(k,778)) AS released FROM unnest($1::text[]) AS keys(k)',[releaseExtra]);
            if(released.rows.length!==releaseExtra.length||!released.rows.every(x=>x.released===true))discard=true;
        }catch{discard=true;}
        if(acquired)try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,778))',[key]); } catch { discard=true; }
        client.release(discard);
    }
}
function publicResult(row) {
    const quarantined=row.state==='conflict'&&[PRELAUNCH_QUARANTINE,WRITE_GATE_QUARANTINE,DEPLOYMENT_QUARANTINE,CONTAINMENT_INTENT_QUARANTINE].includes(row.error_code);
    return {success:row.state==='confirmed',accepted:['pending','conflict'].includes(row.state),pending:row.state==='pending',
        operationId:row.id,state:row.state,kind:row.kind,createdAt:row.created_at,requiresSignature:row.state==='prepared',
        txHash:row.steps?.at(-1)?.hash || null,
        steps:(row.steps || []).map(s=>({hash:s.hash,confirmed:Boolean(s.confirmed),label:s.label})),
        message:row.state==='confirmed'?'Operación confirmada.':row.state==='failed'?'El contrato rechazó la operación. Revisa los pasos confirmados antes de intentarlo de nuevo.':quarantined?'La operación quedó en cuarentena y no se enviará mientras la fase o el despliegue no sean seguros.':row.state==='conflict'?'La operación requiere revisión; no se volverá a enviar automáticamente.':row.state==='abandoned'?'Pasos pendientes abandonados. Los pasos ya confirmados conservan su efecto.':'Operación registrada; se está comprobando en blockchain.'};
}
function gateOperation(kind) {
    return kind==='accountRecoveryCancel'?'recovery_cancel':kind;
}
function creditLimitLockKey(wallet) {
    return 'credit:'+String(wallet||'').toLowerCase();
}
async function findActiveCreditLimitOperation(client,wallet,{excludeResource=null}={}) {
    const w=String(wallet||'').toLowerCase();
    if(!w)return null;
    const res=await client.query(
        `SELECT id, resource_key, kind, state, steps, projection
         FROM chain_operations
         WHERE state IN ('prepared','pending','conflict')
           AND (
             resource_key=$1
             OR resource_key=$2
             OR resource_key LIKE $3
             OR (resource_key=$5 AND projection->'initialCredit' IS NOT NULL)
           )
           AND ($4::text IS NULL OR resource_key<>$4)
         ORDER BY created_at ASC
         LIMIT 1`,
        [
            `credit:${w}`,
            `external-owner:credit_limit:${w}`,
            `external-owner:policy_credit_init:%:${w}`,
            excludeResource||null,
            `external-owner:kyc:${w}`
        ]
    );
    return res.rows?.[0]||null;
}
const addressOf=value=>typeof value==='string'?value:value?.address;
const lower=value=>typeof value==='string'?value.toLowerCase():'';
const PAUSE_SELECTOR=signatureId('pause()').slice(0,10).toLowerCase();
const SET_KYC_STATUS_SELECTOR=signatureId('setKycStatus(address,bool)').slice(0,10).toLowerCase();
const SET_CREDIT_LIMIT_SELECTOR=signatureId('setCreditLimit(address,uint128)').slice(0,10).toLowerCase();
const V6_MODE_CALLDATA=(()=>{
    const modeIface=new Interface(['function setMode(uint8)']);
    const normal=lower(modeIface.encodeFunctionData('setMode',[0]));
    const freeze=lower(modeIface.encodeFunctionData('setMode',[1]));
    const emergency=lower(modeIface.encodeFunctionData('setMode',[2]));
    return {
        v6_mode_normal:normal,'owner:v6_mode_normal':normal,
        v6_mode_freeze_all:freeze,'owner:v6_mode_freeze_all':freeze,
        v6_mode_emergency_exit:emergency,'owner:v6_mode_emergency_exit':emergency
    };
})();
function verifySignedStepsMatch(row,expectedTarget,expectedData){
    if(!expectedTarget||lower(row.payload?.to)!==expectedTarget||lower(row.payload?.data)!==expectedData)return false;
    try{
        return (row.steps||[]).every(step=>{
            const tx=Transaction.from(step.raw);
            return lower(tx.to)===expectedTarget&&lower(tx.data)===expectedData&&tx.value===0n&&
                String(tx.chainId)===String(row.chain_id)&&lower(tx.from)===lower(row.sender);
        });
    }catch{return false;}
}
async function project(client,row,ctx={}) {
    const p=row.projection;
    if(p.type==='setting') {
        if(!['platform_commission_percentage','debt_cycle_days'].includes(p.key))throw error('Proyección no admitida');
        await client.query(`INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES($1,$2,NOW())
            ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()`,[p.key,p.value]);
    } else if(p.type==='credit_manual') {
        const result=await client.query('UPDATE users SET red_credit_limit_override=$1 WHERE LOWER(web3_wallet_address)=LOWER($2)',[p.value,p.wallet]);
        if(result.rowCount!==1)throw error('La identidad requiere conciliación.');
    } else if(p.type==='credit_policy_sync') {
        // Proyección autoritativa de inicialización por política RED (CODEX-227 / CODEX-228):
        // revalida identidad, trinquete, política vigente, calldata y estado on-chain en RiskRegistry
        // SIN escribir red_credit_limit_override (preserva el cálculo automático futuro).
        const conflictError=(message,conflictCode,status=409)=>Object.assign(error(message,status),{reconcilableConflictCode:conflictCode});
        const userId=Number(p.userId);
        if(!Number.isSafeInteger(userId)||userId<=0||!p.wallet||p.policyVersionId==null||p.expectedLimitUnits==null) {
            throw error('Proyección de sincronización de política RED inválida.',409);
        }
        const expectedUnits=BigInt(p.expectedLimitUnits);
        if(p.previousOnChainLimitUnits!=null&&expectedUnits<=BigInt(p.previousOnChainLimitUnits)) {
            throw error('No se puede reducir o duplicar un límite de compromiso RED ya adquirido sin mora (trinquete activo).',409);
        }
        const userRes=await client.query(
            'SELECT id, username, web3_wallet_address, red_credit_limit_override, mora_penalty_base_limit FROM users WHERE id=$1 FOR UPDATE',
            [userId]
        );
        const userRow=userRes.rows?.[0];
        if(!userRow)throw error('Usuario no encontrado durante la proyección de política RED.',404);
        if(!userRow.web3_wallet_address||lower(userRow.web3_wallet_address)!==lower(p.wallet)) {
            throw conflictError('La billetera vinculada al usuario cambió entre preparación y confirmación.','IDENTITY_CHANGED_POST_CONFIRMATION',409);
        }
        const walletOwnersRes=await client.query(
            'SELECT id FROM users WHERE LOWER(web3_wallet_address) = LOWER($1)',
            [p.wallet]
        );
        if(walletOwnersRes.rows.length!==1||Number(walletOwnersRes.rows[0].id)!==userId) {
            throw conflictError('La billetera requiere conciliación de identidad antes de modificarla.','IDENTITY_CHANGED_POST_CONFIRMATION',409);
        }
        if(userRow.red_credit_limit_override!=null) {
            throw conflictError('El usuario posee una excepción manual activa; no se aplica sincronización de política RED.','OVERRIDE_CHANGED_POST_CONFIRMATION',409);
        }
        if(userRow.mora_penalty_base_limit!=null) {
            throw conflictError('No se puede inicializar límite por política mientras exista mora o penalización activa de compromiso RED.','MORA_CHANGED_POST_CONFIRMATION',409);
        }
        const latestVersionRes=await client.query('SELECT id FROM credit_policy_versions ORDER BY id DESC LIMIT 1');
        const latestVersion=latestVersionRes.rows?.[0];
        if(!latestVersion||String(latestVersion.id)!==String(p.policyVersionId)) {
            throw conflictError('La versión de política RED cambió entre preparación y confirmación.','POLICY_CHANGED_POST_CONFIRMATION',409);
        }
        const scoring=ctx.creditScoringService||require('./creditScoringService');
        const recomputedScore=await scoring.calculateUserScore(userId,client);
        const recomputedUnits=parseUnits(Number(recomputedScore).toFixed(6),6);
        if(recomputedUnits!==expectedUnits) {
            throw conflictError('El límite calculado por política RED cambió entre preparación y confirmación.','POLICY_CHANGED_POST_CONFIRMATION',409);
        }
        const walletChecksum=getAddress(p.wallet);
        const riskIface=new Interface([
            'function setCreditLimit(address account, uint128 newCreditLimit)',
            'function setProfile(address,bool,uint128,uint8)',
            'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))'
        ]);
        const combined=row.kind==='owner:kyc';
        const expectedCalldata=combined
            ?lower(riskIface.encodeFunctionData('setProfile',[walletChecksum,true,expectedUnits,p.level]))
            :lower(riskIface.encodeFunctionData('setCreditLimit',[walletChecksum,expectedUnits]));
        if(lower(row.payload?.data)!==expectedCalldata) {
            throw error('El calldata de la operación no coincide con el límite de política RED esperado.',409);
        }
        const confirmedStep=(row.steps||[]).find(s=>s?.confirmed===true&&/^0x[0-9a-f]{64}$/i.test(String(s?.hash||'')));
        if(!confirmedStep) {
            throw error('Falta un hash de transacción confirmado válido para la política RED.',409);
        }
        const txHash=lower(confirmedStep.hash);
        if(!ctx.provider)throw error('Proveedor RPC no disponible para verificar RiskRegistry.',503);
        let cfg=null;
        try {
            cfg=ctx.deployment?ctx.deployment.configuration(ctx.env):null;
        } catch {
            cfg=null;
        }
        const riskAddress=addressOf(cfg?.contracts?.RiskRegistry)||row.payload?.to;
        if(combined && (cfg?.epoch!=='V6_DEMO' || String(cfg.chainId)!=='11155420' ||
           String(row.chain_id)!==String(cfg.chainId) || !cfg.fingerprint || cfg.fingerprint!==row.payload.fingerprint ||
           lower(addressOf(cfg.contracts.RiskRegistry))!==lower(row.payload.to)))
            throw error('La aprobación no corresponde al registro de riesgo de Demo.',409);
        if(!riskAddress)throw error('Dirección de RiskRegistry no disponible.',503);
        const ledgerAddress=addressOf(cfg?.contracts?.CommitmentLedger);
        if(!ledgerAddress)throw error('Dirección de CommitmentLedger no disponible para verificar mora on-chain.',503);
        let onChainProfile;
        let maturedUnits;
        try {
            const riskContract=new Contract(riskAddress,[
                'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))'
            ],ctx.provider);
            const ledgerContract=new Contract(ledgerAddress,[
                'function matured(address) view returns (uint256)'
            ],ctx.provider);
            [onChainProfile,maturedUnits]=await Promise.all([
                riskContract.profile(walletChecksum),
                ledgerContract.matured(walletChecksum)
            ]);
        } catch(rpcErr) {
            throw error(`No se pudo verificar el estado on-chain en RiskRegistry/CommitmentLedger: ${rpcErr?.message||'RPC_ERROR'}`,503);
        }
        if(BigInt(maturedUnits)!==0n) {
            throw conflictError('No se puede inicializar límite por política mientras exista mora o penalización activa de compromiso RED.','MORA_CHANGED_POST_CONFIRMATION',409);
        }
        if(combined && Number(onChainProfile.level)!==p.level)
            throw conflictError('El nivel cambió después de la aprobación.','POLICY_CHANGED_POST_CONFIRMATION',409);
        if(BigInt(onChainProfile.creditLimit)!==expectedUnits) {
            throw error('El límite confirmado on-chain en RiskRegistry no coincide con la política RED esperada.',409);
        }
        if(Boolean(onChainProfile.kycVerified)!==true) {
            throw error('El perfil on-chain en RiskRegistry no tiene KYC verificado.',409);
        }
        // Cierre idempotente de incidencia de política RED (sin tocar users.red_credit_limit_override)
        await client.query(`
            UPDATE credit_policy_issues
            SET status='resolved',
                operation_id=$3,
                last_error=NULL,
                retry_requested=FALSE,
                updated_at=NOW()
            WHERE version_id=$1 AND user_id=$2
        `,[p.policyVersionId,userId,row.id]);
        // Registro auditable SOC 2 en audit_log (cero secretos; precisión 6 decimales como string/entero)
        await client.query(`
            INSERT INTO audit_log
                (event_type, actor_id, actor_username, target_username, publication_id, category, ip_address, user_agent, metadata)
            VALUES
                ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        `,[
            'POLICY_CREDIT_INIT_CONFIRMED',
            null,
            'external_owner',
            userRow.username||null,
            null,
            'CREDIT_POLICY',
            null,
            null,
            JSON.stringify({
                userId,
                wallet:walletChecksum,
                policyVersionId:Number(p.policyVersionId),
                expectedLimit:String(p.expectedLimit??''),
                expectedLimitUnits:expectedUnits.toString(),
                operationId:row.id,
                txHash,
                signer:lower(row.sender)
            })
        ]);
    } else if(p.type==='credit_auto') {
        await require('./creditNotificationOutbox').enqueueConfirmed(client,row);
    } else if(p.type==='kyc') {
        if(p.initialCredit){
            const initial=p.initialCredit;
            if(row.kind!=='owner:kyc'||p.value!==true||initial.type!=='credit_policy_sync'||
               !p.wallet||lower(initial.wallet)!==lower(p.wallet)||initial.previousOnChainLimitUnits!=='0'||
               !Number.isInteger(initial.level)||initial.level<0||initial.level>6)
                throw error('Perfil KYC y límite inicial inconsistentes.',409);
            // Same SQL transaction as the KYC projection. A failed check rolls both back.
            const active=await client.query(`SELECT u.id FROM users u JOIN account_identities ai ON ai.user_id=u.id
                JOIN smart_accounts sa ON sa.identity_id=ai.id
                WHERE u.id=$1 AND u.account_status='active' AND LOWER(u.web3_wallet_address)=$2
                AND sa.chain_id='11155420' AND sa.address=$2 AND sa.state='active' FOR UPDATE OF u,sa`,
                [initial.userId,lower(p.wallet)]);
            if(active.rowCount!==1)throw Object.assign(error('La cuenta ya no es elegible para esta aprobación.',409),
                {reconcilableConflictCode:'IDENTITY_CHANGED_POST_CONFIRMATION'});
            await project(client,{...row,projection:initial},ctx);
            await require('./creditPolicyJobs').recordEvaluation(client,initial.policyVersionId,initial.userId,'confirmed');
        }
        const result=await client.query(
            'UPDATE users SET kyc_verified=$1 FROM (SELECT id AS prev_id, kyc_verified AS previous_kyc_verified FROM users WHERE LOWER(web3_wallet_address)=LOWER($2) FOR UPDATE) prev WHERE users.id=prev.prev_id RETURNING users.id, users.referrer_id, prev.previous_kyc_verified',
            [p.value,p.wallet]
        );
        if(result.rowCount!==1 || !result.rows?.[0])throw error('La identidad requiere conciliación.');
        const verifiedUser=result.rows[0];
        const previousKycVerified=Boolean(verifiedUser.previous_kyc_verified);
        const { enqueueUserSync }=require('./creditPolicyJobs');
        if(p.value===true && verifiedUser?.id)await require('./creditReferralBonuses').recordVerifiedReferral(client,verifiedUser.id,verifiedUser.referrer_id);
        if(verifiedUser?.id && !p.initialCredit)await enqueueUserSync(client,verifiedUser.id,p.value===true?'KYC_VERIFIED':'KYC_REVOKED');
        if(verifiedUser?.referrer_id)await enqueueUserSync(client,verifiedUser.referrer_id,p.value===true?'REFERRAL_KYC_VERIFIED':'REFERRAL_KYC_REVOKED');
        // Encolar notificación KYC en la misma transacción SQL solo tras proyección efectiva y diferenciando revocación vs rechazo (CODEX-343).
        let kycEventType=null;
        if(p.value===true && !previousKycVerified) {
            kycEventType='kyc_approved';
        } else if(p.value===false && previousKycVerified) {
            kycEventType='kyc_revoked';
        } else if(p.value===false && !previousKycVerified && (p.decision==='rejected' || p.reason==='rejected')) {
            kycEventType='kyc_rejected';
        }
        if(kycEventType && verifiedUser?.id) {
            const { enqueueAccountOperationNotifications }=require('./accountOperationNotificationOutbox');
            await enqueueAccountOperationNotifications(client,{
                eventType:kycEventType,
                category:'SECURITY',
                transitionReference:`kyc:${row.id}:${kycEventType}`,
                recipientUserId:verifiedUser.id,
                channels:['in_app','push','email'],
                payload:{
                    reference:String(row.id).slice(0,8),
                    initialLimitAssigned:Boolean(p.initialCredit),
                    recordedAt:new Date().toISOString()
                }
            },ctx.env||process.env);
        }
    }
}
class ChainOperationStore {
    constructor(pool,provider,{confirmations=2,finality='safe',writeGate=economicWriteGate,deployment=marketplaceDeployment,env=process.env,
        v6StatusInspector=currentEnv=>require('./v6CandidateStatus').inspect(currentEnv),
        creditScoringService=null,
        recoveryConfiguration=currentEnv=>require('./safeAccountPolicy').configuration(currentEnv),
        recoveryValidator=(config,row,call)=>require('./recoveryEmergency').assertCancellation(config,row,call)}={}) {
        this.pool=pool;this.provider=provider;this.confirmations=confirmations;this.finality=finality;
        this.writeGate=writeGate;this.deployment=deployment;this.env=env;
        this.v6StatusInspector=v6StatusInspector;
        this.creditScoringService=creditScoringService;
        this.recoveryConfiguration=recoveryConfiguration;this.recoveryValidator=recoveryValidator;
    }
    async get(id,userId,db=this.pool) {
        const result=await db.query('SELECT * FROM chain_operations WHERE id=$1 AND ($2::integer IS NULL OR user_id=$2)',[id,userId??null]);
        if(!result.rows[0])throw error('Operación no encontrada.',404);return result.rows[0];
    }
    async prepare({id=randomUUID(),userId=null,key,chainId,sender,resource,kind,payload,projection={},client=null}) {
        const db=client||this.pool;
        const previous=await db.query('SELECT * FROM chain_operations WHERE request_key=$1',[key]);
        if(previous.rows[0]) {
            const row=previous.rows[0];
            if(row.user_id!==userId || !require('util').isDeepStrictEqual(row.payload,payload))throw error('La referencia ya pertenece a otra operación.');
            return row;
        }
        return (await db.query(`INSERT INTO chain_operations(id,user_id,request_key,chain_id,sender,resource_key,kind,payload,projection,state)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'prepared') RETURNING *`,[id,userId,key,chainId,sender.toLowerCase(),resource,kind,JSON.stringify(payload),JSON.stringify(projection)])).rows[0];
    }
    async authorize(id,userId,build) {
        const initial=await this.get(id,userId);
        const paymentKeys=paymentQueue.lockKeys(initial,this.env);
        if(!paymentKeys&&initial.state==='prepared')throw error('Revisa el pago antes de volver a autorizarlo.',409);
        return locked(this.pool,'signer:'+initial.chain_id+':'+initial.sender,async client=>{
            let row=await this.get(id,userId,client);
            if(row.state==='conflict' && RECOVERABLE_QUARANTINE_CODES.includes(row.error_code)) {
                row=await this.releaseRecoverableQuarantine(row,client);
            }
            if(row.state!=='prepared')return publicResult(row);
            if(!paymentKeys||row.sender!==initial.sender||row.chain_id!==initial.chain_id||
                !require('util').isDeepStrictEqual(paymentKeys,paymentQueue.lockKeys(row,this.env)))
                throw error('Cambió la operación. Consulta su estado.',409);
            const gate=await this.ensureBroadcastAllowed(row,client);
            if(!gate.allowed)return gate.result;
            let includedAfter=null;
            const concurrent=paymentKeys?.length&&this.finality==='safe'&&row.steps.length===0;
            const blocked=concurrent?await client.query(`SELECT id,kind,chain_id,sender,resource_key,state,steps,
                jsonb_build_object('payerId',payload->>'payerId','payeeId',payload->>'payeeId',
                    'payerWallet',payload->>'payerWallet','payeeWallet',payload->>'payeeWallet',
                    'publicationId',payload->>'publicationId','fingerprint',payload->>'fingerprint',
                    'epoch',payload->>'epoch') AS payload
                FROM chain_operations WHERE chain_id=$1 AND id<>$4 AND state IN ('pending','conflict')
                AND (resource_key=$3 OR
                    (sender=$2 AND EXISTS(SELECT 1 FROM jsonb_array_elements(steps) AS s
                     WHERE COALESCE((s->>'confirmed')::boolean,false)=false)) OR
                    (kind IN ('marketplace','sale') AND (
                        NOT (payload ?& ARRAY['payerId','payeeId','payerWallet','payeeWallet','publicationId'])
                        OR payload->>'payerId'=ANY($5::text[]) OR payload->>'payeeId'=ANY($5::text[])
                        OR lower(payload->>'payerWallet')=ANY($6::text[]) OR lower(payload->>'payeeWallet')=ANY($6::text[])
                        OR payload->>'publicationId'=$7)))
                LIMIT 257`,[row.chain_id,row.sender,row.resource_key,row.id,
                    [row.payload.payerId,row.payload.payeeId].map(String),
                    [row.payload.payerWallet,row.payload.payeeWallet].map(x=>x.toLowerCase()),
                    String(row.payload.publicationId)])
                :await client.query(`SELECT id FROM chain_operations
                WHERE chain_id=$1 AND state IN ('pending','conflict') AND id<>$4
                  AND (resource_key=$3 OR (sender=$2 AND EXISTS(
                      SELECT 1 FROM jsonb_array_elements(steps) AS s
                      WHERE COALESCE((s->>'confirmed')::boolean,false)=false
                  ))) LIMIT 1`,[row.chain_id,row.sender,row.resource_key,row.id]);
            if(concurrent&&blocked.rowCount&&blocked.rowCount<=256){
                try { includedAfter=await paymentQueue.predecessor(this.provider,row,paymentKeys,blocked.rows); }
                catch { includedAfter=false; } // An ambiguous RPC result cannot release a nonce.
            }
            if(blocked.rowCount&&(!concurrent||blocked.rowCount>256||includedAfter===false)) {
                // Keep the signer nonce queue fail-closed. Log only opaque operation IDs for
                // operator reconciliation; never disclose another user's operation to the caller.
                console.warn('[CHAIN_OPERATION] signer queue blocked',{
                    operationId:row.id,blockingOperationId:blocked.rows[0]?.id||null
                });
                throw Object.assign(error('Hay una operación pendiente de confirmación o recuperación.'),{code:SIGNER_QUEUE_BLOCKED_CODE});
            }
            const additions=await build(row,client);
            if(!Array.isArray(additions)||additions.length!==1)throw error('Solo se firma un paso después de confirmar el anterior.');
            for(const step of additions) {
                const tx=Transaction.from(step.raw);
                if(includedAfter){
                    if(tx.nonce!==includedAfter.nonce+1||step.nonce!==tx.nonce||
                        !await paymentQueue.canonical(this.provider,includedAfter))
                        throw Object.assign(error('Revisando la secuencia de pagos.',409),{code:SIGNER_QUEUE_BLOCKED_CODE});
                    step.includedAfter=includedAfter;
                }
                if(tx.from?.toLowerCase()!==row.sender || String(tx.chainId)!==row.chain_id || keccak256(step.raw)!==step.hash)throw error('Firma o red inconsistente');
            }
            const steps=[...row.steps,...additions];
            // Autocommit must succeed before broadcasting. On uncertain DB response, retry by id.
            // CAS guard (CODEX-235): verificar rowCount antes de advanceLocked para garantizar 0 broadcast tras cancelación concurrente.
            const updated=await client.query("UPDATE chain_operations SET steps=$2,state='pending',updated_at=NOW() WHERE id=$1 AND state='prepared' RETURNING id",[id,JSON.stringify(steps)]);
            if(!updated.rowCount)throw error('La operación dejó de estar disponible para firma (cambio o cancelación concurrente).',409);
            return this.advanceLocked({...row,state:'pending',steps},client);
        },paymentKeys||[]);
    }
    async quarantine(row,client,errorCode) {
        await client.query("UPDATE chain_operations SET state='conflict',error_code=$2,updated_at=NOW() WHERE id=$1 AND state IN ('prepared','pending')",[row.id,errorCode]);
        return publicResult({...row,state:'conflict',error_code:errorCode});
    }
    async releaseRecoverableQuarantine(row,client) {
        if(row.state!=='conflict' || !RECOVERABLE_QUARANTINE_CODES.includes(row.error_code))return row;
        const gate=await this.ensureBroadcastAllowed(row,client);
        if(!gate.allowed)return row;
        const hasUnconfirmed=(row.steps || []).some(s=>!s.confirmed);
        const nextState=hasUnconfirmed?'pending':'prepared';
        await client.query("UPDATE chain_operations SET state=$2,error_code=NULL,updated_at=NOW() WHERE id=$1 AND state='conflict' AND error_code=ANY($3::text[])",
            [row.id,nextState,RECOVERABLE_QUARANTINE_CODES]);
        return {...row,state:nextState,error_code:null};
    }
    async recoverReorgConflict(row,client) {
        if(row.state!=='conflict'||row.error_code!==REORG_AFTER_CONFIRMATION)return row;
        let config;
        try { config=this.deployment.configuration(this.env); } catch { return row; }
        if(config?.epoch!=='V6_DEMO'||String(config.chainId)!=='11155420'||String(row.chain_id)!=='11155420')return row;
        const steps=row.steps||[];
        const confirmed=steps.filter(step=>step.confirmed===true);
        // Missing historical receipts never authorize releasing an intent.
        // Recheck every saved confirmation against canonical finality first.
        if(!confirmed.length)return row;
        if(String((await this.provider.getNetwork()).chainId)!==String(row.chain_id))return row;
        for(const step of confirmed) {
            if(!/^0x[0-9a-f]{64}$/i.test(String(step.hash||''))||
                !/^0x[0-9a-f]{64}$/i.test(String(step.blockHash||'')))return row;
            const receipt=await confirmedReceipt(this.provider,step.hash,{finality:this.finality,confirmations:this.confirmations});
            if(!receipt||receipt.status!==1||receipt.blockHash!==step.blockHash)return row;
        }
        if(String((await this.provider.getNetwork()).chainId)!==String(row.chain_id))return row;
        const nextState=steps.some(step=>!step.confirmed)||steps.length>=(row.payload.planLength||1)?'pending':'prepared';
        await client.query('BEGIN');
        try {
            const updated=await client.query(`UPDATE chain_operations SET state=$2,error_code=NULL,updated_at=NOW()
                WHERE id=$1 AND state='conflict' AND error_code=$3 AND steps=$4::jsonb
                  AND chain_id=$5 AND sender=$6 AND payload=$7::jsonb RETURNING id`,
                [row.id,nextState,REORG_AFTER_CONFIRMATION,JSON.stringify(steps),row.chain_id,row.sender,JSON.stringify(row.payload)]);
            if(!updated.rowCount)throw error('La operación cambió durante la revalidación de sus recibos.',409);
            await client.query(`INSERT INTO audit_log
                (event_type, actor_id, actor_username, target_username, publication_id, category, ip_address, user_agent, metadata)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,[
                'CHAIN_OPERATION_REORG_REVALIDATED',null,'chain_reconciler',null,null,'BLOCKCHAIN',null,null,
                JSON.stringify({operationId:row.id,previousConflictCode:REORG_AFTER_CONFIRMATION,nextState,
                    chainId:String(row.chain_id),signer:row.sender,
                    confirmedSteps:confirmed.map(step=>({hash:step.hash,blockHash:step.blockHash})),
                    finality:this.finality,confirmations:this.confirmations})
            ]);
            await client.query('COMMIT');
        } catch(e) {
            await client.query('ROLLBACK');
            throw e;
        }
        return {...row,state:nextState,error_code:null};
    }
    containmentIntentMatches(row,config) {
        const operation=gateOperation(row.kind);
        if(operation==='recovery_cancel') {
            try {
                const recoveryConfig=this.recoveryConfiguration(this.env);
                const auth=row.payload?.authorization;
                if(row.kind!=='accountRecoveryCancel'||String(auth?.chainId)!==String(row.chain_id)||
                    auth?.manifestHash!==row.payload?.manifestHash||row.payload?.manifestHash!==recoveryConfig.hash||
                    !/^0x[0-9a-f]{40}$/i.test(String(auth?.account||'')))return false;
                for(const step of row.steps||[]) {
                    const tx=Transaction.from(step.raw);
                    this.recoveryValidator(recoveryConfig,row,{to:tx.to,data:tx.data,value:tx.value});
                }
                return true;
            } catch { return false; }
        }
        if(Object.prototype.hasOwnProperty.call(V6_MODE_CALLDATA,operation)) {
            return verifySignedStepsMatch(row,lower(addressOf(config.contracts?.ProtocolModeController)),V6_MODE_CALLDATA[operation]);
        }
        const targets={
            pause_protocol:addressOf(config.contracts?.CoreProtocol),
            pause_vault:addressOf(config.contracts?.CollateralVault),
            pause_exchange:addressOf(config.contracts?.FifoExchange),
            pause_treasury:addressOf(config.contracts?.ProtocolTreasury),
            'owner:pause_protocol':addressOf(config.contracts?.CoreProtocol),
            'owner:pause_vault':addressOf(config.contracts?.CollateralVault),
            'owner:pause_exchange':addressOf(config.contracts?.FifoExchange),
            'owner:pause_treasury':addressOf(config.contracts?.ProtocolTreasury)
        };
        const economicTargets=Object.values(targets).filter(Boolean).map(lower);
        const expected=operation==='pause'?lower(row.payload?.to):lower(targets[operation]);
        if(!expected||!economicTargets.includes(expected))return false;
        return verifySignedStepsMatch(row,expected,PAUSE_SELECTOR);
    }
    frozenRiskProfileInitMatches(row,config) {
        const operation=gateOperation(row.kind);
        const expectedSelector=['kyc','owner:kyc'].includes(operation)
            ? SET_KYC_STATUS_SELECTOR
            : ['credit_limit','owner:credit_limit','policy_credit_init','owner:policy_credit_init'].includes(operation)
                ? SET_CREDIT_LIMIT_SELECTOR
                : null;
        const expectedTarget=lower(addressOf(config.contracts?.RiskRegistry));
        const payloadData=lower(row.payload?.data);
        if(!expectedSelector||!expectedTarget||lower(row.payload?.to)!==expectedTarget||!payloadData.startsWith(expectedSelector))return false;
        try {
            if(BigInt(row.payload?.value??0)!==0n)return false;
            return (row.steps||[]).every(step=>{
                const tx=Transaction.from(step.raw);
                return lower(tx.to)===expectedTarget&&lower(tx.data)===payloadData&&tx.value===0n&&
                    String(tx.chainId)===String(row.chain_id)&&lower(tx.from)===lower(row.sender);
            });
        } catch { return false; }
    }
    async ensureBroadcastAllowed(row,client) {
        let config;
        try { config=this.deployment.configuration(this.env); }
        catch { return {allowed:false,result:await this.quarantine(row,client,DEPLOYMENT_QUARANTINE)}; }
        const chainMatches=String(config.chainId)===String(row.chain_id);
        const fingerprint=row.payload?.fingerprint;
        const fingerprintMatches=!fingerprint||String(fingerprint).toLowerCase()===String(config.fingerprint||'').toLowerCase();
        if(!chainMatches||!fingerprintMatches)
            return {allowed:false,result:await this.quarantine(row,client,DEPLOYMENT_QUARANTINE)};

        let status;
        try { status=await this.writeGate.operationalStatus({pool:client,env:this.env,config,
            batchKyc:config.epoch==='V6_DEMO' && String(config.chainId)==='11155420'}); }
        catch { return {allowed:false,result:await this.quarantine(row,client,WRITE_GATE_QUARANTINE)}; }
        const operation=gateOperation(row.kind);
        if(this.writeGate.isContainmentAction(operation)) {
            if(!this.containmentIntentMatches(row,config))
                return {allowed:false,result:await this.quarantine(row,client,CONTAINMENT_INTENT_QUARANTINE)};
            return {allowed:true,status};
        }
        if(typeof this.writeGate.isFrozenRiskProfileInitAction==='function'
            && this.writeGate.isFrozenRiskProfileInitAction(operation,config)
            && status.preLaunchActive===true) {
            let v6Status;
            try { v6Status=await this.v6StatusInspector(this.env); }
            catch { return {allowed:false,result:await this.quarantine(row,client,CONTAINMENT_INTENT_QUARANTINE)}; }
            if(v6Status?.configured!==true||v6Status?.mode!=='PRELAUNCH_FROZEN'||!this.frozenRiskProfileInitMatches(row,config)) {
                return {allowed:false,result:await this.quarantine(row,client,CONTAINMENT_INTENT_QUARANTINE)};
            }
            return {allowed:true,status:{...status,frozenRiskProfileInitAllowed:true}};
        }
        if(status.enabled===true)return {allowed:true,status};
        return {allowed:false,result:await this.quarantine(row,client,
            status.preLaunchActive===true?PRELAUNCH_QUARANTINE:WRITE_GATE_QUARANTINE)};
    }
    async advanceLocked(row,client,{receiptOnly=false}={}) {
        if(row.state!=='pending')return publicResult(row);
        await client.query('UPDATE chain_operations SET updated_at=NOW() WHERE id=$1',[row.id]);
        if(String((await this.provider.getNetwork()).chainId)!==row.chain_id)throw error('Red incorrecta.',503);
        const steps=row.steps;
        const confirmedReceipts=[];
        for(let i=0;i<steps.length;i++) {
            const step=steps[i];
            const receipt=await this.provider.getTransactionReceipt(step.hash);
            if(!receipt) {
                if(receiptOnly)return publicResult(row);
                // Absence alone can be an incomplete RPC history. Keep the
                // operation pending and never advance or retransmit this attempt.
                // A differing saved block hash below remains a reorg conflict.
                if(step.confirmed)return publicResult(row);
                // Receipt reconciliation remains read-only during containment. The gate is
                // re-evaluated immediately before the only branch that can broadcast bytes.
                const gate=await this.ensureBroadcastAllowed(row,client);
                if(!gate.allowed)return gate.result;
                const tx=Transaction.from(step.raw);
                if(row.payload.kycContract && !await new Contract(row.payload.kycContract,['function isKYCVerified(address) view returns(bool)'],this.provider).isKYCVerified(row.payload.kycAccount||row.sender))
                    return publicResult(row); // Suspend delivery while KYC is suspended; don't discard signed evidence.
                const used=await this.provider.getTransactionCount(row.sender,'latest');
                if(step.includedAfter&&(used<tx.nonce||
                    !await paymentQueue.canonical(this.provider,step.includedAfter)))return publicResult(row);
                if(used>tx.nonce) {
                    await client.query("UPDATE chain_operations SET state='conflict',error_code='NONCE_USED_WITHOUT_RECEIPT',updated_at=NOW() WHERE id=$1",[row.id]);
                    return publicResult({...row,state:'conflict'});
                }
                // KYC, nonce and phase may change between reads. Re-evaluate at
                // the last possible point before handing signed bytes to the RPC.
                const finalGate=await this.ensureBroadcastAllowed(row,client);
                if(!finalGate.allowed)return finalGate.result;
                try { await this.provider.broadcastTransaction(step.raw); } catch { /* Unknown transport outcome: keep exact bytes and reconcile. */ }
                return publicResult(row);
            }
            if(step.confirmed && step.blockHash!==receipt.blockHash) {
                await client.query("UPDATE chain_operations SET state='conflict',error_code='REORG_AFTER_CONFIRMATION',updated_at=NOW() WHERE id=$1",[row.id]);
                return publicResult({...row,state:'conflict'});
            }
            const verified=await confirmedReceipt(this.provider,step.hash,{finality:this.finality,confirmations:this.confirmations});
            if(!verified||verified.blockHash!==receipt.blockHash||verified.status!==receipt.status)return publicResult(row);
            if(receipt.status!==1) {
                if(String(row.request_key||'').startsWith('wallet:') && row.user_id) {
                    const { enqueueAccountOperationNotifications }=require('./accountOperationNotificationOutbox');
                    await client.query('BEGIN');
                    try {
                        await client.query("UPDATE chain_operations SET state='failed',error_code='CHAIN_REVERT',updated_at=NOW() WHERE id=$1",[row.id]);
                        await enqueueAccountOperationNotifications(client,{
                            eventType:'wallet_operation_failed',
                            category:'TRANSACTIONAL',
                            transitionReference:`wallet-failed:${row.id}:${step.hash}`,
                            recipientUserId:row.user_id,
                            channels:['in_app','push','email'],
                            payload:{
                                action:row.kind,
                                reference:String(step.hash||row.id).slice(0,10),
                                recordedAt:new Date().toISOString()
                            }
                        },this.env);
                        await client.query('COMMIT');
                    } catch(failErr) {
                        await client.query('ROLLBACK');
                        throw failErr;
                    }
                } else {
                    await client.query("UPDATE chain_operations SET state='failed',error_code='CHAIN_REVERT',updated_at=NOW() WHERE id=$1",[row.id]);
                }
                return publicResult({...row,state:'failed'});
            }
            step.confirmed=true;step.blockHash=receipt.blockHash;
            confirmedReceipts.push(receipt);
            await client.query('UPDATE chain_operations SET steps=$2,updated_at=NOW() WHERE id=$1',[row.id,JSON.stringify(steps)]);
        }
        if(steps.length<(row.payload.planLength || 1)) {
            await client.query("UPDATE chain_operations SET state='prepared',updated_at=NOW() WHERE id=$1",[row.id]);
            return publicResult({...row,state:'prepared'});
        }
        // Projection and completion share a DB transaction. Failure leaves pending and retries the same receipts,
        // except deterministic post-confirmation policy/identity conflicts which transition cleanly to `conflict`.
        await client.query('BEGIN');
        try {
            await project(client,{...row,steps},{
                provider:this.provider,
                deployment:this.deployment,
                env:this.env,
                creditScoringService:this.creditScoringService
            });
            if(row.kind==='mint' && row.payload?.faucet){
                const info=row.payload.faucet;
                await client.query(`INSERT INTO audit_log(event_type,actor_username,category,metadata)
                    VALUES ('WEB3_MINT_TEST_TOKENS',$1,'admin',$2::jsonb)`,
                    [info.actor.username,JSON.stringify({...info,operationId:row.id,txHash:steps.at(-1).hash})]);
            }
            if(String(row.request_key||'').startsWith('wallet:') && row.user_id) {
                const { extractWalletConfirmedEffects, enqueueAccountOperationNotifications }=require('./accountOperationNotificationOutbox');
                const finalReceipt=confirmedReceipts.at(-1);
                let canonicalContracts=null;
                try { canonicalContracts=this.deployment?.configuration?.(this.env)?.contracts||null; }
                catch { canonicalContracts=null; }
                const effects=extractWalletConfirmedEffects({...row,steps},finalReceipt,canonicalContracts);
                for(const effect of effects) {
                    await enqueueAccountOperationNotifications(client,{
                        eventType:effect.eventType,
                        category:'TRANSACTIONAL',
                        transitionReference:`wallet:${row.id}:${steps.at(-1)?.hash||'final'}:${effect.eventType}`,
                        recipientUserId:row.user_id,
                        channels:['in_app','push','email'],
                        payload:effect.payload
                    },this.env);
                }
            }
            await client.query("UPDATE chain_operations SET state='confirmed',error_code=NULL,updated_at=NOW() WHERE id=$1",[row.id]);
            await client.query('COMMIT');
        } catch(e) {
            await client.query('ROLLBACK');
            const conflictCode=e?.reconcilableConflictCode;
            const confirmedStep=(steps||[]).find(s=>s?.confirmed===true&&/^0x[0-9a-f]{64}$/i.test(String(s?.hash||'')));
            if(conflictCode&&POST_CONFIRMATION_POLICY_CONFLICT_CODES.includes(conflictCode)&&confirmedStep) {
                const p=row.projection?.initialCredit||row.projection||{};
                await client.query('BEGIN');
                try {
                    await client.query(
                        "UPDATE chain_operations SET state='conflict',steps=$2,error_code=$3,updated_at=NOW() WHERE id=$1",
                        [row.id,JSON.stringify(steps),conflictCode]
                    );
                    await client.query(`
                        INSERT INTO audit_log
                            (event_type, actor_id, actor_username, target_username, publication_id, category, ip_address, user_agent, metadata)
                        VALUES
                            ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
                    `,[
                        'POLICY_CREDIT_INIT_CONFLICT_POST_CONFIRMATION',
                        null,
                        'external_owner',
                        null,
                        null,
                        'CREDIT_POLICY',
                        null,
                        null,
                        JSON.stringify({
                            userId:p.userId!=null?Number(p.userId):null,
                            wallet:p.wallet||null,
                            policyVersionId:p.policyVersionId!=null?Number(p.policyVersionId):null,
                            expectedLimitUnits:p.expectedLimitUnits!=null?String(p.expectedLimitUnits):null,
                            operationId:row.id,
                            txHash:lower(confirmedStep.hash),
                            conflictCode,
                            reason:e.message,
                            signer:lower(row.sender)
                        })
                    ]);
                    await client.query('COMMIT');
                } catch(auditErr) {
                    await client.query('ROLLBACK');
                    throw auditErr;
                }
                e.code=conflictCode;
                e.operationId=row.id;
                e.state='conflict';
                e.reconciliationRequired=true;
            }
            throw e;
        }
        return publicResult({...row,state:'confirmed'});
    }
    async reconcilePolicyInitConflict({operationId,actorId=null,actorUsername='admin',confirmIdentityReconciled=false}={}) {
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(operationId||''))) {
            throw error('Identificador de operación inválido.',400);
        }
        const initial=await this.get(operationId);
        return locked(this.pool,'signer:'+initial.chain_id+':'+initial.sender,async client=>{
            const row=await this.get(operationId,null,client);
            if(row.kind!=='owner:policy_credit_init') {
                throw error('La operación no corresponde a una inicialización de política RED.',409);
            }
            if(row.state!=='conflict'||!POST_CONFIRMATION_POLICY_CONFLICT_CODES.includes(row.error_code)) {
                throw error('La operación no se encuentra en un conflicto post-confirmación conciliable.',409);
            }
            const confirmedStep=(row.steps||[]).find(s=>s?.confirmed===true&&/^0x[0-9a-f]{64}$/i.test(String(s?.hash||'')));
            if(!confirmedStep) {
                throw error('Falta el recibo on-chain confirmado en la operación a conciliar.',409);
            }
            const txHash=lower(confirmedStep.hash);
            if(row.error_code==='IDENTITY_CHANGED_POST_CONFIRMATION'&&confirmIdentityReconciled!==true) {
                throw error('La conciliación por cambio de identidad requiere confirmación explícita (confirmIdentityReconciled=true).',409);
            }
            const p=row.projection||{};
            if(!p.wallet)throw error('La operación no contiene una billetera auditable.',409);
            const walletChecksum=getAddress(p.wallet);
            if(!this.provider)throw error('Proveedor RPC no disponible para verificar el efecto on-chain.',503);
            let currentConfig;
            try { currentConfig=this.deployment?.configuration(this.env); }
            catch { throw error('Configuración de despliegue V6 no disponible para conciliar.',503); }
            if(!row.payload?.fingerprint||!currentConfig?.fingerprint
                ||lower(row.payload.fingerprint)!==lower(currentConfig.fingerprint)
                ||String(row.chain_id)!==String(currentConfig.chainId)) {
                throw error('La suite o despliegue V6 cambió respecto a la operación firmada; conciliación bloqueada.',409);
            }
            const riskAddress=addressOf(currentConfig?.contracts?.RiskRegistry);
            if(!riskAddress)throw error('Dirección de RiskRegistry no disponible para conciliar.',503);
            let receipt;
            let tx;
            try {
                [receipt,tx]=await Promise.all([
                    this.provider.getTransactionReceipt(txHash),
                    this.provider.getTransaction(txHash)
                ]);
            } catch(rpcErr) {
                throw error(`No se pudo revalidar el recibo on-chain de la transacción: ${rpcErr?.message||'RPC_ERROR'}`,503);
            }
            if(!receipt||Number(receipt.status)!==1||!/^0x[0-9a-f]{64}$/i.test(String(receipt.blockHash||''))) {
                throw error('El recibo on-chain no existe o no confirmó con éxito; no se puede conciliar como superada.',409);
            }
            if(confirmedStep.blockHash&&lower(receipt.blockHash)!==lower(confirmedStep.blockHash)) {
                throw error('El hash de bloque del recibo on-chain no coincide con el bloque registrado (posible reorganización).',409);
            }
            if(!tx||lower(tx.to)!==lower(riskAddress)||lower(tx.data)!==lower(row.payload?.data)
                ||BigInt(tx.value??0)!==0n||String(tx.chainId)!==String(row.chain_id)||lower(tx.from)!==lower(row.sender)) {
                throw error('La transacción on-chain no coincide con la intención firmada registrada.',409);
            }
            let onChainProfile;
            try {
                const riskContract=new Contract(riskAddress,[
                    'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))'
                ],this.provider);
                onChainProfile=await riskContract.profile(walletChecksum);
            } catch(rpcErr) {
                throw error(`No se pudo leer el efecto real on-chain en RiskRegistry: ${rpcErr?.message||'RPC_ERROR'}`,503);
            }
            const observedOnChainCreditLimitUnits=BigInt(onChainProfile.creditLimit).toString();
            const observedKycVerified=Boolean(onChainProfile.kycVerified);
            const receiptBlockHash=lower(receipt.blockHash);
            const receiptBlockNumber=Number(receipt.blockNumber??0);
            const previousConflictCode=row.error_code;
            const resolvedActorUsername=actorUsername||'admin';

            await client.query('BEGIN');
            try {
                // Estado terminal compatible con CHECK(state IN ('prepared','pending','confirmed','failed','conflict','abandoned'))
                // conservando intactos `steps` y `txHash` para auditoría inmutable.
                await client.query(
                    "UPDATE chain_operations SET state='abandoned',error_code=$2,updated_at=NOW() WHERE id=$1 AND state='conflict'",
                    [row.id,RECONCILED_SUPERSEDED_CODE]
                );
                await client.query(`
                    INSERT INTO audit_log
                        (event_type, actor_id, actor_username, target_username, publication_id, category, ip_address, user_agent, metadata)
                    VALUES
                        ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
                `,[
                    'POLICY_CREDIT_INIT_RECONCILED_SUPERSEDED',
                    actorId??null,
                    resolvedActorUsername,
                    null,
                    null,
                    'CREDIT_POLICY',
                    null,
                    null,
                    JSON.stringify({
                        actorId:actorId??null,
                        actorUsername:resolvedActorUsername,
                        operationId:row.id,
                        txHash,
                        previousConflictCode,
                        observedOnChainCreditLimitUnits,
                        observedKycVerified,
                        wallet:walletChecksum,
                        confirmIdentityReconciled:Boolean(confirmIdentityReconciled),
                        fingerprint:currentConfig.fingerprint,
                        receiptBlockHash,
                        receiptBlockNumber,
                        displayStatus:'reconciled',
                        onChainEffect:'confirmed_not_cancelled'
                    })
                ]);
                await client.query('COMMIT');
            } catch(e) {
                await client.query('ROLLBACK');
                throw e;
            }
            return {
                success:true,
                operationId:row.id,
                previousState:'conflict',
                state:'abandoned',
                errorCode:RECONCILED_SUPERSEDED_CODE,
                displayStatus:'reconciled',
                onChainEffect:'confirmed_not_cancelled',
                txHash,
                receiptBlockHash,
                receiptBlockNumber,
                fingerprint:currentConfig.fingerprint,
                observedOnChainCreditLimitUnits,
                observedKycVerified
            };
        });
    }
    async abandon(id,userId) {
        const initial=await this.get(id,userId);
        if(initial.kind==='marketplace'||initial.kind==='gas'||!userId)throw error('Esta operación no se puede abandonar.');
        return locked(this.pool,'signer:'+initial.chain_id+':'+initial.sender,async client=>{
            const row=await this.get(id,userId,client);
            if(row.state==='abandoned')return publicResult(row);
            if(row.state!=='prepared'||row.steps.some(s=>!s.confirmed)||row.steps.length>=(row.payload.planLength||1))throw error('No se puede abandonar una transacción firmada pendiente. Consulta su estado.');
            for(const step of row.steps) {
                const receipt=await confirmedReceipt(this.provider,step.hash,{finality:this.finality,confirmations:this.confirmations});
                if(!receipt||receipt.status!==1||receipt.blockHash!==step.blockHash)throw error('No se pudo verificar el paso anterior.');
            }
            const funding=await client.query("SELECT id FROM chain_operations WHERE kind='gas' AND payload->>'parentId'=$1 AND state IN ('pending','conflict') LIMIT 1",[id]);
            if(funding.rowCount)throw error('Espera la confirmación del patrocinio antes de abandonar.');
            await client.query("UPDATE chain_operations SET state='abandoned',updated_at=NOW() WHERE id=$1",[id]);
            return publicResult({...row,state:'abandoned'});
        });
    }
    async reconcile(id) {
        const row=await this.get(id);
        return locked(this.pool,'signer:'+row.chain_id+':'+row.sender,async client=>{
            let current=await this.get(id,null,client);
            if(current.state==='conflict' && current.error_code===REORG_AFTER_CONFIRMATION) {
                // Recovery reads receipts only; delivery and projection require
                // a subsequent reconcile with the usual broadcast policy checks.
                return publicResult(await this.recoverReorgConflict(current,client));
            }
            if(current.state==='conflict' && RECOVERABLE_QUARANTINE_CODES.includes(current.error_code)) {
                current=await this.releaseRecoverableQuarantine(current,client);
            }
            if(current.state==='prepared') {
                const gate=await this.ensureBroadcastAllowed(current,client);
                return gate.allowed?publicResult(current):gate.result;
            }
            return this.advanceLocked(current,client);
        });
    }
    async sweep(limit=25,{kinds=null,excludeKinds=null}={}) {
        const hasKinds=Array.isArray(kinds)&&kinds.length>0;
        const hasExcludeKinds=Array.isArray(excludeKinds)&&excludeKinds.length>0;
        const params=[limit,SAFE_CONTAINMENT_KINDS,economicWriteGate.PRELAUNCH_SETTING,RECOVERABLE_QUARANTINE_CODES];
        const clauses=[];
        // Filtros SQL 100% parametrizados para particionar barridos disjuntos (CODEX-258)
        if(hasKinds) {
            params.push(kinds);
            clauses.push(`AND kind=ANY($${params.length}::text[])`);
        }
        if(hasExcludeKinds) {
            params.push(excludeKinds);
            clauses.push(`AND NOT (kind=ANY($${params.length}::text[]))`);
        }
        const rows=await this.pool.query(`SELECT id FROM chain_operations
            WHERE (
                state='pending'
                OR (state='conflict' AND error_code='REORG_AFTER_CONFIRMATION')
                OR (state='conflict' AND error_code=ANY($4::text[]) AND NOT EXISTS(
                    SELECT 1 FROM app_settings WHERE setting_key=$3 AND setting_value='true'))
                OR (state='prepared' AND kind<>ALL($2::text[]) AND EXISTS(
                    SELECT 1 FROM app_settings WHERE setting_key=$3 AND setting_value='true'))
            )
            ${clauses.join('\n            ')}
            ORDER BY CASE WHEN state='pending' THEN 0 ELSE 1 END,updated_at LIMIT $1`,
        params);
        let confirmed=0;
        for(const row of rows.rows)try {if((await this.reconcile(row.id)).success)confirmed++;}catch { /* Retry next cycle; never erase a signed intent. */ }
        return {checked:rows.rowCount,confirmed};
    }
}
module.exports={ChainOperationStore,locked,publicResult,error,gateOperation,creditLimitLockKey,findActiveCreditLimitOperation,SAFE_CONTAINMENT_KINDS,
    SIGNER_LOCK_BUSY_CODE,SIGNER_QUEUE_BLOCKED_CODE,PRELAUNCH_QUARANTINE,WRITE_GATE_QUARANTINE,DEPLOYMENT_QUARANTINE,CONTAINMENT_INTENT_QUARANTINE,
    POST_CONFIRMATION_POLICY_CONFLICT_CODES,RECONCILED_SUPERSEDED_CODE,
    SET_KYC_STATUS_SELECTOR,SET_CREDIT_LIMIT_SELECTOR};
