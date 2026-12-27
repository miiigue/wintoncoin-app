'use strict';

/**
 * Diagnóstico sintético local (CODEX-316 / CODEX-317).
 * Solo lectura/simulación: no conecta a RPC reales, PostgreSQL ni servicios externos.
 * Demuestra qué disparadores hacen avanzar los pasos sin firma y la proyección final
 * de `RecoverableAccounts.activationStatus()`.
 */

const { RecoverableAccounts } = require('../src/services/recoverableAccounts');

function makeFixture({ state = 'prepared', steps = [], nextStep = null, reconcileResult = { success: false, state: 'prepared' } } = {}) {
  const plan = [];
  for (let i = 0; i < steps.length; i++) {
    plan.push({ label: `Paso ${i + 1}`, userSignature: false });
  }
  if (nextStep) plan.push(nextStep);

  const row = {
    id: '11111111-1111-4111-8111-111111111111',
    chain_id: '11155420',
    user_id: 42,
    kind: 'accountActivation',
    state,
    steps,
    payload: {
      manifestHash: 'fixture-hash',
      account: '0x00000000000000000000000000000000000000ab',
      plan
    }
  };

  const svc = Object.create(RecoverableAccounts.prototype);
  svc.pool = {
    query: jest.fn(),
    connect: jest.fn()
  };
  svc.config = { chainId: '11155420', hash: 'fixture-hash' };
  svc.store = {
    get: jest.fn(async () => row),
    reconcile: jest.fn(async () => reconcileResult)
  };
  svc.activate = jest.fn(async () => ({
    success: false,
    state: 'pending',
    operationId: row.id,
    requiresSignature: false
  }));
  return { svc, row };
}

describe('Diagnóstico sintético de activación (CODEX-317)', () => {
  test('1. El procesador interno avanza un paso preparado sin firma (userSignature: false)', async () => {
    const { svc, row } = makeFixture({
      state: 'prepared',
      steps: [],
      nextStep: { label: 'Crear cuenta permanente', userSignature: false }
    });

    const res = await svc.activationStatus(42, row.id);
    expect(svc.store.reconcile).toHaveBeenCalledTimes(1);
    expect(svc.activate).toHaveBeenCalledTimes(1);
    expect(svc.activate).toHaveBeenCalledWith(42, row.id);
    expect(res.state).toBe('pending');
  });

  test('2. El procesador interno se detiene si el siguiente paso requiere firma (userSignature: true)', async () => {
    const { svc, row } = makeFixture({
      state: 'prepared',
      steps: [{ confirmed: true }],
      nextStep: { label: 'Activar recuperación', userSignature: true }
    });

    const res = await svc.activationStatus(42, row.id);
    expect(svc.store.reconcile).toHaveBeenCalledTimes(1);
    expect(svc.activate).not.toHaveBeenCalled();
    expect(res.state).toBe('prepared');
  });

  test('3. SIGNER_LOCK_BUSY (409) devuelve busy: true y retryAfterMs: 4000 sin reintento interno', async () => {
    const lockErr = Object.assign(new Error('busy'), { status: 409, code: 'SIGNER_LOCK_BUSY' });
    const { svc, row } = makeFixture({
      state: 'prepared',
      steps: [],
      nextStep: { label: 'Crear cuenta permanente', userSignature: false }
    });
    svc.store.reconcile = jest.fn(async () => { throw lockErr; });

    const res = await svc.activationStatus(42, row.id);
    expect(res.busy).toBe(true);
    expect(res.code).toBe('SIGNER_LOCK_BUSY');
    expect(res.retryAfterMs).toBe(4000);
    expect(res.requiresSignature).toBe(false);
    expect(svc.activate).not.toHaveBeenCalled();
  });
});

// Sin HTTP ni conexiones externas. Se usa el planificador real y se simulan
// los límites de E/S (persistencia, lecturas blockchain y servicio de crédito).
jest.mock('../src/services/creditPolicyJobs', () => ({ enqueueUserSync: jest.fn() }));
jest.mock('../src/services/creditScoringService', () => ({ syncCreditLimitOnChain: jest.fn(async () => {}) }));

describe('Continuación de activaciones sin depender del navegador', () => {
  const deployment = require('../src/services/marketplaceDeployment');
  const signing = require('../src/services/safeExecution');
  const policy = require('../src/services/safeAccountPolicy');
  const { enqueueUserSync } = require('../src/services/creditPolicyJobs');
  const { syncCreditLimitOnChain } = require('../src/services/creditScoringService');
  let follow;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.replaceProperty(process, 'env', {
      ...process.env, IS_DEMO_ENV: 'true', WINTON_ENVIRONMENT_ID: 'demo'
    });
    jest.spyOn(deployment, 'configuration').mockReturnValue({ epoch: 'V6_DEMO', chainId: '11155420' });
    follow = require('../src/services/activationFollow');
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test('el paso de fábrica solo se patrocina si coincide con la operación vigente', async () => {
    const { Interface } = require('ethers');
    const to = '0x0000000000000000000000000000000000000011';
    const other = '0x0000000000000000000000000000000000000022';
    const data = new Interface(['function createSigner(uint256,uint256,uint176)'])
      .encodeFunctionData('createSigner', [1, 2, 3]);
    const { svc, row } = makeFixture({ nextStep: { to, data, value: '0' } });
    svc.config.contracts = { passkeyFactory: { address: to }, factory: { address: other } };
    svc.store.authorize = jest.fn(async (id, user, build) => build(row));
    jest.spyOn(policy, 'validateInfrastructure').mockResolvedValue(true);
    const sponsor = jest.spyOn(signing, 'sponsoredStep').mockResolvedValue('simulated');
    const activate = () => RecoverableAccounts.prototype.activate.call(svc, 42, row.id);
    await expect(activate()).resolves.toEqual(['simulated']);
    row.payload.plan[0].to = other;
    await expect(activate()).rejects.toMatchObject({ status: 409 });
    expect(sponsor).toHaveBeenCalledTimes(1);
  });

  test('consultar una firma pendiente prepara la autorización sin enviarla', async () => {
    const { svc, row } = makeFixture({ nextStep:{label:'Respaldo',userSignature:true} });
    jest.spyOn(signing,'quote').mockResolvedValue({hash:'simulated'});
    await expect(svc.readActivation(42,row.id)).resolves.toMatchObject({
      requiresSignature:true,authorization:{hash:'simulated'}
    });
    expect(svc.activate).not.toHaveBeenCalled();
    expect(svc.store.reconcile).not.toHaveBeenCalled();
  });

  test('un recibo sin asociación activa aún no aparece como éxito', async () => {
    const { svc, row } = makeFixture({state:'confirmed'});
    const account={state:'prepared',address:row.payload.account};
    jest.spyOn(signing,'account').mockResolvedValue(account);
    await expect(svc.readActivation(42,row.id)).resolves.toMatchObject({success:false,state:'pending'});
    account.state='active';
    await expect(svc.readActivation(42,row.id)).resolves.toMatchObject({success:true,state:'confirmed'});
    expect(svc.store.reconcile).not.toHaveBeenCalled();
  });

  test('un reintento automático no acepta una migración concurrente',async()=>{
    const {svc,row}=makeFixture({state:'confirmed'});
    row.payload.legacyPlan={};
    jest.spyOn(policy,'validateInfrastructure').mockResolvedValue(true);
    const result=await RecoverableAccounts.prototype.activate.call(svc,42,row.id);
    expect(result).toMatchObject({requiresSignature:true,migration:true,success:false});
    expect(svc.pool.query).not.toHaveBeenCalled();
  });

  test('el seguimiento no se inicia con un entorno ambiguo', () => {
    const { svc, row } = makeFixture();
    delete process.env.IS_DEMO_ENV;
    expect(follow.wake(svc, 42, row.id)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('consultar un paso automático desde el navegador no envía ni reconcilia', async () => {
    const { svc, row } = makeFixture({ nextStep: { label: 'Registrar dispositivo', userSignature: false } });
    jest.spyOn(signing, 'account').mockResolvedValue({ state: 'prepared', address: row.payload.account });
    const result = await svc.readActivation(42, row.id);
    expect(result.success).toBe(false);
    expect(result.requiresSignature).toBe(false);
    expect(svc.activate).not.toHaveBeenCalled();
    expect(svc.store.reconcile).not.toHaveBeenCalled();
  });

  test('sin GET, dos avisos concurrentes y un bloqueo transitorio producen un solo avance', async () => {
    const { svc, row } = makeFixture({ nextStep: { label: 'Registrar dispositivo', userSignature: false } });
    svc.store.reconcile.mockRejectedValueOnce(Object.assign(new Error('busy'), {
      status: 409, code: 'SIGNER_LOCK_BUSY'
    }));
    svc.activate.mockImplementation(async () => {
      row.state = 'pending';
      return { state: 'pending', pending: true, success: false };
    });
    follow.wake(svc, 42, row.id);
    follow.wake(svc, 42, row.id);
    await jest.advanceTimersByTimeAsync(3999);
    expect(svc.store.reconcile).toHaveBeenCalledTimes(1);
    expect(svc.activate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(101);
    expect(svc.activate).toHaveBeenCalledTimes(1);
    row.state = 'prepared';
    row.steps.push({ confirmed: true });
    row.payload.plan.push({ label: 'Activar recuperación', userSignature: true });
    svc.store.reconcile.mockResolvedValue({ state: 'prepared', requiresSignature: true });
    jest.spyOn(signing, 'quote').mockResolvedValue({ hash: 'fake' });
    await jest.advanceTimersByTimeAsync(5000);
    expect(svc.store.reconcile).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(60000);
    expect(svc.store.reconcile).toHaveBeenCalledTimes(3);
    expect(svc.activate).toHaveBeenCalledTimes(1);
  });

  test('tras reinicio, el ciclo de recuperación termina una cuenta confirmada sin GET y encola RED una vez', async () => {
    const { svc, row } = makeFixture({
      state: 'confirmed', steps: Array.from({ length: 4 }, () => ({ confirmed: true })),
      reconcileResult: { success: true, state: 'confirmed' }
    });
    const account = { address: row.payload.account, identity_id: 7, state: 'prepared', passkey: { owner: '0xabc' } };
    const user = { account_status: 'active', web3_wallet_address: null };
    jest.spyOn(signing, 'account').mockImplementation(async () => ({ ...account }));
    jest.spyOn(policy, 'validateAccount').mockResolvedValue({ getOwners: async () => ['0xabc'] });
    const client = { release: jest.fn(), query: jest.fn(async (sql) => {
      if (/SELECT .*FROM users/i.test(sql)) return { rows: [{ ...user }] };
      if (/SELECT .*FROM smart_accounts/i.test(sql)) return { rows: [{ ...account }] };
      if (/UPDATE users/i.test(sql)) user.web3_wallet_address = account.address;
      if (/UPDATE smart_accounts/i.test(sql)) account.state = 'active';
      return { rows: [], rowCount: 1 };
    }) };
    svc.pool.connect.mockResolvedValue(client);
    svc.pool.query.mockResolvedValue({ rows: [{ id: row.id, user_id: 42 }] });
    await follow.recover(svc.pool, svc);
    await jest.advanceTimersByTimeAsync(500);
    expect(account.state).toBe('active');
    expect(user.web3_wallet_address).toBe(account.address);
    // Una lectura atrasada vuelve a entregar la misma fila ya procesada.
    await jest.advanceTimersByTimeAsync(20000);
    await follow.recover(svc.pool, svc);
    await jest.advanceTimersByTimeAsync(500);
    expect(enqueueUserSync).toHaveBeenCalledTimes(1);
    expect(enqueueUserSync).toHaveBeenCalledWith(client, 42, 'WALLET_ACTIVATED');
    expect(syncCreditLimitOnChain).toHaveBeenCalledTimes(1);
    expect(svc.activate).not.toHaveBeenCalled();
  });
});
