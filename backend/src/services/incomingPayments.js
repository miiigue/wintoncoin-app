'use strict';
// Demo only. One shared read loop per process. No signer, balance or inventory changes.
const {formatUnits,getAddress,isHexString}=require('ethers');
const payments=require('./marketplacePaymentV6');
const {abi}=require('./termSaleV61');
const demo=()=>process.env.IS_DEMO_ENV==='true' && process.env.WINTON_ENVIRONMENT_ID==='demo';

function settledFallbackAmount(row,config){
    if(row?.settled!==true)return null;
    if(!config||config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||!config.fingerprint||
        !isHexString(row.hash,32))return null;
    if(row.chain_id!==undefined&&row.chain_id!==null&&String(row.chain_id)!==config.chainId)return null;
    if(row.fingerprint!==undefined&&row.fingerprint!==null&&row.fingerprint!==config.fingerprint)return null;
    try{
        const recipientWallet=getAddress(row.wallet);
        if(row.kind==='marketplace'){
            const payment=row.authorization;
            if(!payment||typeof payment!=='object')return null;
            if(payment.chainId!==undefined&&payment.chainId!==null&&String(payment.chainId)!==config.chainId)return null;
            const payerAddr=getAddress(payment.payer);
            const payeeAddr=getAddress(payment.payee);
            if(payeeAddr!==recipientWallet||payerAddr===payeeAddr)return null;
            const rawAmount=payment.amount,rawFeeBps=payment.feeBps,rawBlue=payment.blueAmount,rawRed=payment.redAmount;
            if([rawAmount,rawFeeBps,rawBlue,rawRed].some(v=>v===undefined||v===null||!/^\d+$/.test(String(v))))return null;
            const units=BigInt(String(rawAmount));
            const feeBps=BigInt(String(rawFeeBps));
            const blueUsed=BigInt(String(rawBlue));
            const redCreated=BigInt(String(rawRed));
            if(units<=0n||feeBps>10000n)return null;
            const fee=units*feeBps/10000n;
            if(blueUsed+redCreated!==units+fee)return null;
            return formatUnits(units,6);
        }
        if(row.kind==='sale'){
            if(!isHexString(row.digest,32)||!row.quote||typeof row.quote!=='object')return null;
            const {request,amounts}=row.quote;
            if(!request?.message||!amounts)return null;
            if(request.domain?.chainId!==undefined&&request.domain?.chainId!==null&&
                String(request.domain.chainId)!==config.chainId)return null;
            const m=request.message;
            const buyerAddr=getAddress(m.buyer);
            const sellerAddr=getAddress(m.seller);
            if(sellerAddr!==recipientWallet||buyerAddr===sellerAddr||!isHexString(m.saleId,32))return null;
            if(m.extraDays!==undefined&&(!Number.isInteger(Number(m.extraDays))||Number(m.extraDays)<0))return null;
            const rawPrice=m.price,rawNet=amounts.net,rawTotal=amounts.total;
            if([rawPrice,rawNet,rawTotal].some(v=>v===undefined||v===null||!/^\d+$/.test(String(v))))return null;
            const price=BigInt(String(rawPrice));
            const net=BigInt(String(rawNet));
            const total=BigInt(String(rawTotal));
            if(price<=0n||net<=0n||net>price||total<price)return null;
            return formatUnits(net,6);
        }
    }catch{return null;}
    return null;
}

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
    if(key!=='chain'&&pending.size-(pending.has('chain')?1:0)>=24)throw Object.assign(Error('Lecturas ocupadas'),{code:'RPC_BUSY'});
    const result=Promise.resolve().then(read).finally(()=>pending.delete(key));
    pending.set(key,result);
    return result;
}

const TRANSPORT_UNAVAILABLE_CODES=new Set([
    'TIMEOUT','SERVER_ERROR','RPC_RATE_LIMIT','RPC_BUSY',
    'ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH'
]);
function isNetworkMismatchError(err){
    if(!err||typeof err!=='object')return false;
    if(err.code==='NETWORK_MISMATCH')return true;
    if(err.event==='changed')return true;
    if(err.detectedNetwork&&err.detectedNetwork.chainId!==undefined&&String(err.detectedNetwork.chainId)!=='11155420')return true;
    return false;
}
function markIdentityMismatch(identity){
    if(!identity)return;
    identity.network=null;
    identity.until=0;
    identity.mismatch=true;
}
function isTransportUnavailableError(err){
    if(!err||typeof err!=='object')return false;
    if(isNetworkMismatchError(err))return false;
    if(err.rpcDeadline===true)return true;
    const code=typeof err.code==='string'?err.code:'';
    if(code==='NETWORK_ERROR')return err.event==='noNetwork';
    return Boolean(code)&&TRANSPORT_UNAVAILABLE_CODES.has(code);
}
function markTransportUnavailable(err){
    const e=err instanceof Error ? err : new Error(String(err||'Lectura pendiente'));
    e.rpcUnavailable=true;
    return e;
}

// Only the chain identity of a pinned reader survives a tick. Never cache a
// failed check, a receipt vote, or a canonical block across dual reads.
function networkFor(rpc,identity){
    const now=Date.now();
    if(identity?.until>now)return identity.network;
    return sharedRead(rpc,'chain',async()=>{
        try{
            const network=await rpc.getNetwork();
            if(identity){
                if(network&&String(network.chainId)==='11155420'){
                    identity.network=network;
                    identity.until=now+30000;
                    identity.mismatch=false;
                }else{
                    markIdentityMismatch(identity);
                }
            }
            return network;
        }catch(err){
            if(isNetworkMismatchError(err))markIdentityMismatch(identity);
            throw err;
        }
    });
}

async function preview(row,rpc,config,{cache,blocks,identity}={}){
    if(config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||!config.fingerprint||
       !isHexString(row.hash,32))return null;
    let timer;
    // Limit user-visible latency without opening a second request while the
    // underlying provider is still retrying. A timeout never means a failure.
    const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Object.assign(Error('Lectura pendiente'),{rpcDeadline:true,rpcUnavailable:true})),2000);
    });
    try{
        const netRead=Promise.resolve().then(()=>networkFor(rpc,identity));
        const recRead=Promise.resolve().then(()=>
            cache?.get(row.hash)||sharedRead(rpc,row.hash,()=>rpc.getTransactionReceipt(row.hash))
        );
        netRead.catch(()=>{});
        recRead.catch(()=>{});

        // Preservar contradicciones y excepciones no transitorias (ej. BAD_DATA, cambio de red ethers)
        // en ambos órdenes, sin que Promise.all salte la validación cuando otra lectura falla.
        const earlyAbort=new Promise(resolve=>{
            netRead.then(
                net=>{if(!net||String(net.chainId)!==config.chainId){markIdentityMismatch(identity);resolve({type:'contradiction'});}},
                err=>{
                    if(isNetworkMismatchError(err)){markIdentityMismatch(identity);resolve({type:'contradiction'});}
                    else if(!isTransportUnavailableError(err))resolve({type:'error',err});
                }
            );
            recRead.then(
                rec=>{
                    let amt=null;
                    try{amt=amountFor(row,rec,config.contracts);}catch{amt=null;}
                    if(!amt)resolve({type:'contradiction',clearCache:true});
                },
                err=>{
                    if(isNetworkMismatchError(err)){markIdentityMismatch(identity);resolve({type:'contradiction'});}
                    else if(!isTransportUnavailableError(err))resolve({type:'error',err});
                }
            );
        });

        const outcome=await Promise.race([
            earlyAbort,
            Promise.allSettled([
                Promise.race([netRead,deadline]),
                Promise.race([recRead,deadline])
            ]).then(([netRes,recRes])=>({type:'settled',netRes,recRes}))
        ]);

        if(outcome.type==='contradiction'){
            cache?.delete(row.hash);
            return null;
        }
        if(outcome.type==='error')throw outcome.err;

        const {netRes,recRes}=outcome;
        if(netRes.status==='fulfilled'){
            if(!netRes.value||String(netRes.value.chainId)!==config.chainId){
                markIdentityMismatch(identity);
                cache?.delete(row.hash);
                return null;
            }
        }else if(isNetworkMismatchError(netRes.reason)){
            markIdentityMismatch(identity);
            cache?.delete(row.hash);
            return null;
        }else if(!isTransportUnavailableError(netRes.reason)){
            throw netRes.reason;
        }

        if(recRes.status==='rejected'){
            if(isNetworkMismatchError(recRes.reason)){
                markIdentityMismatch(identity);
                cache?.delete(row.hash);
                return null;
            }
            if(!isTransportUnavailableError(recRes.reason))throw recRes.reason;
            throw markTransportUnavailable(recRes.reason);
        }

        const receipt=recRes.value;
        // Cualquier excepción en amountFor/confirmedPayment (logs vacíos, duplicados, importe distinto)
        // es una contradicción de validación, nunca indisponibilidad de transporte RPC.
        let amount;
        try{
            amount=amountFor(row,receipt,config.contracts);
        }catch{
            cache?.delete(row.hash);
            return null;
        }
        if(!amount){
            cache?.delete(row.hash);
            return null;
        }

        const n=receipt.blockNumber;
        let check=blocks?.get(n);
        if(!check||Date.now()-check.at>2000){
            const blockRead=sharedRead(rpc,n,()=>rpc.getBlock(n));
            blockRead.catch(()=>{});
            check={at:Date.now(),result:blockRead};
            blocks?.set(n,check);
        }
        let block;
        try{
            block=await Promise.race([check.result,deadline]);
        }catch(err){
            blocks?.delete(n);
            if(isNetworkMismatchError(err)){
                markIdentityMismatch(identity);
                cache?.delete(row.hash);
                return null;
            }
            if(isTransportUnavailableError(err))throw markTransportUnavailable(err);
            throw err;
        }
        if(block?.hash!==receipt.blockHash||(block.number!=null&&block.number!==n)){
            cache?.delete(row.hash);
            return null;
        }
        if(netRes.status!=='fulfilled'){
            throw markTransportUnavailable(netRes.reason);
        }
        return {amount,receipt};
    }finally{clearTimeout(timer);}
}

async function includedAmount(row,rpc,config){
    try{return (await preview(row,rpc,config))?.amount??null;}
    catch{return null;}
}

function incomingQuery(withDelivery){
    return `SELECT ${withDelivery?'payer.id AS buyer_id,d.state AS delivery_state,d.tx_hash AS delivery_hash,d.block_hash AS delivery_block,':''}o.created_at::text AS cursor_time,o.id,o.kind,o.steps->0->>'hash' AS hash,o.payload->'authorization' AS authorization,
    CASE WHEN o.kind='sale' THEN a.publication_id::text ELSE o.payload->>'publicationId' END AS publication_id,
    (s.operation_id IS NOT NULL OR a.state IS NOT DISTINCT FROM 'confirmed') AS settled,
    u.id AS recipient,u.web3_wallet_address AS wallet,a.agreement->'quote' AS quote,a.digest,
    payer.username AS payer_username,
    pub.title AS concept
    FROM chain_operations o
    ${withDelivery?'LEFT JOIN rapid_deliveries d ON d.operation_id=o.id':''}
    LEFT JOIN term_sale_acceptances a ON o.kind='sale' AND a.acceptance_id=CASE WHEN (o.payload->>'acceptanceId') ~ '^[1-9][0-9]{0,17}$' THEN (o.payload->>'acceptanceId')::bigint END
        AND a.digest=o.payload->>'digest' AND a.state IN ('prepared','submitted','confirmed')
    LEFT JOIN marketplace_payment_settlements s ON o.kind='marketplace' AND s.operation_id=o.id
    JOIN users u ON u.id=CASE WHEN o.kind='sale' THEN a.seller_id ELSE CASE WHEN (o.payload->>'payeeId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payeeId')::integer END END
    LEFT JOIN users payer ON payer.id=CASE WHEN o.kind='sale' THEN a.buyer_id ELSE CASE WHEN (o.payload->>'payerId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'payerId')::integer END END
    LEFT JOIN publications pub ON pub.id=CASE WHEN o.kind='sale' THEN a.publication_id ELSE CASE WHEN (o.payload->>'publicationId') ~ '^[1-9][0-9]{0,8}$' THEN (o.payload->>'publicationId')::integer END END
    WHERE o.chain_id='11155420' AND o.kind IN ('marketplace','sale') AND o.state IN ('pending','confirmed')
    AND o.payload->>'fingerprint'=$1 AND u.id=ANY($2::int[]) AND u.account_status='active'
    AND CASE WHEN jsonb_typeof(o.steps)='array' THEN jsonb_array_length(o.steps)=1 ELSE false END AND (s.operation_id IS NULL OR
        (${withDelivery?'COALESCE(d.settled_at,s.applied_at)':'s.applied_at'}>now()-interval '45 seconds' AND s.tx_hash=o.steps->0->>'hash'))
    AND (a.state IS DISTINCT FROM 'confirmed' OR
        (${withDelivery?'COALESCE(d.settled_at,a.closed_at)':'a.closed_at'}>now()-interval '45 seconds' AND a.tx_hash=o.steps->0->>'hash'))
    AND o.created_at>now()-interval '2 hours'
    AND ($3::timestamptz IS NULL OR (o.created_at,o.id)<($3::timestamptz,$4::uuid))
    ORDER BY o.created_at DESC,o.id DESC LIMIT 128`;

}
const delivery=require('./deliveryVerification');
const query=incomingQuery(false);
const deliveryQuery=incomingQuery(true);
function createFeed({pool,rpc,config,deliveryNodes=null}){
    const clients=new Map(), cache=new Map();
    const identities=new WeakMap();
    function nodeScope(node){
        if(!identities.has(node))identities.set(node,{});
        return {blocks:new Map(),identity:identities.get(node)};
    }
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
        if(!identities.has(rpc))identities.set(rpc,{});
        const scope={cache,blocks,identity:identities.get(rpc)};
        const votes=deliveryNodes?.map(nodeScope);
        let errors=0, cursor=null, pages=0;
        try{
            const settings=deliveryNodes?await require('./rapidDeliveryPolicy').getPolicy(pool):null;
            if(settings){
                const reviews=await pool.query(`SELECT d.operation_id AS id,d.seller_id,d.net::text AS amount
                    FROM rapid_deliveries d JOIN users u ON u.id=d.seller_id AND u.account_status='active'
                    WHERE d.seller_id=ANY($1::int[]) AND d.state='claim'`,[users]);
                for(const row of reviews.rows){
                    const key=String(row.seller_id);
                    if(!views.has(key))views.set(key,[]);
                    views.get(key).push({id:row.id,amount:row.amount,settled:false,deliveryState:'review'});
                }
            }
            do{
                const {rows}=await pool.query(settings?deliveryQuery:query,[config.fingerprint,users,cursor?.cursor_time||null,cursor?.id||null]);
                pages++;
                cursor=rows.length===128?rows.at(-1):null;
                const queue=rows.filter(row=>isHexString(row.hash,32));
                await Promise.all(Array.from({length:Math.min(10,queue.length)},async()=>{
                    while(queue.length&&connections){
                        const row=queue.shift(),key=String(row.recipient);
                        if(!clients.has(key))continue;
                        try{
                            if(row.delivery_state==='claim'||row.delivery_state==='resolved')continue;
                            const dual=settings?.requireDualRpc && !row.settled && !row.delivery_state && deliveryNodes.length===2;
                            let verified=null,second=null,rpcUnavailable=false,contradicted=false;
                            if(dual){
                                const pair=await Promise.all(deliveryNodes.map((node,i)=>
                                    preview(row,node,config,votes[i]).then(
                                        val=>{if(!val)contradicted=true;return val;},
                                        err=>{
                                            if(err?.rpcUnavailable===true)rpcUnavailable=true;
                                            else{contradicted=true;errors++;}
                                            return null;
                                        }
                                    )));
                                if(contradicted)rpcUnavailable=false;
                                // A third sequential read cannot create an independent vote.
                                verified=pair[0]||pair[1];
                                second=pair[0]?pair[1]:null;
                            }else{
                                try{
                                    verified=await preview(row,rpc,config,scope);
                                    if(!verified)contradicted=true;
                                }catch(err){
                                    if(err?.rpcUnavailable===true)rpcUnavailable=true;
                                    else{contradicted=true;errors++;}
                                }
                            }
                            if(!verified){
                                // Distinguir indisponibilidad RPC comprobada de contradicción o error desconocido:
                                // verificar red y evidencia persistida antes de emitir cualquier respaldo.
                                const networkMismatch=scope.identity?.mismatch===true ||
                                    Boolean(votes?.some(v=>v.identity?.mismatch===true));
                                if(rpcUnavailable && !contradicted && !networkMismatch && row.settled===true){
                                    const fallbackAmt=settledFallbackAmount(row,config);
                                    if(fallbackAmt){
                                        let fallbackDelivery;
                                        let deliveryCoherent=true;
                                        if(settings){
                                            const hashMatches=!row.delivery_hash || row.delivery_hash===row.hash;
                                            const blockValid=!row.delivery_block || isHexString(row.delivery_block,32);
                                            if(!hashMatches || !blockValid){
                                                deliveryCoherent=false;
                                            }else if(row.delivery_state==='settled'){
                                                if(row.delivery_hash===row.hash)fallbackDelivery='confirmed';
                                                else deliveryCoherent=false;
                                            }else if(row.delivery_state==='authorized'){
                                                if(row.delivery_hash===row.hash)fallbackDelivery='authorized';
                                                else deliveryCoherent=false;
                                            }else if(row.delivery_state==='waiting'||row.delivery_state===null||row.delivery_state===undefined){
                                                // Nunca elevar 'waiting' o ausente a 'confirmed' sin prueba RPC.
                                                fallbackDelivery='waiting';
                                            }else{
                                                deliveryCoherent=false;
                                            }
                                        }
                                        if(deliveryCoherent){
                                            if(!views.has(key))views.set(key,[]);
                                            const items=views.get(key);
                                            items.push({
                                                id:row.id,
                                                kind:row.kind||'marketplace',
                                                publicationId:row.publication_id||null,
                                                amount:fallbackAmt,
                                                payer:row.payer_username||null,
                                                concept:row.concept||null,
                                                ...(fallbackDelivery?{deliveryState:fallbackDelivery}:{}),
                                                settled:true
                                            });
                                            if(items.length===1)publish(key,items,true);
                                            continue;
                                        }
                                    }
                                }
                                if(rpcUnavailable || row.settled===true)errors++;
                                continue;
                            }
                            const {amount,receipt}=verified;
                            active.add(row.hash);
                            if(cache.size<5000)cache.set(row.hash,receipt);
                            if(!views.has(key))views.set(key,[]);
                            const items=views.get(key);
                            let deliveryState;
                            if(settings){
                                deliveryState='waiting';
                                if(!row.delivery_state){
                                    deliveryState=await delivery.assess(pool,row,verified,second,settings);
                                }else if(row.delivery_hash===row.hash&&row.delivery_block===receipt.blockHash){
                                    if(row.delivery_state==='authorized')deliveryState='authorized';
                                    if(row.delivery_state==='settled'&&row.settled)deliveryState='confirmed';
                                }else if(row.delivery_state==='settled'&&row.settled){
                                    // The worker independently confirmed re-inclusion of this same transaction.
                                    if(row.delivery_hash===row.hash)deliveryState='confirmed';
                                }
                            }
                            // Explicit allowlist for the authenticated recipient.
                            items.push({
                                id:row.id,
                                kind:row.kind||'marketplace',
                                publicationId:row.publication_id||null,
                                amount,
                                payer:row.payer_username||null,
                                concept:row.concept||null,
                                ...(deliveryState?{deliveryState}:{}),settled:row.settled===true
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
    feed ||= createFeed({pool:service.pool,config:service.config,deliveryNodes:delivery.readers(),
        rpc:require('./marketplaceDeployment').provider({verificationOnly:true,receiptFeed:true})});
    const ttl=req.user.exp ? Math.min(90000,Number(req.user.exp)*1000-Date.now()) : 90000;
    if(!Number.isFinite(ttl)||ttl<=0)return res.sendStatus(401);
    feed.subscribe(req.user.userId,res,ttl);
}
module.exports={deliveryQuery,query,stream,createFeed,amountFor,includedAmount};
