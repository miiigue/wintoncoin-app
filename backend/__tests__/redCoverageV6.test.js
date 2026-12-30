'use strict';

/**
 * backend/__tests__/redCoverageV6.test.js
 * Pruebas unitarias y de integración del desglose de cobertura de compromiso RED V6
 * (`classifyCoverage` en `redCoverageV6.js`, `getUserAuditDetailedV6` en `v6ChainBridge.js`
 * y preservación de campos en `applyTaskReserveToCredit` de `publicationService.js`).
 *
 * Verifica:
 * - Los 4 estados canónicos: `current`, `awaiting_burn`, `covered_fifo`, `uncovered`.
 * - Exposición exacta de `coveredByBlue`, `coveredByFifo`, `maturedRed` y `uncoveredRed`
 *   con el formato decimal de 6 decimales de `ethers.formatUnits(..., 6)`.
 * - Invariante contable en BigInt: `coveredByBlue + coveredByFifo + uncoveredRed === maturedRed`.
 * - Comportamiento fail-closed ante datos ausentes, corruptos o fallo RPC (sin fabricar ceros).
 */

const { AbiCoder, Interface, parseUnits } = require('ethers');
const { classifyCoverage } = require('../src/services/redCoverageV6');
const { getUserAuditDetailedV6 } = require('../src/services/v6ChainBridge');
const { applyTaskReserveToCredit } = require('../src/services/publicationService');

const coder = AbiCoder.defaultAbiCoder();
const WALLET = '0x' + '9'.repeat(40);
const CONTRACTS = Object.fromEntries(
  [
    'USDT',
    'BlueTokenV6',
    'RedTokenV6',
    'CommitmentLedger',
    'CollateralVaultV6',
    'RiskRegistry',
    'PaymentEngine',
    'ProtocolModeController',
    'ProtocolConfig',
    'ExchangeRouter',
    'ProtocolTreasuryV6',
    'ExchangeConfig'
  ].map((name, idx) => [name, '0x' + String(idx + 1).padStart(40, '0')])
);

/**
 * Construye un proveedor RPC simulado anclado a bloque canónico para probar
 * `getUserAuditDetailedV6` sin dependencias externas.
 */
function buildMockProvider(stateOverrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const state = {
    red: 100_000_000n,
    outstanding: 100_000_000n,
    matured: 0n,
    blue: 0n,
    blueLocked: 0n,
    usdt: 0n,
    collateral: 0n,
    free: 0n,
    reserved: 0n,
    feeBps: 0n,
    automatic: true,
    creditLimit: 200_000_000n,
    level: 2,
    kyc: true,
    required: 0n,
    firstLotId: 0n,
    lotDueAt: BigInt(now - 3600),
    lotAmount: 100_000_000n,
    blockHash: '0x' + 'b'.repeat(64),
    failRpc: false,
    ...stateOverrides
  };

  return {
    getNetwork: async () => ({ chainId: 11155420n }),
    getBlock: async () => {
      if (state.failRpc) throw new Error('RPC no disponible');
      return { number: 200, timestamp: now - 5, hash: state.blockHash };
    },
    send: async (method, [tx, blockSpec]) => {
      if (state.failRpc) throw new Error('RPC no disponible');
      expect(method).toBe('eth_call');
      expect(blockSpec.requireCanonical).toBe(true);

      const to = tx.to.toLowerCase();
      const selector = tx.data.slice(0, 10);

      if (to === CONTRACTS.USDT.toLowerCase()) {
        return coder.encode(['uint256'], [state.usdt]);
      }
      if (to === CONTRACTS.BlueTokenV6.toLowerCase()) {
        const balanceOfSel = new Interface(['function balanceOf(address)']).getFunction('balanceOf').selector;
        if (selector === balanceOfSel) return coder.encode(['uint256'], [state.blue]);
        return coder.encode(['uint256'], [state.blueLocked]);
      }
      if (to === CONTRACTS.ExchangeConfig.toLowerCase()) {
        return coder.encode(['uint16'], [state.feeBps]);
      }
      if (to === CONTRACTS.RedTokenV6.toLowerCase()) {
        return coder.encode(['uint256'], [state.red]);
      }
      if (to === CONTRACTS.CommitmentLedger.toLowerCase()) {
        const iface = new Interface([
          'function outstanding(address) view returns (uint256)',
          'function matured(address) view returns (uint256)',
          'function firstLotId(address) view returns (uint256)',
          'function lot(address,uint256) view returns (uint256,uint256,uint256,uint256,bool)'
        ]);
        if (selector === iface.getFunction('outstanding').selector) return coder.encode(['uint256'], [state.outstanding]);
        if (selector === iface.getFunction('matured').selector) return coder.encode(['uint256'], [state.matured]);
        if (selector === iface.getFunction('firstLotId').selector) return coder.encode(['uint256'], [state.firstLotId]);
        return coder.encode(['uint256', 'uint256', 'uint256', 'uint256', 'bool'], [state.lotDueAt, state.lotAmount, 0n, 0n, true]);
      }
      if (to === CONTRACTS.CollateralVaultV6.toLowerCase()) {
        const iface = new Interface([
          'function collateralBalance(address) view returns (uint256)',
          'function freeCollateral(address) view returns (uint256)',
          'function exchangeReserved(address) view returns (uint256)',
          'function automaticExchangeCollateral(address) view returns (bool)'
        ]);
        if (selector === iface.getFunction('collateralBalance').selector) return coder.encode(['uint256'], [state.collateral]);
        if (selector === iface.getFunction('freeCollateral').selector) return coder.encode(['uint256'], [state.free]);
        if (selector === iface.getFunction('exchangeReserved').selector) return coder.encode(['uint256'], [state.reserved]);
        return coder.encode(['bool'], [state.automatic]);
      }
      if (to === CONTRACTS.RiskRegistry.toLowerCase()) {
        return coder.encode(['tuple(uint128,uint8,bool)'], [[state.creditLimit, state.level, state.kyc]]);
      }
      if (to === CONTRACTS.PaymentEngine.toLowerCase()) {
        return coder.encode(['uint256'], [state.required]);
      }
      if (to === CONTRACTS.ProtocolConfig.toLowerCase()) {
        return coder.encode(['tuple(uint128,uint48,uint16)'], [[100_000_000_000n, 2_592_000, 500]]);
      }
      throw new Error(`Contrato inesperado: ${to}`);
    }
  };
}

describe('redCoverageV6.classifyCoverage', () => {
  test('estado current: sin compromiso RED vencido', () => {
    const result = classifyCoverage({
      matured: 0n,
      eligible: 50_000_000n,
      reserved: 25_000_000n,
      feeBps: 100n
    });

    expect(result).toEqual({
      settlementState: 'current',
      hasMatured: false,
      isDelinquent: false,
      maturedRed: '0.0',
      coveredByBlue: '0.0',
      coveredByFifo: '0.0',
      uncoveredRed: '0.0',
      exchangeFeeBps: '100'
    });
  });

  test('estado awaiting_burn: 100 RED vencidos y 100 BLUE elegibles se cubren 100% con BLUE sin intercambio FIFO', () => {
    const result = classifyCoverage({
      matured: 100_000_000n,
      eligible: 100_000_000n,
      reserved: 0n,
      feeBps: 0n
    });

    expect(result).toEqual({
      settlementState: 'awaiting_burn',
      hasMatured: true,
      isDelinquent: false,
      maturedRed: '100.0',
      coveredByBlue: '100.0',
      coveredByFifo: '0.0',
      uncoveredRed: '0.0',
      exchangeFeeBps: '0'
    });
  });

  test('estado awaiting_burn: excedente de BLUE elegibles y reserva FIFO no inflan coveredByBlue ni activan FIFO', () => {
    const result = classifyCoverage({
      matured: 100_000_000n,
      eligible: 150_000_000n,
      reserved: 80_000_000n,
      feeBps: 100n
    });

    expect(result.settlementState).toBe('awaiting_burn');
    expect(result.isDelinquent).toBe(false);
    expect(result.maturedRed).toBe('100.0');
    expect(result.coveredByBlue).toBe('100.0');
    expect(result.coveredByFifo).toBe('0.0');
    expect(result.uncoveredRed).toBe('0.0');
  });

  test('estado covered_fifo: cubierto solo con reserva FIFO (sin BLUE elegibles)', () => {
    const result = classifyCoverage({
      matured: 100_000_000n,
      eligible: 0n,
      reserved: 100_000_000n,
      feeBps: 0n
    });

    expect(result).toEqual({
      settlementState: 'covered_fifo',
      hasMatured: true,
      isDelinquent: false,
      maturedRed: '100.0',
      coveredByBlue: '0.0',
      coveredByFifo: '100.0',
      uncoveredRed: '0.0',
      exchangeFeeBps: '0'
    });
  });

  test('estado covered_fifo: cubierto combinando BLUE elegibles + reserva FIFO con comisión', () => {
    // 100 RED vencidos, 40 BLUE elegibles => residual 60 RED.
    // 61 USDT reservados con 1% (100 bps) => neto 60.39 >= 60 => covered_fifo completo.
    const result = classifyCoverage({
      matured: 100_000_000n,
      eligible: 40_000_000n,
      reserved: 61_000_000n,
      feeBps: 100n
    });

    expect(result).toEqual({
      settlementState: 'covered_fifo',
      hasMatured: true,
      isDelinquent: false,
      maturedRed: '100.0',
      coveredByBlue: '40.0',
      coveredByFifo: '60.0',
      uncoveredRed: '0.0',
      exchangeFeeBps: '100'
    });
  });

  test('estado uncovered (caso CODEX-356): 100 RED vencidos, 30 BLUE elegibles, 20 netos FIFO => 50 sin cubrir', () => {
    const result = classifyCoverage({
      matured: 100_000_000n,
      eligible: 30_000_000n,
      reserved: 20_000_000n,
      feeBps: 0n
    });

    expect(result).toEqual({
      settlementState: 'uncovered',
      hasMatured: true,
      isDelinquent: true,
      maturedRed: '100.0',
      coveredByBlue: '30.0',
      coveredByFifo: '20.0',
      uncoveredRed: '50.0',
      exchangeFeeBps: '0'
    });
  });

  test('estado uncovered con comisión FIFO y micro-unidades preserva paridad exacta de 6 decimales', () => {
    // 100.000001 RED vencidos, 30.000000 BLUE, 20.000000 FIFO a 1% (100 bps) => neto FIFO 19.800000 => 50.200001 sin cubrir
    const result = classifyCoverage({
      matured: 100_000_001n,
      eligible: 30_000_000n,
      reserved: 20_000_000n,
      feeBps: 100n
    });

    expect(result.settlementState).toBe('uncovered');
    expect(result.isDelinquent).toBe(true);
    expect(result.coveredByBlue).toBe('30.0');
    expect(result.coveredByFifo).toBe('19.8');
    expect(result.uncoveredRed).toBe('50.200001');

    const sumUnits =
      parseUnits(result.coveredByBlue, 6) +
      parseUnits(result.coveredByFifo, 6) +
      parseUnits(result.uncoveredRed, 6);
    expect(sumUnits).toBe(parseUnits(result.maturedRed, 6));
  });

  test('fail-closed: rechaza datos ausentes, null, tipos inválidos, negativos o feeBps fuera de rango', () => {
    expect(() => classifyCoverage({ matured: undefined, eligible: 0n, reserved: 0n, feeBps: 0n })).toThrow(/no verificable/i);
    expect(() => classifyCoverage({ matured: 0n, eligible: null, reserved: 0n, feeBps: 0n })).toThrow(/no verificable/i);
    expect(() => classifyCoverage({ matured: 100, eligible: 0n, reserved: 0n, feeBps: 0n })).toThrow(/no verificable/i);
    expect(() => classifyCoverage({ matured: -1n, eligible: 0n, reserved: 0n, feeBps: 0n })).toThrow(/no verificable/i);
    expect(() => classifyCoverage({ matured: 100n, eligible: 0n, reserved: 0n, feeBps: 501n })).toThrow(/fuera del rango/i);
  });
});

describe('v6ChainBridge.getUserAuditDetailedV6 + applyTaskReserveToCredit', () => {
  test('expone coveredByBlue y los 4 estados con formato decimal de 6 decimales', async () => {
    // 1. current
    const currentAudit = await getUserAuditDetailedV6({
      provider: buildMockProvider({ matured: 0n, blue: 50_000_000n, collateral: 20_000_000n, reserved: 20_000_000n }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(currentAudit.success).toBe(true);
    expect(currentAudit.credit.settlementState).toBe('current');
    expect(currentAudit.credit.maturedRed).toBe('0.0');
    expect(currentAudit.credit.coveredByBlue).toBe('0.0');
    expect(currentAudit.credit.coveredByFifo).toBe('0.0');
    expect(currentAudit.credit.uncoveredRed).toBe('0.0');

    // 2. awaiting_burn (100 RED vencidos, 100 BLUE elegibles, sin FIFO)
    const awaitingBurnAudit = await getUserAuditDetailedV6({
      provider: buildMockProvider({ matured: 100_000_000n, blue: 100_000_000n, collateral: 0n, reserved: 0n }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(awaitingBurnAudit.success).toBe(true);
    expect(awaitingBurnAudit.credit.settlementState).toBe('awaiting_burn');
    expect(awaitingBurnAudit.credit.maturedRed).toBe('100.0');
    expect(awaitingBurnAudit.credit.coveredByBlue).toBe('100.0');
    expect(awaitingBurnAudit.credit.coveredByFifo).toBe('0.0');
    expect(awaitingBurnAudit.credit.uncoveredRed).toBe('0.0');
    expect(awaitingBurnAudit.credit.isDelinquent).toBe(false);

    // 3. covered_fifo (100 RED vencidos, 40 BLUE elegibles, 60 netos FIFO)
    const coveredFifoAudit = await getUserAuditDetailedV6({
      provider: buildMockProvider({
        matured: 100_000_000n,
        blue: 40_000_000n,
        collateral: 60_000_000n,
        reserved: 60_000_000n,
        feeBps: 0n
      }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(coveredFifoAudit.success).toBe(true);
    expect(coveredFifoAudit.credit.settlementState).toBe('covered_fifo');
    expect(coveredFifoAudit.credit.maturedRed).toBe('100.0');
    expect(coveredFifoAudit.credit.coveredByBlue).toBe('40.0');
    expect(coveredFifoAudit.credit.coveredByFifo).toBe('60.0');
    expect(coveredFifoAudit.credit.uncoveredRed).toBe('0.0');
    expect(coveredFifoAudit.credit.isDelinquent).toBe(false);

    // 4. uncovered (100 RED vencidos, 30 BLUE elegibles, 20 netos FIFO => 50 sin cubrir)
    const uncoveredAudit = await getUserAuditDetailedV6({
      provider: buildMockProvider({
        matured: 100_000_000n,
        blue: 30_000_000n,
        collateral: 20_000_000n,
        reserved: 20_000_000n,
        feeBps: 0n
      }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(uncoveredAudit.success).toBe(true);
    expect(uncoveredAudit.credit.settlementState).toBe('uncovered');
    expect(uncoveredAudit.credit.maturedRed).toBe('100.0');
    expect(uncoveredAudit.credit.coveredByBlue).toBe('30.0');
    expect(uncoveredAudit.credit.coveredByFifo).toBe('20.0');
    expect(uncoveredAudit.credit.uncoveredRed).toBe('50.0');
    expect(uncoveredAudit.credit.isDelinquent).toBe(true);

    // applyTaskReserveToCredit preserva coveredByBlue y el desglose completo sin alterarlo
    const withReserve = applyTaskReserveToCredit(uncoveredAudit.credit, 5_000_000n);
    expect(withReserve.settlementState).toBe('uncovered');
    expect(withReserve.maturedRed).toBe('100.0');
    expect(withReserve.coveredByBlue).toBe('30.0');
    expect(withReserve.coveredByFifo).toBe('20.0');
    expect(withReserve.uncoveredRed).toBe('50.0');
    expect(withReserve.tasksReserved).toBe('5.0');
  });

  test('fail-closed: ante fallo RPC o balances incompatibles no fabrica ceros ni objeto credit', async () => {
    const rpcDown = await getUserAuditDetailedV6({
      provider: buildMockProvider({ failRpc: true }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(rpcDown.success).toBe(false);
    expect(rpcDown.credit).toBeUndefined();

    const inconsistent = await getUserAuditDetailedV6({
      provider: buildMockProvider({ matured: 120_000_000n, outstanding: 100_000_000n, red: 100_000_000n }),
      config: { chainId: '11155420', contracts: CONTRACTS },
      walletAddress: WALLET
    });
    expect(inconsistent.success).toBe(false);
    expect(inconsistent.credit).toBeUndefined();
    expect(inconsistent.error).toMatch(/incompatibles/i);
  });
});
