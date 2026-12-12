import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserProvider, Interface } from 'ethers';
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

test('alta combinada verifica importe, nivel, cuenta y una única firma con confirmación explícita', async t => {
  environment(t);
  const owner = '0x' + '11'.repeat(20);
  const walletAddress = '0x' + '22'.repeat(20);
  const hash = '0x' + '33'.repeat(32);
  const data = new Interface(['function setProfile(address,bool,uint128,uint8)'])
    .encodeFunctionData('setProfile', [walletAddress, true, 100123456n, 2]);
  const prepared = { success:true, operationId:'initial', owner, chainId:'11155420', to:owner, data,
    initialCreditLimit:'100.123456', initialCreditLevel:2 };
  const input = { username:'demo', walletAddress, status:true };
  let changes = {};
  let approve = false;
  window.confirm = t.mock.fn(message => {
    assert.match(message, /100,123456 RED en una sola transacción/);
    assert.match(message, /@demo · Nivel 2/);
    assert.ok(message.includes(walletAddress));
    return approve;
  });
  const send = t.mock.fn(async tx => {
    assert.deepEqual(tx, { to:owner, data, value:0n });
    return {hash};
  });
  const signer = t.mock.method(BrowserProvider.prototype, 'getSigner', async () => ({getAddress:async () => owner, sendTransaction:send}));
  t.mock.method(BrowserProvider.prototype, 'getNetwork', async () => ({chainId:11155420n}));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/prepare')) {
      assert.equal(JSON.parse(options.body).supportsInitialCredit, true);
      return Response.json({...prepared, ...changes});
    }
    assert.deepEqual(JSON.parse(options.body), { operationId:'initial', txHash:hash });
    return Response.json({success:true, state:'confirmed'});
  });
  for (changes of [{initialCreditLimit:'100'}, {initialCreditLimit:undefined}, {initialCreditLimit:'100.1234567'},
    {initialCreditLevel:1}, {data:'0x'}, {chainId:10}]) {
    await assert.rejects(administerContract('kyc', input), /no coincide/);
  }
  changes = {};
  await assert.rejects(administerContract('kyc', {...input,status:false}), /no coincide/);
  await assert.rejects(administerContract('kyc', {...input,walletAddress:owner}), /no coincide/);
  assert.equal(window.confirm.mock.callCount(), 0);
  await assert.rejects(administerContract('kyc', input), /cancelado/);
  assert.equal(signer.mock.callCount(), 0);
  assert.equal(window.localStorage.getItem('admin:kyc:initial'), null);
  approve = true;
  const result = await administerContract('kyc', input);
  assert.equal(result.confirmedInitialLimit, '100,123456');
  assert.equal(send.mock.callCount(), 1);
  assert.equal(window.localStorage.getItem('admin:kyc:initial'), null);
});

test('la vista previa no crea una reserva al cancelar y la segunda preparación queda vinculada a la revisión', async t => {
  environment(t);
  const owner = '0x' + '11'.repeat(20);
  const walletAddress = '0x' + '22'.repeat(20);
  const to = '0x' + '33'.repeat(20);
  const hash = '0x' + '44'.repeat(32);
  const data = new Interface(['function setProfile(address,bool,uint128,uint8)'])
    .encodeFunctionData('setProfile', [walletAddress, true, 100000000n, 0]);
  const preview = { success:true, preview:true, owner, chainId:'11155420', to, data,
    policyVersionId:1, initialCreditLimit:'100.000000', initialCreditLevel:0 };
  const input = { username:'demo', walletAddress, status:true, acceptedInitialCredit:{data:'untrusted'} };
  let accept = false;
  let changes = {};
  let commits = 0;
  window.confirm = t.mock.fn(() => accept);
  const send = t.mock.fn(async () => ({hash}));
  const signer = t.mock.method(BrowserProvider.prototype, 'getSigner', async () => ({getAddress:async () => owner, sendTransaction:send}));
  t.mock.method(BrowserProvider.prototype, 'getNetwork', async () => ({chainId:11155420n}));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (!url.endsWith('/prepare')) return Response.json({success:true, state:'confirmed'});
    assert.equal(body.supportsInitialCredit, true);
    if (!body.acceptedInitialCredit) return Response.json(preview);
    commits++;
    assert.deepEqual(body.acceptedInitialCredit, { data, to, owner, policyVersionId:1 });
    return Response.json({...preview, preview:false, operationId:'reviewed', ...changes});
  });
  await assert.rejects(administerContract('kyc', input), /cancelado/);
  assert.equal(commits, 0);
  accept = true;
  for (changes of [{data:'0x'}, {owner:to}, {to:owner}, {chainId:10}, {preview:true},
    {initialCreditLimit:'1000'}, {initialCreditLevel:1}, {policyVersionId:2}]) {
    await assert.rejects(administerContract('kyc', input), /Cambió la operación/);
  }
  assert.equal(signer.mock.callCount(), 0);
  changes = {};
  const count = window.confirm.mock.callCount();
  const result = await administerContract('kyc', input);
  assert.equal(window.confirm.mock.callCount(), count + 1);
  assert.equal(result.confirmedInitialLimit, '100');
  assert.equal(send.mock.callCount(), 1);
});
