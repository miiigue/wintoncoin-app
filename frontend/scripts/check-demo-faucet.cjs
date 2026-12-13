const test = require('node:test');
const assert = require('node:assert/strict');
const id = '6432007c-fa7b-4598-893b-a0bc39c13648';
const body = {walletAddress:'0xABC', amount:'500'};
const key = 'wc:faucet:v6:0xabc:500.000000';
const reply = (status, data = {}) => ({response:{status}, data});
const confirmed = reply(200, {success:true, state:'confirmed', txHash:'0x123'});

async function fixture() {
  const {prepareFaucet, submitFaucet, LAST_FAUCET} = await import('../src/modules/demoFaucet.js');
  const map = new Map();
  const calls = [], posts = [];
  const browser = {
    localStorage:{getItem:k=>map.get(k) ?? null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k)},
    crypto:{randomUUID:()=>id}, navigator:{locks:{request:(k,o,f)=>f(true)}}
  };
  const prepare = (amount='500') => prepareFaucet({...body, amount}, browser);
  const run = (intent, ...results) => submitFaucet(intent, {
    browser, delay:async()=>{}, progress:()=>{},
    send:async payload => { posts.push(payload); calls.push(['POST',payload.requestId]); return results.shift(); },
    lookup:async uuid => { calls.push(['GET',uuid]); return results.shift(); }
  });
  return {browser, map, calls, posts, prepare, run, LAST_FAUCET};
}

test('lost POST response, temporary 404 and pending receipt lead to one delivery', async()=>{
  const {run, prepare, map, calls, LAST_FAUCET} = await fixture();
  const result = await run(prepare(), Promise.reject(new Error('timeout')), reply(404),
    reply(202,{operationId:'op', state:'prepared'}), confirmed);
  assert.equal(result.phase, 'confirmed');
  assert.equal(result.operationId, 'op');
  assert.equal(result.txHash, '0x123');
  assert.equal(map.has(key), false);
  assert.equal(map.get(LAST_FAUCET), id);
  assert.deepEqual(calls, [['POST',id],['GET',id],['GET',id],['GET',id]]);
});

test('bounded polling, reload and equivalent amounts never replay POST', async()=>{
  const {run, prepare, map, calls} = await fixture();
  assert.equal((await run(prepare(), reply(202), reply(200,{success:true}), reply(503))).phase, 'pending');
  assert.equal(calls.length, 6);
  assert.equal(map.get(key), id);
  assert.equal((await run(prepare('500.0'), reply(409,{state:'conflict'}))).phase, 'conflict');
  assert.equal(map.get(key), id);
  assert.equal((await run(prepare(), reply(403))).phase, 'pending');
  assert.equal(map.get(key), id);
  assert.equal((await run(prepare(), reply(409,{state:'failed'}))).phase, 'failed');
  assert.equal(map.has(key), false);
  assert.equal(calls.filter(([verb])=>verb==='POST').length, 1);
});

test('legacy pending key and explicit UUID both support read-only recovery', async()=>{
  const {run, prepare, map, calls} = await fixture();
  map.set(key,id);
  await run(prepare(), confirmed);
  const receipt = await run({requestId:id}, reply(200,{...confirmed.data,...body}));
  assert.deepEqual(receipt.body,body);
  assert.deepEqual(calls,[['GET',id],['GET',id]]);
  await assert.rejects(run({requestId:'invalid'}), /UUID/);
});

test('closed tab race, invalid amounts and a busy lock prevent sending', async()=>{
  const {run, prepare, map, calls, browser} = await fixture();
  assert.throws(()=>prepare('0.0000001'), /decimales/);
  map.set(key,id);
  const intent = prepare();
  map.delete(key);
  await assert.rejects(run(intent), /referencia/);
  browser.navigator.locks.request=(k,o,f)=>f(null);
  await assert.rejects(run(prepare()), /solicitud abierta/);
  assert.deepEqual(calls,[]);
});

test('processing without operation ID, pending and manual confirmation release only the same key', async()=>{
  const {run, prepare, map, calls} = await fixture();
  const processing = reply(202,{state:'processing', pending:true, accepted:false, requestId:id});
  const pending = reply(202,{state:'pending', txHash:'0x123', message:'En espera', ...body});
  const result = await run(prepare(), processing, ...Array(5).fill(pending));
  assert.equal(result.phase, 'pending');
  assert.equal(result.message, 'En espera');
  assert.equal(result.txHash, '0x123');
  const receipt = reply(200,{...confirmed.data,...body});
  await run({requestId:id}, receipt);
  assert.equal(map.has(key), false);
  map.set(key,'another');
  await run({requestId:id}, receipt);
  assert.equal(map.get(key), 'another');
  assert.equal(calls.filter(([verb])=>verb==='POST').length, 1);
});

test('a mismatched receipt cannot confirm a different amount', async()=>{
  const {run, prepare, map} = await fixture();
  map.set(key,id);
  const result = await run(prepare(),reply(200,{...confirmed.data,...body,amount:'5'}));
  assert.equal(result.phase, 'conflict');
  assert.equal(map.get(key), id);
});

const missing = reply(404,{success:false});
const prepared = reply(202,{state:'prepared', ...body});
async function retryFixture() {
  const fixtureData = await fixture();
  const {prepare,run} = fixtureData;
  const intent = prepare();
  intent.body = {...intent.body, username:'test', userId:12};
  const result = await run(intent, reply(503), ...Array(5).fill(missing));
  assert.equal(result.canRetry,true);
  assert.equal(fixtureData.posts.length,1);
  return {...fixtureData, intent:{...intent,...result,phase:'retry'}};
}

test('only confirmed retry after unsigned reads reuses exact payload and UUID', async()=>{
  const {intent,run,posts,map} = await retryFixture();
  const reload = await run({...intent,phase:'pending'}, ...Array(5).fill(prepared));
  assert.equal(reload.canRetry,true);
  assert.equal(posts.length,1);
  await assert.rejects(run({...intent,body:{...intent.body,userId:13}}), /original/);
  assert.equal((await run(intent, prepared, confirmed)).phase, 'confirmed');
  assert.equal(posts.length,2);
  assert.deepEqual(posts[0],posts[1]);
  assert.equal(map.has(key),false);
});

test('signed or conflicting requests never re-submit even if status later disappears', async()=>{
  for (const response of [reply(202,{state:'pending'}),reply(202,{txHash:'0x123'}),reply(409,{state:'conflict'})]) {
    const {intent,run,posts} = await retryFixture();
    await run(intent,response);
    const later = await run({...intent,phase:'pending'}, ...Array(5).fill(missing));
    assert.equal(later.canRetry,false);
    assert.equal(posts.length,1);
  }
});

test('KYC or session rejection during retry preserves the original identifier', async()=>{
  for (const status of [400,401,403]) {
    const {intent,run,map} = await retryFixture();
    assert.equal((await run(intent,missing,reply(status))).phase,'failed');
    assert.equal(map.get(key),id);
  }
});

test('closing during status GET cancels polling without a POST or a late result', async()=>{
  const {submitFaucet} = await import('../src/modules/demoFaucet.js');
  const {browser, intent, map} = await retryFixture();
  const controller = new AbortController();
  const phases = [];
  await assert.rejects(submitFaucet(intent,{
    browser, signal:controller.signal, progress:view=>phases.push(view.phase),
    lookup:async()=>{ controller.abort(); return prepared; }
  }), {name:'AbortError'});
  assert.deepEqual(phases,['checking']);
  assert.equal(map.get(key),id);
});
