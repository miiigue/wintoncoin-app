import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserProvider } from 'ethers';
import { administerContract, clearResolvedKyc } from '../src/modules/ownerWalletAdministration.js';
import { lookupAdminIdentity } from '../src/modules/adminRequest.js';
import { confirmOwnerTransaction } from '../src/modules/ownerConfirmation.js';

function environment(t) {
  const sessionStorage = {
    setItem(key, value) { this[key] = value; },
    getItem(key) { return this[key] ?? null; },
    removeItem(key) { delete this[key]; }
  };
  let busy = false;
  const locks = {
    async request(name, options, callback) {
      assert.equal(name, 'admin:kyc:sign');
      assert.equal(options.ifAvailable, true);
      if (busy) return callback(null);
      busy = true;
      try { return await callback({ name }); } finally { busy = false; }
    }
  };
  globalThis.window = { navigator:{locks}, localStorage:{...sessionStorage}, location: new URL('http://localhost'), sessionStorage, ethereum: {request: async () => assert.fail()} };
  t.after(() => { delete globalThis.window; });
}

test('identidad, preparación y comprobación cancelan HTTP al vencer el plazo', async t => {
  environment(t);
  const limits = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { limits.push(ms); queueMicrotask(fn); });
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  await assert.rejects(lookupAdminIdentity('demo'), /15 segundos/);
  await assert.rejects(administerContract('kyc', {}), /30 segundos/);
  await assert.rejects(confirmOwnerTransaction('op', 'hash'), /15 segundos/);
  assert.deepEqual(limits, [15000, 30000, 15000]);
  assert.equal(window.localStorage.getItem('admin:kyc:kyc-demo'), null);
});

test('KYC conserva la referencia antes de firmar y evita una segunda firma entre pestañas y al recargar', async t => {
  environment(t);
  const owner = '0x' + '11'.repeat(20);
  const hash = '0x' + '22'.repeat(32);
  const operationId = 'kyc-demo';
  const phases = [];
  let reject = true;
  const send = t.mock.fn(async () => {
    assert.equal(window.localStorage.getItem('admin:kyc:' + operationId), '');
    if (reject) throw Object.assign(new Error(), {code: 4001});
    const first = window;
    globalThis.window = {...first, sessionStorage:{...first.sessionStorage}};
    await assert.rejects(administerContract('kyc', {}), /Otra pestaña/);
    globalThis.window = first;
    return { hash };
  });
  t.mock.method(BrowserProvider.prototype, 'getSigner', async () => ({getAddress: async () => owner, sendTransaction: send}));
  t.mock.method(BrowserProvider.prototype, 'getNetwork', async () => ({chainId: 11155420n}));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/prepare')) return Response.json({success:true, owner, operationId, chainId:11155420, to:owner, data:'0x'});
    throw new Error('Sin conexión');
  });
  await assert.rejects(administerContract('kyc', {}), /rechazada/);
  assert.equal(window.localStorage.getItem('admin:kyc:kyc-demo'), null);
  reject = false;
  const result = await administerContract('kyc', {}, message => phases.push(message));
  assert.equal(result.pending, true);
  assert.equal(phases.length, 4);
  assert.equal(window.localStorage.getItem('admin:kyc:' + operationId), hash);
  globalThis.window = {...window, sessionStorage:{...window.sessionStorage}};
  const retry = await administerContract('kyc', {});
  assert.equal(retry.txHash, hash);
  assert.equal(send.mock.callCount(), 2);
  clearResolvedKyc({ operationId, state:'conflict' });
  assert.equal(window.localStorage.getItem('admin:kyc:' + operationId), hash);
  clearResolvedKyc({ operationId, success:true });
  assert.equal(window.localStorage.getItem('admin:kyc:' + operationId), null);
});

test('sin coordinación de pestañas se detiene antes de preparar KYC', async t => {
  environment(t);
  window.navigator = {};
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail());
  await assert.rejects(administerContract('kyc', {}), /coordinar las pestañas/);
  assert.equal(fetchMock.mock.callCount(), 0);
});
