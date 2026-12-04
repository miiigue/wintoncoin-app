'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const governance = require('../src/services/v6ModeGovernance');
const {Interface}=require('ethers');
const target='0x1111111111111111111111111111111111111111',owner='0x2222222222222222222222222222222222222222';
const operationId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',txHash='0x'+'a'.repeat(64);
const data=new Interface(['function setMode(uint8)']).encodeFunctionData('setMode',[0]);
test('readiness real permanece bloqueada si falta configuración de entorno V6 o estado listo',async()=>{
  await assert.rejects(governance.ready({pool:{},env:{}}));
  assert.equal((await governance.status({pool:{}})).activationReady,false);
});

function setup() {
  const c={chainId:'11155420',mode:'PRELAUNCH_FROZEN',contracts:{ProtocolModeController:target}};
  const state={c,owner,mode:0n,tx:{from:owner,to:target,data,value:0n,chainId:11155420n},receipt:{status:1,blockNumber:10,blockHash:'0xblock'},block:{hash:'0xblock'},head:11,active:false};
  const row={id:operationId,kind:'v6-owner:normal',chain_id:'11155420',sender:owner.toLowerCase(),payload:{to:target,data},state:'prepared'};
  const pool={query:async(sql)=>sql.startsWith('SELECT id')?{rowCount:state.active?1:0}:{rowCount:1}};
  const provider={call:async()=>{},getTransaction:async()=>state.tx,getTransactionReceipt:async()=>state.receipt,getBlock:async()=>state.block,getBlockNumber:async()=>state.head};
  class MockContract {async owner(){return state.owner;} async mode(){return state.mode;}}
  class MockStore {async prepare(){return row;} async get(){return row;}}
  const api=governance.createGovernance({readiness:async()=>state.c,ContractClass:MockContract,Store:MockStore,lock:async(_pool,_key,fn)=>fn(pool)});
  return {api,state,pool,provider,row};
}
test('prepare produce payload propietario con suite verificada',async()=>{const {api,pool,provider}=setup();const r=await api.prepare({pool,provider});assert.equal(r.to,target);assert.equal(r.owner,owner);assert.equal(r.data,data);});
test('prepare rechaza modo no congelado',async()=>{const {api,pool,provider,state}=setup();state.c.mode='NORMAL';await assert.rejects(api.prepare({pool,provider}),/no está congelado/);});
test('prepare rechaza operación previa',async()=>{const {api,pool,provider,state}=setup();state.active=true;await assert.rejects(api.prepare({pool,provider}),/pendiente/);});
test('confirm verifica transacción y modo NORMAL',async()=>{const {api,pool,provider}=setup();const r=await api.confirm({pool,provider,operationId,txHash});assert.equal(r.state,'confirmed');assert.equal(r.mode,'NORMAL');});
test('confirm rechaza remitente ajeno',async()=>{const {api,pool,provider,state}=setup();state.tx.from=target;await assert.rejects(api.confirm({pool,provider,operationId,txHash}),/ajena/);});
test('confirm espera confirmaciones sin reenviar',async()=>{const {api,pool,provider,state}=setup();state.head=10;const r=await api.confirm({pool,provider,operationId,txHash});assert.equal(r.pending,true);});
test('confirm es recuperable con mismo hash',async()=>{const {api,pool,provider,row}=setup();row.state='confirmed';row.steps=[{hash:txHash}];const r=await api.confirm({pool,provider,operationId,txHash});assert.equal(r.state,'confirmed');});
test('confirm rechaza usar otro hash para operación confirmada',async()=>{const {api,pool,provider,row}=setup();row.state='confirmed';row.steps=[{hash:'0x'+'b'.repeat(64)}];await assert.rejects(api.confirm({pool,provider,operationId,txHash}),/otra transacción/);});
test('confirm rechaza contrato que continúa congelado',async()=>{const {api,pool,provider,state}=setup();state.mode=1n;await assert.rejects(api.confirm({pool,provider,operationId,txHash}),/no está confirmado/);});
test('consulta permite firmar solo si readiness está congelada',async()=>{const {api,pool,state}=setup();assert.equal((await api.status({pool})).activationReady,true);state.c.mode='NORMAL';assert.equal((await api.status({pool})).activationReady,false);});
test('confirmación rechaza identificadores inválidos sin consultar DB ni RPC', async()=>{
  await assert.rejects(governance.confirm({pool:{},provider:{},operationId:'bad',txHash:'bad'}),/Referencia inválida/);
});

// === Pruebas CODEX-244 / CODEX-245: persistencia pending, anti doble firma, rejectSignature e inspectOperation ===
test('CODEX-245 P1: confirm pendiente persiste state=pending + txHash y bloquea 409 en prepare de segunda pestaña', async () => {
  const { state, provider } = setup();
  const dbRow = { id: operationId, kind: 'v6-owner:normal', chain_id: '11155420', sender: owner.toLowerCase(), payload: { to: target, data }, state: 'prepared', steps: [] };
  const pool = {
    query: async (sql, params) => {
      if (sql.startsWith('SELECT id')) {
        return ['prepared', 'pending', 'conflict'].includes(dbRow.state) ? { rowCount: 1, rows: [dbRow] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET state='pending'")) {
        dbRow.state = 'pending';
        dbRow.steps = JSON.parse(params[1]);
        return { rowCount: 1, rows: [{ id: dbRow.id }] };
      }
      return { rowCount: 1, rows: [] };
    }
  };
  const pendingProvider = {
    ...provider,
    getTransaction: async () => ({ from: owner, to: target, data, value: 0n, chainId: 11155420n }),
    getTransactionReceipt: async () => null
  };
  class LiveStore {
    async prepare() { throw new Error('No debe preparar segunda firma mientras TX sigue en vuelo'); }
    async get() { return { ...dbRow }; }
  }
  const gov = governance.createGovernance({ readiness: async () => state.c, ContractClass: class { async owner() { return owner; } }, Store: LiveStore, lock: async (_p, _k, fn) => fn(pool) });

  const conf = await gov.confirm({ pool, provider: pendingProvider, operationId, txHash });
  assert.equal(conf.pending, true);
  assert.equal(conf.state, 'pending');
  assert.equal(dbRow.state, 'pending');
  assert.equal(dbRow.steps[0].hash, txHash.toLowerCase());

  // Segunda pestaña intenta prepare() -> BLOQUEADO 409 con operationId y txHash
  await assert.rejects(
    gov.prepare({ pool, provider: pendingProvider }),
    (err) => err.status === 409 && err.code === 'V6_MODE_OPERATION_ACTIVE' && err.operationId === operationId && err.txHash === txHash.toLowerCase()
  );
});

test('CODEX-245 P1: caída post-envío/prerregistro (prepared con steps=[]) bloquea 409 en segunda pestaña sin reautorizar firma', async () => {
  const { state, provider } = setup();
  const preparedRow = { id: operationId, state: 'prepared', sender: owner.toLowerCase(), payload: { to: target, data }, steps: [] };
  const pool = {
    query: async (sql) => (sql.startsWith('SELECT id') ? { rowCount: 1, rows: [preparedRow] } : { rowCount: 1, rows: [] })
  };
  const gov = governance.createGovernance({ readiness: async () => state.c, ContractClass: class { async owner() { return owner; } }, Store: class {}, lock: async (_p, _k, fn) => fn(pool) });
  await assert.rejects(
    gov.prepare({ pool, provider }),
    (err) => err.status === 409 && err.code === 'V6_MODE_OPERATION_ACTIVE' && err.operationId === operationId && err.state === 'prepared'
  );
});

test('CODEX-245 P1: fila de suite antigua (prepared o pending/conflict) bloquea 409 sin abandonarla silenciosamente', async () => {
  const { state, provider } = setup();
  const oldController = '0x3333333333333333333333333333333333333333';
  const oldOpId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  for (const oldState of ['prepared', 'pending', 'conflict']) {
    const pool = {
      query: async (sql) => {
        if (sql.startsWith('SELECT id')) {
          return { rowCount: 1, rows: [{ id: oldOpId, state: oldState, sender: owner.toLowerCase(), payload: { to: oldController, data }, steps: [] }] };
        }
        throw new Error('No debe modificar ni abandonar fila de suite antigua automáticamente');
      }
    };
    const gov = governance.createGovernance({ readiness: async () => state.c, ContractClass: class { async owner() { return owner; } }, Store: class {}, lock: async (_p, _k, fn) => fn(pool) });
    await assert.rejects(
      gov.prepare({ pool, provider }),
      (err) => err.status === 409 && err.code === 'SUPERSEDED_SUITE_RECONCILIATION_REQUIRED' && err.operationId === oldOpId && err.state === oldState
    );
  }
});

test('CODEX-244: inspectOperation distingue suite actual, suite anterior reemplazada y not_found sin borrar evidencia', async () => {
  const { state, provider } = setup();
  const oldController = '0x3333333333333333333333333333333333333333';
  const oldOpId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const missingOpId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const storeRows = {
    [operationId]: { id: operationId, kind: 'v6-owner:normal', chain_id: '11155420', state: 'prepared', payload: { to: target, data }, steps: [] },
    [oldOpId]: { id: oldOpId, kind: 'v6-owner:normal', chain_id: '11155420', state: 'abandoned', payload: { to: oldController, data }, steps: [{ hash: txHash }] }
  };
  class InspectStore {
    async get(id) {
      if (!storeRows[id]) throw Object.assign(new Error('No encontrado'), { status: 404 });
      return storeRows[id];
    }
  }
  const gov = governance.createGovernance({ readiness: async () => state.c, Store: InspectStore });

  const cur = await gov.inspectOperation({ pool: {}, provider, operationId });
  assert.equal(cur.resolution, 'active_current_suite');
  assert.equal(cur.suiteMatches, true);
  assert.equal(cur.scope, target.toLowerCase());

  const sup = await gov.inspectOperation({ pool: {}, provider, operationId: oldOpId });
  assert.equal(sup.resolution, 'superseded_suite');
  assert.equal(sup.suiteMatches, false);
  assert.equal(sup.targetController, oldController.toLowerCase());

  const nf = await gov.inspectOperation({ pool: {}, provider, operationId: missingOpId });
  assert.equal(nf.resolution, 'not_found');
  assert.equal(nf.suiteMatches, null);
});

test('CODEX-244: confirm devuelve error estructurado SUPERSEDED_SUITE cuando cambia ProtocolModeController', async () => {
  const { api, pool, provider, row } = setup();
  row.payload = { to: '0x3333333333333333333333333333333333333333', data };
  await assert.rejects(
    api.confirm({ pool, provider, operationId, txHash }),
    (err) => err.status === 409 && err.code === 'SUPERSEDED_SUITE' && err.suiteMatches === false
  );
});
