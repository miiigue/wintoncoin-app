import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmOwnerTransaction } from '../src/modules/ownerConfirmation.js';
import { administerContract } from '../src/modules/ownerWalletAdministration.js';
import { BrowserProvider } from 'ethers';

test('consultar una firma conserva su referencia sin acceder a la billetera', async (t) => {
  const operationId = 'op-254';
  const txHash = '0x' + 'ab'.repeat(32);
  globalThis.window = { location: new URL('http://localhost') };
  t.after(() => { delete globalThis.window; });
  for (const [status, state] of [[409, 'conflict'], [202, 'conflict'], [202, 'pending'], [200, 'confirmed']]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'http://localhost:3000/api/admin/web3/owner/confirm');
      assert.equal(options.credentials, 'include');
      assert.deepEqual(JSON.parse(options.body), { operationId, txHash });
      return Response.json({ state, success: state === 'confirmed' }, { status });
    });
    const result = await confirmOwnerTransaction(operationId, txHash);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(result.state, state);
    assert.equal(result.operationId, operationId);
    assert.equal(result.txHash, txHash);
    if (state === 'conflict') assert.equal(result.pending, false);
    fetch.mock.restore();
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'Sesión expirada' }, { status: 401 }));
  await assert.rejects(confirmOwnerTransaction(operationId, txHash), /Sesión expirada/);
});

test('un conflicto después del envío termina el seguimiento con una sola firma', async (t) => {
  const owner = '0x'+'11'.repeat(20);
  const txHash = '0x'+'cd'.repeat(32);
  const operationId = '4cc3b013-7d21-4456-9bf1-ef59cb61e2e3';
  globalThis.window = { location:new URL('http://localhost'), ethereum:{request:async()=>assert.fail('RPC inesperado')} };
  t.after(()=>{delete globalThis.window;});
  const send = t.mock.fn(async()=>({hash:txHash}));
  t.mock.method(BrowserProvider.prototype,'getSigner',async()=>({getAddress:async()=>owner,sendTransaction:send}));
  t.mock.method(BrowserProvider.prototype,'getNetwork',async()=>({chainId:11155420n}));
  const routes=[];
  t.mock.method(globalThis,'fetch',async(url)=>{
    routes.push(new URL(url).pathname);
    if(routes.length===1)return Response.json({success:true,operationId,owner,chainId:'11155420',to:owner,data:'0x'});
    assert.equal(routes.length,2);
    return Response.json({message:'La firma no corresponde a esta operación.'}, {status:409});
  });
  const result=await administerContract('commission',{value:'5'});
  assert.deepEqual(routes,['/api/admin/web3/owner/prepare','/api/admin/web3/owner/confirm']);
  assert.equal(send.mock.callCount(),1);
  assert.deepEqual([result.state,result.operationId,result.txHash],['conflict',operationId,txHash]);
});
