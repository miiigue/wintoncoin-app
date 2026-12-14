'use strict';
const {Contract, getAddress, ZeroAddress}=require('ethers');
const abi=['function isKYCVerified(address) view returns(bool)'];

// Only check the exact authorization which will be signed. The deployment gate
// pins PaymentEngine.risk and .treasury to these manifest addresses. Simulation
// remains authoritative if a verification changes after this block.
async function paymentBlocker(rpc,config,row,block) {
 const p=row.payload, a=p.authorization;
 try {
  if(config.epoch!=='V6_DEMO'||String(config.chainId)!=='11155420'||
     p.epoch!==config.epoch||String(row.chain_id)!==String(config.chainId)||
     !p.fingerprint||p.fingerprint!==config.fingerprint||
     getAddress(a.payer)!==getAddress(p.payerWallet)||getAddress(a.payee)!==getAddress(p.payeeWallet)||
     !/^\d+$/.test(String(a.feeBps))||BigInt(a.feeBps)>10000n)
   throw Error('Invalid payment');
  const {RiskRegistry,ProtocolTreasuryV6}=config.contracts;
  const accounts=[a.payer,a.payee];
  // Only the original pinned engine uses the registry for the fee recipient.
  const engineHash=config.manifest?.codeHashes?.PaymentEngine;
  const legacy=!engineHash || engineHash==='0xe1ef0a901188764d854dd3f94ed150673eb78fa389d070558272eda7cbf8dfdc';
  const charge=BigInt(a.feeBps)>0n;
  if(charge && legacy)accounts.push(ProtocolTreasuryV6);
  if([RiskRegistry,...accounts].some(address=>getAddress(address)===ZeroAddress))throw Error('Invalid address');
  const anchor=block||await rpc.getBlock('latest');
  if(!Number.isSafeInteger(anchor?.number)||anchor.number<0)throw Error('Invalid block');
  const risk=new Contract(RiskRegistry,abi,rpc);
  const checks=accounts.map(address=>risk.isKYCVerified(address,{blockTag:anchor.number}));
  if(charge && !legacy)checks.push(new Contract(config.contracts.PaymentEngine,
   ['function linkedTreasury() view returns(bool)'],rpc).linkedTreasury({blockTag:anchor.number}));
  const [payer,payee,treasury]=await Promise.all(checks);
  if(payer!==true)return {code:'PAYER_KYC_REQUIRED',status:403,message:'Completa la verificación de identidad de tu billetera antes de autorizar el pago.'};
  if(payee!==true)return {code:'PAYEE_KYC_REQUIRED',status:409,message:'La cuenta destinataria aún no está habilitada para recibir este pago.'};
  if(charge&&treasury!==true)return {code:legacy?'TREASURY_KYC_REQUIRED':'TREASURY_LINK_REQUIRED',status:503,message:'El contrato de Demo no tiene habilitada la recepción de comisiones en Tesorería. Conserva la referencia. No necesitas repetir tu KYC.'};
  return null;
 } catch {
  return {code:'KYC_CHECK_UNAVAILABLE',status:503,message:'No pudimos comprobar la habilitación del pago. Consulta esta misma referencia en unos momentos.'};
 }
}
module.exports={paymentBlocker};
