'use strict';

// La entrega comercial nunca modifica balances ni sustituye la liquidación.
const {parseUnits, isHexString} = require('ethers');
const {logAuditEvent} = require('./auditService');
const fail = (status,message) => { throw Object.assign(new Error(message),{status}); };
function demoOnly(){
    if(process.env.IS_DEMO_ENV!=='true' || process.env.WINTON_ENVIRONMENT_ID!=='demo' ||
        (process.env.WINTON_CHAIN_ID && process.env.WINTON_CHAIN_ID!=='11155420')){
        fail(403,'Solo disponible en Demo.');
    }
}
function amount(value){
    if(typeof value!=='string'||!/^(0|[1-9]\d{0,23})(\.\d{1,6})?$/.test(value)) fail(400,'Importe BLUE inválido.');
    const n=parseUnits(value,6);
    if(n<=0n)fail(400,'Se requiere un importe positivo.');
    return n;
}
function text(value,min,max){
    if(typeof value!=='string'||value.trim().length<min||value.trim().length>max)fail(400,'Texto inválido.');
    return value.trim();
}
function uuid(value){
    if(typeof value!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))fail(400,'Operación inválida.');
    return value;
}
const policyKeys=['version','enabled','allowUnfunded','requireDualRpc','rapidLimit','safeLimit','buyerLimit','globalLimit'];
const buyerLock=151;
function validatePolicy(policy){
    if(!policy||Object.keys(policy).length!==policyKeys.length||policyKeys.some(k=>!Object.hasOwn(policy,k))||!Number.isSafeInteger(policy.version)||policy.version<1||
        ['enabled','allowUnfunded','requireDualRpc'].some(k=>typeof policy[k]!=='boolean'))fail(400,'Configuración incompleta.');
    const rapid=amount(policy.rapidLimit);
    if(rapid>amount(policy.safeLimit))fail(400,'El límite rápido supera al seguro.');
    if([rapid,amount(policy.safeLimit),amount(policy.buyerLimit)].some(n=>n>100000_000000n) ||
       amount(policy.globalLimit)>1000000_000000n)fail(400,'Límite fuera del rango de Demo.');
    return policy;
}
async function getPolicy(pool){
    demoOnly();
    const {rows:[row]}=await pool.query('SELECT version,settings FROM rapid_delivery_policies ORDER BY version DESC LIMIT 1');
    if(!row)fail(503,'Política de entregas no disponible.');
    return validatePolicy({...row.settings,version:row.version});
}
async function getExposure(pool){
    demoOnly();
    const {rows:[row]}=await pool.query('SELECT used::text AS used FROM rapid_delivery_budget WHERE singleton');
    if(!row)fail(503,'Presupuesto no disponible.');
    return row.used;
}
async function setPolicy(pool,policy,actor){
    demoOnly();
    const {version,...settings}=validatePolicy(policy);
    const result=await pool.query(`WITH advanced AS (
            UPDATE rapid_delivery_budget SET policy_version=policy_version+1
            WHERE singleton AND policy_version=$1::int RETURNING policy_version
        ) INSERT INTO rapid_delivery_policies(version,settings,actor)
        SELECT policy_version,$2::jsonb,$3 FROM advanced RETURNING version`,[version,settings,text(actor,1,160)]);
    if(!result.rowCount)fail(409,'La política cambió. Actualiza el panel.');
    return {...settings,version:result.rows[0].version};
}
function classify(policy,gross,exposure,dualVerified){
    validatePolicy(policy);
    if(gross>amount(policy.safeLimit))return 'finalized';
    // Sin un fondo operativo, desactivar la aceptación sin fondo exige esperar.
    if(!policy.enabled||!policy.allowUnfunded||gross>amount(policy.rapidLimit)||
        gross+exposure>amount(policy.buyerLimit))return 'safe';
    if(policy.requireDualRpc&&dualVerified!==true)return null;
    return 'rapid';
}
function decision(mode,state){
    return {mode,state,canDeliver:state==='settled'||state==='authorized'};
}
const fields=`operation_id AS "operationId",buyer_id AS "buyerId",seller_id AS "sellerId",
    gross::text,net::text,tx_hash AS "txHash",block_hash AS "blockHash",block_number::float8 AS "blockNumber",
    policy_version AS "policyVersion",
    mode,state,reason,created_at AS "createdAt",opened_at AS "openedAt",settled_at AS "settledAt",
    review_action AS "reviewAction",reviewed_at AS "reviewedAt",review_reason AS "reviewReason"`;

async function decide(pool,input){
    demoOnly();
    const {operationId,buyerId,sellerId,gross,net,txHash,blockHash,blockNumber,dualVerified,settled,finalized,dualConflict}=input;
    uuid(operationId);
    const price=amount(gross);
    if(amount(net)>price||!isHexString(txHash,32)||!isHexString(blockHash,32)||
       !Number.isSafeInteger(blockNumber)||blockNumber<0||Number(buyerId)===Number(sellerId)||
       ![buyerId,sellerId].every(id=>/^[1-9]\d{0,9}$/.test(String(id))&&Number(id)<=2147483647)){
        fail(400,'Comprobante inválido.');
    }
    if(dualConflict===true)return decision('safe','waiting');
    const client=await pool.connect();
    try{
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        // La segunda operación ve el total ya reservado por la primera, incluso con varios servidores.
        await client.query('SELECT pg_advisory_xact_lock($1::int,$2::int)',[buyerLock,buyerId]);
        const {rows:[previous]}=await client.query(`SELECT ${fields} FROM rapid_deliveries WHERE operation_id=$1 FOR UPDATE`,[operationId]);
        let result;
        if(previous){
            if(previous.txHash!==txHash.toLowerCase()||previous.buyerId!==Number(buyerId)||previous.sellerId!==Number(sellerId)||
                amount(previous.gross)!==price||amount(previous.net)!==amount(net))fail(409,'El comprobante no coincide.');
            result=decision(previous.mode,previous.state);
            if(previous.blockHash!==blockHash.toLowerCase()||previous.blockNumber!==blockNumber){
                result=decision(previous.mode,'waiting');
            }else if(previous.state!=='settled'&&settled===true&&(previous.mode!=='finalized'||finalized===true)){
                await markSettled(client,operationId);
                result=decision(previous.mode,'settled');
            }
        }else{
            const policy=await getPolicy(client);
            const {rows:[row]}=await client.query(`SELECT coalesce(sum(gross),0)::text AS exposure FROM rapid_deliveries
                WHERE buyer_id=$1 AND state IN ('authorized','claim')`,[buyerId]);
            const mode=classify(policy,price,parseUnits(row.exposure,6),dualVerified) || (settled===true?'safe':null);
            result=decision('safe','waiting');
            if(mode){
                const done=settled===true&&(mode!=='finalized'||finalized===true);
                const state=done?'settled':mode==='rapid'?'authorized':'waiting';
                // El UPDATE condicional reserva solo al final de la transacción. PostgreSQL
                // reevalúa la versión y el límite tras esperar otra reserva. Si el cupo
                // cambió o se agotó, conservar el pago en modo seguro sin volver a enviarlo.
                const inserted=await client.query(`WITH reserved AS (
                    UPDATE rapid_delivery_budget SET used=used+$4::numeric
                    WHERE singleton AND $12::text='authorized' AND policy_version=$9::integer
                        AND used+$4::numeric <= $13::numeric RETURNING singleton
                ) INSERT INTO rapid_deliveries
                    (operation_id,buyer_id,seller_id,gross,net,tx_hash,block_hash,block_number,policy_version,dual_verified,mode,state,settled_at)
                    SELECT o.id,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                        CASE WHEN $12='authorized' AND NOT EXISTS(SELECT 1 FROM reserved) THEN 'safe' ELSE $11 END,
                        CASE WHEN $12='authorized' AND NOT EXISTS(SELECT 1 FROM reserved) THEN 'waiting' ELSE $12 END,
                        CASE WHEN $12='settled' THEN now() END
                    FROM chain_operations o
                    LEFT JOIN term_sale_acceptances a
                        ON o.kind='sale'
                       AND (o.payload->>'acceptanceId') ~ '^[1-9][0-9]{0,17}$'
                       AND a.acceptance_id=(o.payload->>'acceptanceId')::bigint
                       AND a.digest=o.payload->>'digest'
                    WHERE o.id=$1 AND o.chain_id='11155420'
                    AND o.kind IN ('marketplace','sale') AND o.state IN ('pending','confirmed')
                    AND CASE WHEN o.kind='sale'
                        THEN a.buyer_id::integer=$2 AND a.seller_id::integer=$3
                        ELSE (CASE WHEN (o.payload->>'payerId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payerId')::integer END)=$2
                         AND (CASE WHEN (o.payload->>'payeeId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payeeId')::integer END)=$3
                        END
                    AND CASE WHEN jsonb_typeof(o.steps)='array' AND jsonb_array_length(o.steps)=1 THEN lower(o.steps->0->>'hash')=$6 ELSE false END
                    RETURNING mode,state`,
                    [operationId,buyerId,sellerId,gross,net,txHash.toLowerCase(),blockHash.toLowerCase(),blockNumber,
                     policy.version,dualVerified===true,mode,state,policy.globalLimit]);
                if(!inserted.rowCount)fail(409,'Pago de Demo no encontrado.');
                result=decision(inserted.rows[0].mode,inserted.rows[0].state);
                await logAuditEvent(client,null,{
                    eventType:'rapid_delivery.decide',
                    actorId:null,
                    category:'rapid_delivery',
                    metadata:{
                        resourceType:'chain_operation',
                        resourceId:operationId,
                        mode:inserted.rows[0].mode,
                        state:inserted.rows[0].state,
                        gross,
                        policyVersion:policy.version
                    }
                });
            }
        }
        await client.query('COMMIT');
        return result;
    }catch(error){
        await client.query('ROLLBACK');
        throw error;
    }finally{client.release();}
}

// El trabajador verifica la finalidad exigida y la liquidación antes de liberar exposición.
async function markSettled(pool,operationId){
    demoOnly();
    const {rows}=await pool.query(`UPDATE rapid_deliveries SET state='settled',settled_at=now()
        WHERE operation_id=$1 AND state<>'settled' RETURNING ${fields}`,[uuid(operationId)]);
    if(rows[0]){
        await logAuditEvent(pool,null,{
            eventType:'rapid_delivery.settled',
            actorId:null,
            category:'rapid_delivery',
            metadata:{
                resourceType:'chain_operation',
                resourceId:operationId,
                mode:rows[0].mode,
                state:rows[0].state,
                gross:rows[0].gross,
                policyVersion:rows[0].policyVersion??null
            }
        });
    }
    return rows[0]||null;
}
async function openClaim(pool,operationId,reason){
    demoOnly();
    const {rows}=await pool.query(`UPDATE rapid_deliveries SET state='claim',opened_at=now(),reason=$2
        WHERE operation_id=$1 AND state='authorized' RETURNING ${fields}`,[uuid(operationId),text(reason,1,400)]);
    if(rows[0]){
        await logAuditEvent(pool,null,{
            eventType:'rapid_delivery.claim_opened',
            actorId:null,
            category:'rapid_delivery',
            metadata:{
                resourceType:'chain_operation',
                resourceId:operationId,
                mode:rows[0].mode,
                state:rows[0].state,
                gross:rows[0].gross,
                policyVersion:rows[0].policyVersion??null
            }
        });
    }
    return rows[0]||null;
}
async function listOpen(pool,limit=25){
    demoOnly();
    if(!Number.isInteger(limit)||limit<1||limit>200)fail(400,'Límite inválido.');
    const {rows}=await pool.query(`WITH preferred AS (
        SELECT operation_id FROM rapid_deliveries WHERE state='authorized' AND next_check_at<=now()
        ORDER BY next_check_at,operation_id LIMIT ($1::int*3/4) FOR UPDATE SKIP LOCKED
    ), rest AS (
        SELECT operation_id FROM rapid_deliveries WHERE state NOT IN ('settled','resolved') AND next_check_at<=now()
            AND operation_id NOT IN (SELECT operation_id FROM preferred)
        ORDER BY next_check_at,operation_id LIMIT ($1::int-(SELECT count(*) FROM preferred)) FOR UPDATE SKIP LOCKED
    ) UPDATE rapid_deliveries SET next_check_at=now()+
        CASE WHEN state='claim' THEN interval '5 minutes'
             WHEN check_attempts=0 THEN interval '5 seconds'
             WHEN check_attempts=1 THEN interval '15 seconds'
             WHEN check_attempts=2 THEN interval '60 seconds'
             ELSE interval '5 minutes' END,
        check_attempts=least(check_attempts+1,3)
        WHERE operation_id IN (SELECT operation_id FROM preferred UNION ALL SELECT operation_id FROM rest) RETURNING ${fields}`,[limit]);
    return rows;
}
async function listClaims(pool){
    demoOnly();
    return (await pool.query(`SELECT ${fields} FROM rapid_deliveries WHERE state='claim' ORDER BY opened_at DESC LIMIT 100`)).rows;
}
async function reviewClaim(pool,operationId,action,reason,actor){
    demoOnly();
    const previous={review:null,contacted:'review',verified:'contacted',resolved:'verified'};
    if(typeof action!=='string'||!Object.hasOwn(previous,action))fail(400,'Acción inválida.');
    const {rows}=await pool.query(`WITH changed AS (
        UPDATE rapid_deliveries SET review_action=$2,review_reason=$3,reviewed_at=now(),
            state=CASE WHEN $2::text='resolved' THEN 'resolved' ELSE state END
        WHERE operation_id=$1 AND state='claim' AND review_action IS NOT DISTINCT FROM $5::text
        RETURNING ${fields}
    ), history AS (
        INSERT INTO rapid_delivery_reviews(operation_id,action,reason,actor)
        SELECT "operationId",$2,$3,$4 FROM changed
    ) SELECT * FROM changed`,[uuid(operationId),action,text(reason,5,400),text(actor,1,160),previous[action]]);
    if(!rows.length)fail(409,'El reclamo ya cambió o la acción no corresponde.');
    return rows[0];
}
module.exports={getPolicy,getExposure,setPolicy,decide,markSettled,openClaim,listOpen,listClaims,reviewClaim,validatePolicy,classify};
