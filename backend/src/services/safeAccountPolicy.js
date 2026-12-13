'use strict';
const {readFileSync}=require('fs');
const path=require('path');
const {Contract,Interface,getAddress,keccak256,toUtf8Bytes,ZeroAddress}=require('ethers');
const {error}=require('./chainOperationStore');
const abi=[
 'function nonce() view returns(uint256)','function VERSION() view returns(string)',
 'function getOwners() view returns(address[])','function getThreshold() view returns(uint256)',
 'function getModulesPaginated(address,uint256) view returns(address[],address)',
 'function getStorageAt(uint256,uint256) view returns(bytes)',
 'function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns(bytes32)',
 'function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns(bool)',
 'function setup(address[],uint256,address,bytes,address,address,uint256,address)',
 'function enableModule(address)'
];
const recoveryAbi=[
 'function getGuardians(address) view returns(address[])','function threshold(address) view returns(uint256)',
 'function addGuardianWithThreshold(address,uint256)',
 'function getRecoveryRequest(address) view returns(tuple(uint256 guardiansApprovalCount,uint256 newThreshold,uint64 executeAfter,address[] newOwners))',
 'function nonce(address) view returns(uint256)',
 'function getRecoveryHash(address,address[],uint256,uint256) view returns(bytes32)',
 'function multiConfirmRecovery(address,address[],uint256,tuple(address signer,bytes signature)[],bool)',
 'function finalizeRecovery(address)','function cancelRecovery()'
];
const SENTINEL='0x0000000000000000000000000000000000000001';
function configuration(env=process.env) {
    // Use the same validated deployment selection as the economic contracts.
    // An explicit custom path always wins and an invalid path never falls back.
    const activeChainId=require('./marketplaceDeployment').configuration(env).chainId;
    const file=env.SMART_ACCOUNT_MANIFEST || (activeChainId==='11155420'
        ? path.resolve(__dirname,'../../config/accounts/optimism-sepolia.json') : null);
    if(!file)throw error('La activación de cuentas recuperables está pendiente de configurar y verificar.',503);
    const c=JSON.parse(readFileSync(file,'utf8'));
    if(activeChainId!==String(c.chainId))throw error('La red de la cuenta no coincide con la configuración del servicio.',503);
    if(c.version!==1||!['10','11155420','31337','1337'].includes(String(c.chainId))||c.safeVersion!=='1.4.1')throw error('Manifiesto de cuentas no admitido.',503);
    for(const key of ['singleton','factory','fallbackHandler','passkeyFactory','passkeyVerifier','recoveryModule']) {
        const item=c.contracts?.[key];
        if(!item||getAddress(item.address)===ZeroAddress||!/^0x[0-9a-f]{64}$/i.test(item.codeHash))throw error('Falta verificar el contrato '+key,503);
    }
    if(!/^0x[0-9a-f]{64}$/i.test(c.proxyCodeHash||''))throw error('Falta verificar el código de la cuenta.',503);
    if(!Number.isInteger(c.recoveryDelaySeconds)||c.recoveryDelaySeconds<86400)throw error('Plazo de recuperación inseguro.',503);
    if(!c.publicRpcUrl||!/^https:\/\//.test(c.publicRpcUrl)&&!/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(c.publicRpcUrl))throw error('RPC público no configurado.',503);
    return {...c,hash:keccak256(toUtf8Bytes(JSON.stringify(c)))};
}
async function validateInfrastructure(rpc,config) {
    return checkInfrastructure(rpc,config);
}
async function group(tasks,block) {
    if (!block) {
        const values=[];
        for (const task of tasks) values.push(await task());
        return values;
    }
    const results=await Promise.allSettled(tasks.map(task=>task()));
    const failure=results.find(r=>r.status==='rejected');
    if(failure) throw failure.reason;
    return results.map(r=>r.value);
}
async function checkInfrastructure(rpc,config,block) {
    if(String((await rpc.getNetwork()).chainId)!==String(config.chainId))throw error('Red de recuperación incorrecta.',503);
    await group(Object.entries(config.contracts).map(([name,item])=>async()=>{
        const code=await rpc.getCode(item.address,...(block?[block.number]:[]));
        if(code==='0x'||keccak256(code).toLowerCase()!==item.codeHash.toLowerCase())throw error('No se pudo verificar '+name,503);
    }),block);
    // The official module does not expose its immutable delay. The manifest must
    // come from a reviewed deployment artifact, with a pinned runtime code hash.
    if(!config.recoveryDeploymentEvidence)throw error('Falta la evidencia del plazo del módulo de recuperación.',503);
}
function transaction(call,nonce) {
    // Zero refund fields: sponsored calls can never charge/refund from user funds.
    return {to:getAddress(call.to),value:String(call.value||'0'),data:call.data,operation:0,
        safeTxGas:'0',baseGas:'0',gasPrice:'0',gasToken:ZeroAddress,refundReceiver:ZeroAddress,nonce:String(nonce)};
}
function args(tx){return [tx.to,tx.value,tx.data,tx.operation,tx.safeTxGas,tx.baseGas,tx.gasPrice,tx.gasToken,tx.refundReceiver];}
function execution(account,tx,signature) {
    if(typeof signature!=='string'||!/^0x(?:[0-9a-f]{2}){65,16384}$/i.test(signature))throw error('Autorización inválida.',400);
    return {to:account,value:'0',data:new Interface(abi).encodeFunctionData('execTransaction',[...args(tx),signature]),label:'Operación autorizada en el dispositivo'};
}
async function validateAccount(rpc,config,account,{allowUnconfiguredRecovery=false}={}) {
    if(rpc.expectedChain===11155420n && String(config.chainId)==='11155420') {
        const {ChainRpcProvider}=require('./chainRpcProvider');
        if (rpc instanceof ChainRpcProvider && !rpc.verificationOnly) {
            const reader=new ChainRpcProvider(rpc.urls,11155420,rpc.requestTimeout,true);
            try {
                const block=await reader.getBlock('latest');
                if(!block?.hash || !Number.isSafeInteger(block.number))throw error('Bloque de validación incompleto.',503);
                await checkAccount(reader,config,account,allowUnconfiguredRecovery,block);
                if((await reader.getBlock(block.number))?.hash!==block.hash)throw error('El bloque de validación cambió.',503);
                return new Contract(account.address,abi,rpc);
            } finally { reader.destroy(); }
        }
    }
    return checkAccount(rpc,config,account,allowUnconfiguredRecovery);
}
async function checkAccount(rpc,config,account,allowUnconfiguredRecovery,block) {
    await checkInfrastructure(rpc,config,block);
    const tag=block?[block.number]:[];
    const opts=block?[{blockTag:block.number}]:[];
    const safe=new Contract(account.address,abi,rpc);
    const code=await rpc.getCode(account.address,...tag);
    if(code==='0x'||keccak256(code)!==config.proxyCodeHash)throw error('Código de cuenta no verificado.');
    const [handler,guard,singleton]=await group([
        ()=>rpc.getStorage(account.address,keccak256(toUtf8Bytes('fallback_manager.handler.address')),...tag),
        ()=>rpc.getStorage(account.address,keccak256(toUtf8Bytes('guard_manager.guard.address')),...tag),
        ()=>rpc.getStorage(account.address,0,...tag)
    ],block);
    if(getAddress('0x'+handler.slice(-40))!==getAddress(config.contracts.fallbackHandler.address)||BigInt(guard)!==0n)throw error('La cuenta tiene extensiones no verificadas.');
    // Safe proxy slot 0 is its singleton. Reject other account implementations.
    if(getAddress('0x'+singleton.slice(-40))!==getAddress(config.contracts.singleton.address))throw error('Implementación de cuenta no admitida.');
    const [owners,version,threshold,[modules,next]]=await group([
        ()=>safe.getOwners(...opts),()=>safe.VERSION(...opts),()=>safe.getThreshold(...opts),
        ()=>safe.getModulesPaginated(SENTINEL,10,...opts)
    ],block);
    if(owners.length!==1||owners[0].toLowerCase()!==account.passkey.owner.toLowerCase())throw error('El acceso cambió; concilia la recuperación antes de operar.');
    if(version!==config.safeVersion||threshold!==1n)throw error('Configuración de cuenta pendiente de revisión.');
    if(next.toLowerCase()!==SENTINEL||modules.some(m=>m.toLowerCase()!==config.contracts.recoveryModule.address.toLowerCase()))throw error('La cuenta tiene permisos adicionales no verificados.');
    if(!allowUnconfiguredRecovery) {
        if(modules.length!==1)throw error('Completa el respaldo de recuperación.');
        const recovery=new Contract(config.contracts.recoveryModule.address,recoveryAbi,rpc);
        const [guardians,required]=await group([
            ()=>recovery.getGuardians(account.address,...opts),()=>recovery.threshold(account.address,...opts)
        ],block);
        if(guardians.length!==1||guardians[0].toLowerCase()!==account.recovery_address.toLowerCase()||required!==1n)throw error('Respaldo de recuperación pendiente de verificar.');
    }
    return safe;
}
module.exports={abi,recoveryAbi,SENTINEL,configuration,validateInfrastructure,validateAccount,transaction,args,execution};
