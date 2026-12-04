import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Interface, getAddress } from 'ethers';
import {
  PENDING_STORAGE_KEY,
  ARCHIVED_STORAGE_KEY,
  readValidReference,
  resolveStoredPendingReference,
  evaluateRecoverError,
  runV6Activation
} from '../src/modules/v6ModeActivationState.js';

const require = createRequire(import.meta.url);
const v6ModeGovernance = require('../../backend/src/services/v6ModeGovernance.js');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries())
  };
}

const CURRENT_SCOPE = '0x0ceefd4691f40255d18f93cc95ecc540414f44df';
const OLD_SCOPE = '0x3333333333333333333333333333333333333333';
const OP_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TX_HASH = '0x' + 'a'.repeat(64);

async function run() {
  // 1. Referencia legacy SIN scope de la suite ACTUAL -> se conserva con mismo ID/hash y se asocia scope
  {
    const legacy = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(legacy) });
    const out = await resolveStoredPendingReference({
      pending: legacy,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({
        success: true,
        resolution: 'active_current_suite',
        suiteMatches: true,
        scope: CURRENT_SCOPE,
        state: 'prepared'
      })
    });
    assert.equal(out.action, 'scoped_current');
    assert.deepEqual(out.pending, { operationId: OP_ID, txHash: TX_HASH, scope: CURRENT_SCOPE });
    assert.deepEqual(readValidReference(storage), { operationId: OP_ID, txHash: TX_HASH, scope: CURRENT_SCOPE });
  }

  // 2. Referencia legacy de suite ANTIGUA acreditada -> se archiva con trazabilidad y desbloquea suite actual
  {
    const legacyOld = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(legacyOld) });
    const out = await resolveStoredPendingReference({
      pending: legacyOld,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({
        success: true,
        resolution: 'superseded_suite',
        suiteMatches: false,
        targetController: OLD_SCOPE,
        state: 'abandoned'
      })
    });
    assert.equal(out.action, 'archived_superseded');
    assert.equal(out.pending, null);
    assert.equal(storage.getItem(PENDING_STORAGE_KEY), null);
    const archived = readValidReference(storage, ARCHIVED_STORAGE_KEY);
    assert.equal(archived.operationId, OP_ID);
    assert.equal(archived.txHash, TX_HASH);
    assert.equal(archived.targetController, OLD_SCOPE);
  }

  // 3. Scope actual pending -> se mantiene bloqueada sin consultar innecesariamente
  {
    let called = false;
    const current = { operationId: OP_ID, txHash: TX_HASH, scope: CURRENT_SCOPE };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(current) });
    const out = await resolveStoredPendingReference({
      pending: current,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => { called = true; return {}; }
    });
    assert.equal(out.action, 'keep_current');
    assert.equal(called, false);
    assert.deepEqual(out.pending, current);
  }

  // 4. Errores 400 / 404 / 409 / 503 / red y not_found -> JAMÁS borran evidencia
  for (const status of [400, 404, 409, 503, null]) {
    const legacy = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(legacy) });
    const err = new Error(status ? `HTTP ${status}` : 'Network error');
    if (status) err.status = status;

    const outInspect = await resolveStoredPendingReference({
      pending: legacy,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => { throw err; }
    });
    assert.equal(outInspect.action, 'keep_on_error');
    assert.deepEqual(outInspect.pending, legacy);
    assert.deepEqual(readValidReference(storage), legacy);

    const outRecover = evaluateRecoverError({ error: err, pending: legacy, storage });
    assert.deepEqual(outRecover.pending, legacy);
    assert.deepEqual(readValidReference(storage), legacy);
  }

  // 4b. not_found estructurado del servidor -> JAMÁS borra evidencia
  {
    const legacy = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(legacy) });
    const out = await resolveStoredPendingReference({
      pending: legacy,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({ success: true, resolution: 'not_found', suiteMatches: null })
    });
    assert.equal(out.action, 'keep_unverified');
    assert.deepEqual(out.pending, legacy);
    assert.deepEqual(readValidReference(storage), legacy);
  }

  // 5. Confirmación correcta -> exige txHash coincidente Y targetController acreditado (CODEX-245 P2)
  {
    const current = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(current) });

    // 5a. confirmed SIN txHash -> NO limpia evidencia
    const noHash = await resolveStoredPendingReference({
      pending: current,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({
        success: true,
        resolution: 'confirmed',
        suiteMatches: true,
        targetController: CURRENT_SCOPE,
        txHash: null
      })
    });
    assert.equal(noHash.action, 'keep_unverified');
    assert.deepEqual(noHash.pending, current);
    assert.deepEqual(readValidReference(storage), current);

    // 5b. confirmed con txHash DISTINTO -> NO limpia evidencia
    const diffHash = await resolveStoredPendingReference({
      pending: current,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({
        success: true,
        resolution: 'confirmed',
        suiteMatches: true,
        targetController: CURRENT_SCOPE,
        txHash: '0x' + 'b'.repeat(64)
      })
    });
    assert.equal(diffHash.action, 'keep_unverified');
    assert.deepEqual(diffHash.pending, current);

    // 5c. confirmed con txHash coincidente + targetController acreditado -> limpia solo esa referencia
    const out = await resolveStoredPendingReference({
      pending: current,
      candidateScope: CURRENT_SCOPE,
      storage,
      inspectOperation: async () => ({
        success: true,
        resolution: 'confirmed',
        suiteMatches: true,
        targetController: CURRENT_SCOPE,
        txHash: TX_HASH
      })
    });
    assert.equal(out.action, 'cleared_confirmed');
    assert.equal(out.pending, null);
    assert.equal(storage.getItem(PENDING_STORAGE_KEY), null);
  }

  // 6. evaluateRecoverError con SUPERSEDED_SUITE estructurado -> archiva con trazabilidad y desbloquea
  {
    const oldRef = { operationId: OP_ID, txHash: TX_HASH };
    const storage = createMemoryStorage({ [PENDING_STORAGE_KEY]: JSON.stringify(oldRef) });
    const err = Object.assign(new Error('La suite cambió.'), { status: 409, code: 'SUPERSEDED_SUITE', suiteMatches: false, state: 'abandoned' });
    const out = evaluateRecoverError({ error: err, pending: oldRef, storage });
    assert.equal(out.pending, null);
    assert.equal(out.archived.txHash, TX_HASH);
    assert.equal(storage.getItem(PENDING_STORAGE_KEY), null);
  }

  // 7. Prueba de integración real: runV6Activation + servicio REAL v6ModeGovernance.createGovernance + billetera simulada (CODEX-246)
  {
    const OWNER = '0x2222222222222222222222222222222222222222';
    const OTHER_WALLET = '0x9999999999999999999999999999999999999999';
    const EXPECTED_DATA = new Interface(['function setMode(uint8)']).encodeFunctionData('setMode', [0]);
    const candidate = { chainId: '11155420', mode: 'PRELAUNCH_FROZEN', contracts: { ProtocolModeController: getAddress(CURRENT_SCOPE) } };

    let dbRows = [];
    let prepareCalls = 0;
    let onChainMode = 1n;
    let rpcReceipt = null;
    let rpcHead = 10;

    const pool = {
      query: async (sql, params) => {
        if (sql.startsWith('SELECT id')) {
          const active = dbRows.filter((r) => ['prepared', 'pending', 'conflict'].includes(r.state));
          return { rowCount: active.length, rows: active };
        }
        if (sql.includes("SET state='pending'")) {
          const row = dbRows.find((r) => r.id === params[0]);
          if (row && ['prepared', 'pending'].includes(row.state)) {
            row.state = 'pending';
            row.steps = JSON.parse(params[1]);
            return { rowCount: 1, rows: [{ id: row.id }] };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes("SET state='confirmed'")) {
          const row = dbRows.find((r) => r.id === params[0]);
          if (row && ['prepared', 'pending'].includes(row.state)) {
            row.state = 'confirmed';
            row.steps = JSON.parse(params[1]);
            return { rowCount: 1, rows: [{ id: row.id }] };
          }
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 1, rows: [] };
      }
    };
    const rpcProvider = {
      call: async () => {},
      getTransaction: async () => ({ from: OWNER, to: getAddress(CURRENT_SCOPE), data: EXPECTED_DATA, value: 0n, chainId: 11155420n }),
      getTransactionReceipt: async () => rpcReceipt,
      getBlock: async () => ({ hash: '0xblk' }),
      getBlockNumber: async () => rpcHead
    };
    class RealMockContract {
      async owner() { return OWNER; }
      async mode() { return onChainMode; }
    }
    class RealMockStore {
      async prepare({ chainId, sender, kind, payload }) {
        const row = { id: OP_ID, chain_id: chainId, sender: sender.toLowerCase(), kind, payload, state: 'prepared', steps: [] };
        dbRows.push(row);
        return row;
      }
      async get(id) {
        const row = dbRows.find((r) => r.id === id);
        if (!row) throw Object.assign(new Error('No encontrado'), { status: 404 });
        return { ...row };
      }
    }
    const realGov = v6ModeGovernance.createGovernance({
      readiness: async () => candidate,
      ContractClass: RealMockContract,
      Store: RealMockStore,
      lock: async (_p, _k, fn) => fn(pool)
    });

    const postToRealGov = async (path, body) => {
      if (path === 'prepare') {
        prepareCalls += 1;
        return realGov.prepare({ pool, provider: rpcProvider });
      }
      if (path === 'confirm') {
        return realGov.confirm({ pool, provider: rpcProvider, operationId: body.operationId, txHash: body.txHash });
      }
      throw new Error(`Ruta inesperada: ${path}`);
    };

    const makeWallet = ({ chainId = 11155420n, signer = OWNER, onSend = async () => ({ hash: TX_HASH }) } = {}) => ({
      getChainId: async () => chainId,
      getSignerAddress: async () => signer,
      getControllerOwner: async () => OWNER,
      getControllerMode: async () => onChainMode,
      sendTransaction: onSend
    });

    // 7a. Red equivocada -> falla ANTES de llamar prepare() (0 filas en BD)
    await assert.rejects(
      runV6Activation({
        candidate, candidateScope: CURRENT_SCOPE, expectedData: EXPECTED_DATA, getAddressFn: getAddress,
        walletClient: makeWallet({ chainId: 1n }), post: postToRealGov, reconcile: async () => {}, storage: createMemoryStorage()
      }),
      /Optimism Sepolia/
    );
    assert.equal(prepareCalls, 0);
    assert.equal(dbRows.length, 0);

    // 7b. Cuenta equivocada -> falla ANTES de llamar prepare() (0 filas en BD)
    await assert.rejects(
      runV6Activation({
        candidate, candidateScope: CURRENT_SCOPE, expectedData: EXPECTED_DATA, getAddressFn: getAddress,
        walletClient: makeWallet({ signer: OTHER_WALLET }), post: postToRealGov, reconcile: async () => {}, storage: createMemoryStorage()
      }),
      /propietaria verificada/
    );
    assert.equal(prepareCalls, 0);
    assert.equal(dbRows.length, 0);

    // 7c. Envío + caída del navegador ANTES de llamar confirm() -> fila queda prepared; 2.ª pestaña bloqueada 409 (cero doble firma)
    const tab1Storage = createMemoryStorage();
    await assert.rejects(
      runV6Activation({
        candidate, candidateScope: CURRENT_SCOPE, expectedData: EXPECTED_DATA, getAddressFn: getAddress,
        walletClient: makeWallet(), post: postToRealGov,
        reconcile: async () => { throw new Error('Simulated tab crash before confirm'); },
        storage: tab1Storage
      }),
      /Simulated tab crash/
    );
    assert.equal(dbRows.length, 1);
    assert.equal(dbRows[0].state, 'prepared');
    assert.equal(readValidReference(tab1Storage).txHash, TX_HASH);

    // 2.ª pestaña (storage vacío) intenta activar -> servicio real bloquea 409 V6_MODE_OPERATION_ACTIVE
    await assert.rejects(
      runV6Activation({
        candidate, candidateScope: CURRENT_SCOPE, expectedData: EXPECTED_DATA, getAddressFn: getAddress,
        walletClient: makeWallet(), post: postToRealGov, reconcile: async () => {}, storage: createMemoryStorage()
      }),
      (err) => err.status === 409 && err.code === 'V6_MODE_OPERATION_ACTIVE'
    );

    // 7d. confirm() con TX pendiente persiste state=pending + txHash -> 2.ª pestaña sigue bloqueada 409
    const pend = await postToRealGov('confirm', { operationId: OP_ID, txHash: TX_HASH });
    assert.equal(pend.pending, true);
    assert.equal(dbRows[0].state, 'pending');
    assert.equal(dbRows[0].steps[0].hash, TX_HASH.toLowerCase());
    await assert.rejects(
      postToRealGov('prepare', {}),
      (err) => err.status === 409 && err.code === 'V6_MODE_OPERATION_ACTIVE' && err.txHash === TX_HASH.toLowerCase()
    );

    // 7e. Confirmación final en blockchain -> confirmed / NORMAL
    rpcReceipt = { status: 1, blockNumber: 10, blockHash: '0xblk' };
    rpcHead = 11;
    onChainMode = 0n;
    const done = await postToRealGov('confirm', { operationId: OP_ID, txHash: TX_HASH });
    assert.equal(done.success, true);
    assert.equal(done.state, 'confirmed');
    assert.equal(done.mode, 'NORMAL');
  }

  console.log('PASS: 7/7 bloques + integración real runV6Activation <-> v6ModeGovernance.createGovernance verificados (CODEX-246).');
}

run().catch((err) => {
  console.error('FAIL check-v6-mode-activation:', err);
  process.exit(1);
});
