'use strict';

// Internal worker only. policy is the server's versioned offer, never req.body.
// The only bearer data returned by prepare is meant for the guarded relayer.
// No private keys, raw signatures, transaction sends or automatic timeouts here.
const {id,getAddress,keccak256,isHexString,ZeroHash,formatUnits}=require('ethers');
const {isDeepStrictEqual}=require('node:util');
const {createTermSaleAdapter}=require('./termSaleV61');

function check(ok,message='Aceptación a plazo no verificable') {
    if(!ok)throw Error(message);
}
function key(value) {
    check((typeof value==='string'||Number.isSafeInteger(value))&&/^[1-9]\d{0,18}$/.test(String(value)));
    return String(value);
}
async function reserves(db,{walletAddress,excludeAcceptanceId=null}) {
    // Do not join live publication status. A signed or possibly mined call still
    // needs its full reserve even if publication metadata or expiry has changed.
    const {rows}=await db.query(`SELECT COALESCE(SUM(units),0)::text AS units,
            COALESCE(SUM(units) FILTER (WHERE agreement->'offer'->>'extraDays'='0'),0)::text AS ordinary
        FROM term_sale_acceptances WHERE wallet=$1
          AND state IN ('frozen','prepared','submitted')
          AND ($2::bigint IS NULL OR acceptance_id<>$2)`,
        [getAddress(walletAddress).toLowerCase(),excludeAcceptanceId===null?null:key(excludeAcceptanceId)]);
    check(/^\d+$/.test(rows[0]?.units));
    const total=BigInt(rows[0].units), ordinary=BigInt(rows[0].ordinary);
    check(ordinary>=0n && ordinary<=total);
    return {total,ordinary,term:total-ordinary};
}
async function getActiveTermReserveUnits(db,options) {
    return (await reserves(db,options)).total;
}
async function transaction(pool,run) {
    const db=await pool.connect();
    let discard;
    try{
        await db.query('BEGIN');
        await db.query("SET LOCAL lock_timeout='2s'");
        const result=await run(db);
        await db.query('COMMIT');
        return result;
    }catch(e){
        try{await db.query('ROLLBACK');}catch(rollback){discard=rollback;}
        throw e;
    }finally{db.release(discard);}
}
async function project(db,row,receipt) {
    const {buyer_id:buyer,seller_id:seller,publication_id:publication,acceptance_id:acceptance}=row;
    const {total,payerFee,publisherFee,net,blueAmount='0',redAmount=total}=receipt.amounts;
    const regular=row.agreement.offer.extraDays===0;
    check(isDeepStrictEqual(row.agreement.quote.amounts,receipt.amounts) &&
        (!regular || (receipt.amounts.blueAmount!=null && receipt.amounts.redAmount!=null)) &&
        BigInt(blueAmount)>=0n && BigInt(redAmount)>=0n &&
        BigInt(blueAmount)+BigInt(redAmount)===BigInt(total) &&
        BigInt(net)+BigInt(payerFee)+BigInt(publisherFee)===BigInt(total),'Importes sin conciliar');
    const units=v=>formatUnits(v,6);
    const paid=await db.query(`UPDATE publication_acceptances SET status='confirmed_paid'
        WHERE id=$1 AND publication_id=$2 AND status='approved' AND paid_recorded_at IS NULL`,[acceptance,publication]);
    check(paid.rowCount===1,'Pago a plazo requiere conciliación');
    await require('./buyerCoverageService').releaseBuyerReserveByAcceptance(
        db,
        acceptance,
        { status: 'settled', reason: 'term_sale_confirmed' }
    );
    // Actual confirmed commitment, seller net and separate fees. No local mint.
    for(const [user,type,blue,red,fee] of [[buyer,'payment_sent',-BigInt(blueAmount),redAmount,payerFee],
        [seller,'payment_received',net,'0',publisherFee]]) {
        const tx=await db.query(`INSERT INTO transactions
            (user_id,type,description,blue_change,red_change,related_publication_id,platform_fee_blue,tx_hash)
            VALUES ($1,$2,$8,$3,$4,$5,$6,$7) RETURNING id`,
            [user,type,units(blue),units(red),publication,units(fee),receipt.txHash,regular?'Venta':'Venta a plazo']);
        if(BigInt(fee)>0n)await db.query(`INSERT INTO platform_commission_log
            (related_publication_id,related_user_transaction_id,commission_amount_blue)
            VALUES($1,$2,$3)`,[publication,tx.rows[0].id,units(fee)]);
    }
    const message=row.proof.evidence.message;
    for(const amort of receipt.amortizations||[]){
        const wallet=getAddress(amort.user);
        const account=wallet===getAddress(message.buyer)?buyer:wallet===getAddress(message.seller)?seller:null;
        check(regular && account && BigInt(amort.amount)>0n);
        await db.query(`INSERT INTO transactions
            (user_id,type,description,blue_change,red_change,related_publication_id,tx_hash)
            VALUES($1,'amortization','Amortización de vencidos durante la venta',$2,$2,$3,$4)`,
            [account,units(-BigInt(amort.amount)),publication,receipt.txHash]);
    }
}

function createTermSaleStore({pool,provider,config,settler}) {
    // Reject missing/incompatible Demo manifests before touching the DB.
    const adapter=row=>createTermSaleAdapter({provider,config,settler,loadLocked:async()=>row});
    const verifier=adapter(null);
    const journal=async(db,ref,lock=false)=>(await db.query(
        'SELECT * FROM term_sale_acceptances WHERE acceptance_id=$1'+(lock?' FOR UPDATE':''),[ref])).rows[0];

    async function snapshot(db,ref,actor,policy,lock) {
        // Existing marketplace order: publication, acceptance, users sorted by id.
        const pub=(await db.query(`SELECT p.id,p.author_id,p.sale_terms FROM publications p
            WHERE p.id=(SELECT publication_id FROM publication_acceptances WHERE id=$1)
              AND p.category='sell' AND p.is_sell_post AND NOT p.is_booster_task
              AND NOT p.is_quick_sale AND p.status='open' AND NOT p.is_paused
              AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp())`
            +(lock?' FOR UPDATE OF p':''),[ref])).rows[0];
        check(pub,'Venta no disponible');
        const selected=pub.sale_terms;
        check(selected && selected.extensionDays===policy.extraDays &&
            selected.buyerFeeBps===policy.buyerFeeBps && selected.sellerFeeBps===policy.sellerFeeBps &&
            selected.policyVersion===policy.policyVersion && selected.fingerprint===config.fingerprint,
            'Las condiciones ya no coinciden con la venta');
        const sale=(await db.query(`SELECT acceptor_username,locked_reward_amount::text AS price
            FROM publication_acceptances WHERE id=$1 AND publication_id=$2 AND status='approved'
              AND locked_unit='BLUE' AND locked_at IS NOT NULL AND locked_reward_amount>0
              AND paid_recorded_at IS NULL`+(lock?' FOR UPDATE':''),[ref,pub.id])).rows[0];
        check(sale);
        check(require('ethers').parseUnits(sale.price,6).toString()===selected.priceUnits,'Cambió el precio acordado');
        const users=(await db.query(`SELECT id,username,web3_wallet_address AS wallet
            FROM users WHERE id IN ($1,$2) AND account_status='active' AND NOT is_minor
              AND kyc_verified AND web3_wallet_address IS NOT NULL ORDER BY id`
            +(lock?' FOR UPDATE':''),[actor,pub.author_id])).rows;
        const buyer=users.find(u=>String(u.id)===actor);
        check(users.length===2&&buyer?.username===sale.acceptor_username,'Participantes no habilitados');
        const seller=users.find(u=>u!==buyer);
        const { ACTIVE_MARKETPLACE_CHAIN_OP_SQL, getActiveBuyerReserveUnits } = require('./buyerCoverageService');
        const other=await db.query(`SELECT 1 FROM chain_operations co WHERE co.kind='marketplace'
            AND (
              (co.payload->>'acceptanceId'=$1 AND co.state NOT IN ('failed','abandoned')
                AND NOT EXISTS (SELECT 1 FROM marketplace_payment_settlements mps WHERE mps.operation_id = co.id))
              OR (LOWER(co.payload->>'payerWallet')=LOWER($2) AND (${ACTIVE_MARKETPLACE_CHAIN_OP_SQL}))
            ) LIMIT 1`,
            [ref,buyer.wallet.toLowerCase()]);
        check(!other.rowCount,'Ya existe otro pago para esta aceptación');
        const walletAddress=getAddress(buyer.wallet);
        const tasks=await require('./publicationService').getActiveTaskReserveUnits(db,{walletAddress,tasksOnly:true});
        // Ordinary payments may consume BLUE. Reserve the full price plus fees
        // and never authorize two uses of the same BLUE balance concurrently.
        const active=await reserves(db,{walletAddress,excludeAcceptanceId:ref});
        const buyerReserves=await getActiveBuyerReserveUnits(db,{walletAddress,excludeAcceptanceId:ref});
        check(policy.extraDays!==0 || !active.ordinary,'Ya hay una venta ordinaria pendiente');
        const {buyerFeeBps,sellerFeeBps,policyVersion,deadline,extraDays,termsText}=policy;
        check(typeof termsText==='string' && termsText.trim() && Buffer.byteLength(termsText)<=65536);
        return {acceptanceId:ref,publicationId:String(pub.id),category:'sell',buyerId:actor,
            sellerId:String(seller.id),buyer:walletAddress,seller:getAddress(seller.wallet),
            lockedRewardAmount:sale.price,buyerFeeBps,sellerFeeBps,policyVersion,deadline,extraDays,
            termsHash:id(termsText),reservedBase:String(tasks+active.total+buyerReserves),reservedTerm:String(active.term)};
    }
    // Optimistic read, RPC with no SQL connection held, then verify *all* inputs
    // under lock, including the buyer's other reservations. Never sign stale data.
    async function commitFresh(row,policy,run) {
        return transaction(pool,async db=>{
            const fresh=await snapshot(db,row.acceptanceId,row.buyerId,policy,true);
            check(isDeepStrictEqual(row,fresh),'Cambió la venta o su capacidad. Vuelve a consultar.');
            check(BigInt(fresh.deadline)>BigInt(Math.floor(Date.now()/1000)),'Venta vencida');
            return run(db);
        });
    }
    async function freeze(acceptanceId,buyerId,policy) {
        const ref=key(acceptanceId), actor=key(buyerId);
        const {buyerFeeBps,sellerFeeBps,policyVersion,deadline,extraDays,termsText}=policy;
        const offer={buyerFeeBps,sellerFeeBps,policyVersion,deadline,extraDays,termsText};
        const row=await snapshot(pool,ref,actor,offer,false);
        const quote=await adapter(row).quote(ref);
        return commitFresh(row,offer,async db=>{
            const previous=await journal(db,ref,true);
            if(previous?.state==='withdrawn'){
                check(previous.digest!==quote.digest,'La cotización retirada no se puede reutilizar');
                const update=await db.query(`UPDATE term_sale_acceptances SET
                    wallet=$2,units=$3,agreement=$4,digest=$5,state='frozen',retirement_reason=NULL,
                    frozen_at=clock_timestamp(),closed_at=NULL
                    WHERE acceptance_id=$1 AND state='withdrawn' AND buyer_id=$6 AND seller_id=$7 AND publication_id=$8`,
                    [ref,row.buyer.toLowerCase(),quote.amounts.total,{offer,quote,fingerprint:config.fingerprint},
                        quote.digest,actor,row.sellerId,row.publicationId]);
                check(update.rowCount===1,'No es posible volver a cotizar');
                return quote;
            }
            if(previous){
                check(previous.state==='frozen'&&previous.digest===quote.digest&&
                    previous.agreement.fingerprint===config.fingerprint,'Aceptación ya registrada');
                return previous.agreement.quote;
            }
            await db.query(`INSERT INTO term_sale_acceptances
                (acceptance_id,publication_id,buyer_id,seller_id,wallet,units,agreement,digest)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[ref,row.publicationId,actor,row.sellerId,
                row.buyer.toLowerCase(),quote.amounts.total,{offer,quote,fingerprint:config.fingerprint},quote.digest]);
            return quote;
        });
    }
    async function prepare(acceptanceId,{buyerSignature,sellerSignature},digest) {
        const ref=key(acceptanceId);
        const frozen=await journal(pool,ref);
        check(['frozen','prepared'].includes(frozen?.state) && frozen.digest===digest &&
            frozen.agreement.fingerprint===config.fingerprint,'Acuerdo inválido o ya preparado');
        const {offer,quote}=frozen.agreement;
        const row=await snapshot(pool,ref,String(frozen.buyer_id),offer,false);
        check(row.publicationId===String(frozen.publication_id)&&row.sellerId===String(frozen.seller_id));
        const plan=await adapter(row).prepare(ref,{buyerSignature,sellerSignature},digest);
        check(isDeepStrictEqual(plan.evidence.amounts,quote.amounts)&&frozen.units===plan.evidence.amounts.total);
        const proof={evidence:plan.evidence,buyerSignatureHash:keccak256(buyerSignature),
            sellerSignatureHash:keccak256(sellerSignature)};
        return commitFresh(row,offer,async db=>{
            if(frozen.state==='prepared'){
                const current=await journal(db,ref,true);
                check(current.state==='prepared' && current.proof.evidence.calldataHash===proof.evidence.calldataHash &&
                    current.proof.buyerSignatureHash===proof.buyerSignatureHash &&
                    current.proof.sellerSignatureHash===proof.sellerSignatureHash,'La preparación anterior no coincide');
                return {...plan,recovered:true};
            }
            const result=await db.query(`UPDATE term_sale_acceptances SET state='prepared',proof=$1,
                prepared_at=clock_timestamp() WHERE acceptance_id=$2 AND digest=$3 AND state='frozen'`,
                [proof,ref,digest]);
            check(result.rowCount===1,'Aceptación ya procesada');
            return plan;
        });
    }
    async function withdraw(acceptanceId,buyerId,digest) {
        check(isHexString(digest,32));
        const result=await pool.query(`UPDATE term_sale_acceptances SET state='withdrawn',closed_at=clock_timestamp(),retirement_reason='withdrawn'
            WHERE acceptance_id=$1 AND buyer_id=$2 AND state='frozen' AND digest=$3`,[key(acceptanceId),key(buyerId),digest]);
        check(result.rowCount===1,'No es posible retirar esta cotización');
    }
    // Internal only. The caller holds the sender lock, has verified finality
    // for a reverted transaction, and passes the SAME transactional client.
    async function releaseFailed(acceptanceId,digest,db,reason){
        const ref=key(acceptanceId);
        check(isHexString(digest,32)&&['unsent_expired','reverted'].includes(reason));
        const op=(await db.query(`SELECT kind,payload,state,steps FROM chain_operations
            WHERE request_key=$1 FOR UPDATE`,['sale:'+config.chainId+':'+digest])).rows[0];
        const row=await journal(db,ref,true);
        check(row?.digest===digest&&row.agreement.fingerprint===config.fingerprint);
        if(op)check(op.kind==='sale'&&op.payload.digest===digest&&Array.isArray(op.steps));
        if(reason==='reverted'){
            check(row.state==='submitted' && op?.state==='failed' && op.steps.length===1 &&
                op.steps[0].hash?.toLowerCase()===row.tx_hash,'Falta confirmar la reversión');
        }else{
            check(row.state==='prepared' && (!op || (op.state==='abandoned'&&!op.steps.length)) &&
                BigInt(row.agreement.offer.deadline)<=BigInt(Math.floor(Date.now()/1000)),'Envío no descartado');
        }
        const result=await db.query(`UPDATE term_sale_acceptances SET state='withdrawn',closed_at=clock_timestamp(),retirement_reason=$3
            WHERE acceptance_id=$1 AND digest=$2`,[ref,digest,reason]);
        check(result.rowCount===1);
    }
    async function recordSubmitted(acceptanceId,txHash,digest) {
        const ref=key(acceptanceId);
        check(isHexString(txHash,32)&&txHash!==ZeroHash&&isHexString(digest,32));
        txHash=txHash.toLowerCase();
        const result=await pool.query(`UPDATE term_sale_acceptances SET state='submitted',tx_hash=$1,
            submitted_at=clock_timestamp() WHERE acceptance_id=$2 AND state='prepared'
            AND agreement->>'fingerprint'=$3 AND digest=$4`,[txHash,ref,config.fingerprint,digest]);
        if(!result.rowCount){
            const existing=await journal(pool,ref);
            check(existing?.tx_hash===txHash&&existing.digest===digest,'Transacción incompatible');
        }
    }
    async function confirm(acceptanceId) {
        const ref=key(acceptanceId);
        const row=await journal(pool,ref);
        check(row?.agreement.fingerprint===config.fingerprint);
        if(row.state==='confirmed')return row.receipt;
        check(row.state==='submitted');
        const reinforced=await require('./deliveryVerification').requiresFinalized(pool,config,row.tx_hash,
            formatUnits(BigInt(row.proof.evidence.message.price),6));
        const receipt=await verifier.confirm(row.proof.evidence,row.tx_hash,reinforced?'finalized':'safe');
        if(!receipt)return null;
        return transaction(pool,async db=>{
            await db.query('SELECT id FROM publications WHERE id=$1 FOR UPDATE',[row.publication_id]);
            await db.query('SELECT id FROM publication_acceptances WHERE id=$1 FOR UPDATE',[ref]);
            const current=await journal(db,ref,true);
            if(current.state==='confirmed')return current.receipt;
            check(current.state==='submitted'&&current.tx_hash===receipt.txHash&&current.digest===receipt.digest);
            await project(db,current,receipt);
            const {rows:[metadata]}=await db.query(`UPDATE term_sale_acceptances AS t
                SET state='confirmed',receipt=$1,closed_at=clock_timestamp()
                FROM publications AS p, users AS b, users AS s
                WHERE t.acceptance_id=$2 AND p.id=t.publication_id AND b.id=t.buyer_id AND s.id=t.seller_id
                RETURNING t.closed_at,p.title,b.username AS buyer,s.username AS seller`,[receipt,ref]);
            check(metadata,'Faltan datos de la venta');
            // Outbox transaccional de notificaciones (push discreto + correo con recibo) para ventas confirmadas.
            const {total,net,payerFee,publisherFee,blueAmount='0',redAmount=total}=receipt.amounts;
            const units=value=>formatUnits(BigInt(value),6);
            const message=current.proof.evidence.message;
            const registered={reference:'sale-'+ref,concept:metadata.title,settledAt:metadata.closed_at,
                amount:units(BigInt(total)-BigInt(payerFee))};
            const amortizedFor=wallet=>units((receipt.amortizations||[]).reduce((sum,a)=>
                getAddress(a.user)===getAddress(wallet)?sum+BigInt(a.amount):sum,0n));
            const durationDays=Number(message.baseDuration)/86400+Number(current.agreement.offer.extraDays);
            await require('./paymentNotificationOutbox').enqueuePaymentNotifications(db,{
                operationKey:'sale:'+ref,
                payerId:current.buyer_id,
                receiverId:current.seller_id,
                payerReceipt:{...registered,recipient:metadata.seller,amortizedBlue:amortizedFor(message.buyer),durationDays,total:units(total),
                    fee:units(payerFee),blueUsed:units(blueAmount),redAssumed:units(redAmount)},
                receiverReceipt:{...registered,payer:metadata.buyer,amortizedBlue:amortizedFor(message.seller),netAmount:units(net),fee:units(publisherFee)}
            });
            return receipt;
        });
    }
    // Server-side recovery after a relayer interruption. Never initiate
    // another dispatch. Validate the original calldata against chain evidence.
    async function recover(acceptanceId,txHash){
        const ref=key(acceptanceId);
        const row=await journal(pool,ref);
        check(row?.agreement.fingerprint===config.fingerprint && isHexString(txHash,32)&&txHash!==ZeroHash);
        const hash=txHash.toLowerCase();
        if(row.state==='prepared'){
            const receipt=await verifier.confirm(row.proof.evidence,hash);
            if(!receipt)return null;
            check(receipt.txHash===hash && receipt.digest===row.digest);
            await recordSubmitted(ref,hash,row.digest);
        }else check(row.tx_hash===hash);
        return confirm(ref);
    }
    return {freeze,prepare,withdraw,recordSubmitted,confirm,recover,releaseFailed};
}
module.exports={createTermSaleStore,getActiveTermReserveUnits};
