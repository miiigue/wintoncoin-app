'use strict';
const {getAddress,keccak256}=require('ethers');
const {locked}=require('./chainOperationStore');
const {confirmedReceipt}=require('./chainConfirmation');
const {createTermSaleStore}=require('./termSaleAcceptance');

async function verifyRevert(rpc,config,row){
    const hash=row.tx_hash;
    const receipt=await confirmedReceipt(rpc,hash);
    if(!receipt||receipt.status!==0)return false;
    const tx=await rpc.getTransaction(hash);
    if(receipt.hash!==hash||tx?.hash!==hash||tx.blockHash!==receipt.blockHash||
        String(tx.chainId)!==config.chainId||tx.value!==0n||
        getAddress(tx.to)!==getAddress(config.contracts.SaleTermsV61)||
        getAddress(tx.from)!==getAddress(config.manifest.saleOperator)||
        keccak256(tx.data)!==row.proof.evidence.calldataHash)throw Error('Recibo incompatible');
    return true;
}
async function reconcile(pool,rpc,config,store,row,safeTime){
    if(row.agreement.fingerprint!==config.fingerprint)return;
    const ref=String(row.acceptance_id),digest=row.digest;
    const requestKey='sale:'+config.chainId+':'+digest;
    if(row.state==='frozen'){
        if(Number(row.agreement.offer.deadline)<safeTime)await store.withdraw(ref,row.buyer_id,digest);
        return;
    }
    if(row.state==='submitted'){
        try {return await store.confirm(ref);}
        catch(e){if(!await verifyRevert(rpc,config,row))throw e;}
    }
    const sender=getAddress(config.manifest.saleOperator).toLowerCase();
    return locked(pool,'signer:'+config.chainId+':'+sender,async db=>{
        await db.query('BEGIN');
        try{
            const current=(await db.query('SELECT state,digest FROM term_sale_acceptances WHERE acceptance_id=$1 FOR UPDATE',[ref])).rows[0];
            if(current?.digest!==digest||current.state!==row.state){await db.query('ROLLBACK');return;}
            const op=(await db.query('SELECT * FROM chain_operations WHERE request_key=$1 FOR UPDATE',[requestKey])).rows[0];
            if(op&&(op.kind!=='sale'||op.sender!==sender||op.payload.digest!==digest||
                op.payload.callHash!==row.proof.evidence.calldataHash||op.payload.fingerprint!==config.fingerprint))
                throw Error('Operación sin conciliar');
            if(row.state==='submitted'){
                if(op?.steps?.length!==1||op.steps[0].hash!==row.tx_hash||
                    !['pending','failed'].includes(op.state))throw Error('Falta comprobar el envío');
                if(op.state==='pending')await db.query("UPDATE chain_operations SET state='failed',error_code='REVERTED',updated_at=NOW() WHERE id=$1",[op.id]);
                await store.releaseFailed(ref,digest,db,'reverted');
            }else if(op?.steps?.length===1){
                // A signed transaction exists. Link it without creating a second send.
                await db.query('COMMIT');
                return store.recordSubmitted(ref,op.steps[0].hash,digest);
            }else if(Number(row.agreement.offer.deadline)<safeTime){
                if(op&&(op.state!=='prepared'||op.steps.length))throw Error('Envío indeterminado');
                if(op)await db.query("UPDATE chain_operations SET state='abandoned',error_code='EXPIRED_UNSENT',updated_at=NOW() WHERE id=$1",[op.id]);
                await store.releaseFailed(ref,digest,db,'unsent_expired');
            }
            await db.query('COMMIT');
        }catch(e){await db.query('ROLLBACK');throw e;}
    });
}
let cursor='0';
async function sweep(pool){
    const active=require('./v6ChainBridge').activeV6Config();
    if(!active)return;
    const rows=(await pool.query(`SELECT * FROM term_sale_acceptances WHERE acceptance_id>$1 AND state IN ('prepared','submitted','frozen') AND
        (state IN ('prepared','submitted') OR (state='frozen' AND
         (agreement->'offer'->>'deadline')::bigint<EXTRACT(EPOCH FROM NOW())))
        ORDER BY acceptance_id LIMIT 20`,[cursor])).rows;
    cursor=rows.length===20?String(rows[19].acceptance_id):'0';
    if(!rows.length)return;
    const deployment=require('./marketplaceDeployment');
    const rpc=deployment.provider();
    try{
        if(String((await rpc.getNetwork()).chainId)!==active.chainId)throw Error('Red incorrecta');
        const safeTime=(await rpc.getBlock('safe'))?.timestamp;
        if(!Number.isSafeInteger(safeTime))throw Error('Sin referencia segura');
        const deployments=new Map();
        async function prepare(fingerprint){
            const config=require('./saleOffer').settlementConfig(deployment.settlementDeployment(active,fingerprint));
            if(!config)throw Error('Sin módulo de ventas');
            await deployment.validate(rpc,config);
            const store=createTermSaleStore({pool,provider:rpc,config,settler:config.manifest.saleOperator});
            return {config,store};
        }
        for(const row of rows){
            try{
                const fingerprint=row.agreement.fingerprint;
                if(!deployments.has(fingerprint))deployments.set(fingerprint,prepare(fingerprint));
                const {config,store}=await deployments.get(fingerprint);
                await reconcile(pool,rpc,config,store,row,safeTime);
            }
            catch{console.warn('[SALES] Revisión pendiente',row.acceptance_id);}
        }
    }finally{
        rpc?.destroy?.();
    }
}
module.exports={sweep,reconcile,verifyRevert};
