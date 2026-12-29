'use strict';
const {keccak256,Transaction,Contract}=require('ethers');
const {error}=require('./chainOperationStore');
async function prepareStep(provider,signer,call,chainId) {
    require('./economicWriteGate').assertStatic({operation:call?.label});
    const sender=await signer.getAddress();
    const [network,fees,nonce,latest]=await Promise.all([provider.getNetwork(),provider.getFeeData(),provider.getTransactionCount(sender,'pending'),provider.getTransactionCount(sender,'latest')]);
    if(String(network.chainId)!==String(chainId))throw error('Red incorrecta.',503);
    if(nonce!==latest)throw Object.assign(error('Tu billetera tiene otra transacción pendiente.'),{code:'SIGNER_NONCE_PENDING'});
    const gasLimit=(await provider.estimateGas({...call,from:sender}))*125n/100n;
    if(gasLimit>8000000n)throw error('La operación requiere demasiado gas. Debe procesarse en partes.');
    const gasPrice=fees.gasPrice;
    if(!gasPrice)throw error('No se pudo estimar el coste de red.',503);
    const {label,...transaction}=call;
    const unsigned={...transaction,chainId:BigInt(chainId),nonce,gasLimit,gasPrice,type:0};
    let extra=0n;
    if(['10','11155420'].includes(String(chainId))) {
        const oracle=new Contract('0x420000000000000000000000000000000000000F',['function getL1Fee(bytes) view returns(uint256)','function getOperatorFee(uint256) view returns(uint256)'],provider);
        // Fail closed if the network fee API changed; don't assume L2 gas is the whole fee.
        const [l1,operator]=await Promise.all([oracle.getL1Fee(Transaction.from(unsigned).unsignedSerialized),oracle.getOperatorFee(gasLimit)]);
        extra=l1+operator;
    }
    const budget=gasLimit*gasPrice+extra*2n;
    if(await provider.getBalance(sender)<budget+BigInt(call.value || 0))throw Object.assign(error('No hay gas suficiente para esta operación.',402),{requiredWei:(budget+BigInt(call.value || 0)).toString()});
    // No network calls inside the shared sponsorship budget lock.
    return async maxFeeWei=>{
        if(budget>BigInt(maxFeeWei))throw error('El coste de red supera el máximo autorizado. Vuelve a consultar el importe.');
        require('./economicWriteGate').assertStatic({operation:label});
        const raw=await signer.signTransaction(unsigned);
        return {raw,hash:keccak256(raw),label:label || 'Operación',nonce:Transaction.from(raw).nonce};
    };
}
async function signStep(provider,signer,call,chainId,maxFeeWei) {
    const sign=await prepareStep(provider,signer,call,chainId);
    return sign(maxFeeWei);
}
module.exports={signStep,prepareStep};
