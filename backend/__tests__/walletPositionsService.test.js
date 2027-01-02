'use strict';

const { Interface, zeroPadValue } = require('ethers');
const {
  getRedCommitmentsForUser,
  getBluePositionsForUser
} = require('../src/services/walletPositionsService');

const WALLET = '0x89902e67aa4b89d153b2772d099cd39e0937ab34';
const RED_ADDR = '0x1111111111111111111111111111111111111111';
const LEDGER_ADDR = '0x2222222222222222222222222222222222222222';
const BLUE_ADDR = '0x3333333333333333333333333333333333333333';
const TERMS_ADDR = '0x4444444444444444444444444444444444444444';

const CONFIG = {
  chainId: '11155420',
  epoch: 'V6_DEMO',
  fingerprint: 'fp-demo-v6',
  startBlock: 53900000,
  contracts: {
    RedTokenV6: RED_ADDR,
    CommitmentLedger: LEDGER_ADDR,
    BlueTokenV6: BLUE_ADDR,
    SaleTermsV61: TERMS_ADDR
  }
};

const RED_IFACE = new Interface(['function balanceOf(address) view returns (uint256)']);
const LEDGER_IFACE = new Interface([
  'function outstanding(address) view returns (uint256)',
  'function matured(address) view returns (uint256)',
  'function firstLotId(address) view returns (uint256)',
  'function lot(address,uint256) view returns (uint256 dueAt, uint256 amount, uint256 fee, uint256 margin, bool active)',
  'event CommitmentCreated(address indexed account, uint256 indexed lotId, uint256 amount, uint256 dueAt, uint256 fee, uint256 margin)'
]);
const BLUE_IFACE = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function availableBalanceOf(address) view returns (uint256)',
  'function lockedBalanceOf(address) view returns (uint256)',
  'function strictLockedBalanceOf(address) view returns (uint256)',
  'function parkingLotsCount(address) view returns (uint256)',
  'function parkingHead(address) view returns (uint256)',
  'function parkingLots(address,uint256) view returns (uint256 remaining, uint256 releaseAt)'
]);

function makeCreatedLog(wallet, lotId) {
  const encoded = LEDGER_IFACE.encodeEventLog(
    LEDGER_IFACE.getEvent('CommitmentCreated'),
    [wallet, BigInt(lotId), 1n, 1n, 0n, 0n]
  );
  return { address: LEDGER_ADDR, topics: encoded.topics, data: encoded.data };
}

function makeProvider({
  nowSec,
  redBal = 0n,
  outstanding = 0n,
  matured = 0n,
  firstLotId = 0n,
  redLots = {},
  accountLogLotIds = null,
  failLogs = false,
  blueTotal = 0n,
  blueAvail = 0n,
  blueLocked = 0n,
  blueStrict = 0n,
  parkingHead = 0n,
  parkingCount = 0n,
  parkingLots = {}
}) {
  const block = { number: 54000000, hash: '0x' + 'aa'.repeat(32), timestamp: nowSec };
  const queriedLotIds = [];
  return {
    queriedLotIds,
    getNetwork: async () => ({ chainId: 11155420n }),
    getBlock: async () => block,
    getLogs: async (filter) => {
      expect(filter.address.toLowerCase()).toBe(LEDGER_ADDR.toLowerCase());
      expect(filter.topics[1].toLowerCase()).toBe(zeroPadValue(WALLET, 32).toLowerCase());
      if (failLogs) throw new Error('RPC log range error');
      const ids = accountLogLotIds ?? Object.keys(redLots);
      return ids.map((id) => makeCreatedLog(WALLET, id));
    },
    send: async (method, params) => {
      expect(method).toBe('eth_call');
      const [{ to, data }, blockTag] = params;
      expect(blockTag).toEqual({ blockHash: block.hash, requireCanonical: true });
      const addr = to.toLowerCase();
      if (addr === RED_ADDR.toLowerCase()) {
        return RED_IFACE.encodeFunctionResult('balanceOf', [redBal]);
      }
      if (addr === LEDGER_ADDR.toLowerCase()) {
        const parsed = LEDGER_IFACE.parseTransaction({ data });
        if (parsed.name === 'outstanding') return LEDGER_IFACE.encodeFunctionResult('outstanding', [outstanding]);
        if (parsed.name === 'matured') return LEDGER_IFACE.encodeFunctionResult('matured', [matured]);
        if (parsed.name === 'firstLotId') return LEDGER_IFACE.encodeFunctionResult('firstLotId', [firstLotId]);
        if (parsed.name === 'lot') {
          const lotId = parsed.args[1].toString();
          queriedLotIds.push(lotId);
          const row = redLots[lotId] || [0n, 0n, 0n, 0n, false];
          return LEDGER_IFACE.encodeFunctionResult('lot', row);
        }
      }
      if (addr === BLUE_ADDR.toLowerCase()) {
        const parsed = BLUE_IFACE.parseTransaction({ data });
        if (parsed.name === 'balanceOf') return BLUE_IFACE.encodeFunctionResult('balanceOf', [blueTotal]);
        if (parsed.name === 'availableBalanceOf') return BLUE_IFACE.encodeFunctionResult('availableBalanceOf', [blueAvail]);
        if (parsed.name === 'lockedBalanceOf') return BLUE_IFACE.encodeFunctionResult('lockedBalanceOf', [blueLocked]);
        if (parsed.name === 'strictLockedBalanceOf') return BLUE_IFACE.encodeFunctionResult('strictLockedBalanceOf', [blueStrict]);
        if (parsed.name === 'parkingLotsCount') return BLUE_IFACE.encodeFunctionResult('parkingLotsCount', [parkingCount]);
        if (parsed.name === 'parkingHead') return BLUE_IFACE.encodeFunctionResult('parkingHead', [parkingHead]);
        if (parsed.name === 'parkingLots') {
          const idx = parsed.args[1].toString();
          const row = parkingLots[idx] || [0n, 0n];
          return BLUE_IFACE.encodeFunctionResult('parkingLots', row);
        }
      }
      throw new Error(`Unexpected eth_call to ${to}`);
    }
  };
}

function makePool(wallet = WALLET, historyRows = [], { failHistory = false } = {}) {
  return {
    query: jest.fn(async (sql, params) => {
      if (sql.includes('FROM users WHERE id = $1')) {
        expect(params).toEqual([7]);
        return { rows: [{ web3_wallet_address: wallet }] };
      }
      if (failHistory) {
        throw new Error('DB timeout on history');
      }
      expect(sql).toContain('FROM chain_operations o');
      expect(params[0]).toBe('11155420');
      expect(params[1]).toBe('fp-demo-v6');
      expect(params[2]).toBe(7);
      return { rows: historyRows };
    })
  };
}

describe('walletPositionsService (Fase 3 + CODEX-381)', () => {
  const nowSec = Math.floor(Date.now() / 1000);

  test('rechaza con 401 si no hay sesión válida', async () => {
    await expect(getRedCommitmentsForUser(makePool(), {})).rejects.toMatchObject({ status: 401 });
    await expect(getBluePositionsForUser(makePool(), null)).rejects.toMatchObject({ status: 401 });
  });

  test('sin billetera devuelve hasWallet=false y reconciledExact=false sin lectura de cadena', async () => {
    const red = await getRedCommitmentsForUser(makePool(null), { userId: 7 });
    expect(red.hasWallet).toBe(false);
    expect(red.reconciledExact).toBe(false);
    expect(red.totalRed).toBeNull();

    const blue = await getBluePositionsForUser(makePool(null), { userId: 7 });
    expect(blue.hasWallet).toBe(false);
    expect(blue.reconciledExact).toBe(false);
    expect(blue.totalBlue).toBeNull();
  });

  test('RED descubre solo lotes propios dispersos (IDs 250 y 251 globales), pagina y filtra ventas 100% BLUE', async () => {
    const provider = makeProvider({
      nowSec,
      redBal: 75_000000n,
      outstanding: 75_000000n,
      matured: 25_000000n,
      firstLotId: 250n,
      accountLogLotIds: ['250', '251'],
      redLots: {
        '250': [BigInt(nowSec - 3600), 25_000000n, 0n, 0n, true],
        '251': [BigInt(nowSec + 86400 * 15), 50_000000n, 0n, 0n, true]
      }
    });
    const pool = makePool(WALLET, [
      {
        operation_id: '11111111-2222-4333-8444-555555555555',
        kind: 'marketplace',
        tx_hash: '0x' + 'bb'.repeat(32),
        settled_at: new Date(nowSec * 1000).toISOString(),
        publication_id: 99,
        concept: 'Servicio de diseño',
        counterparty_username: 'Test7',
        mp_red_units: '25000000'
      },
      {
        operation_id: '22222222-2222-4333-8444-555555555555',
        kind: 'sale',
        tx_hash: '0x' + 'dd'.repeat(32),
        settled_at: new Date((nowSec - 100) * 1000).toISOString(),
        publication_id: 100,
        concept: 'Compra mixta (20 BLUE + 30 RED)',
        counterparty_username: 'Test7',
        sale_red_units: '30000000',
        sale_extra_days: '0'
      },
      {
        operation_id: '33333333-2222-4333-8444-555555555555',
        kind: 'sale',
        tx_hash: '0x' + 'ee'.repeat(32),
        settled_at: new Date((nowSec - 200) * 1000).toISOString(),
        publication_id: 101,
        concept: 'Compra 100% con BLUE (0 RED)',
        counterparty_username: 'Test7',
        sale_red_units: '0',
        sale_extra_days: '0'
      }
    ]);

    // Página 1 (limit=1)
    const page1 = await getRedCommitmentsForUser(pool, { userId: 7 }, { provider, config: CONFIG, pagination: { offset: 0, limit: 1 } });
    expect(provider.queriedLotIds).toEqual(['250', '251']); // Cero consultas a IDs ajenos 1..249
    expect(page1.blockHash).toBe('0x' + 'aa'.repeat(32));
    expect(page1.reconciledExact).toBe(true);
    expect(page1.lots.map((l) => l.id)).toEqual(['250']);
    expect(page1.pagination).toEqual({ offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 });
    expect(page1.historyStatus).toBe('ok');
    expect(page1.history).toHaveLength(2);
    expect(page1.history[1].amount).toBe('30.0');

    // Página 2 (offset=1, limit=1)
    const page2 = await getRedCommitmentsForUser(pool, { userId: 7 }, { provider, config: CONFIG, pagination: { offset: 1, limit: 1 } });
    expect(page2.lots.map((l) => l.id)).toEqual(['251']);
    expect(page2.pagination).toEqual({ offset: 1, limit: 1, total: 2, hasMore: false, nextOffset: null });
  });

  test('RED con fallo parcial en getLogs conserva firstLotId y marca reconciledExact=false con unenumeratedRed exacto', async () => {
    const provider = makeProvider({
      nowSec,
      redBal: 75_000000n,
      outstanding: 75_000000n,
      matured: 25_000000n,
      firstLotId: 250n,
      failLogs: true,
      redLots: {
        '250': [BigInt(nowSec - 3600), 25_000000n, 0n, 0n, true],
        '251': [BigInt(nowSec + 86400 * 15), 50_000000n, 0n, 0n, true]
      }
    });

    const res = await getRedCommitmentsForUser(makePool(), { userId: 7 }, { provider, config: CONFIG });
    expect(res.lots.map((l) => l.id)).toEqual(['250']);
    expect(res.reconciledExact).toBe(false);
    expect(res.unenumeratedRed).toBe('50.0');
  });

  test('fallo SQL de historial reporta historyStatus=unavailable sin perder saldos on-chain verificados', async () => {
    const provider = makeProvider({
      nowSec,
      redBal: 25_000000n,
      outstanding: 25_000000n,
      matured: 0n,
      firstLotId: 10n,
      accountLogLotIds: ['10'],
      redLots: {
        '10': [BigInt(nowSec + 86400), 25_000000n, 0n, 0n, true]
      },
      blueTotal: 40_000000n,
      blueAvail: 40_000000n,
      blueLocked: 0n
    });

    const red = await getRedCommitmentsForUser(makePool(WALLET, [], { failHistory: true }), { userId: 7 }, { provider, config: CONFIG });
    expect(red.reconciledExact).toBe(true);
    expect(red.totalRed).toBe('25.0');
    expect(red.historyStatus).toBe('unavailable');
    expect(red.historyError).toBeTruthy();
    expect(red.history).toEqual([]);

    const blue = await getBluePositionsForUser(makePool(WALLET, [], { failHistory: true }), { userId: 7 }, { provider, config: CONFIG });
    expect(blue.reconciledExact).toBe(true);
    expect(blue.totalBlue).toBe('40.0');
    expect(blue.historyStatus).toBe('unavailable');
    expect(blue.historyError).toBeTruthy();
    expect(blue.history).toEqual([]);
  });

  test('RED falla cerrado (503) si RedToken != CommitmentLedger.outstanding', async () => {
    const provider = makeProvider({
      nowSec,
      redBal: 75_000000n,
      outstanding: 70_000000n,
      matured: 0n
    });
    await expect(
      getRedCommitmentsForUser(makePool(), { userId: 7 }, { provider, config: CONFIG })
    ).rejects.toMatchObject({ status: 503 });
  });

  test('BLUE concilia disponible + parking + plazo estricto y ordena parking por liberación', async () => {
    const provider = makeProvider({
      nowSec,
      blueTotal: 120_500000n,
      blueAvail: 20_000000n,
      blueLocked: 100_500000n,
      blueStrict: 10_500000n,
      parkingHead: 1n,
      parkingCount: 4n,
      parkingLots: {
        '1': [40_000000n, BigInt(nowSec + 86400 * 10)],
        '2': [50_000000n, BigInt(nowSec + 86400 * 3)],
        '3': [15_000000n, BigInt(nowSec - 100)]
      }
    });
    const pool = makePool(WALLET, [
      {
        operation_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        kind: 'sale',
        tx_hash: '0x' + 'cc'.repeat(32),
        settled_at: new Date(nowSec * 1000).toISOString(),
        publication_id: 55,
        concept: 'Venta rápida',
        counterparty_username: 'Test5',
        sale_net_units: '50000000',
        sale_extra_days: '0'
      }
    ]);

    const res = await getBluePositionsForUser(pool, { userId: 7 }, { provider, config: CONFIG });
    expect(res.totalBlue).toBe('120.5');
    expect(res.availableBlue).toBe('20.0');
    expect(res.ordinaryParkingBlue).toBe('90.0');
    expect(res.strictLockedBlue).toBe('10.5');
    expect(res.reconciledExact).toBe(true);
    expect(res.parkingLots.map((l) => l.index)).toEqual(['2', '1']);
    expect(res.historyStatus).toBe('ok');
    expect(res.history).toHaveLength(1);
    expect(res.history[0].amount).toBe('50.0');
  });

  test('BLUE falla cerrado (503) si available + locked != total', async () => {
    const provider = makeProvider({
      nowSec,
      blueTotal: 100_000000n,
      blueAvail: 20_000000n,
      blueLocked: 50_000000n
    });
    await expect(
      getBluePositionsForUser(makePool(), { userId: 7 }, { provider, config: CONFIG })
    ).rejects.toMatchObject({ status: 503 });
  });

  test('BLUE con 51 lotes activos pagina a 50 + 1 usando atBlock consistente y rechaza atBlock inválido con 400', async () => {
    const parkingLots = {};
    for (let i = 0; i < 51; i++) {
      parkingLots[String(i)] = [1_000000n, BigInt(nowSec + 86400 * (i + 1))];
    }
    const provider = makeProvider({
      nowSec,
      blueTotal: 51_000000n,
      blueAvail: 0n,
      blueLocked: 51_000000n,
      blueStrict: 0n,
      parkingHead: 0n,
      parkingCount: 51n,
      parkingLots
    });

    const page1 = await getBluePositionsForUser(makePool(), { userId: 7 }, { provider, config: CONFIG });
    expect(page1.reconciledExact).toBe(true);
    expect(page1.parkingLots).toHaveLength(50);
    expect(page1.pagination).toEqual({ offset: 0, limit: 50, total: 51, hasMore: true, nextOffset: 50 });

    const page2 = await getBluePositionsForUser(
      makePool(),
      { userId: 7 },
      { provider, config: CONFIG, pagination: { offset: 50, limit: 50, atBlock: page1.blockNumber } }
    );
    expect(page2.blockNumber).toBe(page1.blockNumber);
    expect(page2.blockHash).toBe(page1.blockHash);
    expect(page2.parkingLots).toHaveLength(1);
    expect(page2.parkingLots[0].index).toBe('50');
    expect(page2.pagination).toEqual({ offset: 50, limit: 50, total: 51, hasMore: false, nextOffset: null });

    await expect(
      getBluePositionsForUser(makePool(), { userId: 7 }, { provider, config: CONFIG, pagination: { atBlock: -5 } })
    ).rejects.toMatchObject({ status: 400 });
  });
});
