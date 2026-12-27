'use strict';

const { Interface } = require('ethers');
const { readGlobalParity } = require('../src/services/demoLiquidity');

const tokenIface = new Interface([
  'function decimals() view returns(uint8)',
  'function totalSupply() view returns(uint256)',
  'function balanceOf(address) view returns(uint256)'
]);

const BLUE = '0x0000000000000000000000000000000000000001';
const RED = '0x0000000000000000000000000000000000000002';
const TREASURY = '0x0000000000000000000000000000000000000003';

function makeProvider({
  chainId = 11155420n,
  block,
  blockAfter = block,
  blueDecimals = 6n,
  redDecimals = 6n,
  blueSupply,
  redSupply,
  treasuryBal
}) {
  const seenBlockTags = [];
  return {
    seenBlockTags,
    getNetwork: jest.fn(async () => ({ chainId })),
    getBlock: jest.fn(async (tag) => {
      if (tag === 'safe') return block;
      if (tag === block?.number) return blockAfter;
      throw new Error(`Tag inesperado: ${tag}`);
    }),
    call: jest.fn(async ({ to, data, blockTag }) => {
      seenBlockTags.push(blockTag);
      if (data.startsWith(tokenIface.getFunction('decimals').selector)) {
        const dec = to.toLowerCase() === BLUE ? blueDecimals : redDecimals;
        return tokenIface.encodeFunctionResult('decimals', [dec]);
      }
      if (data.startsWith(tokenIface.getFunction('totalSupply').selector)) {
        const val = to.toLowerCase() === BLUE ? blueSupply : redSupply;
        return tokenIface.encodeFunctionResult('totalSupply', [val]);
      }
      if (data.startsWith(tokenIface.getFunction('balanceOf').selector)) {
        return tokenIface.encodeFunctionResult('balanceOf', [treasuryBal]);
      }
      throw new Error('Selector no esperado');
    })
  };
}

describe('demoLiquidity.readGlobalParity (CODEX-327)', () => {
  const baseConfig = {
    chainId: '11155420',
    contracts: {
      BlueTokenV6: BLUE,
      RedTokenV6: RED,
      ProtocolTreasuryV6: TREASURY
    }
  };

  test('bloque 53296206: paridad exacta 264.4286 con Tesorería 14.4966 y mismo blockTag', async () => {
    const provider = makeProvider({
      block: { number: 53296206, hash: '0xbe5cea64dd27bd4d7fedc1d867ec525a8201d5d8d298fcdacf8caaef79b97ab0' },
      blueSupply: 264428600n,
      redSupply: 264428600n,
      treasuryBal: 14496600n
    });
    const res = await readGlobalParity(baseConfig, provider);
    expect(res.available).toBe(true);
    expect(res.parityOk).toBe(true);
    expect(res.blueTotalSupply).toBe('264.4286');
    expect(res.redTotalSupply).toBe('264.4286');
    expect(res.treasuryAvailable).toBe(true);
    expect(res.treasuryBlueBalance).toBe('14.4966');
    expect(res.difference).toBe('0.0');
    expect(provider.seenBlockTags.length).toBeGreaterThan(0);
    expect(new Set(provider.seenBlockTags)).toEqual(new Set([53296206]));
  });

  test('bloque 53299460: paridad exacta 266.5286 con Tesorería 14.5966', async () => {
    const provider = makeProvider({
      block: { number: 53299460, hash: '0xcc5742c1b145ddb0d5482e9faa9fd8c9776f437e200496aed2441c8cb968c432' },
      blueSupply: 266528600n,
      redSupply: 266528600n,
      treasuryBal: 14596600n
    });
    const res = await readGlobalParity(baseConfig, provider);
    expect(res.available).toBe(true);
    expect(res.parityOk).toBe(true);
    expect(res.blueTotalSupply).toBe('266.5286');
    expect(res.redTotalSupply).toBe('266.5286');
    expect(res.treasuryBlueBalance).toBe('14.5966');
  });

  test('detecta paridad rota con diferencia exacta', async () => {
    const provider = makeProvider({
      block: { number: 53299461, hash: '0xabc' },
      blueSupply: 100000000n,
      redSupply: 100500000n,
      treasuryBal: 500000n
    });
    const res = await readGlobalParity(baseConfig, provider);
    expect(res.available).toBe(true);
    expect(res.parityOk).toBe(false);
    expect(res.difference).toBe('0.5');
  });

  test('sin ProtocolTreasuryV6 devuelve treasuryAvailable: false y balance null', async () => {
    const provider = makeProvider({
      block: { number: 53299460, hash: '0xabc' },
      blueSupply: 100000000n,
      redSupply: 100000000n,
      treasuryBal: 0n
    });
    const res = await readGlobalParity({ chainId: '11155420', contracts: { BlueTokenV6: BLUE, RedTokenV6: RED } }, provider);
    expect(res.available).toBe(true);
    expect(res.treasuryAvailable).toBe(false);
    expect(res.treasuryBlueBalance).toBeNull();
  });

  test('rechaza red incorrecta, decimales incorrectos y cambio de hash durante lectura', async () => {
    const wrongChain = makeProvider({
      chainId: 10n,
      block: { number: 53299460, hash: '0xabc' },
      blueSupply: 100000000n,
      redSupply: 100000000n,
      treasuryBal: 0n
    });
    expect(await readGlobalParity(baseConfig, wrongChain)).toEqual({ available: false, error: 'chain_mismatch' });

    const wrongDec = makeProvider({
      block: { number: 53299460, hash: '0xabc' },
      blueDecimals: 18n,
      blueSupply: 100000000n,
      redSupply: 100000000n,
      treasuryBal: 0n
    });
    expect(await readGlobalParity(baseConfig, wrongDec)).toEqual({ available: false, error: 'decimals_mismatch' });

    const hashChanged = makeProvider({
      block: { number: 53299460, hash: '0xaaa' },
      blockAfter: { number: 53299460, hash: '0xbbb' },
      blueSupply: 100000000n,
      redSupply: 100000000n,
      treasuryBal: 0n
    });
    expect(await readGlobalParity(baseConfig, hashChanged)).toEqual({ available: false, error: 'block_hash_changed' });
  });

  test('fallo de bloque safe o RPC devuelve available: false (nunca 0)', async () => {
    const resNull = await readGlobalParity(baseConfig, {
      getNetwork: async () => ({ chainId: 11155420n }),
      getBlock: async () => null
    });
    expect(resNull).toEqual({ available: false, error: 'safe_block_unavailable' });

    const resErr = await readGlobalParity(baseConfig, {
      getNetwork: async () => ({ chainId: 11155420n }),
      getBlock: async () => { throw new Error('RPC down'); }
    });
    expect(resErr).toEqual({ available: false, error: 'parity_unavailable' });
  });
});
