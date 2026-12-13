const test=require('node:test');
const assert=require('node:assert/strict');
test('faucet keeps the same UUID until confirmed, including reload and timeout',async()=>{
 const {submitFaucet}=await import('../src/modules/demoFaucet.js');
 const map=new Map();
 let n=0;
 const browser={localStorage:{getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)},
  crypto:{randomUUID:()=>String(++n)},navigator:{locks:{request:(k,o,f)=>f(true)}}};
 const run=(status,amount='500')=>submitFaucet({walletAddress:'0xabc',amount},async body=>{
  assert.equal(body.requestId,'1');
  if(!status)throw new Error('timeout');
  return {res:{status},data:{success:status===200}};
 },browser);
 await assert.rejects(run(0),/timeout/);
 await run(202,'500.0');
 await run(409);
 await run(200);
 assert.equal(map.size,0);
 browser.navigator.locks.request=(k,o,f)=>f(null);
 await assert.rejects(run(200),/solicitud abierta/);
});
