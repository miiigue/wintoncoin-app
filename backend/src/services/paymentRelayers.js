'use strict';
const {Wallet}=require('ethers');
const {error}=require('./chainOperationStore');

// Only ordinary Demo payments can use additional, dedicated test signers.
// The journal pins the sender before authorization. Never rotate on retry.
function paymentSigner(config,payerId,sender,options={},env=process.env){
    const primary=new Wallet(options.relayerKey||env.RELAYER_PRIVATE_KEY);
    if(config.epoch!=='V6_DEMO'||String(config.chainId)!=='11155420'||
       env.IS_DEMO_ENV!=='true'||env.WINTON_ENVIRONMENT_ID!=='demo'||
       !env.DEMO_PAYMENT_RELAYER_KEYS)return primary;
    const keys=env.DEMO_PAYMENT_RELAYER_KEYS.split(',').map(k=>k.trim());
    const invalid=()=>error('Revisa la configuración de operadores de pagos de prueba.',503);
    if(keys.length>7||keys.some(k=>!/^0x[0-9a-f]{64}$/i.test(k)))throw invalid();
    let signers;
    try{signers=[primary,...keys.map(k=>new Wallet(k))];}catch{throw invalid();}
    if(new Set(signers.map(s=>s.address)).size!==signers.length)throw invalid();
    if(sender){
        const pinned=signers.find(s=>s.address.toLowerCase()===sender.toLowerCase());
        if(!pinned)throw invalid();
        return pinned;
    }
    if(!/^[1-9][0-9]*$/.test(String(payerId)))throw invalid();
    return signers[Number(BigInt(payerId)%BigInt(signers.length))];
}
module.exports={paymentSigner};
