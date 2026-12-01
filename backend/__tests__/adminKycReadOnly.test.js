'use strict';

test.each([
    [{ success: true, credit: { isKYCVerified: false }, finality: 'safe', blockNumber: 12 }, false, false],
    [{ success: true, credit: { isKYCVerified: true }, finality: 'safe', blockNumber: 12 }, true, true],
    [{ success: false }, null, null],
    [{ success: true, credit: {} }, null, null]
])('consulta KYC sin otorgar/revocar ni encolar desde snapshot %j', async (snapshot, verified, synced) => {
    jest.resetModules();
    const query = jest.fn(async sql => {
        if (!sql.trim().startsWith('SELECT')) throw new Error('Unexpected write');
        return { rowCount: 1, rows: [{ id: 4, username: 'qa', web3_wallet_address: '0x' + '11'.repeat(20), kyc_verified: true }] };
    });
    const audit = jest.fn(async () => {});
    const read = jest.fn(async () => snapshot);
    jest.doMock('../src/config/db', () => ({ query }));
    jest.doMock('../src/services/auditService', () => ({ logAuditEvent: audit }));
    jest.doMock('../src/services/web3BridgeService', () => ({ getUserAuditDetailed: read }));
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; } };
    await require('../src/controllers/admin/adminUserController').getUserKycStatus({ params: { userId: '4' }, user: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.kycOnChain).toBe(verified);
    expect(res.body.synced).toBe(synced);
    expect(res.body.kycInDatabase).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][3]).toBe('safe');
    expect(audit.mock.calls[0][2].metadata.autoSynced).toBe(false);
});
