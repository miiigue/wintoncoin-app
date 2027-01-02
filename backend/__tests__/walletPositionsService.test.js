'use strict';

const { performance } = require('perf_hooks');
const { Interface, zeroPadValue } = require('ethers');
const {
  getRedCommitmentsForUser,
  getBluePositionsForUser,
  createPositionsCache
} = require('../src/services/walletPositionsService');
const { runBackfillPassForWallet } = require('../src/services/walletPositionsProjection');
const walletPositionBackfillJob = require('../src/workers/walletPositionBackfillJob');

const WALLET = '0x89902e67aa4b89d153b2772d099cd39e0937ab34';
const RED_ADDR = '0x1111111111111111111111111111111111111111';
const LEDGER_ADDR = '0x2222222222222222222222222222222222222222';
const BLUE_ADDR = '0x3333333333333333333333333333333333333333';
const TERMS_ADDR = '0x4444444444444444444444444444444444444444';
const HASH_A = '0x' + 'aa'.repeat(32);
const HASH_B = '0x' + 'bb'.repeat(32);

const CONFIG = {
  chainId: '11155420',
  epoch: 'V6_DEMO',
  fingerprint: 'fp-demo-v6',
  startBlock: 53985000,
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
  'event CommitmentCreated(address indexed account, uint256 indexed lotId, uint256 amount, uint256 dueAt, uint256 fee, uint256 margin)',
  'event CommitmentExtended(address indexed account, uint256 indexed lotId, uint256 newDueAt, uint256 addedFee, uint256 addedMargin)'
]);
const BLUE_IFACE = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function availableBalanceOf(address) view returns (uint256)',
  'function lockedBalanceOf(address) view returns (uint256)',
  'function strictLockedBalanceOf(address) view returns (uint256)',
  'function parkingLotsCount(address) view returns (uint256)',
  'function parkingHead(address) view returns (uint256)',
  'function parkingLots(address,uint256) view returns (uint256 remaining, uint256 releaseAt)',
  'event ParkingCreated(address indexed user, uint256 indexed index, uint256 amount, uint256 releaseAt)',
  'event TermCredited(address indexed user, uint256 amount, uint256 parkingAt, uint256 releaseAt)'
]);

function makeCreatedLog({ wallet = WALLET, lotId, amount, dueAt, fee = 0n, margin = 0n, txHash, logIndex = 0, blockNumber = 53999000, blockHash = HASH_A }) {
  const encoded = LEDGER_IFACE.encodeEventLog(
    LEDGER_IFACE.getEvent('CommitmentCreated'),
    [wallet, BigInt(lotId), BigInt(amount), BigInt(dueAt), BigInt(fee), BigInt(margin)]
  );
  return {
    address: LEDGER_ADDR,
    topics: encoded.topics,
    data: encoded.data,
    transactionHash: txHash,
    index: logIndex,
    blockNumber,
    blockHash
  };
}

function makeExtendedLog({ wallet = WALLET, lotId, newDueAt, addedFee, addedMargin = 0n, txHash, logIndex = 1, blockNumber = 53999500, blockHash = HASH_A }) {
  const encoded = LEDGER_IFACE.encodeEventLog(
    LEDGER_IFACE.getEvent('CommitmentExtended'),
    [wallet, BigInt(lotId), BigInt(newDueAt), BigInt(addedFee), BigInt(addedMargin)]
  );
  return {
    address: LEDGER_ADDR,
    topics: encoded.topics,
    data: encoded.data,
    transactionHash: txHash,
    index: logIndex,
    blockNumber,
    blockHash
  };
}

function makeParkingLog({ wallet = WALLET, index, amount, releaseAt, txHash, logIndex = 0, blockNumber = 53999000, blockHash = HASH_A }) {
  const encoded = BLUE_IFACE.encodeEventLog(
    BLUE_IFACE.getEvent('ParkingCreated'),
    [wallet, BigInt(index), BigInt(amount), BigInt(releaseAt)]
  );
  return {
    address: BLUE_ADDR,
    topics: encoded.topics,
    data: encoded.data,
    transactionHash: txHash,
    index: logIndex,
    blockNumber,
    blockHash
  };
}

function makeTermLog({ wallet = WALLET, amount, parkingAt, releaseAt, txHash, logIndex = 1, blockNumber = 53999100, blockHash = HASH_A }) {
  const encoded = BLUE_IFACE.encodeEventLog(
    BLUE_IFACE.getEvent('TermCredited'),
    [wallet, BigInt(amount), BigInt(parkingAt), BigInt(releaseAt)]
  );
  return {
    address: BLUE_ADDR,
    topics: encoded.topics,
    data: encoded.data,
    transactionHash: txHash,
    index: logIndex,
    blockNumber,
    blockHash
  };
}

/**
 * Simulador en memoria de PostgreSQL con soporte real para `users`, `chain_operations`,
 * `wallet_position_lot_links` y `wallet_position_sync_cursors` (permite probar
 * reorganizaciones, huérfanos y 2 instancias compartiendo `projection_version`).
 */
function makeInMemoryDb({ wallet = WALLET, historyRows = [], historyError = null } = {}) {
  const links = [];
  const cursors = new Map();

  const pool = {
    links,
    cursors,
    query: async (sql, params = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('SELECT web3_wallet_address FROM users')) {
        return { rows: [{ web3_wallet_address: wallet }] };
      }
      if (normalized.includes('FROM chain_operations o')) {
        if (historyError) throw historyError;
        return { rows: historyRows };
      }
      if (normalized.startsWith('SELECT forward_cursor_block, forward_cursor_hash, backfill_cursor_to_block')) {
        const key = params.join('|');
        const row = cursors.get(key);
        return { rows: row ? [row] : [] };
      }
      if (normalized.startsWith('INSERT INTO wallet_position_sync_cursors')) {
        const [chainId, fingerprint, walletAddr, asset, eventName, fwdBlock, fwdHash, bfTo, bfComplete, resetBf, inc] = params;
        const key = [chainId, fingerprint, walletAddr, asset, eventName].join('|');
        const prev = cursors.get(key) || {
          forward_cursor_block: 0,
          forward_cursor_hash: null,
          backfill_cursor_to_block: null,
          backfill_complete: false,
          projection_version: 1
        };
        const nextFwd = resetBf ? Number(fwdBlock || 0) : Math.max(prev.forward_cursor_block, Number(fwdBlock || 0));
        const nextFwdHash = resetBf
          ? (fwdHash || null)
          : (Number(fwdBlock || 0) >= prev.forward_cursor_block ? (fwdHash || prev.forward_cursor_hash) : prev.forward_cursor_hash);
        let nextBfTo = prev.backfill_cursor_to_block;
        if (resetBf) {
          nextBfTo = bfTo != null ? Number(bfTo) : null;
        } else if (bfTo != null) {
          nextBfTo = prev.backfill_cursor_to_block != null ? Math.min(prev.backfill_cursor_to_block, Number(bfTo)) : Number(bfTo);
        }
        const nextBfComplete = resetBf ? false : (prev.backfill_complete || Boolean(bfComplete));
        const next = {
          forward_cursor_block: nextFwd,
          forward_cursor_hash: nextFwdHash,
          backfill_cursor_to_block: nextBfTo,
          backfill_complete: nextBfComplete,
          projection_version: prev.projection_version + Number(inc || 0)
        };
        cursors.set(key, next);
        return {
          rows: [{
            projection_version: next.projection_version,
            backfill_cursor_to_block: next.backfill_cursor_to_block,
            backfill_complete: next.backfill_complete
          }]
        };
      }
      if (normalized.startsWith('UPDATE wallet_position_lot_links SET orphaned = TRUE')) {
        let count = 0;
        if (normalized.includes('AND tx_hash = $4')) {
          const [chainId, fp, contract, txHash, logIndex, blockHash] = params;
          for (const r of links) {
            if (r.chain_id === chainId && r.fingerprint === fp && r.contract_address === contract &&
              r.tx_hash === txHash && r.log_index === logIndex && r.block_hash !== blockHash && !r.orphaned) {
              r.orphaned = true;
              count += 1;
            }
          }
        } else if (normalized.includes('AND block_number = $4')) {
          const [chainId, fp, walletAddr, bn, storedHash] = params;
          for (const r of links) {
            if (r.chain_id === chainId && r.fingerprint === fp && r.wallet_address === walletAddr &&
              Number(r.block_number) === Number(bn) && r.block_hash === storedHash && !r.orphaned) {
              r.orphaned = true;
              count += 1;
            }
          }
        }
        return { rowCount: count, rows: [] };
      }
      if (normalized.startsWith('INSERT INTO wallet_position_lot_links')) {
        const [
          chain_id, fingerprint, contract_address, wallet_address, asset_type, lot_id, operation_id,
          tx_hash, log_index, block_number, block_hash, original_units, due_or_release_at, parking_at,
          fee_units, margin_units
        ] = params;
        const existing = links.find((r) =>
          r.chain_id === chain_id && r.fingerprint === fingerprint && r.contract_address === contract_address &&
          r.tx_hash === tx_hash && r.log_index === log_index && r.block_hash === block_hash
        );
        if (existing) {
          existing.operation_id = existing.operation_id || operation_id;
          existing.orphaned = false;
          return { rowCount: 1, rows: [] };
        }
        links.push({
          id: links.length + 1,
          chain_id, fingerprint, contract_address, wallet_address, asset_type, lot_id, operation_id,
          tx_hash, log_index, block_number, block_hash, original_units,
          added_fee_units: '0', added_margin_units: '0',
          due_or_release_at, parking_at, fee_units, margin_units, orphaned: false
        });
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith('UPDATE wallet_position_lot_links SET added_fee_units = $1')) {
        const [addedFee, addedMargin, latestDue, chainId, fp, walletAddr, lotId] = params;
        let count = 0;
        for (const r of links) {
          if (r.chain_id === chainId && r.fingerprint === fp && r.wallet_address === walletAddr &&
            r.asset_type === 'RED_LOT' && String(r.lot_id) === String(lotId) && !r.orphaned) {
            r.added_fee_units = addedFee;
            r.added_margin_units = addedMargin;
            if (latestDue != null) r.due_or_release_at = latestDue;
            count += 1;
          }
        }
        return { rowCount: count, rows: [] };
      }
      if (normalized.startsWith('SELECT id, contract_address, wallet_address, asset_type, lot_id')) {
        const [chainId, fp, walletAddr, assetTypes] = params;
        const rows = links
          .filter((r) =>
            r.chain_id === chainId && r.fingerprint === fp && r.wallet_address === walletAddr &&
            assetTypes.includes(r.asset_type) && !r.orphaned
          )
          .sort((a, b) => (a.block_number !== b.block_number ? a.block_number - b.block_number : a.log_index - b.log_index));
        return { rows };
      }
      if (normalized.startsWith('SELECT wallet_address, asset_type FROM wallet_position_sync_cursors')) {
        const [chainId, fingerprint, lim] = params;
        const out = [];
        for (const [k, v] of cursors.entries()) {
          const [cId, fp, wAddr, aType, evName] = k.split('|');
          if (cId === chainId && fp === fingerprint && (evName === 'CommitmentCreated' || evName === 'ParkingCreated') && !v.backfill_complete) {
            if (!out.some((x) => x.wallet_address === wAddr && x.asset_type === aType)) {
              out.push({ wallet_address: wAddr, asset_type: aType });
            }
          }
        }
        return { rows: out.slice(0, Number(lim || 3)) };
      }
      if (normalized.startsWith('SELECT u.web3_wallet_address FROM users u')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in test mock: ${normalized}`);
    }
  };
  return pool;
}

function makeProvider({
  nowSec,
  blockNumber = 54000000,
  blockHash = HASH_A,
  blockHashesByNumber = {},
  redBal = 0n,
  outstanding = 0n,
  matured = 0n,
  firstLotId = 0n,
  redLots = {},
  logs = [],
  maxLogRange = 100000,
  receipts = {},
  blueTotal = 0n,
  blueAvail = 0n,
  blueLocked = 0n,
  blueStrict = 0n,
  parkingHead = 0n,
  parkingCount = 0n,
  parkingLots = {}
}) {
  const stats = { rpcCalls: 0, ethCalls: 0, getLogsCalls: 0, getReceiptCalls: 0 };
  const blockMap = { [blockNumber]: blockHash, ...blockHashesByNumber };

  const provider = {
    stats,
    setHead(bn, bh) {
      blockNumber = bn;
      blockHash = bh;
      blockMap[bn] = bh;
    },
    getNetwork: async () => {
      stats.rpcCalls += 1;
      return { chainId: 11155420n };
    },
    getBlock: async (tag) => {
      stats.rpcCalls += 1;
      if (tag === 'latest') return { number: blockNumber, hash: blockHash, timestamp: nowSec };
      const num = Number(tag);
      const h = blockMap[num] || HASH_A;
      return { number: num, hash: h, timestamp: nowSec };
    },
    getTransactionReceipt: async (txHash) => {
      stats.rpcCalls += 1;
      stats.getReceiptCalls += 1;
      return receipts[String(txHash).toLowerCase()] || null;
    },
    getLogs: async (filter) => {
      stats.rpcCalls += 1;
      stats.getLogsCalls += 1;
      const span = Number(filter.toBlock) - Number(filter.fromBlock) + 1;
      if (span > maxLogRange) {
        const err = new Error(`eth_getLogs block range limit exceeded (${span} > ${maxLogRange})`);
        err.code = -32005;
        throw err;
      }
      const topic0 = String(filter.topics?.[0] || '').toLowerCase();
      const topic1 = String(filter.topics?.[1] || '').toLowerCase();
      return logs.filter((l) => {
        const bn = Number(l.blockNumber);
        return (
          bn >= Number(filter.fromBlock) &&
          bn <= Number(filter.toBlock) &&
          String(l.address).toLowerCase() === String(filter.address).toLowerCase() &&
          String(l.topics[0]).toLowerCase() === topic0 &&
          (!topic1 || String(l.topics[1]).toLowerCase() === topic1)
        );
      });
    },
    send: async (method, params) => {
      stats.rpcCalls += 1;
      stats.ethCalls += 1;
      expect(method).toBe('eth_call');
      const [{ to, data }, blockTag] = params;
      expect(blockTag.requireCanonical).toBe(true);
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
  return provider;
}

describe('walletPositionsService (CODEX-389: unificado, proyección, caché, reorg y concurrencia)', () => {
  const nowSec = Math.floor(Date.now() / 1000);

  test('Caso 42 RED: recupera 3.55 + 42.00 = 45.55 RED con ventanas adaptativas tras rechazo RPC y registra rango/código sin secretos', async () => {
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m), error: () => {} };
    const tx88 = '0x' + '11'.repeat(32);
    const tx89 = '0x' + '22'.repeat(32);
    const due1 = BigInt(nowSec + 86400 * 28);
    const due2 = BigInt(nowSec + 86400 * 29);

    const provider = makeProvider({
      nowSec,
      redBal: 45_550000n,
      outstanding: 45_550000n,
      matured: 0n,
      firstLotId: 88n,
      maxLogRange: 4000, // Rechaza la ventana inicial de 10000 y fuerza reducción adaptativa
      redLots: {
        '88': [due1, 3_550000n, 150000n, 0n, true],
        '89': [due2, 42_000000n, 2_000000n, 0n, true]
      },
      logs: [
        makeCreatedLog({ lotId: 88, amount: 15_750000n, dueAt: due1, txHash: tx88, blockNumber: 53990000 }),
        makeCreatedLog({ lotId: 89, amount: 42_000000n, dueAt: due2, txHash: tx89, blockNumber: 53996000 })
      ]
    });

    const pool = makeInMemoryDb({
      historyRows: [
        { operation_id: 'op-88', kind: 'marketplace', tx_hash: tx88, settled_at: new Date().toISOString(), publication_id: 1, concept: 'Taxi aeropuerto', counterparty_username: 'Test5', mp_red_units: '15750000' },
        { operation_id: 'op-89', kind: 'marketplace', tx_hash: tx89, settled_at: new Date().toISOString(), publication_id: 2, concept: 'Compra laptop', counterparty_username: 'Test7', mp_red_units: '42000000' }
      ]
    });

    const res = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache(),
      inlineLogRequests: 40,
      logger
    });

    expect(res.reconciledExact).toBe(true);
    expect(res.unenumeratedRed).toBe('0.0');
    expect(res.totalRed).toBe('45.55');
    expect(res.activeCount).toBe(2);
    expect(res.items.find((i) => i.lotId === '88').status).toBe('partial');
    expect(res.items.find((i) => i.lotId === '88').remainingAmount).toBe('3.55');
    expect(res.items.find((i) => i.lotId === '88').originalAmount).toBe('15.75');
    expect(res.items.find((i) => i.lotId === '89').status).toBe('pending');
    expect(res.items.find((i) => i.lotId === '89').remainingAmount).toBe('42.0');
    expect(warnings.some((w) => w.includes('rango=[') && w.includes('code=-32005'))).toBe(true);
  });

  test('Múltiples eventos por pago + Prórroga (CommitmentExtended) + Sin inferir Cumplido por ausencia', async () => {
    const txMulti = '0x' + '33'.repeat(32);
    const txFulfilled = '0x' + '44'.repeat(32);
    const txUnlinked = '0x' + '55'.repeat(32);
    const due1 = BigInt(nowSec + 86400 * 10);
    const dueExtended = BigInt(nowSec + 86400 * 25);

    const receipts = {
      [txMulti]: {
        status: 1,
        blockNumber: 53999000,
        blockHash: HASH_A,
        logs: [
          makeCreatedLog({ lotId: 101, amount: 20_000000n, dueAt: due1, txHash: txMulti, logIndex: 0 }),
          makeCreatedLog({ lotId: 102, amount: 10_000000n, dueAt: due1, txHash: txMulti, logIndex: 1 }),
          makeExtendedLog({ lotId: 101, newDueAt: dueExtended, addedFee: 2_000000n, txHash: txMulti, logIndex: 2 })
        ]
      },
      [txFulfilled]: {
        status: 1,
        blockNumber: 53998000,
        blockHash: HASH_A,
        logs: [
          makeCreatedLog({ lotId: 99, amount: 12_000000n, dueAt: BigInt(nowSec - 100), txHash: txFulfilled, logIndex: 0 })
        ]
      }
    };

    const provider = makeProvider({
      nowSec,
      redBal: 27_000000n,
      outstanding: 27_000000n,
      matured: 0n,
      firstLotId: 101n,
      receipts,
      redLots: {
        // #101: original 20 + prórroga 2 = 22, amortizado parcialmente -> queda 17
        '101': [dueExtended, 17_000000n, 2_000000n, 0n, true],
        // #102: íntegro 10
        '102': [due1, 10_000000n, 0n, 0n, true],
        // #99: inactivo (pagado) -> Cumplido con vínculo confirmado
        '99': [0n, 0n, 0n, 0n, false]
      }
    });

    const pool = makeInMemoryDb({
      historyRows: [
        { operation_id: 'op-multi', kind: 'marketplace', tx_hash: txMulti, settled_at: new Date().toISOString(), publication_id: 10, concept: 'Pedido múltiple', counterparty_username: 'Ana', mp_red_units: '30000000' },
        { operation_id: 'op-ful', kind: 'marketplace', tx_hash: txFulfilled, settled_at: new Date().toISOString(), publication_id: 11, concept: 'Café pagado', counterparty_username: 'Luis', mp_red_units: '12000000' },
        { operation_id: 'op-unlinked', kind: 'marketplace', tx_hash: txUnlinked, settled_at: new Date().toISOString(), publication_id: 12, concept: 'Histórico sin receipt', counterparty_username: 'Eva', mp_red_units: '5000000' }
      ]
    });

    const res = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache()
    });

    expect(res.reconciledExact).toBe(true);
    const lot101 = res.items.find((i) => i.lotId === '101');
    const lot102 = res.items.find((i) => i.lotId === '102');
    const lot99 = res.items.find((i) => i.lotId === '99');
    const unlinked = res.items.find((i) => i.operationId === 'op-unlinked');

    expect(lot101.status).toBe('partial');
    expect(lot101.originalAmount).toBe('20.0');
    expect(lot101.addedFeeAmount).toBe('2.0');
    expect(lot101.hasExtension).toBe(true);
    expect(lot101.remainingAmount).toBe('17.0');

    expect(lot102.status).toBe('pending');
    expect(lot102.remainingAmount).toBe('10.0');

    expect(lot99.status).toBe('fulfilled');
    // Regla CODEX-389: NO inferir Cumplido por ausencia de vínculo
    expect(unlinked.status).toBe('historical_unlinked');
  });

  test('BLUE: cleanParking -> Liberado (nunca Usado falso), consumo antes de releaseAt -> Usado, y TermCredited sin parkingIndex', async () => {
    const txPark = '0x' + '66'.repeat(32);
    const txTerm = '0x' + '77'.repeat(32);
    const pastRelease = BigInt(nowSec - 3600);
    const futureRelease = BigInt(nowSec + 86400 * 15);
    const termRelease = BigInt(nowSec + 86400 * 40);

    const receipts = {
      [txPark]: {
        status: 1,
        blockNumber: 53999000,
        blockHash: HASH_A,
        logs: [
          // Lote 0 ya liberado y limpiado (remaining == 0, releaseAt <= now) -> Liberado
          makeParkingLog({ index: 0, amount: 25_000000n, releaseAt: pastRelease, txHash: txPark, logIndex: 0 }),
          // Lote 1 aún en periodo de espera pero remaining == 0 -> Usado (consumo atribuible)
          makeParkingLog({ index: 1, amount: 15_000000n, releaseAt: futureRelease, txHash: txPark, logIndex: 1 }),
          // Lote 2 parcial en espera (10 de 20) -> Resta 10
          makeParkingLog({ index: 2, amount: 20_000000n, releaseAt: futureRelease, txHash: txPark, logIndex: 2 })
        ]
      },
      [txTerm]: {
        status: 1,
        blockNumber: 53999100,
        blockHash: HASH_A,
        logs: [
          makeTermLog({ amount: 30_000000n, parkingAt: BigInt(nowSec + 86400 * 10), releaseAt: termRelease, txHash: txTerm, logIndex: 0 })
        ]
      }
    };

    const provider = makeProvider({
      nowSec,
      receipts,
      blueTotal: 65_000000n,
      blueAvail: 25_000000n,
      blueLocked: 40_000000n, // 10 ordinary + 30 strict
      blueStrict: 30_000000n,
      parkingHead: 1n,
      parkingCount: 3n,
      parkingLots: {
        '0': [0n, 0n], // limpiado por cleanParking
        '1': [0n, futureRelease],
        '2': [10_000000n, futureRelease]
      }
    });

    const pool = makeInMemoryDb({
      historyRows: [
        { operation_id: 'op-park', kind: 'marketplace', tx_hash: txPark, settled_at: new Date().toISOString(), publication_id: 20, concept: 'Cobros varios', counterparty_username: 'Test7', mp_net_units: '60000000' },
        { operation_id: 'op-term', kind: 'sale', tx_hash: txTerm, settled_at: new Date().toISOString(), publication_id: 21, concept: 'Venta a plazo', counterparty_username: 'Test8', sale_net_units: '30000000', sale_extra_days: '30' }
      ]
    });

    const res = await getBluePositionsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache()
    });

    expect(res.reconciledExact).toBe(true);
    const l0 = res.items.find((i) => i.lotIndex === '0');
    const l1 = res.items.find((i) => i.lotIndex === '1');
    const l2 = res.items.find((i) => i.lotIndex === '2');
    const term = res.items.find((i) => i.assetType === 'BLUE_TERM');

    expect(l0.status).toBe('released'); // Nunca 'used' tras cleanParking
    expect(l1.status).toBe('used'); // Consumo atribuible antes de releaseAt
    expect(l2.status).toBe('partial');
    expect(l2.remainingAmount).toBe('10.0');
    expect(term.lotIndex).toBeNull(); // Nunca inventa parkingIndex
    expect(term.status).toBe('term_locked');
    expect(term.remainingAmount).toBe('30.0');
  });

  test('Histórico SQL incompleto: conserva saldos verificados y marca historyStatus=unavailable sin inventar sello si falta desglose', async () => {
    const provider = makeProvider({
      nowSec,
      redBal: 50_000000n,
      outstanding: 50_000000n,
      matured: 0n,
      firstLotId: 10n,
      maxLogRange: 0, // Fuerza fallo total de getLogs
      redLots: {
        '10': [BigInt(nowSec + 86400), 10_000000n, 0n, 0n, true]
      }
    });
    const pool = makeInMemoryDb({ historyError: new Error('DB timeout') });

    const res = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache(),
      logger: { warn: () => {}, error: () => {} }
    });

    expect(res.historyStatus).toBe('unavailable');
    expect(res.reconciledExact).toBe(false);
    expect(res.unenumeratedRed).toBe('40.0');
    expect(res.items.length).toBe(1);
    expect(res.items[0].lotId).toBe('10');
  });

  test('Reorganización a igual altura (distinto blockHash): marca huérfanos fuera del saldo y no reutiliza caché entre bloques', async () => {
    const txReorg = '0x' + '88'.repeat(32);
    const due = BigInt(nowSec + 86400 * 10);
    const pool = makeInMemoryDb({
      historyRows: [
        { operation_id: 'op-reorg', kind: 'marketplace', tx_hash: txReorg, settled_at: new Date().toISOString(), publication_id: 30, concept: 'Compra reorg', counterparty_username: 'Test5', mp_red_units: '25000000' }
      ]
    });
    const cache = createPositionsCache();

    // Pre-poblar vínculo bajo HASH_A a altura 53999990
    pool.links.push({
      id: 1,
      chain_id: CONFIG.chainId,
      fingerprint: CONFIG.fingerprint,
      contract_address: LEDGER_ADDR.toLowerCase(),
      wallet_address: WALLET.toLowerCase(),
      asset_type: 'RED_LOT',
      lot_id: '50',
      operation_id: 'op-reorg',
      tx_hash: txReorg,
      log_index: 0,
      block_number: 53999990,
      block_hash: HASH_A,
      original_units: '25000000',
      added_fee_units: '0',
      added_margin_units: '0',
      due_or_release_at: Number(due),
      parking_at: null,
      fee_units: '0',
      margin_units: '0',
      orphaned: false
    });

    const provider = makeProvider({
      nowSec,
      blockNumber: 54000000,
      blockHash: HASH_A,
      blockHashesByNumber: { 53999990: HASH_A },
      redBal: 25_000000n,
      outstanding: 25_000000n,
      firstLotId: 50n,
      redLots: { '50': [due, 25_000000n, 0n, 0n, true] }
    });

    const r1 = await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache });
    expect(r1.blockHash).toBe(HASH_A);
    expect(pool.links[0].orphaned).toBe(false);

    // Reorganización a la MISMA altura 54000000 (y bloque 53999990 cambia de HASH_A -> HASH_B)
    provider.setHead(54000000, HASH_B);
    provider.getBlock = async (tag) => {
      provider.stats.rpcCalls += 1;
      const num = tag === 'latest' ? 54000000 : Number(tag);
      return { number: num, hash: HASH_B, timestamp: nowSec };
    };

    const r2 = await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache, bypassHeadCache: true });
    expect(r2.blockHash).toBe(HASH_B);
    expect(pool.links[0].orphaned).toBe(true); // Conservado como huérfano fuera del saldo activo
  });

  test('Dos instancias + Concurrencia (Single-Flight) + Métricas p95 y llamadas RPC frío vs caliente', async () => {
    const due = BigInt(nowSec + 86400 * 12);
    const pool = makeInMemoryDb();
    const cacheInstanceA = createPositionsCache();
    const cacheInstanceB = createPositionsCache();

    const provider = makeProvider({
      nowSec,
      redBal: 10_000000n,
      outstanding: 10_000000n,
      firstLotId: 1n,
      redLots: { '1': [due, 10_000000n, 0n, 0n, true] }
    });

    // 1. Concurrencia en frío (10 solicitudes simultáneas sobre Instancia A -> Single-Flight agrupa)
    const coldSamples = [];
    const coldRpcBefore = provider.stats.ethCalls;
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, async () => {
        const t0 = performance.now();
        const r = await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache: cacheInstanceA });
        coldSamples.push(performance.now() - t0);
        return r;
      })
    );
    const coldEthCalls = provider.stats.ethCalls - coldRpcBefore;
    expect(concurrentResults.every((r) => r.totalRed === '10.0')).toBe(true);
    // 10 peticiones simultáneas deben ejecutar 1 sola ronda de eth_call (5 llamadas: redBal, outstanding, matured, firstLotId, lot)
    expect(coldEthCalls).toBe(5);

    // 2. Caliente (20 lecturas secuenciales en mismo blockHash y projectionVersion -> 0 eth_calls y 0 rpcCalls adicionales gracias a caché de bloque 2s)
    const warmSamples = [];
    const warmRpcBefore = provider.stats.rpcCalls;
    const warmEthBefore = provider.stats.ethCalls;
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache: cacheInstanceA });
      warmSamples.push(performance.now() - t0);
    }
    expect(provider.stats.ethCalls - warmEthBefore).toBe(0);
    expect(provider.stats.rpcCalls - warmRpcBefore).toBe(0);

    // 3. Dos instancias: Instancia B lee y cachea; al subir `projection_version` en BD, ambas instancias invalidan automáticamente
    await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache: cacheInstanceB });
    await pool.query(
      'INSERT INTO wallet_position_sync_cursors (chain_id, fingerprint, wallet_address, asset_type, event_name, forward_cursor_block, forward_cursor_hash, backfill_cursor_to_block, backfill_complete, projection_version, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,NOW())',
      [CONFIG.chainId, CONFIG.fingerprint, WALLET.toLowerCase(), 'RED', 'ALL', 54000000, HASH_A, null, false, false, 1]
    );
    const beforeBump = provider.stats.ethCalls;
    const afterBump = await getRedCommitmentsForUser(pool, { userId: 7 }, { config: CONFIG, provider, cache: cacheInstanceB });
    expect(afterBump.projectionVersion).toBeGreaterThan(1);
    expect(provider.stats.ethCalls).toBeGreaterThan(beforeBump);

    warmSamples.sort((a, b) => a - b);
    const p95WarmMs = warmSamples[Math.floor(warmSamples.length * 0.95) - 1] || warmSamples[warmSamples.length - 1];
    expect(p95WarmMs).toBeLessThan(100);
  });

  test('CODEX-390 #1: Reanudación multipasada de backfill (startBlock 53500000..54000000, maxLogRange 4000, sin recibos) alcanza 45.55 RED exactos', async () => {
    const wideConfig = { ...CONFIG, startBlock: 53500000 };
    const tx88 = '0x' + 'a1'.repeat(32);
    const tx89 = '0x' + 'a2'.repeat(32);
    const due1 = BigInt(nowSec + 86400 * 28);
    const due2 = BigInt(nowSec + 86400 * 29);

    const provider = makeProvider({
      nowSec,
      blockNumber: 54000000,
      blockHash: HASH_A,
      redBal: 45_550000n,
      outstanding: 45_550000n,
      matured: 0n,
      firstLotId: 88n,
      maxLogRange: 4000,
      redLots: {
        '88': [due1, 3_550000n, 0n, 0n, true],
        '89': [due2, 42_000000n, 0n, 0n, true]
      },
      logs: [
        makeCreatedLog({ lotId: 88, amount: 15_750000n, dueAt: due1, txHash: tx88, blockNumber: 53690000 }),
        makeCreatedLog({ lotId: 89, amount: 42_000000n, dueAt: due2, txHash: tx89, blockNumber: 53700000 })
      ]
    });

    const pool = makeInMemoryDb();
    const logger = { warn: () => {}, error: () => {} };

    // Pasada 1: todavía no llega a 53700000, pero guarda backfill_cursor_to_block sin marcar completo
    const p1 = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: wideConfig,
      provider,
      cache: createPositionsCache(),
      logger
    });
    expect(p1.reconciledExact).toBe(false);
    expect(p1.unenumeratedRed).toBe('42.0');
    const c1 = pool.cursors.get(`${wideConfig.chainId}|${wideConfig.fingerprint}|${WALLET.toLowerCase()}|RED|CommitmentCreated`);
    expect(c1.backfill_complete).toBe(false);
    expect(c1.backfill_cursor_to_block).toBeLessThan(54000000);
    expect(c1.backfill_cursor_to_block).toBeGreaterThan(53700000);

    // Ejecutar backfill fuera de la petición en lotes sucesivos hasta cubrir 53690000/53700000
    let prevCursor = c1.backfill_cursor_to_block;
    for (let step = 0; step < 5; step += 1) {
      const bf = await runBackfillPassForWallet(pool, provider, {
        config: wideConfig,
        wallet: WALLET,
        asset: 'RED',
        deployStartBlock: wideConfig.startBlock,
        headBlockNumber: 54000000,
        headBlockHash: HASH_A,
        logger
      });
      if (bf.nextBackfillToBlock !== null) {
        expect(bf.nextBackfillToBlock).toBeLessThan(prevCursor);
        prevCursor = bf.nextBackfillToBlock;
      }
      if (bf.backfillComplete) break;
    }

    // Tras las pasadas incrementales, una consulta con caché nueva concilia 45.55 RED al 100%
    const finalRes = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: wideConfig,
      provider,
      cache: createPositionsCache(),
      logger
    });
    expect(finalRes.reconciledExact).toBe(true);
    expect(finalRes.unenumeratedRed).toBe('0.0');
    expect(finalRes.totalRed).toBe('45.55');
    expect(finalRes.activeCount).toBe(2);
  });

  test('CODEX-390 #2: BLUE con 201+ lotes verifica índice >200 y marca pending_verification (nunca Usado falso) si excede presupuesto', async () => {
    const futureRelease = BigInt(nowSec + 86400 * 20);
    const parkingLots = {};
    let totalParking = 0n;
    // 260 lotes activos de 1 BLUE cada uno (índices 0..259)
    for (let i = 0; i < 260; i += 1) {
      parkingLots[String(i)] = [1_000000n, futureRelease];
      totalParking += 1_000000n;
    }

    const pool = makeInMemoryDb();
    // Pre-vincular índices 200..255 (56 índices fuera de los primeros 200; presupuesto extra = 50 -> 200..249 se verifican, 250..255 quedan pending_verification)
    for (let i = 200; i <= 255; i += 1) {
      pool.links.push({
        id: i + 1,
        chain_id: CONFIG.chainId,
        fingerprint: CONFIG.fingerprint,
        contract_address: BLUE_ADDR.toLowerCase(),
        wallet_address: WALLET.toLowerCase(),
        asset_type: 'BLUE_PARKING',
        lot_id: String(i),
        operation_id: `op-lot-${i}`,
        tx_hash: '0x' + i.toString(16).padStart(64, '0'),
        log_index: 0,
        block_number: 53999000,
        block_hash: HASH_A,
        original_units: '1000000',
        added_fee_units: '0',
        added_margin_units: '0',
        due_or_release_at: Number(futureRelease),
        parking_at: null,
        fee_units: '0',
        margin_units: '0',
        orphaned: false
      });
    }

    const provider = makeProvider({
      nowSec,
      blueTotal: totalParking,
      blueAvail: 0n,
      blueLocked: totalParking,
      blueStrict: 0n,
      parkingHead: 0n,
      parkingCount: 260n,
      parkingLots
    });

    const res = await getBluePositionsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache(),
      pagination: { offset: 0, limit: 100 }
    });

    // Ninguno de los 260 lotes no liberados puede aparecer falsamente como `used`
    expect(res.items.some((i) => i.status === 'used')).toBe(false);
    // El lote 200 (201º lote) fue leído on-chain explícitamente -> status 'parking'
    const resAll = await getBluePositionsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache(),
      pagination: { offset: 200, limit: 100 }
    });
    const allItems = [...res.items, ...resAll.items];
    const lot200 = allItems.find((i) => i.lotIndex === '200');
    const lot255 = allItems.find((i) => i.lotIndex === '255');
    expect(lot200.status).toBe('parking');
    expect(lot200.remainingAmount).toBe('1.0');
    expect(lot255.status).toBe('pending_verification');
    expect(lot255.remainingAmount).toBeNull();
    expect(res.reconciledExact).toBe(false);
  });

  test('CODEX-390 #3: Dos plazos TermCredited en distintas etapas + consumo parcial sin sobre-atribuir ni emitir sello falso', async () => {
    const txT1 = '0x' + 'b1'.repeat(32);
    const txT2 = '0x' + 'b2'.repeat(32);
    // Plazo 1: ya pasó parkingAt pero NO llega releaseAt -> etapa espera ordinaria (term_parking, NO released)
    const t1ParkingAt = BigInt(nowSec - 3600);
    const t1ReleaseAt = BigInt(nowSec + 86400 * 10);
    // Plazo 2: todavía antes de parkingAt -> etapa estricta, pero consumo parcial (strictUnits = 12 < 20)
    const t2ParkingAt = BigInt(nowSec + 86400 * 15);
    const t2ReleaseAt = BigInt(nowSec + 86400 * 45);

    const receipts = {
      [txT1]: {
        status: 1,
        blockNumber: 53999000,
        blockHash: HASH_A,
        logs: [makeTermLog({ amount: 30_000000n, parkingAt: t1ParkingAt, releaseAt: t1ReleaseAt, txHash: txT1, logIndex: 0 })]
      },
      [txT2]: {
        status: 1,
        blockNumber: 53999100,
        blockHash: HASH_A,
        logs: [makeTermLog({ amount: 20_000000n, parkingAt: t2ParkingAt, releaseAt: t2ReleaseAt, txHash: txT2, logIndex: 0 })]
      }
    };

    const provider = makeProvider({
      nowSec,
      receipts,
      blueTotal: 42_000000n,
      blueAvail: 0n,
      blueLocked: 42_000000n, // 30 en espera ordinaria + 12 en plazo estricto (consumo parcial de 20->12)
      blueStrict: 12_000000n,
      parkingHead: 0n,
      parkingCount: 0n
    });

    const pool = makeInMemoryDb({
      historyRows: [
        { operation_id: 'op-t1', kind: 'sale', tx_hash: txT1, settled_at: new Date().toISOString(), publication_id: 41, concept: 'Plazo etapa espera', counterparty_username: 'Ana', sale_net_units: '30000000', sale_extra_days: '15' },
        { operation_id: 'op-t2', kind: 'sale', tx_hash: txT2, settled_at: new Date().toISOString(), publication_id: 42, concept: 'Plazo consumo parcial', counterparty_username: 'Luis', sale_net_units: '20000000', sale_extra_days: '30' }
      ]
    });

    const res = await getBluePositionsForUser(pool, { userId: 7 }, {
      config: CONFIG,
      provider,
      cache: createPositionsCache()
    });

    const item1 = res.items.find((i) => i.operationId === 'op-t1');
    const item2 = res.items.find((i) => i.operationId === 'op-t2');
    expect(item1.status).toBe('term_parking'); // Nunca 'released' antes de releaseAt
    expect(item1.remainingAmount).toBeNull();
    expect(item2.status).toBe('term_partial'); // No atribuye 20.0 completo cuando strictUnits=12.0
    expect(item2.remainingAmount).toBeNull();
    expect(res.reconciledExact).toBe(false); // Sin sello de verificación cuando falta evidencia individual
  });

  test('CODEX-391: Petición HTTP fría acotada (<= 6 getLogs) + worker automático recupera 4 lotes (45.55 RED) sin recargas', async () => {
    walletPositionBackfillJob.clearQueueForTests();
    const wideConfig = { ...CONFIG, startBlock: 53500000 };
    const due = BigInt(nowSec + 86400 * 28);
    const provider = makeProvider({
      nowSec,
      blockNumber: 54000000,
      blockHash: HASH_A,
      redBal: 45_550000n,
      outstanding: 45_550000n,
      matured: 0n,
      firstLotId: 88n,
      maxLogRange: 4000,
      redLots: {
        '88': [due, 3_550000n, 0n, 0n, true],
        '90': [due + 100n, 10_500000n, 0n, 0n, true],
        '93': [due + 200n, 15_750000n, 0n, 0n, true],
        '95': [due + 300n, 15_750000n, 0n, 0n, true]
      },
      logs: [
        makeCreatedLog({ lotId: 88, amount: 3_550000n, dueAt: due, txHash: '0x' + 'c1'.repeat(32), blockNumber: 53690000 }),
        makeCreatedLog({ lotId: 90, amount: 10_500000n, dueAt: due + 100n, txHash: '0x' + 'c2'.repeat(32), blockNumber: 53700000 }),
        makeCreatedLog({ lotId: 93, amount: 15_750000n, dueAt: due + 200n, txHash: '0x' + 'c3'.repeat(32), blockNumber: 53705000 }),
        makeCreatedLog({ lotId: 95, amount: 15_750000n, dueAt: due + 300n, txHash: '0x' + 'c4'.repeat(32), blockNumber: 53710000 })
      ]
    });

    const pool = makeInMemoryDb();
    const logger = { warn: () => {}, error: () => {} };

    // 1. Petición HTTP fría con presupuesto por defecto (4): responde rápido y encola backfill automático
    const beforeGetLogs = provider.stats.getLogsCalls;
    const coldRes = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: wideConfig,
      provider,
      cache: createPositionsCache(),
      logger
    });
    const coldGetLogsUsed = provider.stats.getLogsCalls - beforeGetLogs;
    expect(coldGetLogsUsed).toBeLessThanOrEqual(6);
    expect(coldRes.backfillInProgress).toBe(true);
    expect(coldRes.reconciledExact).toBe(false);

    // 2. El worker en segundo plano avanza automáticamente sin que el usuario recargue
    let ticks = 0;
    let tickResult = { hasPendingWork: true };
    while (tickResult.hasPendingWork && ticks < 25) {
      ticks += 1;
      tickResult = await walletPositionBackfillJob.runBackfillTick(pool, {
        config: wideConfig,
        provider,
        maxRequestsPerWallet: 20,
        logger
      });
    }
    expect(tickResult.hasPendingWork).toBe(false);

    // 3. Lectura posterior: 4 lotes conciliados al 100% (45.55 RED) y 0 llamadas getLogs adicionales
    const warmLogsBefore = provider.stats.getLogsCalls;
    const finalRes = await getRedCommitmentsForUser(pool, { userId: 7 }, {
      config: wideConfig,
      provider,
      cache: createPositionsCache(),
      logger
    });
    expect(provider.stats.getLogsCalls - warmLogsBefore).toBe(0);
    expect(finalRes.reconciledExact).toBe(true);
    expect(finalRes.backfillInProgress).toBe(false);
    expect(finalRes.totalRed).toBe('45.55');
    expect(finalRes.activeCount).toBe(4);
  });

  test('CODEX-393: Flujo automático real SIN invocar runBackfillTick a mano (despierta en reposo 30s y en ciclo ocupado sin solapar)', async () => {
    walletPositionBackfillJob.clearQueueForTests();
    const wideConfig = { ...CONFIG, startBlock: 53500000 };
    const due = BigInt(nowSec + 86400 * 28);
    const provider = makeProvider({
      nowSec,
      blockNumber: 54000000,
      blockHash: HASH_A,
      redBal: 45_550000n,
      outstanding: 45_550000n,
      matured: 0n,
      firstLotId: 88n,
      maxLogRange: 4000,
      redLots: {
        '88': [due, 3_550000n, 0n, 0n, true],
        '90': [due + 100n, 10_500000n, 0n, 0n, true],
        '93': [due + 200n, 15_750000n, 0n, 0n, true],
        '95': [due + 300n, 15_750000n, 0n, 0n, true]
      },
      logs: [
        makeCreatedLog({ lotId: 88, amount: 3_550000n, dueAt: due, txHash: '0x' + 'd1'.repeat(32), blockNumber: 53690000 }),
        makeCreatedLog({ lotId: 90, amount: 10_500000n, dueAt: due + 100n, txHash: '0x' + 'd2'.repeat(32), blockNumber: 53700000 }),
        makeCreatedLog({ lotId: 93, amount: 15_750000n, dueAt: due + 200n, txHash: '0x' + 'd3'.repeat(32), blockNumber: 53705000 }),
        makeCreatedLog({ lotId: 95, amount: 15_750000n, dueAt: due + 300n, txHash: '0x' + 'd4'.repeat(32), blockNumber: 53710000 })
      ]
    });

    const pool = makeInMemoryDb();
    const logger = { warn: () => {}, error: () => {} };

    // Arrancar bucle en reposo largo (30 s): nunca llamaremos runBackfillTick manualmente.
    const loop = walletPositionBackfillJob.startBackfillLoop(pool, {
      config: wideConfig,
      provider,
      initialDelayMs: 30000,
      idleDelayMs: 30000,
      busyDelayMs: 5,
      wakeDelayMs: 5,
      maxRequestsPerWallet: 20,
      logger
    });

    try {
      const t0 = performance.now();
      const coldRes = await getRedCommitmentsForUser(pool, { userId: 7 }, {
        config: wideConfig,
        provider,
        cache: createPositionsCache(),
        logger
      });
      expect(coldRes.backfillInProgress).toBe(true);

      // Disparar otro enqueue mientras el worker ya está ocupado para probar despertar sin solapamiento
      walletPositionBackfillJob.enqueueWalletBackfill({ wallet: WALLET, asset: 'RED' });

      // Esperar a que el bucle automático complete solo (< 3 s, nunca 30 s)
      let readyRes = null;
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 40));
        const cursor = pool.cursors.get(`${wideConfig.chainId}|${wideConfig.fingerprint}|${WALLET.toLowerCase()}|RED|CommitmentCreated`);
        if (cursor?.backfill_complete) {
          readyRes = await getRedCommitmentsForUser(pool, { userId: 7 }, {
            config: wideConfig,
            provider,
            cache: createPositionsCache(),
            logger
          });
          break;
        }
      }
      const elapsedMs = performance.now() - t0;
      const state = loop.getState();

      expect(readyRes).not.toBeNull();
      expect(elapsedMs).toBeLessThan(5000);
      expect(state.maxConcurrentRunning).toBe(1); // Cero solapamiento entre ciclos
      expect(state.ticksExecuted).toBeGreaterThan(0);
      expect(readyRes.reconciledExact).toBe(true);
      expect(readyRes.backfillInProgress).toBe(false);
      expect(readyRes.totalRed).toBe('45.55');
      expect(readyRes.activeCount).toBe(4);
    } finally {
      loop.stop();
    }
  });
});
