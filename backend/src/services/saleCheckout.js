'use strict';
const {Contract,getAddress}=require('ethers');
const {ChainOperationStore,error}=require('./chainOperationStore');
const {createTermSaleStore}=require('./termSaleAcceptance');
const execution=require('./safeExecution');
const safe=require('./safeAccountPolicy');
const deployment=require('./marketplaceDeployment');
function key(raw){
    if(!/^[1-9]\d{0,17}$/.test(String(raw)))throw error('Referencia inválida.',400);
    return String(raw);
}
const access=` FROM publication_acceptances a JOIN publications p ON p.id=a.publication_id
    JOIN users b ON b.username=a.acceptor_username
    LEFT JOIN term_sale_acceptances t ON t.acceptance_id=a.id
    WHERE p.sale_terms IS NOT NULL AND $2 IN (b.id,p.author_id)
    AND a.status IN ('approved','confirmed_paid') AND b.id<>p.author_id`;
async function review(pool,ref,actor){
    const row=(await pool.query(`SELECT a.id,a.publication_id,p.sale_terms,p.title,
        b.id buyer_id,p.author_id seller_id,t.state,t.wallet,t.agreement,t.digest,t.tx_hash,t.receipt,
        EXISTS(SELECT 1 FROM sale_approvals WHERE digest=t.digest AND participant='buyer') buyer_signed,
        EXISTS(SELECT 1 FROM sale_approvals WHERE digest=t.digest AND participant='seller') seller_signed`
        +access+' AND a.id=$1',[ref,actor])).rows[0];
    if(!row)throw error('Venta no disponible.',404);
    const role=String(row.buyer_id)===actor?'buyer':'seller';
    const view={success:true,role,acceptanceId:ref,publicationId:String(row.publication_id),
        state:row.state||'available',signed:row[role+'_signed'],buyerSigned:row.buyer_signed,
        sellerSigned:row.seller_signed,quote:row.agreement?.quote,termsText:row.agreement?.offer?.termsText,
        txHash:row.tx_hash,receipt:row.receipt};
    return {row,view};
}
async function saveApproval(pool,rpc,config,actor,{row,view},body){
    const {role,quote}=view;
    if(view.state!=='frozen'||!quote||body.digest!==row.digest||
        Number(quote.request.message.deadline)<=Date.now()/1000)throw error('Revisa la vigencia del acuerdo.',409);
    if(typeof body.signature!=='string'||!/^0x(?:[0-9a-f]{2}){65,16384}$/i.test(body.signature))
        throw error('Firma inválida.',400);
    const account=await execution.account(pool,actor,config.chainId);
    const address=getAddress(quote.request.message[role]);
    if(getAddress(account.address)!==address)throw error('La billetera cambió.',409);
    await safe.validateAccount(rpc,safe.configuration(),account);
    const wallet=new Contract(address,['function isValidSignature(bytes32,bytes) view returns(bytes4)'],rpc);
    if(await wallet.isValidSignature(row.digest,body.signature)!=='0x1626ba7e')throw error('La cuenta rechazó la firma.',409);
    await pool.query(`INSERT INTO sale_approvals(digest,participant,user_id,signature)
        SELECT digest,$2::text,$3::bigint,$4::bytea FROM term_sale_acceptances WHERE digest=$1 AND state='frozen'
        AND (CASE WHEN $2='buyer' THEN buyer_id ELSE seller_id END)=$3 FOR UPDATE
        ON CONFLICT(digest,participant) DO NOTHING`,[row.digest,role,actor,Buffer.from(body.signature.slice(2),'hex')]);
}
async function deliver(pool,rpc,config,store,row){
    const digest=row.digest,ref=String(row.id),requestKey='sale:'+config.chainId+':'+digest;
    const journal=new ChainOperationStore(pool,rpc);
    const sender=getAddress(config.manifest.saleOperator);
    if(execution.relayer().address!==sender)throw error('El operador de la venta requiere revisión.',503);
    let op=(await pool.query('SELECT * FROM chain_operations WHERE request_key=$1',[requestKey])).rows[0];
    if(!op||op.state==='prepared'){
        const approvals=(await pool.query('SELECT participant,signature FROM sale_approvals WHERE digest=$1',[digest])).rows;
        if(approvals.length!==2)return;
        const signatures=Object.fromEntries(approvals.map(a=>[a.participant+'Signature','0x'+a.signature.toString('hex')]));
        const plan=await store.prepare(ref,signatures,digest);
        const participants={payerId:row.buyer_id,payeeId:row.seller_id,publicationId:row.publication_id,
            payerWallet:row.agreement.quote.request.message.buyer.toLowerCase(),
            payeeWallet:row.agreement.quote.request.message.seller.toLowerCase()};
        if(!op)op=await journal.prepare({key:requestKey,chainId:config.chainId,sender,
            resource:'payment:'+row.wallet,kind:'sale',payload:{digest,acceptanceId:ref,
                ...participants,epoch:config.epoch,fingerprint:config.fingerprint,callHash:plan.evidence.calldataHash}});
        // Complete metadata only for the identical, still unsigned legacy intent.
        if(op.kind==='sale'&&op.state==='prepared'&&!op.payload.payeeWallet&&
           op.payload.digest===digest&&op.payload.callHash===plan.evidence.calldataHash&&
           op.payload.fingerprint===config.fingerprint&&String(op.payload.payerId)===String(row.buyer_id)&&
           op.resource_key==='payment:'+participants.payerWallet&&op.sender===sender.toLowerCase()){
            await pool.query(`UPDATE chain_operations SET payload=payload||$2::jsonb
                WHERE id=$1 AND state='prepared' AND steps='[]'::jsonb AND payload=$3::jsonb`,
                [op.id,JSON.stringify(participants),JSON.stringify(op.payload)]);
        }
        await require('./demoPaymentQueue').authorizePayment(journal,op.id,async fresh=>{
            if(fresh.sender!==sender.toLowerCase()||fresh.kind!=='sale'||fresh.payload.acceptanceId!==ref||
                Object.entries(participants).some(([key,value])=>String(fresh.payload[key])!==String(value))||
                fresh.payload.callHash!==plan.evidence.calldataHash||fresh.payload.fingerprint!==config.fingerprint||
                fresh.payload.digest!==digest||fresh.steps.length)throw error('Cambio de autorización.',409);
            const active=await pool.query("SELECT 1 FROM term_sale_acceptances WHERE acceptance_id=$1 AND state='prepared' AND digest=$2 AND (agreement->'offer'->>'deadline')::bigint>EXTRACT(EPOCH FROM NOW())",[ref,digest]);
            if(!active.rowCount)throw error('La autorización venció o fue retirada.',409);
            return [await execution.sponsoredStep(pool,rpc,config.chainId,row.buyer_id,fresh,plan.call)];
        });
        op=await journal.get(op.id);
    }
    if(op.payload.digest!==digest||op.payload.fingerprint!==config.fingerprint||op.kind!=='sale')
        throw error('Operación pendiente de conciliación.',409);
    if(op.steps.length===1)await store.recordSubmitted(ref,op.steps[0].hash,digest);
}
async function handle(pool,action,userId,id,body={},query={}){
    const actor=key(userId),config=require('./saleOffer').checkout();
    if(action==='list'){
        if(!config)return {success:true,saleCheckoutEnabled:false,saleReviewIds:[]};
        const rows=(await pool.query('SELECT a.id'+access+' AND p.id=$1 ORDER BY a.id DESC LIMIT 50',[key(query.publicationId),actor])).rows;
        return {success:true,saleCheckoutEnabled:true,saleReviewIds:rows.map(r=>String(r.id))};
    }
    if(!config)throw error('Ventas con acuerdo no disponibles.',409);
    const ref=key(id);
    let context=await review(pool,ref,actor);
    const {row,view}=context;
    if(action==='review'){
        if(view.state==='submitted'&&view.txHash&&config.epoch==='V6_DEMO'&&config.fingerprint&&view.quote){
            const match=await pool.query(`SELECT 1 FROM chain_operations WHERE kind='sale' AND chain_id=$1
                AND payload->>'fingerprint'=$2 AND payload->>'digest'=$3 AND payload->>'acceptanceId'=$4
                AND state IN ('pending','confirmed') AND steps->0->>'hash'=$5 AND jsonb_array_length(steps)=1`,
                [config.chainId,config.fingerprint,row.digest,ref,view.txHash]);
            if(match.rowCount===1){
                const service=require('./marketplacePayments').service();
                if(service.config.fingerprint===config.fingerprint){
                    const amount=await require('./incomingPayments').includedAmount({kind:'sale',hash:view.txHash,
                        quote:view.quote,digest:row.digest,wallet:view.quote.request.message.seller},service.rpc,config);
                    if(amount!==null)view.included=true;
                }
            }
        }
        return view;
    }
    const provider=deployment.provider();
    try{
        const store=createTermSaleStore({pool,provider,config,settler:config.manifest.saleOperator});
        if(action==='withdraw'){
            if(view.role!=='buyer')throw error('Solo puede retirar la oferta el comprador.',403);
            if(!body.digest||body.digest!==row.digest)throw error('Actualiza la cotización.',409);
            await store.withdraw(ref,actor,row.digest);
        }else if(view.state==='submitted'){
            await store.confirm(ref);
        }else if(view.state!=='confirmed'){
            await require('./economicWriteGate').assertOperational({pool,config,operation:'marketplace_authorize'});
            if(action==='quote'){
                if(view.role!=='buyer')throw error('El comprador debe iniciar la revisión.',403);
                const s=row.sale_terms;
                if(['available','withdrawn'].includes(view.state))await store.freeze(ref,actor,{extraDays:s.extensionDays,
                    sellerFeeBps:s.sellerFeeBps,buyerFeeBps:s.buyerFeeBps,policyVersion:s.policyVersion,
                    deadline:Math.max(Math.floor(Date.now()/1000)+1800,Number(row.agreement?.offer?.deadline||0)+1),
                    termsText:'Venta '+row.publication_id+' · '+row.title+'. Vencimiento único a '+(30+s.extensionDays)+
                        ' días. La comisión se fija al confirmar y se mantiene si amortizas antes. '+
                        (s.extensionDays?'El importe neto y las comisiones quedan bloqueados '+s.extensionDays+
                        ' días y después pasan a parking por 30 días.':'Se aplica parking ordinario.')});
            }else if(action==='sign'||action==='resume'){
                if(action==='sign'&&!view.signed)await saveApproval(pool,provider,config,actor,context,body);
                context=await review(pool,ref,actor);
                if(context.view.buyerSigned&&context.view.sellerSigned&&['prepared','frozen'].includes(context.view.state))
                    await deliver(pool,provider,config,store,context.row);
            }else throw error('Solicitud inválida.',400);
        }
    }finally{
        provider?.destroy?.();
    }
    return (await review(pool,ref,actor)).view;
}
module.exports={handle};
