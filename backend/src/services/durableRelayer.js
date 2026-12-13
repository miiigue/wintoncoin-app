'use strict';
const {Wallet,keccak256}=require('ethers');
const {randomUUID}=require('crypto');
const deployment=require('./chainDeployment');
const marketplace=require('./marketplaceDeployment');
const {ChainOperationStore}=require('./chainOperationStore');
const {signStep}=require('./chainSigning');
// All institutional relayer writes share the same signer lock and journal,
// including administrative test actions. They cannot take a payment's nonce.
async function execute(bridge,contract,method,args,{deduplicate=false,requestId,actor}={}){
 const pool=require('../config/db');
 const faucet=method==='mint';
 let config;
 if(faucet){
   if(typeof requestId!=='string'||!/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(requestId))
     throw Object.assign(new Error('Referencia de solicitud inválida.'),{status:400});
   // V6 validation returns a snapshot. Journal the selected manifest fingerprint.
   config=marketplace.configuration();
   if((await contract.getAddress()).toLowerCase()!==config.contracts.USDT.toLowerCase())
     throw new Error('El token de prueba no corresponde al despliegue activo.');
 }else config=await deployment.validate(bridge.provider);
 const gate=await require('./economicWriteGate').assertOperational({pool,config,operation:method});
 // In V6 Demo the gate already validated the full pinned manifest at one block.
 if(faucet && !(config.epoch==='V6_DEMO' && String(config.chainId)==='11155420' &&
    gate?.enabled===true && gate.indexerReady===true && gate.epoch===config.epoch &&
    config.fingerprint && gate.fingerprint===config.fingerprint)) await marketplace.validate(bridge.provider,config);
 const signer=new Wallet(process.env.RELAYER_PRIVATE_KEY),store=new ChainOperationStore(pool,bridge.provider);
 const target=await contract.getAddress(),data=contract.interface.encodeFunctionData(method,args);
 const key=faucet ? "faucet:"+requestId.toLowerCase() : ['relayer',config.chainId,target.toLowerCase(),method,deduplicate?keccak256(data):randomUUID()].join(':');
 if(faucet && (!actor?.id || !actor.username))throw new Error('Falta el responsable de la solicitud.');
 const payload={to:target,data,fingerprint:config.fingerprint};
 if(faucet)payload.faucet={actor,wallet:args[0].toLowerCase(),units:String(args[1]),requestId:requestId.toLowerCase()};
 const row=await store.prepare({key,chainId:config.chainId,sender:signer.address,resource:'relayer:'+target.toLowerCase(),kind:method,payload});
 return store.authorize(row.id,null,async()=>[await signStep(bridge.provider,signer,{to:target,data,value:'0',label:method},config.chainId,process.env.MARKETPLACE_MAX_STEP_FEE_WEI||'1000000000000000')]);
}
module.exports={execute};
