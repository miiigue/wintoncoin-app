'use strict';

const { Interface, ZeroAddress, concat, dataLength, getAddress, solidityPacked } = require('ethers');
const { error } = require('./chainOperationStore');
const policy = require('./safeAccountPolicy');
const demo = require('../../config/accounts/optimism-sepolia.json');
const batch = new Interface(['function multiSend(bytes transactions)']);

function isDemoActivation(config, env = process.env) {
    return String(config.chainId) === '11155420' &&
        env.IS_DEMO_ENV === 'true' && env.WINTON_ENVIRONMENT_ID === 'demo';
}

// This is also the exact two-step format persisted by earlier registrations.
function individualSteps(config, address, recoveryAddress) {
    const module = config.contracts.recoveryModule.address;
    const guardian = getAddress(recoveryAddress);
    if (guardian === ZeroAddress || guardian === getAddress(address)) {
        throw error('La dirección de respaldo no es válida.', 409);
    }
    return [
        { to: address, data: new Interface(policy.abi).encodeFunctionData('enableModule', [module]),
          value: '0', label: 'Activar recuperación', userSignature: true },
        { to: module, data: new Interface(policy.recoveryAbi).encodeFunctionData('addGuardianWithThreshold', [guardian, 1]),
          value: '0', label: 'Registrar respaldo', userSignature: true }
    ];
}

// The outer Safe delegatecall executes only MultiSendCallOnly. Both inner
// calls are CALL with value zero. No caller-provided call list is accepted.
function encodeRecoveryBatch(config, address, recoveryAddress) {
    const calls = individualSteps(config, address, recoveryAddress);
    const packed = concat(calls.map(({ to, data }) => solidityPacked(
        ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
        [0, to, 0, dataLength(data), data]
    )));
    return {
        to: config.contracts.multiSendCallOnly.address,
        data: batch.encodeFunctionData('multiSend', [packed]),
        value: '0', operation: 1, userSignature: true, label: 'Activar billetera y registrar respaldo'
    };
}

function recoverySteps(config, address, recoveryAddress, env = process.env) {
    if (!isDemoActivation(config, env)) return individualSteps(config, address, recoveryAddress);
    // Infrastructure verification also checks the runtime code against the
    // manifest. A custom manifest cannot redirect the privileged operation.
    for (const name of ['multiSendCallOnly', 'recoveryModule']) {
        const item = config.contracts[name];
        const expected = demo.contracts[name];
        if (!item || getAddress(item.address) !== getAddress(expected.address) ||
            item.codeHash?.toLowerCase() !== expected.codeHash.toLowerCase()) {
            throw error('No se pudo verificar la configuración de la activación.', 503);
        }
    }
    return [encodeRecoveryBatch(config, address, recoveryAddress)];
}

function validateRecoveryStep(config, account, step, env = process.env) {
    // Rebuild from the stored account rather than trusting the operation JSON.
    // Never reinterpret an outstanding individual signature as a batch.
    const operation = step.operation ?? 0;
    const { address, recovery_address: guardian } = account;
    const allowed = operation === 1
        ? recoverySteps(config, address, guardian, env)
        : individualSteps(config, address, guardian);
    if (step.userSignature !== true || step.value !== '0' ||
        !allowed.some(call => (call.operation ?? 0) === operation &&
            getAddress(call.to) === getAddress(step.to) && call.data === step.data)) {
        throw error('La autorización no corresponde al respaldo de esta billetera.', 409);
    }
    return operation;
}

module.exports = { isDemoActivation, recoverySteps, validateRecoveryStep, encodeRecoveryBatch };
