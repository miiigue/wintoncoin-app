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
    if(key!=='chain'&&pending.size-(pending.has('chain')?1:0)>=24)throw Error('Lecturas ocupadas');
    const result=Promise.resolve().then(read).finally(()=>pending.delete(key));
    pending.set(key,result);
    return result;
}

// Only the chain identity of a pinned reader survives a tick. Never cache a
// failed check, a receipt vote, or a canonical block across dual reads.
function networkFor(rpc,identity){
    const now=Date.now();
    if(identity?.until>now)return identity.network;
    return sharedRead(rpc,'chain',async()=>{
        const network=await rpc.getNetwork();
        if(identity&&String(network.chainId)==='11155420'){
            identity.network=network;
            identity.until=now+30000;
        }
        return network;
    });
}
async function preview(row,rpc,config,{cache,blocks,identity}={}){
    if(config.epoch!=='V6_DEMO'||config.chainId!=='11155420'||!config.fingerprint||
       !isHexString(row.hash,32))return null;
    let timer;
    // Limit user-visible latency without opening a second request while the
    // underlying provider is still retrying. A timeout never means a failure.
    const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Lectura pendiente')),1200);
    });
    try{
        const [network,receipt]=await Promise.race([Promise.all([
            networkFor(rpc,identity),
            cache?.get(row.hash)||sharedRead(rpc,row.hash,()=>rpc.getTransactionReceipt(row.hash))
        ]),deadline]);
        if(String(network.chainId)!==config.chainId)return null;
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
        const scope={cache,blocks};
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
                            let verified,second;
                            if(dual){
                                const pair=await Promise.all(deliveryNodes.map((node,i)=>
                                    preview(row,node,config,votes[i]).catch(()=>null)));
                                // A third sequential read cannot create an independent vote.
                                verified=pair[0]||pair[1];
                                second=pair[0]?pair[1]:null;
                            }else{
                                verified=await preview(row,rpc,config,scope);
                            }
                            if(!verified)continue;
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
