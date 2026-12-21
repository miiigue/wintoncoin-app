'use strict';
const {JsonRpcProvider,FetchRequest,makeError}=require('ethers');
const RETRY_CODES=new Set(['TIMEOUT','NETWORK_ERROR','SERVER_ERROR','ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH']);
function endpoints(env,chainId){
 let extra;
 try{extra=env.WINTON_FALLBACK_RPC_URLS===undefined
  ?(String(chainId)==='11155420'?['https://optimism-sepolia-rpc.publicnode.com']:[])
  :JSON.parse(env.WINTON_FALLBACK_RPC_URLS);}catch{throw new Error('WINTON_FALLBACK_RPC_URLS debe ser una lista JSON.');}
 if(!Array.isArray(extra)||extra.length>3)throw new Error('Lista de conexiones blockchain inválida.');
 const primary=env.OPTIMISM_RPC_URL||(['31337','1337'].includes(String(chainId))?'http://127.0.0.1:8545':null);
 const urls=[...new Set([primary,...extra].filter(Boolean))];
 if(!urls.length||urls.some(u=>typeof u!=='string'||!/^https?:\/\//.test(u)))throw new Error('Conexión blockchain no configurada.');
 return urls;
}
// Only transports signed bytes. Never signs, changes nonce, or creates a new payment.
class ChainRpcProvider extends JsonRpcProvider{
 constructor(urls,chainId,timeout=5000,verificationOnly=false,receiptFeed=false){
  const batch=verificationOnly && String(chainId)==='11155420';
  super(urls[0],Number(chainId),{batchMaxCount:batch?10:1,batchStallTime:5,cacheTimeout:-1});
  this.verificationOnly=batch;
  this.receiptFeed=batch && receiptFeed===true;
  this.urls=urls;this.expectedChain=BigInt(chainId);this.requestTimeout=timeout;
  this.preferred=0;this.checked=new Map();this.retryPrimaryAt=0;
 }
 async transport(url,payload){
  const request=new FetchRequest(url);request.timeout=this.requestTimeout;
  request.setHeader('Content-Type','application/json');request.body=JSON.stringify(payload);
  const response=await request.send();response.assertOk();
  return response.bodyJson;
 }
 async _send(payload){
  // Restrict automatic failover to reads and identical raw signed transactions.
  const entries=Array.isArray(payload)?payload:[payload];
  if(this.receiptFeed && entries.some(p=>!['eth_chainId','eth_getBlockByNumber','eth_getTransactionReceipt'].includes(p.method)))
    throw Error('El canal de avisos solo admite recibos y bloques.');
  if(this.verificationOnly && !this.receiptFeed && entries.some(p=>!['eth_chainId','eth_blockNumber','eth_getBlockByNumber','eth_getCode','eth_getStorageAt','eth_call'].includes(p.method)))
    throw new Error('El verificador V6 solo admite lecturas.');
  const permitted=entries.every(p=>/^(eth_(chainId|blockNumber|getBalance|getCode|getStorageAt|getTransactionCount|getBlockByNumber|getBlockByHash|getTransactionByHash|getTransactionReceipt|getLogs|call|estimateGas|gasPrice|maxPriorityFeePerGas|feeHistory|sendRawTransaction)|net_version)$/.test(p.method));
  let last;
  const demoRead=this.expectedChain===11155420n && entries.every(p=>['eth_call','eth_getCode','eth_getStorageAt','eth_blockNumber','eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber'].includes(p.method));
  const throttled=e=>e?.code===-32016 && !e.data && /exceeded its requests per second capacity/i.test(String(e.message));
  const first=Date.now()>=this.retryPrimaryAt?0:this.preferred;
  let attempts=permitted?this.urls.length:1;
  for(let offset=0;offset<attempts;offset++){
   const index=(first+offset)%this.urls.length,url=this.urls[index];
   try{
    let limitedCheck;
    if(!this.checked.has(index)||Date.now()-this.checked.get(index)>30000){
     const check=await this.transport(url,{jsonrpc:'2.0',id:999999,method:'eth_chainId',params:[]});
     if(demoRead && throttled(check.error))limitedCheck=check;
     else {
       if(check.error)throw makeError('No se pudo verificar la red.','SERVER_ERROR',{});
       if(BigInt(check.result)!==this.expectedChain)throw makeError('La conexión apunta a otra red blockchain.','NETWORK_MISMATCH',{});
       this.checked.set(index,Date.now());
     }
    }
    const data=limitedCheck||await this.transport(url,payload);
    const results=Array.isArray(data)?data:[data];
    // The Demo RPC also reports rate limits as -32016, a code some nodes use
    // for execution errors. Never retry reverts, mixed errors or signed writes here.
    const errors=results.filter(r=>r?.error).map(r=>r.error);
    if(demoRead && errors.length && errors.every(throttled)){
      if(offset+1<this.urls.length)throw makeError('Proveedor de lectura saturado.','SERVER_ERROR',{});
      const backoff=offset+1-this.urls.length;
      if(backoff<3){
        await new Promise(resolve=>setTimeout(resolve,1100*(2**backoff)+Math.floor(Math.random()*250)));
        attempts++;
        continue;
      }
      throw makeError('Límite temporal de lecturas en la red de prueba.','RPC_RATE_LIMIT',{});
    }
    if(this.verificationOnly && entries.length>1 &&
       (results.length!==entries.length || entries.some(p=>!results.some(r=>r?.id===p.id))))
      throw makeError('Respuesta RPC incompleta.','SERVER_ERROR',{});
    // A single historical receipt may be absent from an otherwise healthy RPC.
    // Consult the remaining verified endpoints before accepting absence. This
    // branch never retries mutations, contract errors or non-null receipts.
    const missingReceipt=entries.length===1&&entries[0].method==='eth_getTransactionReceipt'&&
      results.length===1&&!results[0].error&&results[0].result===null;
    if(missingReceipt&&offset+1<this.urls.length)continue;
    const rangeLimited = entries.every(entry=>entry.method==='eth_getLogs') &&
      results.some(result=>result.error && /block range|range.{0,30}(limit|wide)|limit.{0,35}blocks/i.test(String(result.error.message)));
    const historyUnavailable = entries.every(entry=>['eth_getCode','eth_getStorageAt','eth_call','eth_getBlockByNumber','eth_getLogs'].includes(entry.method)) &&
      results.some(result=>result.error && (result.error.code===4444 || /insufficient changesets|missing trie node|historical state|pruned.*history|state.*pruned/i.test(String(result.error.message))));
    if((rangeLimited || historyUnavailable) && offset+1<this.urls.length)
      throw makeError('El RPC limita el rango de bloques.','SERVER_ERROR',{});
    // Preserve contract reverts and business errors; they are not transport failures.
    if(results.some(r=>r.error&&r.error.code===-32005))throw makeError('Acceso blockchain saturado.','SERVER_ERROR',{});
    this.preferred=index;this.retryPrimaryAt=index===0?0:Date.now()+30000;
    return results;
   }catch(e){
    last=e;this.checked.delete(index);
    if(!RETRY_CODES.has(e.code))throw e;
    // Retry one timed-out Demo contract read after exhausting verified endpoints.
    if(e.code==='TIMEOUT' && this.expectedChain===11155420n && offset+1===this.urls.length &&
       entries.length===1 && ['eth_getCode','eth_call'].includes(entries[0].method)) attempts++;
   }
  }
  if(this.verificationOnly && entries.length>1 && last?.code==='SERVER_ERROR'){
    // Some nodes reject JSON-RPC batches. Retry only these verified read methods.
    const singles=await this._send(entries[0]);
    for(let i=1;i<entries.length;i+=3){
      const group=await Promise.allSettled(entries.slice(i,i+3).map(entry=>this._send(entry)));
      for(const item of group){
        if(item.status==='rejected')throw item.reason;
        singles.push(...item.value);
      }
    }
    return singles;
  }
  throw makeError('No se pudo conectar con la blockchain. Intenta consultar el estado nuevamente.','SERVER_ERROR',{info:{causeCode:last?.code||'UNAVAILABLE'}});
 }
}
module.exports={ChainRpcProvider,endpoints};
