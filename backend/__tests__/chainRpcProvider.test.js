const {ChainRpcProvider,endpoints}=require('../src/services/chainRpcProvider');
const {makeError}=require('ethers');
const providers=[];
function fixture(){const p=new ChainRpcProvider(['http://primary','http://backup'],11155420);providers.push(p);return p;}
afterEach(()=>{for(const p of providers.splice(0))p.destroy();});
const chain={jsonrpc:'2.0',id:999999,result:'0xaa37dc'};
const query={jsonrpc:'2.0',id:1,method:'eth_blockNumber',params:[]};
test('throttled initial chain check cannot send the batch before chain identity is verified',async()=>{
 const p=new ChainRpcProvider(['http://primary'],11155420,5000,true);providers.push(p);
 p.transport=jest.fn().mockResolvedValueOnce({error:{code:-32016,message:'Your IP has exceeded its requests per second capacity.'}})
   .mockResolvedValueOnce({...chain,result:'0x1'});
 jest.useFakeTimers();
 try{
  const assertion=expect(p._send([query,{...query,id:2}])).rejects.toMatchObject({code:'NETWORK_MISMATCH'});
  await jest.advanceTimersByTimeAsync(2000);await assertion;
  expect(p.transport.mock.calls.map(([,payload])=>payload.method)).toEqual(['eth_chainId','eth_chainId']);
 }finally{jest.useRealTimers();}
});
test('same block verifications share only in-flight work and reject a changed block hash',async()=>{
 const p=new ChainRpcProvider(['http://primary'],11155420,5000,true);providers.push(p);
 p.getNetwork=async()=>({chainId:11155420n});
 p.getBlock=jest.fn(async tag=>({number:21,hash:tag==='latest'?'0xabc':'0xdef'}));
 let codes=0;
 p.getCode=async()=>{codes++;return '0x12';};
 const {validateV6Demo,LINKS}=require('../src/services/validateV6Demo');
 const names=[...new Set(['ProtocolModeController','RiskRegistry','ProtocolConfig',...Object.keys(LINKS),...Object.values(LINKS).flatMap(Object.values)])];
 const contracts=Object.fromEntries(names.map(name=>[name,name]));
 const manifest={chainId:'11155420',epoch:'V6_DEMO',contracts,codeHashes:Object.fromEntries(names.map(n=>[n,'hash'])),owners:contracts,roles:{guardian:'guardian',riskOperator:'riskOperator'}};
 const verify=()=>validateV6Demo({provider:p,contracts,manifest,requireFrozen:false,getAddress:x=>x,keccak256:()=> 'hash',
   Contract:class {constructor(name){return new Proxy({}, {get:(_,k)=>async()=>({owner:name,guardian:'guardian',riskOperator:'riskOperator',mode:0n,decimals:6n,totalSupply:1n,operators:true,...LINKS[name]})[k]});}}});
 const results=await Promise.allSettled([verify(),verify()]);
 for(const r of results)expect(r.reason?.message).toMatch(/bloque de verificación cambió/);
 expect(codes).toBe(names.length);
 p.getBlock=async()=>({number:21,hash:'0xabc'});
 await expect(verify()).resolves.toMatchObject({mode:'NORMAL'});expect(codes).toBe(names.length*2);
});
test('Demo rate limit switches read provider but does not mask contract errors or replay writes',async()=>{
 const p=fixture(),throttle={id:1,error:{code:-32016,message:'Your IP has exceeded its requests per second capacity.'}};
 p.transport=jest.fn(async(url,payload)=>payload.method==='eth_chainId'?chain:
   url==='http://primary'?throttle:{id:1,result:'0x123'});
 expect(await p._send(query)).toEqual([{id:1,result:'0x123'}]);
 for(const [method,result] of [['eth_call',{id:1,error:{code:-32016,message:'execution reverted'}}],['eth_sendRawTransaction',throttle]]){
   const q=fixture();
   q.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:result);
   expect(await q._send({...query,method})).toEqual([result]);
   expect(q.transport).toHaveBeenCalledTimes(2);
 }
});
test('Demo throttled batch has bounded backoff, never amplified into single calls',async()=>{
 const p=new ChainRpcProvider(['http://primary'],11155420,5000,true);providers.push(p);
 p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:
   [{id:1,error:{code:-32016,message:'Your IP has exceeded its requests per second capacity.'}}]);
 jest.useFakeTimers();
 try {
   const assertion=expect(p._send([query,{...query,id:2}])).rejects.toMatchObject({code:'RPC_RATE_LIMIT'});
   await jest.advanceTimersByTimeAsync(10000);
   await assertion;
   expect(p.transport.mock.calls.filter(([,payload])=>Array.isArray(payload))).toHaveLength(4);
   expect(p.transport).toHaveBeenCalledTimes(5);
 }finally{jest.useRealTimers();}
});
test('KYC batch verifier rejects writes and falls back to verified individual reads for unsupported batches',async()=>{
 const p=new ChainRpcProvider(['http://primary'],11155420,5000,true);
 providers.push(p);
 p.transport=jest.fn(async(_,payload)=>Array.isArray(payload)?{error:{code:-32600}}:
   payload.method==='eth_chainId'?chain:{id:payload.id,result:'0x1'});
 await expect(p._send([query,{...query,id:2,method:'eth_sendRawTransaction'}])).rejects.toThrow(/lecturas/);
 expect(p.transport).not.toHaveBeenCalled();
 expect(await p._send([query,{...query,id:2}])).toEqual([{id:1,result:'0x1'},{id:2,result:'0x1'}]);
 expect(p.transport.mock.calls.filter(([,p])=>p.method==='eth_chainId')).toHaveLength(2);
});
test('Demo backup only; production requires configuration and explicit [] opts out',()=>{
 expect(endpoints({},11155420)).toEqual(['https://optimism-sepolia-rpc.publicnode.com']);
 expect(()=>endpoints({},10)).toThrow();
 expect(endpoints({OPTIMISM_RPC_URL:'https://configured',WINTON_FALLBACK_RPC_URLS:'[]'},11155420)).toEqual(['https://configured']);
 expect(()=>endpoints({WINTON_FALLBACK_RPC_URLS:'invalid'},11155420)).toThrow();
});
test('transport failure switches to verified backup and avoids failed primary on next read',async()=>{
 const p=fixture();p.transport=jest.fn(async(url,payload)=>{if(url.includes('primary'))throw makeError('timeout','TIMEOUT',{});return payload.method==='eth_chainId'?chain:{id:payload.id,jsonrpc:'2.0',result:'0x123'};});
 expect((await p._send(query))[0].result).toBe('0x123');
 p.transport.mockClear();await p._send(query);expect(p.transport.mock.calls.every(([url])=>url==='http://backup')).toBe(true);
});
test('wrong network cannot serve a request',async()=>{
 const p=fixture();p.transport=jest.fn(async()=>({...chain,result:'0x1'}));
 await expect(p._send(query)).rejects.toMatchObject({code:'NETWORK_MISMATCH'});expect(p.transport).toHaveBeenCalledTimes(1);
});
test('contract reverts are returned without retry',async()=>{
 const p=fixture();const revert={jsonrpc:'2.0',id:1,error:{code:3,message:'execution reverted',data:'0x1234'}};
 p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:revert);
 expect(await p._send({...query,method:'eth_call'})).toEqual([revert]);expect(p.transport.mock.calls.every(([url])=>url==='http://primary')).toBe(true);
});
test('uncertain broadcast retries identical signed bytes, never signs or changes nonce',async()=>{
 const p=fixture(),submitted=[];const raw={...query,method:'eth_sendRawTransaction',params:['0xdeadbeef']};
 p.transport=jest.fn(async(url,payload)=>{if(payload.method==='eth_chainId')return chain;submitted.push(JSON.stringify(payload));if(url.includes('primary'))throw makeError('lost response','TIMEOUT',{});return {id:1,jsonrpc:'2.0',result:'0xhash'};});
 await p._send(raw);expect(submitted).toEqual([JSON.stringify(raw),JSON.stringify(raw)]);
});
test('all transports fail with safe diagnostic without endpoint credentials',async()=>{
 const p=fixture();p.transport=async()=>{throw makeError('secret-url','TIMEOUT',{});};
 await expect(p._send(query)).rejects.toThrow('No se pudo conectar');
});
test('unknown RPC mutation is not failed over',async()=>{
 const p=fixture();p.transport=jest.fn(async()=>{throw makeError('timeout','TIMEOUT',{});});
 await expect(p._send({...query,method:'eth_sendTransaction'})).rejects.toThrow();expect(p.transport).toHaveBeenCalledTimes(1);
});

test('connection refused also fails over',async()=>{const p=fixture();p.transport=async(url,payload)=>{if(url.includes('primary'))throw Object.assign(new Error('refused'),{code:'ECONNREFUSED'});return payload.method==='eth_chainId'?chain:{id:1,jsonrpc:'2.0',result:'0x123'};};expect((await p._send(query))[0].result).toBe('0x123');});

const receiptQuery={...query,method:'eth_getTransactionReceipt',params:['0xhash']};
test('Demo contract read retries once on timeout and preserves the requested block',async()=>{
 const p=new ChainRpcProvider(['http://primary'],11155420);providers.push(p);
 const call={...query,method:'eth_call',params:[{},'0x123']};
 const reads=[];
 p.transport=async(_,payload)=>{
  if(payload.method==='eth_chainId')return chain;
  reads.push(JSON.parse(JSON.stringify(payload)));
  if(reads.length===1)throw makeError('timeout','TIMEOUT',{});
  return {...chain,id:1,result:'0x42'};
 };
 expect((await p._send(call))[0].result).toBe('0x42');
 expect(reads).toEqual([call,call]);
});
test.each([[11155420,'eth_getCode',3],[11155420,'eth_sendRawTransaction',2],[1337,'eth_call',2]])('bounded timeouts on %i %s',async(network,method,expected)=>{
 const p=new ChainRpcProvider(['http://primary','http://backup'],network);providers.push(p);
 let reads=0;
 p.transport=async(_,payload)=>{
  if(payload.method==='eth_chainId')return {...chain,result:'0x'+network.toString(16)};
  reads++;throw makeError('timeout','TIMEOUT',{});
 };
 await expect(p._send({...query,method})).rejects.toMatchObject({code:'SERVER_ERROR'});
 expect(reads).toBe(expected);
});
test('missing historical receipt falls back to a verified same-chain endpoint',async()=>{
 const p=fixture();const receipt={status:'0x1',blockHash:'0xblock'};
 p.transport=jest.fn(async(url,payload)=>payload.method==='eth_chainId'?chain:{jsonrpc:'2.0',id:1,result:url.includes('primary')?null:receipt});
 expect(await p._send(receiptQuery)).toEqual([{jsonrpc:'2.0',id:1,result:receipt}]);
 expect(p.transport.mock.calls.filter(([,payload])=>payload.method==='eth_chainId')).toHaveLength(2);
 expect(p.transport.mock.calls.filter(([,payload])=>payload.method==='eth_getTransactionReceipt').map(([url])=>url)).toEqual(['http://primary','http://backup']);
});
test('all endpoints missing receipt preserve null',async()=>{
 const p=fixture();p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:{jsonrpc:'2.0',id:1,result:null});
 expect(await p._send(receiptQuery)).toEqual([{jsonrpc:'2.0',id:1,result:null}]);
 expect(p.transport.mock.calls.filter(([,payload])=>payload.method==='eth_getTransactionReceipt')).toHaveLength(2);
});
test('fallback cannot accept missing receipt from a different chain',async()=>{
 const p=fixture();p.transport=jest.fn(async(url,payload)=>payload.method==='eth_chainId'?(url.includes('primary')?chain:{...chain,result:'0x1'}):{jsonrpc:'2.0',id:1,result:null});
 await expect(p._send(receiptQuery)).rejects.toMatchObject({code:'NETWORK_MISMATCH'});
 expect(p.transport.mock.calls.filter(([url,payload])=>url.includes('backup')&&payload.method==='eth_getTransactionReceipt')).toHaveLength(0);
});
test('receipt RPC errors are preserved without absence fallback',async()=>{
 const p=fixture();const rejected={jsonrpc:'2.0',id:1,error:{code:3,message:'execution reverted'}};
 p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:rejected);
 expect(await p._send(receiptQuery)).toEqual([rejected]);
 expect(p.transport.mock.calls.every(([url])=>url==='http://primary')).toBe(true);
});
test.each(['eth_call','eth_sendRawTransaction'])('null %s result does not trigger receipt fallback',async method=>{
 const p=fixture();p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:{jsonrpc:'2.0',id:1,result:null});
 expect(await p._send({...query,method})).toEqual([{jsonrpc:'2.0',id:1,result:null}]);
 expect(p.transport.mock.calls.every(([url])=>url==='http://primary')).toBe(true);
});
test('non-null reverted receipt is preserved without fallback',async()=>{
 const p=fixture();const result={status:'0x0',blockHash:'0xblock'};
 p.transport=jest.fn(async(_,payload)=>payload.method==='eth_chainId'?chain:{jsonrpc:'2.0',id:1,result});
 expect((await p._send(receiptQuery))[0].result).toEqual(result);
 expect(p.transport.mock.calls.every(([url])=>url==='http://primary')).toBe(true);
});
