'use strict';

// Caller owns a transaction and has locked the publication and the buyer's acceptance.
// Refuse to modify a payment with a persisted transaction, even after its deadline.
async function cancelUnsentSale(client,{publicationId,acceptanceId,payerId,username,acceptorUsername}){
    if(!username || username!==acceptorUsername || !/^[1-9]\d*$/.test(String(payerId))){
        throw Object.assign(new Error('Solo el comprador puede cancelar su solicitud.'),{status:403});
    }
    const {rows}=await client.query(`
        SELECT o.id,o.chain_id,o.sender,o.state,o.payload->>'payerId' AS payer_id,
               jsonb_array_length(o.steps) AS step_count,
               EXISTS(SELECT 1 FROM marketplace_payment_settlements s WHERE s.operation_id=o.id) AS settled
        FROM chain_operations o WHERE o.kind='marketplace'
          AND o.payload->>'publicationId'=$1 AND o.payload->>'acceptanceId'=$2
          AND o.state NOT IN ('failed','abandoned') FOR UPDATE OF o`,
        [String(publicationId),String(acceptanceId)]);
    for(const row of rows){
        if(row.payer_id!==String(payerId))
            throw Object.assign(new Error('La compra requiere revisión de identidad.'),{status:409});
        const pending=()=>Object.assign(new Error('No se canceló la compra. Consulta el pago en curso antes de continuar.'),
            {status:409,code:'PAYMENT_PENDING',operationId:row.id,state:row.state});
        if(row.state!=='prepared'||row.step_count!==0||row.settled||String(row.chain_id)!=='11155420')throw pending();
        const lock=await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,778)) AS acquired',
            ['signer:'+row.chain_id+':'+row.sender]);
        if(!lock.rows[0]?.acquired)throw pending();
        const result=await client.query(`UPDATE chain_operations SET state='abandoned',error_code='CANCELLED_UNSENT',updated_at=NOW()
            WHERE id=$1 AND state='prepared' AND jsonb_array_length(steps)=0
              AND payload->>'epoch'='V6_DEMO' AND payload->>'payerId'=$2`,[row.id,String(payerId)]);
        if(result.rowCount!==1)throw pending();
    }
}
module.exports={cancelUnsentSale};
