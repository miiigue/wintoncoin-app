'use strict';
// Solo lectura de recibos + avance serializado por firmante.
// El trabajo de recuperación existente sigue siendo responsable de la entrega.
const {locked}=require('./chainOperationStore');

// Concurrencia acotada únicamente para lecturas RPC de recibos (nunca para escrituras del firmante).
const RECEIPT_READ_CONCURRENCY=5;

/**
 * Revisa hasta 20 operaciones pendientes en Demo usando una única lectura compartida del bloque `safe`,
 * lecturas de recibos con concurrencia acotada y avance estrictamente serializado bajo el lock del firmante.
 */
async function follow(service,page={}){
    const {pool,config,rpc,store}=service;
    if(config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||store.finality!=='safe')return 0;
    const started=Date.now();
    const {rows}=await pool.query(`SELECT id,sender,created_at,steps->0->>'hash' AS hash
        FROM chain_operations WHERE state='pending' AND kind IN ('marketplace','sale')
        AND chain_id='11155420' AND payload->>'fingerprint'=$1 AND jsonb_array_length(steps)=1
        AND ($2::uuid IS NULL OR id>$2::uuid)
        ORDER BY id LIMIT 20`,[config.fingerprint,page.after||null]);
    page.after=rows.length===20?rows.at(-1).id:null;
    page.hasMore=rows.length===20;
    if(!rows.length)return 0;

    // Lectura compartida del bloque `safe` para toda la tanda (1 llamada RPC en lugar de N).
    const safe=await rpc.getBlock('safe');
    if(!safe||!Number.isSafeInteger(safe.number))return 0;

    // Fase 1: Lectura concurrente acotada de recibos (solo lectura, sin adquirir locks de firmante).
    // Scheduling hint only. Never settle from cached evidence, even after a restart.
    const observed=page.observed??=new Map();
    const ready=[];
    const queue=rows.slice();
    const workers=Math.min(RECEIPT_READ_CONCURRENCY,queue.length);
    await Promise.all(Array.from({length:workers},async()=>{
        while(queue.length){
            const row=queue.shift();
            if(!row?.hash)continue;
            try{
                const hint=observed.get(row.hash);
                if(hint&&hint.height>safe.number&&Date.now()-hint.at<15000)continue;
                const receipt=await rpc.getTransactionReceipt(row.hash);
                if(!receipt){observed.delete(row.hash);continue;}
                if(Number.isSafeInteger(receipt.blockNumber)&&receipt.blockNumber>safe.number){
                    if(!hint||hint.height!==receipt.blockNumber)console.info('[payment-trace]',{
                        phase:'receipt_observed',ref:String(row.id).slice(0,8),receiptBlock:receipt.blockNumber,
                        safeBlock:safe.number,blocksBehind:receipt.blockNumber-safe.number
                    });
                    if(observed.size>=2048)observed.delete(observed.keys().next().value);
                    observed.set(row.hash,{height:receipt.blockNumber,at:Date.now()});
                    continue;
                }
                observed.delete(row.hash);
                if(receipt&&Number.isSafeInteger(receipt.blockNumber)&&receipt.blockNumber<=safe.number){
                    ready.push({row,receiptBlock:receipt.blockNumber});
                }
            }catch{
                console.warn('[payment-follow] Lectura de recibo pendiente de conciliación',{ref:String(row.id).slice(0,8)});
            }
        }
    }));

    // Fase 2: Avance estrictamente serializado bajo el lock del firmante (preserva exclusión de firma/nonce).
    let count=0;
    for(const {row,receiptBlock} of ready){
        try{
            await locked(store.pool,'signer:'+config.chainId+':'+row.sender,async client=>{
                const current=await store.get(row.id,null,client);
                if(current.state!=='pending'||current.sender!==row.sender||current.chain_id!==config.chainId||
                    current.payload.fingerprint!==config.fingerprint||current.steps.length!==1||
                    current.steps[0].hash!==row.hash||!['marketplace','sale'].includes(current.kind))return;
                const result=await store.advanceLocked(current,client,{receiptOnly:true});
                count++;
                const queueAgeMs=row.created_at?Math.max(0,Date.now()-new Date(row.created_at).getTime()):null;
                console.info('[payment-trace]',{
                    phase:result?.state==='confirmed'?'safe_confirmed':'receipt_checked',state:result?.state||'unknown',
                    ref:String(row.id).slice(0,8),
                    receiptBlock,
                    safeBlock:safe.number,
                    queueAgeMs,
                    batchMs:Date.now()-started
                });
            });
        }catch{
            console.warn('[payment-follow] Recibo pendiente de conciliación',{ref:String(row.id).slice(0,8)});
        }
    }
    return count;
}

function start(service){
    let stopped=false,timer;
    const page={};
    async function cycle(){
        const start=Date.now();
        let delay=3000;
        try{
            const count=await follow(service,page);
            const projected=await service.sweep(20,2);
            // Si hay cola pendiente (tanda llena), drenar rápidamente sin esperar 4s por vuelta.
            if(page.hasMore||projected===20)delay=500;
            else if(count||projected)delay=1500;
            if(count||projected)console.info('[payment-follow]',{count,projected,hasMore:Boolean(page.hasMore),ms:Date.now()-start});
        }catch{
            delay=10000;
            console.warn('[payment-follow] Se mantiene la recuperación periódica');
        }
        if(!stopped)timer=setTimeout(cycle,delay);
    }
    timer=setTimeout(cycle,1500);
    return ()=>{stopped=true;clearTimeout(timer);};
}
module.exports={follow,start};
