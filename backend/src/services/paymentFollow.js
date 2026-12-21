'use strict';
// Read receipts only. The existing recovery job remains responsible for delivery.
const {locked}=require('./chainOperationStore');
async function follow(service,page={}){
    const {pool,config,rpc,store}=service;
    if(config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||store.finality!=='safe')return 0;
    const {rows}=await pool.query(`SELECT id,sender,steps->0->>'hash' AS hash
        FROM chain_operations WHERE state='pending' AND kind IN ('marketplace','sale')
        AND chain_id='11155420' AND payload->>'fingerprint'=$1 AND jsonb_array_length(steps)=1
        AND ($2::uuid IS NULL OR id>$2::uuid)
        ORDER BY id LIMIT 20`,[config.fingerprint,page.after||null]);
    page.after=rows.length===20?rows.at(-1).id:null;
    if(!rows.length)return 0;
    const safe=await rpc.getBlock('safe');
    if(!safe||!Number.isSafeInteger(safe.number))return 0;
    let count=0;
    for(const row of rows){
        try{
            const receipt=await rpc.getTransactionReceipt(row.hash);
            if(!receipt||receipt.blockNumber>safe.number)continue;
            await locked(store.pool,'signer:'+config.chainId+':'+row.sender,async client=>{
                const current=await store.get(row.id,null,client);
                if(current.state!=='pending'||current.sender!==row.sender||current.chain_id!==config.chainId||
                    current.payload.fingerprint!==config.fingerprint||current.steps.length!==1||
                    current.steps[0].hash!==row.hash||!['marketplace','sale'].includes(current.kind))return;
                await store.advanceLocked(current,client,{receiptOnly:true});
                count++;
            });
        }catch{console.warn('[payment-follow] Recibo pendiente de conciliación');}
    }
    return count;
}
function start(service){
    let stopped=false,timer;
    const page={};
    async function cycle(){
        const start=Date.now();
        let delay=4000;
        try{
            const count=await follow(service,page);
            const projected=await service.sweep(20,2);
            if(projected===20)delay=500;
            if(count||projected)console.info('[payment-follow]',{count,projected,ms:Date.now()-start});
        }catch{delay=10000;console.warn('[payment-follow] Se mantiene la recuperación periódica');}
        if(!stopped)timer=setTimeout(cycle,delay);
    }
    timer=setTimeout(cycle,2000);
    return ()=>{stopped=true;clearTimeout(timer);};
}
module.exports={follow,start};
