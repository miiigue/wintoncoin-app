'use strict';
const { Interface } = require('ethers');
const { buildV6OwnerActionPlan } = require('../src/services/v6ChainBridge');

const wallet = '0x' + '11'.repeat(20);
const config = {
  epoch: 'V6_DEMO', chainId: '11155420',
  contracts: { RiskRegistry: '0x' + '22'.repeat(20), CommitmentLedger: '0x' + '33'.repeat(20) }
};
const abi = new Interface([
  'function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))',
  'function profileUpdateVersion() view returns(uint256)',
  'function matured(address) view returns(uint256)',
  'function setProfile(address,bool,uint128,uint8)',
  'function setKycStatus(address,bool)'
]);

function setup({ row, score = 100, profile = [0n, 3n, false], matured = 0n, rpcError, input, opts, deployment } = {}) {
  const user = {
    id: 9, web3_wallet_address: wallet, account_status: 'active', active_wallet: true,
    kyc_verified: false, prior_kyc: false, ...row
  };
  const pool = {
    query: jest.fn(async (sql, args) => {
      if (sql.includes('AS prior_kyc')) {
        expect(args).toEqual([9]);
        return { rows: [user] };
      }
      if (sql.includes('SELECT id FROM users WHERE LOWER')) return { rows: [{ id: 9 }] };
      if (sql.includes('FROM credit_policy_versions')) return { rows: [{ id: '7' }] };
      throw Error('Unexpected SQL');
    })
  };
  const provider = {
    call: jest.fn(async ({ data }) => {
      const { name } = abi.parseTransaction({ data });
      if (rpcError === name) throw Error('RPC failed');
      return abi.encodeFunctionResult(name, [{ profile, matured, profileUpdateVersion: 1n }[name]]);
    })
  };
  const calculateUserScore = jest.fn(async () => score);
  const run = () => buildV6OwnerActionPlan(provider, { ...config, ...deployment }, 'kyc',
    { walletAddress: wallet, status: true, userId: 123, level: 6, limit: '999', policyVersionId: 99, ...input },
    { pool, creditScoringService: { calculateUserScore }, targetId: 9, allowInitialCredit: true, ...opts });
  return { run, calculateUserScore, pool };
}

test.each([[100, '100000000'], [104.000001, '104000001']])('single KYC call uses the server score %s and preserves level', async (score, units) => {
  const { run, calculateUserScore, pool } = setup({ score });
  const plan = await run();
  expect(calculateUserScore).toHaveBeenCalledWith(9, pool);
  expect(plan.target).toBe(config.contracts.RiskRegistry);
  expect(plan.resource).toBe('external-owner:kyc:' + wallet);
  expect(plan.method).toBe('setProfile');
  expect(plan.data).toBe(abi.encodeFunctionData('setProfile', [wallet, true, BigInt(units), 3]));
  expect(plan.projection).toEqual({
    type: 'kyc', value: true, wallet,
    initialCredit: {
      type: 'credit_policy_sync', userId: 9, wallet, policyVersionId: 7, level: 3,
      expectedLimit: score.toFixed(6), expectedLimitUnits: units, previousOnChainLimitUnits: '0', requireKycVerified: true
    }
  });
});

test.each([
  { row: { prior_kyc: true } }, { row: { kyc_verified: true } }, { row: { active_wallet: false } },
  { row: { red_credit_limit_override: '0' } }, { row: { mora_penalty_base_limit: '1' } },
  { row: { mora_episode_started_at: new Date() } }, { row: { mora_target_limit: '10' } },
  { profile: [1n, 1n, false] }, { profile: [0n, 1n, true] }, { matured: 1n },
  { opts: { existingKyc: true } }, { opts: { allowInitialCredit: false } },
  { deployment: { epoch: 'V6_OTHER' } }, { deployment: { chainId: '1337' } },
  { input: { status: false } }, { score: 0 }
])('preserves non-initial, protected or disabled profiles %p', async options => {
  const plan = await setup(options).run();
  expect(plan.data).toBe(abi.encodeFunctionData('setKycStatus', [wallet, options.input?.status ?? true]));
  expect(plan.projection.initialCredit).toBeUndefined();
});

test.each([
  { rpcError: 'profile' }, { rpcError: 'matured' }, { score: NaN }, { score: null },
  { score: 1.0000001 }, { score: 100000001 }, { profile: [0n, 7n, false] },
  { opts: { targetId: undefined } }, { row: { account_status: 'suspended' } },
  { input: { walletAddress: config.contracts.CommitmentLedger } }
])('rejects failed checks without preparing a partial approval %p', async options => {
  await expect(setup(options).run()).rejects.toThrow();
});
