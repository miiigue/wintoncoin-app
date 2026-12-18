'use strict';
const { Interface, parseUnits } = require('ethers');

test('V6 conserva base y ciclo después de confirmación con respuesta perdida y un reinicio del servicio', async () => {
    jest.resetModules();
    const wallet = '0x' + '11'.repeat(20);
    const risk = '0x' + '22'.repeat(20);
    const ledger = '0x' + '33'.repeat(20);
    let started = Math.floor(Date.now() / 1000) - 60;
    let matured = 1;
    let awardTotal = '0';
    const row = { web3_wallet_address: wallet, red_credit_limit_override: null,
        last_mora_cured_at: new Date(), mora_penalty_base_limit: '50', mora_target_limit: '100',
        mora_episode_base_limit: null, mora_episode_started_at: null };
    const query = jest.fn(async (sql, args) => {
        if(sql.includes('SUM(until_epoch-since_epoch)'))return {rows:[{seconds:'0'}]};
        if (sql.includes('SELECT web3_wallet_address')) return { rows: [{ ...row }] };
        if (sql.includes('SELECT id FROM chain_operations')) return { rowCount: 0, rows: [] };
        if (sql.includes('FROM credit_referral_awards')) return { rows: [{ total: awardTotal, after_start: 0 }] };
        if (sql.includes('SET mora_episode_base_limit=$1')) {
            row.mora_episode_base_limit = args[0];
            row.mora_episode_started_at = new Date(args[1] * 1000);
            row.last_mora_cured_at = null;
            row.mora_target_limit = args[2];
            row.mora_episode_target_base = args[2];
            row.mora_episode_earned_base = args[4];
            row.mora_episode_referral_base = args[5];
            row.mora_episode_bonus_applied = 0;
        }
        if (sql.includes('SET mora_penalty_base_limit=$1')) {
            row.mora_penalty_base_limit = args[0];
            if (sql.includes('mora_episode_bonus_applied=$3')) row.mora_episode_bonus_applied = args[2];
        }
        if (sql.includes('SET mora_target_limit=$1')) row.mora_target_limit = args[0];
        if (sql.includes('SET last_mora_cured_at = NOW()')) {
            row.last_mora_cured_at = new Date(Date.now());
            row.mora_episode_base_limit = null;
            row.mora_episode_started_at = null;
        }
        return { rows: [], rowCount: 1 };
    });
    const riskAbi = new Interface(['function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))']);
    const ledgerAbi = new Interface(['function matured(address) view returns(uint256)', 'function firstLotId(address) view returns(uint256)',
        'function lot(address,uint256) view returns(uint256 dueAt,uint256 amount,uint256 fee,uint256 margin,bool active)']);
    let chainLimit = parseUnits('70', 6);
    const provider = { call: async tx => {
        if (tx.to.toLowerCase() === risk) return riskAbi.encodeFunctionResult('profile', [[chainLimit, 2, true]]);
        const method = ledgerAbi.parseTransaction(tx).name;
        return ledgerAbi.encodeFunctionResult(method, method === 'lot' ? [started, 1000000, 0, 0, true] : [method === 'matured' ? matured : 1]);
    } };
    const write = jest.fn(async (_wallet, amount) => {
        expect(row.mora_episode_base_limit).not.toBeNull();
        chainLimit = parseUnits(String(amount), 6);
        if (write.mock.calls.length === 1) throw new Error('Respuesta RPC perdida después de confirmar');
        return { operationId: 'confirmed-operation' };
    });
    jest.doMock('../src/config/db', () => ({ query }));
    jest.doMock('../src/services/chainOperationStore', () => ({ locked: async (_pool, _key, callback) => callback({ query }) }));
    jest.doMock('../src/services/v6ChainBridge', () => ({
        activeV6Config: () => ({ contracts: { RiskRegistry: risk, CommitmentLedger: ledger } }),
        getUserAuditDetailedV6: async()=>({success:true,blockTimestamp:Math.floor(Date.now()/1000),
            blockHash:'0x'+'a'.repeat(64),debtLots:[{isOverdue:true}],
            credit:{hasMatured:true,settlementState:'uncovered',isDelinquent:true,
              isKYCVerified:true,baseLimit:require('ethers').formatUnits(chainLimit,6)}})
    }));
    jest.doMock('../src/services/web3BridgeService', () => ({ provider, setCreditLimit: write }));
    let service = require('../src/services/creditScoringService');
    service.calculateUserScore = async () => 100;
    await expect(service.syncCreditLimitOnChain(1)).rejects.toThrow('Respuesta RPC perdida');
    expect(chainLimit).toBe(parseUnits('35', 6));
    jest.resetModules();
    service = require('../src/services/creditScoringService');
    service.calculateUserScore = async () => 100;
    await expect(service.syncCreditLimitOnChain(1)).resolves.toMatchObject({ reason: 'already_current' });
    expect(write).toHaveBeenCalledTimes(1);
    const clock = jest.spyOn(Date, 'now').mockReturnValue((started + 31 * 86400) * 1000);
    try {
        await service.syncCreditLimitOnChain(1);
        expect(chainLimit).toBe(parseUnits('17.5', 6));
        expect(row.mora_episode_base_limit).toBe(70);
        // Even a reduced current policy must close the completed episode.
        matured = 0;
        service.calculateUserScore = async () => 10;
        await service.syncCreditLimitOnChain(1);
        expect(row.mora_episode_base_limit).toBeNull();
        expect(row.last_mora_cured_at).not.toBeNull();
        matured = 1;
        started = Math.floor(Date.now() / 1000) - 60;
        await service.syncCreditLimitOnChain(1);
        expect(row.mora_episode_base_limit).toBe(17.5);
        expect(chainLimit).toBe(parseUnits('8.75', 6));
        await service.syncCreditLimitOnChain(1);
        expect(chainLimit).toBe(parseUnits('8.75', 6));
        awardTotal = '4';
        service.calculateUserScore = async () => 104;
        await service.syncCreditLimitOnChain(1);
        expect(chainLimit).toBe(parseUnits('12.75', 6));
        await service.syncCreditLimitOnChain(1);
        expect(chainLimit).toBe(parseUnits('12.75', 6));
        expect(row.mora_target_limit).toBe(104);
    } finally { clock.mockRestore(); }
});
