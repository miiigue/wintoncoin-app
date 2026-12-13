'use strict';
const deployment = require('./marketplaceDeployment');
const gate = require('./economicWriteGate');
const pending = new WeakMap();

async function validate(selected) {
    const rpc = deployment.provider();
    try { return await deployment.validate(rpc, selected); }
    finally { rpc.destroy(); }
}

async function snapshot(pool, demo) {
    const selected = deployment.configuration();
    let verified;
    if (!demo) verified = await validate(selected);
    const operations = await gate.operationalStatus({pool, config:selected,
        onVerifiedV6: demo ? result => {
            // Candidate inspection verifies the same pinned manifest and block.
            const pin = process.env.WINTON_V6_MANIFEST_SHA256 || require('./v6ReleasePin').manifestSha256;
            if (selected.epoch === 'V6_DEMO' && selected.chainId === '11155420' &&
                result.chainId === selected.chainId && selected.fingerprint === '0x'+pin.toLowerCase()) {
                const {chainId, blockNumber, mode, contracts} = result;
                verified = {chainId, blockNumber, mode, contracts};
            }
        } : undefined
    });
    // Prelaunch and unavailable status still require a verified public directory.
    verified ??= await validate(selected);
    const contracts = deployment.isV6Epoch(selected.epoch)
        ? require('./v6ChainBridge').withCompatibilityAliases(verified.contracts)
        : verified.contracts;
    return {success:true, ...selected, ...verified, contracts, operations};
}

// Share concurrent anonymous reads only. No completed status survives a request.
function read(pool) {
    if (process.env.IS_DEMO_ENV !== 'true' || process.env.WINTON_ENVIRONMENT_ID !== 'demo')
        return snapshot(pool, false);
    if (!pending.has(pool)) {
        pending.set(pool, snapshot(pool, true).finally(() => pending.delete(pool)));
    }
    return pending.get(pool);
}
module.exports = {read};
