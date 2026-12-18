'use strict';
const fs = require('fs');
const path = require('path');
const {createHash} = require('crypto');
const {Contract,getAddress,keccak256} = require('ethers');
const legacy = require('./chainDeployment');
const {validateV6Demo} = require('./validateV6Demo');

/**
 * Determina de forma canónica si una época corresponde a la arquitectura modular V6
 * (ej. V6_DEMO, V6_MAINNET, V6_PROD), desacoplando la lógica V6 del entorno Demo.
 */
function isV6Epoch(epoch) {
  return /^V6(?:_|$)/.test(String(epoch || ''));
}

function configuration(env = process.env) {
  const base = legacy.configuration(env);
  if (env.IS_DEMO_ENV !== 'true' || env.WINTON_ENVIRONMENT_ID !== 'demo') return base;
  if (base.chainId !== '11155420') throw Error('Red incorrecta para pagos V6');
  const raw = fs.readFileSync(path.resolve(__dirname,'../../../web3-contracts/deployments/v6-demo-candidate.json'));
  const digest = createHash('sha256').update(raw).digest('hex');
  if (digest !== require('./v6ReleasePin').manifestSha256) throw Error('Manifiesto V6 no reconocido');
  const manifest = JSON.parse(raw);
  if (manifest.chainId !== base.chainId || manifest.epoch !== 'V6_DEMO') throw Error('Suite de pagos V6 incorrecta');
  const config={chainId:base.chainId, epoch:manifest.epoch, contracts:manifest.contracts, fingerprint:'0x'+digest, manifest};
  // Preserve the exact previously pinned bytes if the sole edit was the admission flag.
  // Never trust a fingerprint or a path supplied by a checkout row.
  if(manifest.saleCheckoutEnabled===false){
    const previous=raw.toString().replace(/("saleCheckoutEnabled"\s*:\s*)false/, '$1true');
    if(JSON.parse(previous).saleCheckoutEnabled===true)
      Object.defineProperty(config,'enabledFingerprint',{value:'0x'+createHash('sha256').update(previous).digest('hex')});
  }
  return config;
}
function settlementDeployment(active,fingerprint) {
  if(active?.chainId!=='11155420'||active.epoch!=='V6_DEMO'||!/^0x[a-f0-9]{64}$/.test(fingerprint))
    throw Error('Identidad de venta no reconocida');
  if(active.fingerprint===fingerprint)return active;
  if(active.enabledFingerprint===fingerprint)return {...active,fingerprint,manifest:{...active.manifest,saleCheckoutEnabled:true}};
  // Other changes require an explicitly reviewed archive in deployments/sales.
  const digest=fingerprint.slice(2);
  if(!require('./v6ReleasePin').saleHistorySha256?.includes(digest))throw Error('Falta manifiesto de venta verificado');
  const raw=fs.readFileSync(path.resolve(__dirname,'../../../web3-contracts/deployments/sales',digest+'.json'));
  if(createHash('sha256').update(raw).digest('hex')!==digest)throw Error('Archivo de ventas alterado');
  const manifest=JSON.parse(raw);
  if(manifest.chainId!==active.chainId||manifest.epoch!==active.epoch||manifest.saleCheckoutEnabled!==true)
    throw Error('Archivo de ventas incompatible');
  return {chainId:manifest.chainId,epoch:manifest.epoch,contracts:manifest.contracts,manifest,fingerprint};
}
async function validate(rpc,config) {
  if(!isV6Epoch(config?.epoch)) return legacy.validate(rpc,config);
  return validateV6Demo({provider:rpc,contracts:config.contracts,manifest:config.manifest,
    Contract,getAddress,keccak256,requireFrozen:false});
}
module.exports = {configuration,validate,isV6Epoch,provider:legacy.provider,settlementDeployment};
