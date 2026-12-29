'use strict';
// Demo only. One shared read loop per process. No signer, balance or inventory changes.
const {formatUnits,getAddress,isHexString}=require('ethers');
const payments=require('./marketplacePaymentV6');
const {abi}=require('./termSaleV61');
const demo=()=>process.env.IS_DEMO_ENV==='true' && process.env.WINTON_ENVIRONMENT_ID==='demo';

function amountFor(row,receipt,contracts){
    if(!receipt || receipt.status!==1 || receipt.hash!==row.hash ||
        !isHexString(receipt.blockHash,32) || !Number.isSafeInteger(receipt.blockNumber))return null;
    if(row.kind==='marketplace'){
        const payment=row.authorization;
        if(getAddress(payment.payee)!==getAddress(row.wallet))return null;
        return formatUnits(payments.confirmedPayment(receipt,contracts,payment).netAmount,6);
    }
    if(row.kind!=='sale'||!row.quote)return null;
    const {request,amounts}=row.quote;
    const m=request.message;
    const logs=receipt.logs.filter(l=>getAddress(l.address)===getAddress(contracts.SaleTermsV61))
        .map(l=>abi.parseLog(l)).filter(e=>e && ['SaleSettled','TermSaleSettled'].includes(e.name));
    if(logs.length!==1||logs[0].name!==(Number(m.extraDays)===0?'SaleSettled':'TermSaleSettled'))return null;
    const e=logs[0].args;
    if(e.digest!==row.digest||e.saleId!==m.saleId||e.buyer!==getAddress(m.buyer)||
        e.seller!==getAddress(m.seller)||e.seller!==getAddress(row.wallet)||
        e.sellerNet!==BigInt(amounts.net)||e.sellerNet<=0n||e.total!==BigInt(amounts.total)||
        e.sellerNet+e.sellerFee!==BigInt(m.price)||e.total!==BigInt(m.price)+e.buyerFee)return null;
    return formatUnits(e.sellerNet,6);
}

// Provisional only. Coalesce concurrent requests, never reuse a previous
// observation for a new poll. No signed bytes or user data enter this map.
const inFlight=new WeakMap();
function sharedRead(rpc,key,read){
    let pending=inFlight.get(rpc);
    if(!pending){pending=new Map();inFlight.set(rpc,pending);}
    if(pending.has(key))return pending.get(key);
    if(pending.size>=24)throw Error('Lecturas ocupadas');
    const result=Promise.resolve().then(read).finally(()=>pending.delete(key));
    pending.set(key,result);
    return result;
}

async function preview(row,rpc,config,{cache,blocks,network}={}){
    if(config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||!config.fingerprint||
       !isHexString(row.hash,32))return null;
    let timer;
    // Limit user-visible latency without opening a second request while the
    // underlying provider is still retrying. A timeout never means a failure.
    const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Lectura pendiente')),1200);
    });
    try{
        const checkNetwork=network||sharedRead(rpc,'chain',()=>rpc.getNetwork());
        if(String((await Promise.race([checkNetwork,deadline])).chainId)!==config.chainId)return null;
        const receipt=cache?.get(row.hash)||await Promise.race([
            sharedRead(rpc,row.hash,()=>rpc.getTransactionReceipt(row.hash)),deadline]);
        const amount=amountFor(row,receipt,config.contracts);
        if(!amount)return null;
        const n=receipt.blockNumber;
        let check=blocks?.get(n);
        if(!check||Date.now()-check.at>2000){
            check={at:Date.now(),result:sharedRead(rpc,n,()=>rpc.getBlock(n))};
            blocks?.set(n,check);
        }
        const block=await Promise.race([check.result,deadline]);
        if(block?.hash!==receipt.blockHash||(block.number!=null&&block.number!==n)){
            cache?.delete(row.hash);
            return null;
        }
        return {amount,receipt};
    }finally{clearTimeout(timer);}
}

async function includedAmount(row,rpc,config){
    try{return (await preview(row,rpc,config))?.amount??null;}
    catch{return null;}
}

const query=`SELECT o.created_at::text AS cursor_time,o.id,o.kind,o.steps->0->>'hash' AS hash,o.payload->'authorization' AS authorization,
    CASE WHEN o.kind='sale' THEN a.publication_id::text ELSE o.payload->>'publicationId' END AS publication_id,
    (s.operation_id IS NOT NULL OR a.state IS NOT DISTINCT FROM 'confirmed') AS settled,
    u.id AS recipient,u.web3_wallet_address AS wallet,a.agreement->'quote' AS quote,a.digest,
    payer.username AS payer_username,
    pub.title AS concept
    FROM chain_operations o
    LEFT JOIN term_sale_acceptances a ON o.kind='sale' AND a.acceptance_id=(o.payload->>'acceptanceId')::bigint
        AND a.digest=o.payload->>'digest' AND a.state IN ('prepared','submitted','confirmed')
    LEFT JOIN marketplace_payment_settlements s ON o.kind='marketplace' AND s.operation_id=o.id
    JOIN users u ON u.id=CASE WHEN o.kind='sale' THEN a.seller_id ELSE (o.payload->>'payeeId')::integer END
    LEFT JOIN users payer ON payer.id=CASE WHEN o.kind='sale' THEN a.buyer_id ELSE NULLIF(o.payload->>'payerId','')::integer END
    LEFT JOIN publications pub ON pub.id=CASE WHEN o.kind='sale' THEN a.publication_id ELSE NULLIF(o.payload->>'publicationId','')::integer END
    WHERE o.chain_id='11155420' AND o.kind IN ('marketplace','sale') AND o.state IN ('pending','confirmed')
    AND o.payload->>'fingerprint'=$1 AND u.id=ANY($2::int[]) AND u.account_status='active'
    AND jsonb_array_length(o.steps)=1 AND (s.operation_id IS NULL OR
        (s.applied_at>now()-interval '45 seconds' AND s.tx_hash=o.steps->0->>'hash'))
    AND (a.state IS DISTINCT FROM 'confirmed' OR
        (a.closed_at>now()-interval '45 seconds' AND a.tx_hash=o.steps->0->>'hash'))
    AND o.created_at>now()-interval '2 hours'
    AND ($3::timestamptz IS NULL OR (o.created_at,o.id)<($3::timestamptz,$4::uuid))
    ORDER BY o.created_at DESC,o.id DESC LIMIT 128`;

function createFeed({pool,rpc,config}){
    const clients=new Map(), cache=new Map();
    let timer, heartbeat, running=false, connections=0;
    function subscribe(user,res,ttl=90000){
        const key=String(user);
        const listeners=clients.get(key)||new Set();
        if(listeners.size>=3||connections>=5000)return res.sendStatus(429);
        res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
        res.write(': open\n\n');
        const listener={res,last:null};
        listeners.add(listener);
        connections++;
        clients.set(key,listeners);
        // Periodic reconnect rechecks authentication and account restrictions.
        const expiry=setTimeout(()=>res.end(),ttl);
        res.once('close',()=>{
            clearTimeout(expiry);
            listeners.delete(listener);
            connections--;
            if(!listeners.size)clients.delete(key);
            if(!connections){clearTimeout(timer);clearInterval(heartbeat);cache.clear();}
        });
        if(connections===1){
            heartbeat=setInterval(()=>{
                for(const group of clients.values())for(const {res} of group){
                    if(res.destroyed||res.writableEnded)continue;
                    if(res.writableNeedDrain)res.end();
                    else res.write(': heartbeat\n\n');
                }
            },12000);
            if(!running)void tick();
        }
    }
    function publish(key,items,initial=false){
        const data=JSON.stringify(items.sort((a,b)=>a.id.localeCompare(b.id)));
        for(const listener of clients.get(key)||[]){
            const {res}=listener;
            if(res.destroyed||res.writableEnded||listener.last===data)continue;
            if(initial && listener.last && listener.last!=='[]')continue;
            if(res.writableNeedDrain){res.end();continue;}
            res.write('data: '+data+'\n\n');
            listener.last=data;
        }
    }
    async function tick(){
        running=true;
        const started=Date.now(), users=[...clients.keys()];
        const views=new Map(), active=new Set(), blocks=new Map();
        const scope={cache,blocks};
        let errors=0, cursor=null, pages=0;
        try{
            do{
                const {rows}=await pool.query(query,[config.fingerprint,users,cursor?.cursor_time||null,cursor?.id||null]);
                pages++;
                cursor=rows.length===128?rows.at(-1):null;
                const queue=rows.filter(row=>isHexString(row.hash,32));
                await Promise.all(Array.from({length:Math.min(10,queue.length)},async()=>{
                    while(queue.length&&connections){
                        const row=queue.shift(),key=String(row.recipient);
                        if(!clients.has(key))continue;
                        try{
                            scope.network ||= sharedRead(rpc,'chain',()=>rpc.getNetwork());
                            const verified=await preview(row,rpc,config,scope);
                            if(!verified)continue;
                            const {amount,receipt}=verified;
                            active.add(row.hash);
                            if(cache.size<5000)cache.set(row.hash,receipt);
                            if(!views.has(key))views.set(key,[]);
                            const items=views.get(key);
                            // Explicit allowlist for the authenticated recipient.
                            items.push({
                                id:row.id,
                                kind:row.kind||'marketplace',
                                publicationId:row.publication_id||null,
                                amount,
                                payer:row.payer_username||null,
                                concept:row.concept||null,
                                settled:row.settled===true
                            });
                            if(items.length===1)publish(key,items,true);
                        }catch{errors++;}
                    }
                }));
            }while(cursor&&connections);
        }catch{errors++;}
        finally{
            for(const hash of cache.keys())if(!active.has(hash))cache.delete(hash);
            for(const key of users)publish(key,views.get(key)||[]);
            const durationMs=Date.now()-started;
            if(errors||durationMs>3000)console.warn('[incoming-payments]',{errors,durationMs,connections,pages,active:active.size});
            running=false;
            // Keep polling cadence independent of ordinary RPC latency.
            if(connections)timer=setTimeout(tick,errors?2500:Math.max(250,1500-durationMs));
            else cache.clear();
        }
    }
    return {subscribe};
}
let feed;
function stream(req,res){
    if(!demo())return res.sendStatus(404);
    const service=require('./marketplacePayments').service();
    if(service.config.epoch!=='V6_DEMO'||service.config.chainId!=='11155420'||!service.config.fingerprint)return res.sendStatus(503);
    feed ||= createFeed({pool:service.pool,config:service.config,
        rpc:require('./marketplaceDeployment').provider({verificationOnly:true,receiptFeed:true})});
    const ttl=req.user.exp ? Math.min(90000,Number(req.user.exp)*1000-Date.now()) : 90000;
    if(!Number.isFinite(ttl)||ttl<=0)return res.sendStatus(401);
    feed.subscribe(req.user.userId,res,ttl);
}
module.exports={query,stream,createFeed,amountFor,includedAmount};
