'use strict';
const {Transaction,isHexString,ZeroAddress}=require('ethers');
const {confirmedReceipt}=require('./chainConfirmation');

const isPayment=row=>row.kind==='marketplace'||row.kind==='sale';
const isDemo=(row,env)=>isPayment(row)&&row.chain_id==='11155420'&&
    env.IS_DEMO_ENV==='true'&&env.WINTON_ENVIRONMENT_ID==='demo'&&row.payload?.epoch==='V6_DEMO';

function paymentKeys(row) {
    const p=row.payload;
    if(!p||!p.fingerprint)return null;
    const ids=[p.payerId,p.payeeId,p.publicationId].map(String);
    const wallets=[p.payerWallet,p.payeeWallet].map(x=>String(x).toLowerCase());
    if(!ids.every(x=>/^[1-9]\d*$/.test(x))||ids[0]===ids[1]||
        !wallets.every(x=>isHexString(x,20)&&x!==ZeroAddress)||wallets[0]===wallets[1]||
        row.resource_key!=='payment:'+wallets[0])return null;
    return ['user:'+ids[0],'user:'+ids[1],'wallet:'+wallets[0],'wallet:'+wallets[1],
        'publication:'+ids[2]].map(x=>'payment:'+row.chain_id+':'+x).sort();
}

// Claim under the existing session-level signer lock. Lock every participant
// in both roles, even when different relayers concurrently serve the buyers.
function lockKeys(row,env) {
    if(!isDemo(row,env))return [];
    return paymentKeys(row);
}

const hashOK=x=>isHexString(x,32);
const heightOK=x=>Number.isSafeInteger(x)&&x>=0;
async function canonical(provider,anchor) {
    if(!anchor||!heightOK(anchor.blockNumber)||!hashOK(anchor.blockHash))return false;
    const block=await provider.getBlock(anchor.blockNumber);
    return block?.number===anchor.blockNumber&&block.hash===anchor.blockHash;
}

// The last signed step carries an anchor to the entire preceding prefix.
// Rechecking that anchor prevents trusting a re-included tail after a reorg.
// No local confirmation, projection or spendable credit is created here.
async function predecessor(provider,row,keys,rows) {
    const pending=[];
    for(const other of rows){
        if(other.resource_key===row.resource_key||!isPayment(other))return false;
        const previous=paymentKeys(other);
        if(!previous||previous.some(key=>keys.includes(key)))return false;
        if(other.sender!==row.sender)continue;
        const step=other.steps?.[0];
        if(other.state!=='pending'||other.payload.epoch!==row.payload.epoch||
            other.payload.fingerprint!==row.payload.fingerprint||
            other.steps?.length!==1||!step||!heightOK(step.nonce)||!hashOK(step.hash))return false;
        pending.push(step);
    }
    if(!pending.length)return null;
    pending.sort((a,b)=>a.nonce-b.nonce);
    for(let i=1;i<pending.length;i++){
        const prior=pending[i-1],current=pending[i];
        if(current.nonce!==prior.nonce+1||current.includedAfter?.hash!==prior.hash)return false;
    }
    const tail=pending.at(-1);
    const tx=Transaction.from(tail.raw);
    if(tx.hash!==tail.hash||tx.from?.toLowerCase()!==row.sender||tx.nonce!==tail.nonce||
        String(tx.chainId)!==row.chain_id)return false;
    const receipt=await confirmedReceipt(provider,tail.hash,{finality:null,confirmations:1});
    if(!receipt||receipt.hash!==tail.hash||receipt.status!==1||!heightOK(receipt.blockNumber)||
        !hashOK(receipt.blockHash)||receipt.from?.toLowerCase()!==row.sender)return false;
    if(tail.includedAfter&&(tail.includedAfter.blockNumber>=receipt.blockNumber||
        !await canonical(provider,tail.includedAfter)))return false;
    const nonce=await provider.getTransactionCount(row.sender,'latest');
    if(nonce!==tx.nonce+1)return false;
    return {hash:tail.hash,nonce:tail.nonce,blockHash:receipt.blockHash,blockNumber:receipt.blockNumber};
}
// Retry only admission, never the build callback, a signature or a broadcast.
// No database connection is held while waiting for the previous sender.
async function authorizePayment(store,id,build){
    let entered=false;
    const once=(...args)=>{
        entered=true;
        return build(...args);
    };
    const started=Date.now();
    for(let attempt=0;;attempt++){
        try{return await store.authorize(id,null,once);}
        catch(err){
            if(entered||store.env?.IS_DEMO_ENV!=='true'||store.env.WINTON_ENVIRONMENT_ID!=='demo'||
               !['SIGNER_LOCK_BUSY','SIGNER_QUEUE_BLOCKED'].includes(err.code)||
               attempt>=3||Date.now()-started>=3000)throw err;
            await new Promise(resolve=>setTimeout(resolve,(350+Math.random()*100)*2**attempt));
        }
    }
}
module.exports={lockKeys,predecessor,canonical,authorizePayment};
