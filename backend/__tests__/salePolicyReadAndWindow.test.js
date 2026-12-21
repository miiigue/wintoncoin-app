'use strict';

const { keccak256, Interface } = require('ethers');
const { readPolicy, policyPlan } = require('../src/services/salePolicy');

const OWNER_ADDR = '0x7d2C6c16EDe986a8bea0204A9824b4C264256C77';

const SALE_TERMS_ADDR = '0xf7f46D29843738797787CCDCbc00024700938ec0';
const PROTOCOL_CONFIG_ADDR = '0x56671756f39E078B84f7403028Ff83cA67D4f05C';
const SETTLER_ADDR = '0x78992e52508B4094Eb487c0540FB1E25C397E1F5';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const FAKE_CODE = '0x6001600055';
const FAKE_HASH = keccak256(FAKE_CODE);

const termIface = new Interface([
  'function owner() view returns(address)',
  'function settler() view returns(address)',
  'function sellerFeeBps() view returns(uint16)',
  'function stepBps() view returns(uint16)',
  'function ceilingBps() view returns(uint16)',
  'function capBps() view returns(uint16)',
  'function routeToReserve() view returns(bool)',
  'function reserve() view returns(address)',
  'function pending() view returns(address settler,uint16 fee,uint16 cap,uint48 eta,address reserve,uint16 step,uint16 ceiling,bool route)',
  'function proposeTermPolicy(address,uint16,uint16,uint16,uint16,address,bool)'
]);

const cfgIface = new Interface([
  'function owner() view returns(address)',
  'function activeConfig() view returns(uint128 maximum,uint48 duration,uint16 fee)',
  'function pendingConfig() view returns(uint128 maximum,uint48 duration,uint16 fee)',
  'function pendingUnlockAt() view returns(uint48)',
  'function cancelConfig()'
]);

function makeConfig() {
  return {
    epoch: 'V6_DEMO',
    chainId: '11155420',
    contracts: {
      SaleTermsV61: SALE_TERMS_ADDR,
      ProtocolConfig: PROTOCOL_CONFIG_ADDR
    },
    manifest: {
      saleOperator: SETTLER_ADDR,
      contracts: {
        SaleTermsV61: SALE_TERMS_ADDR,
        ProtocolConfig: PROTOCOL_CONFIG_ADDR
      },
      codeHashes: {
        SaleTermsV61: FAKE_HASH,
        ProtocolConfig: FAKE_HASH
      }
    }
  };
}

function makeProvider({
  blockNumber = 53035000,
  blockTimestamp = 1798000000,
  salePendingEta = 0,
  activeFeeBps = 500,
  pendingFeeBps = 0,
  pendingUnlockAt = 0,
  failOnMethod = null
} = {}) {
  return {
    getCode: async () => FAKE_CODE,
    getBlockNumber: async () => blockNumber,
    getBlock: async () => ({ number: blockNumber, timestamp: blockTimestamp }),
    call: async ({ to, data }) => {
      const target = String(to).toLowerCase();
      if (target === SALE_TERMS_ADDR.toLowerCase()) {
        const parsed = termIface.parseTransaction({ data });
        if (failOnMethod === parsed.name) throw new Error(`RPC_FAIL_${parsed.name}`);
        if (parsed.name === 'owner') return termIface.encodeFunctionResult('owner', [OWNER_ADDR]);
        if (parsed.name === 'settler') return termIface.encodeFunctionResult('settler', [SETTLER_ADDR]);
        if (parsed.name === 'proposeTermPolicy') return '0x';
        if (parsed.name === 'sellerFeeBps') return termIface.encodeFunctionResult('sellerFeeBps', [400]);
        if (parsed.name === 'stepBps') return termIface.encodeFunctionResult('stepBps', [200]);
        if (parsed.name === 'ceilingBps') return termIface.encodeFunctionResult('ceilingBps', [2000]);
        if (parsed.name === 'capBps') return termIface.encodeFunctionResult('capBps', [10000]);
        if (parsed.name === 'routeToReserve') return termIface.encodeFunctionResult('routeToReserve', [false]);
        if (parsed.name === 'reserve') return termIface.encodeFunctionResult('reserve', [ZERO_ADDR]);
        if (parsed.name === 'pending') {
          return termIface.encodeFunctionResult('pending', [
            salePendingEta > 0 ? SETTLER_ADDR : ZERO_ADDR,
            salePendingEta > 0 ? 400 : 0,
            salePendingEta > 0 ? 10000 : 0,
            salePendingEta,
            ZERO_ADDR,
            salePendingEta > 0 ? 200 : 0,
            salePendingEta > 0 ? 2000 : 0,
            false
          ]);
        }
      }
      if (target === PROTOCOL_CONFIG_ADDR.toLowerCase()) {
        const parsed = cfgIface.parseTransaction({ data });
        if (failOnMethod === parsed.name) throw new Error(`RPC_FAIL_${parsed.name}`);
        if (parsed.name === 'owner') return cfgIface.encodeFunctionResult('owner', [OWNER_ADDR]);
        if (parsed.name === 'cancelConfig') return '0x';
        if (parsed.name === 'activeConfig') return cfgIface.encodeFunctionResult('activeConfig', [1000000n, 30 * 86400, activeFeeBps]);
        if (parsed.name === 'pendingConfig') return cfgIface.encodeFunctionResult('pendingConfig', [1000000n, 30 * 86400, pendingFeeBps]);
        if (parsed.name === 'pendingUnlockAt') return cfgIface.encodeFunctionResult('pendingUnlockAt', [pendingUnlockAt]);
      }
      throw new Error(`Unexpected call to ${to}`);
    }
  };
}

describe('salePolicy.readPolicy (CODEX-275)', () => {
  test('no genera falso pendiente cuando activeConfig es 5 % y pendingUnlockAt es 0 (sin propuesta)', async () => {
    const res = await readPolicy(makeProvider({ activeFeeBps: 500, pendingFeeBps: 0, pendingUnlockAt: 0 }), makeConfig());
    expect(res.pendingCommission).toBeNull();
    expect(res.pending).toBeNull();
    expect(res.blockTimestamp).toBe(1798000000);
  });

  test('detecta propuesta real a 0 % cuando pendingUnlockAt > 0 y calcula expiresAt (+7 días)', async () => {
    const eta = 1798000000;
    const res = await readPolicy(makeProvider({ activeFeeBps: 500, pendingFeeBps: 0, pendingUnlockAt: eta }), makeConfig());
    expect(res.pendingCommission).toEqual({
      feePct: 0,
      maximum: '1000000',
      duration: 30 * 86400,
      matchesActiveShape: true,
      eta,
      expiresAt: eta + 7 * 86400
    });
  });

  test('devuelve pending de SaleTermsV61 con eta y expiresAt (+7 días) basados en bloque', async () => {
    const eta = 1797791190;
    const res = await readPolicy(makeProvider({ blockTimestamp: eta, salePendingEta: eta }), makeConfig());
    expect(res.pending).toEqual({
      settler: SETTLER_ADDR,
      sellerFeeBps: 4,
      capBps: 100,
      stepBps: 2,
      ceilingBps: 20,
      reserve: ZERO_ADDR,
      routeToReserve: false,
      eta,
      expiresAt: eta + 7 * 86400
    });
  });

  test('falla cerrado ante error RPC en pendingUnlockAt en lugar de simular ausencia', async () => {
    await expect(
      readPolicy(makeProvider({ failOnMethod: 'pendingUnlockAt' }), makeConfig())
    ).rejects.toThrow('RPC_FAIL_pendingUnlockAt');
  });

  test('policyPlan cancelCommission permite cancelar propuesta vencida (+7 días) y rechaza si sigue vigente', async () => {
    const unlockAt = 1798000000;
    const expiredPlan = await policyPlan(
      makeProvider({ blockTimestamp: unlockAt + 7 * 86400 + 1, pendingUnlockAt: unlockAt }),
      makeConfig(),
      'cancelCommission',
      {}
    );
    expect(expiredPlan.method).toBe('cancelConfig');

    await expect(
      policyPlan(makeProvider({ blockTimestamp: unlockAt + 7 * 86400, pendingUnlockAt: unlockAt }), makeConfig(), 'cancelCommission', {})
    ).rejects.toThrow('Solo se permite cancelar una propuesta vencida');
  });

  test('policyPlan proposeSalePolicy permite reemplazar solo si la propuesta venció (+7 días) y bloquea si sigue vigente', async () => {
    const eta = 1798000000;
    const input = { seller: '4', step: '2', ceiling: '20', cap: '100', route: false };
    const replaced = await policyPlan(
      makeProvider({ blockTimestamp: eta + 7 * 86400 + 1, salePendingEta: eta }),
      makeConfig(),
      'proposeSalePolicy',
      input
    );
    expect(replaced.method).toBe('proposeTermPolicy');

    await expect(
      policyPlan(makeProvider({ blockTimestamp: eta + 7 * 86400, salePendingEta: eta }), makeConfig(), 'proposeSalePolicy', input)
    ).rejects.toThrow('Ya existe una propuesta pendiente vigente');
  });
});
