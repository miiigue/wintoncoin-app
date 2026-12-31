'use strict';
const {formatUnits,parseUnits}=require('ethers');
const policy=require('./rapidDeliveryPolicy');
const {endpoints,ChainRpcProvider}=require('./chainRpcProvider');
const {assertDemoRpcEndpoints,assertDemoDatabase}=require('./demoEnvironmentGuard');
const CHAIN='11155420';
const isDemo=(env=process.env)=>env.IS_DEMO_ENV==='true'&&env.WINTON_ENVIRONMENT_ID==='demo';
function independentUrls(env=process.env){
    if(!isDemo(env))return [];
    const urls=endpoints(env,CHAIN);
    assertDemoRpcEndpoints(env,urls);
    // Two pinned transports: a fallback to the same node must never count as a second vote.
    const seen=new Set();
    return urls.filter(url=>{
        const u=new URL(url);
        const domain=u.hostname.toLowerCase().split('.').slice(-2).join('.');
        if(u.protocol!=='https:'||seen.has(domain))return false;
        seen.add(domain);
        return true;
    }).slice(0,2);
}
function dualAvailable(){
    try{return independentUrls().length===2;}catch{return false;}
}
let pinned;
function readers(){
    assertDemoDatabase();
    const urls=independentUrls();
    if(urls.length!==2)return [];
    if(!pinned||urls.some((url,i)=>url!==pinned.urls[i])){
        pinned={urls,nodes:urls.map(url=>new ChainRpcProvider([url],CHAIN,2500,true,true))};
    }
    return pinned.nodes;
}
function sameProof(a,b){
    return Boolean(a&&b&&a.amount===b.amount&&a.receipt.hash===b.receipt.hash&&
        a.receipt.blockNumber===b.receipt.blockNumber&&a.receipt.blockHash===b.receipt.blockHash);
}
function gross(row){
    return formatUnits(BigInt(row.kind==='sale'?row.quote.request.message.price:row.authorization.amount),6);
}
// The commercial gate never authorizes spending. Persist the decision before publishing it.
async function assess(pool,row,proof,second,settings){
    const {receipt,amount}=proof;
    const price=gross(row);
    if(!row.buyer_id||!row.recipient||second&&!sameProof(proof,second))return 'waiting';
    const fast=!row.settled&&policy.classify(settings,parseUnits(price,6),0n,true)==='rapid';
    if(fast&&settings.requireDualRpc&&!sameProof(proof,second))return 'waiting';
    const result=await policy.decide(pool,{
        operationId:row.id,buyerId:row.buyer_id,sellerId:row.recipient,gross:price,net:amount,
        txHash:receipt.hash,blockHash:receipt.blockHash,blockNumber:receipt.blockNumber,
        dualVerified:sameProof(proof,second),settled:row.settled===true,finalized:false
    });
    if(result.state==='claim')return 'review';
    if(result.state==='settled'&&row.settled)return 'confirmed';
    return result.state==='authorized'&&result.canDeliver?'authorized':'waiting';
}
// A completed commercial receipt (including email) must not precede the required
// confirmation level. Pin any previously admitted order to its original tier.
async function requiresFinalized(db,config,hash,price){
    if(!isDemo()||config.chainId!==CHAIN||config.epoch!=='V6_DEMO')return false;
    const {rows:[saved]}=await db.query('SELECT mode FROM rapid_deliveries WHERE tx_hash=$1',[hash.toLowerCase()]);
    if(saved)return saved.mode==='finalized';
    const settings=await policy.getPolicy(db);
    return parseUnits(price,6)>parseUnits(settings.safeLimit,6);
}
async function recordClaim(pool,id,reason){
    const db=await pool.connect();
    try{
        await db.query('BEGIN');
        const claim=await policy.openClaim(db,id,reason);
        if(claim)await require('./deliveryReviewNotices').enqueueReview(db,claim);
        await db.query('COMMIT');
    }catch(err){await db.query('ROLLBACK');throw err;}
    finally{db.release();}
}
async function observe(rpc,item,tag,snapshot){
    const [head,block,receipt]=await Promise.all([
        snapshot||verifiedHead(rpc,tag),rpc.getBlock(item.blockNumber),rpc.getTransactionReceipt(item.txHash)
    ]);
    if(!head||head.number<item.blockNumber||!block?.hash||block.number!==item.blockNumber)return null;
    if(receipt&&(receipt.hash!==item.txHash||![0,1].includes(receipt.status)))return null;
    if(receipt&&receipt.hash===item.txHash&&receipt.status===1){
        if(receipt.blockNumber>head.number)return null;
        const canonical=receipt.blockNumber===block.number?block:await rpc.getBlock(receipt.blockNumber);
        return canonical?.hash===receipt.blockHash?{valid:true,hash:receipt.blockHash}:null;
    }
    // Missing receipts alone, latency and RPC errors are NOT proof of a reversal.
    if(block.hash!==item.blockHash)return {valid:false,hash:block.hash};
    return null;
}
async function verifiedHead(rpc,tag){
    const [network,head]=await Promise.all([rpc.getNetwork(),rpc.getBlock(tag)]);
    return String(network.chainId)===CHAIN&&Number.isSafeInteger(head?.number)?head:null;
}
const recordedSettlement=`o.chain_id='11155420' AND o.state='confirmed'
    AND ((o.kind='marketplace' AND EXISTS(SELECT 1 FROM marketplace_payment_settlements s
        WHERE s.operation_id=o.id AND s.tx_hash=(o.steps->0->>'hash'))) OR
        (o.kind='sale' AND EXISTS(SELECT 1 FROM term_sale_acceptances a
            WHERE a.digest=o.payload->>'digest' AND a.state='confirmed' AND a.tx_hash=(o.steps->0->>'hash'))))`;
async function reconcile(pool,item,nodes,heads=new Map()){

    const tag=item.mode==='finalized'?'finalized':'safe';
    // Reuse only the head within a batch. A stale head can only defer a later receipt.
    if(!heads.has(tag))heads.set(tag,nodes.map(node=>verifiedHead(node,tag).catch(()=>null)));
    const observations=await Promise.all(nodes.map((node,i)=>observe(node,item,tag,heads.get(tag)[i]).catch(()=>null)));
    // La liquidación registrada sigue su propio umbral. Una incidencia exige dos pruebas.
    const first=observations.find(Boolean);
    if(!first||observations.some(o=>o&&(o.hash!==first.hash||o.valid!==first.valid)))return;
    if(!first.valid){
        if(nodes.length===2&&observations.every(Boolean)&&item.state==='authorized')
            await recordClaim(pool,item.operationId,'Dos consultas coinciden en un cambio del bloque original sin pago válido. Verificar antes de ajustar.');
        return;
    }
    const result=await pool.query(`SELECT 1 FROM chain_operations o
        WHERE o.id=$1 AND o.steps->0->>'hash'=$2 AND ${recordedSettlement}`,
        [item.operationId,item.txHash]);
    if(result.rowCount)await policy.markSettled(pool,item.operationId);
}
let fallback;
async function sweep(pool){
    if(!isDemo())return;
    assertDemoDatabase();
    const items=await policy.listOpen(pool,100);
    // A closed claim is not polled. Only revisit it on recorded settlement of
    // the original transaction, even when the seller is no longer online.
    const recovered=await pool.query(`WITH due AS (
        SELECT d.operation_id FROM rapid_deliveries d JOIN chain_operations o ON o.id=d.operation_id
        WHERE d.state='resolved' AND d.next_check_at<=now() AND o.steps->0->>'hash'=d.tx_hash
          AND ${recordedSettlement}
        ORDER BY d.next_check_at,d.operation_id LIMIT 10 FOR UPDATE OF d SKIP LOCKED
    ) UPDATE rapid_deliveries SET next_check_at=now()+interval '60 seconds'
      WHERE operation_id IN (SELECT operation_id FROM due)
      RETURNING operation_id AS "operationId",tx_hash AS "txHash",
        block_hash AS "blockHash",block_number::float8 AS "blockNumber",state,mode`);
    items.push(...recovered.rows);
    if(!items.length)return;
    const nodes=readers();
    const monitors=nodes.length?nodes:[fallback??=require('./marketplaceDeployment').provider({verificationOnly:true,receiptFeed:true})];
    const heads=new Map();
    let errors=0;
    await Promise.all(Array.from({length:Math.min(6,items.length)},async()=>{
        while(items.length){
            try{await reconcile(pool,items.shift(),monitors,heads);}catch{errors++;}
        }
    }));
    if(errors)console.warn('[delivery] Revisiones pendientes',errors);
}
async function probe(nodes){
    if(nodes.length!==2)return 'missing';
    try{
        const heights=await Promise.all(nodes.map(async rpc=>{
            if(String((await rpc.getNetwork()).chainId)!==CHAIN)throw Error('chain');
            return (await rpc.getBlock('safe'))?.number;
        }));
        if(!heights.every(n=>Number.isSafeInteger(n)&&n>0))return 'unavailable';
        const height=Math.min(...heights);
        const blocks=await Promise.all(nodes.map(rpc=>rpc.getBlock(height)));
        if(!blocks.every(b=>b?.number===height&&/^0x[a-f0-9]{64}$/i.test(b.hash)))return 'unavailable';
        return blocks[0].hash===blocks[1].hash?'match':'mismatch';
    }catch{return 'unavailable';}
}
let health;
function providerStatus(){
    if(!health||Date.now()-health.at>15000){
        // Readers are shared with the feed and sweep and must stay alive.
        const result=Promise.resolve().then(()=>probe(readers())).catch(()=>'unavailable');
        health={at:Date.now(),result};
    }
    return health.result;
}
module.exports={probe,providerStatus,dualAvailable,independentUrls,readers,sameProof,gross,assess,requiresFinalized,observe,reconcile,sweep,isDemo};
