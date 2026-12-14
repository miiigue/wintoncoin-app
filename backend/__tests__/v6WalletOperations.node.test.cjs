'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const dep=require('../src/services/marketplaceDeployment');const gate=require('../src/services/economicWriteGate');
const {WalletOperations}=require('../src/services/walletOperations');
const {ChainOperationStore}=require('../src/services/chainOperationStore');
const c=Object.fromEntries(['USDT','CollateralVaultV6','PaymentEngine','BlueTokenV6','RedTokenV6','ExchangeCustody','ExchangeRouter','ExchangeConfig','RiskRegistry'].map((n,i)=>[n,'0x'+String(i+1).padStart(40,'0')]));
const user='0x'+'9'.repeat(40);
test('compra anterior sin permiso vigente no pide firma y puede abandonarse',async()=>{
  const data=new (require('ethers').Interface)(['function createOrder(uint8,uint128)']).encodeFunctionData('createOrder',[1,10000000n]);
  let allowed=0n;
  class Token {constructor(addr){assert.equal(addr,c.USDT);}async allowance(a,b){assert.equal(a,user);assert.equal(b,c.ExchangeCustody);return allowed;}}
  const service=new WalletOperations({}, {}, {epoch:'V6_DEMO',chainId:'11155420',contracts:c}, {}, {ContractClass:Token});
  const iface=new (require('ethers').Interface)(['function approve(address,uint256)','function depositAndCreateAmortizationOrder(uint128)']);
  const row={kind:'buy',state:'prepared',steps:[{confirmed:true}],payload:{account:user,plan:[
   {label:'Aprobar',to:c.USDT,data:iface.encodeFunctionData('approve',[c.ExchangeCustody,10000000n])},
   {to:c.ExchangeRouter,data,label:'Comprar'}],planLength:2}};
  service.store={get:async()=>row,reconcile:async()=>({state:'prepared',requiresSignature:true,steps:row.steps})};
  const status=await service.status(8,'op');
  assert.equal(status.stalePlan,true);assert.equal(status.authorization,null);assert.equal(status.requiresSignature,false);
  assert.deepEqual(status.stepLabels,['Aprobar','Comprar']);
  assert.deepEqual(status.stepDetails[0],{token:'USDT',amount:'10.0',target:c.ExchangeCustody,permission:true});
  allowed=10000000n;
  assert.equal(await service.staleOrder(row),false);
  row.payload.plan[0].data=iface.encodeFunctionData('approve',[c.CollateralVaultV6,0n]);
  row.payload.plan[1]={to:c.CollateralVaultV6,data:iface.encodeFunctionData('depositAndCreateAmortizationOrder',[12000000n])};
  service.ContractClass=class {async allowance(a,b){assert.equal(b,c.CollateralVaultV6);return 0n;}};
  const vault=await service.status(8,'op');
  assert.equal(vault.stalePlan,true);
  assert.equal(vault.stepDetails[0].amount,'0.0');
  assert.deepEqual(vault.stepDetails[1],{token:'USDT',amount:'12.0',target:c.CollateralVaultV6,permission:false});
});
test('prepare V6 verifica KYC en RiskRegistry y guarda el plan junto a la época',async()=>{
  const originalGate=gate.assertOperational,originalValidate=dep.validate;let kycAt, saved;
  gate.assertOperational=async()=>{};dep.validate=async()=>{};
  class MockContract{constructor(addr){this.addr=addr;}async isKYCVerified(){kycAt=this.addr;return true;}async balanceOf(){return 10000000n;}async allowance(){return 0n;}}
  const safe={relayer:()=>({address:user})};
  try {
    const service=new WalletOperations({}, {}, {epoch:'V6_DEMO',chainId:'11155420',fingerprint:'v6',contracts:c}, {}, {ContractClass:MockContract,safeExecution:safe});
    assert.equal(service.store.deployment,dep);
    service.identity=async()=>({address:user});service.store={prepare:async input=>{saved=input;return {id:input.id,kind:input.kind,state:'prepared',steps:[]};}};
    await service.prepare(1,{action:'deposit',amount:'1'});
    assert.equal(kycAt,c.RiskRegistry);assert.equal(saved.payload.kycContract,c.RiskRegistry);assert.equal(saved.payload.fingerprint,'v6');assert.equal(saved.payload.plan[1].to,c.CollateralVaultV6);
  } finally {gate.assertOperational=originalGate;dep.validate=originalValidate;}
});
test('prepare V6 exige consentimiento vigente para activar autoCollateral y prepara secureOrder y autoCollateral',async()=>{
  const originalGate=gate.assertOperational,originalValidate=dep.validate;
  gate.assertOperational=async()=>{};dep.validate=async()=>{};
  let consentChecks=0;const plans=[];
  class MockContract{async isKYCVerified(){return true;}}
  const safe={relayer:()=>({address:user})};
  const missingConsent={assertCurrentConsent:async()=>{throw new Error('Debes aceptar la versión vigente del consentimiento');}};
  const acceptedConsent={assertCurrentConsent:async()=>{consentChecks++;}};
  try {
    const blocked=new WalletOperations({}, {}, {epoch:'V6_DEMO',chainId:'11155420',fingerprint:'v6',contracts:c}, {}, {ContractClass:MockContract,safeExecution:safe,consentService:missingConsent});
    blocked.identity=async()=>({address:user});
    await assert.rejects(blocked.prepare(1,{action:'autoCollateral',enabled:true}),/consentimiento/);

    const service=new WalletOperations({}, {}, {epoch:'V6_DEMO',chainId:'11155420',fingerprint:'v6',contracts:c}, {}, {ContractClass:MockContract,safeExecution:safe,consentService:acceptedConsent});
    service.identity=async()=>({address:user});
    service.store={prepare:async input=>{plans.push(input);return {id:input.id,kind:input.kind,state:'prepared',steps:[]};}};
    await service.prepare(1,{action:'autoCollateral',enabled:true});
    await service.prepare(1,{action:'secureOrder',orderId:'5',amount:'10'});
    assert.equal(consentChecks,1);
    assert.equal(plans[0].payload.plan[0].to,c.CollateralVaultV6);
    assert.equal(plans[1].payload.plan[0].to,c.CollateralVaultV6);
  } finally {gate.assertOperational=originalGate;dep.validate=originalValidate;}
});
test('reconciliación usa selector V6 y bloquea huella distinta sin transmitir',async()=>{
  let gateCalls=0;const deployment={configuration:()=>({epoch:'V6_DEMO',chainId:'11155420',fingerprint:'otra'})};
  const writeGate={operationalStatus:async()=>{gateCalls++;return {enabled:true};},isContainmentAction:()=>false};
  const store=new ChainOperationStore({}, {}, {deployment,writeGate});store.quarantine=async()=>({state:'conflict'});
  const result=await store.ensureBroadcastAllowed({chain_id:'11155420',kind:'buy',payload:{fingerprint:'esperada'}},{});
  assert.equal(result.allowed,false);assert.equal(gateCalls,0);
});
