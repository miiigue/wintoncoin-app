'use strict';
const {id,Interface,Wallet}=require('ethers');
const operator=Wallet.createRandom();
const riskAbi=new Interface(['function isKYCVerified(address) view returns(bool)']);
const {MarketplacePayments}=require('../src/services/marketplacePayments');
const gate=require('../src/services/economicWriteGate');
const safe=require('../src/services/safeExecution');
const policy=require('../src/services/safeAccountPolicy');
const deployment=require('../src/services/marketplaceDeployment');

const address=n=>'0x'+String(n).repeat(40);
const config={chainId:'11155420',epoch:'V6_DEMO',fingerprint:'0x'+'a'.repeat(64),
 contracts:{PaymentAuthorization:address(1),PaymentEngine:address(2),RiskRegistry:address(6),ProtocolTreasuryV6:address(7)}};
const publication={id:5,title:'Venta'};
function fixture({busy=false,changed=false,blocked=null}={}){
 const row={id:'op',kind:'marketplace',chain_id:config.chainId,sender:operator.address.toLowerCase(),steps:[],state:'prepared',
  payload:{payerId:11,payeeId:8,payerWallet:address(4),payeeWallet:address(5),publicationId:'5',
   publicationSnapshot:id(JSON.stringify(publication)),epoch:config.epoch,fingerprint:config.fingerprint,
   authorization:{payer:address(4),payee:address(5),deadline:100,amount:'2000000',feeBps:500,duration:3600,nonce:0,
    blueAmount:'0',redAmount:'2100000',agreementHash:id('payment'),payerStateHash:id('payer')}}};
 const db={query:jest.fn(async sql=>{
  if(sql.includes('pg_try_advisory_lock'))return {rows:[{acquired:!busy}]};
  if(sql.includes('SELECT 1 FROM chain_operations'))return {rowCount:changed?0:1};
  if(sql.includes('SELECT * FROM publications'))return {rows:[publication]};
  if(sql.includes('SELECT account_status'))return {rows:[{account_status:'active'},{account_status:'active'}]};
  if(sql.includes('SELECT 1 FROM marketplace_payment_settlements'))return {rowCount:0};
  if(sql.includes('UPDATE chain_operations SET payload='))return {rowCount:0};
  if(sql.includes('SELECT * FROM chain_operations'))return {rows:[row]};
  if(sql.includes('SELECT id,username'))return {rows:[{id:11,username:'Buyer',account_status:'active',web3_wallet_address:address(4)},
    {id:8,username:'Seller',account_status:'active',web3_wallet_address:address(5)}]};
  if(sql.includes('pg_advisory_unlock')||['BEGIN','ROLLBACK','COMMIT'].includes(sql))return {};
  throw Error(sql);
 }),release:jest.fn()};
 db.connect=async()=>db;
 const rpc={getBlock:jest.fn(async()=>({timestamp:99,number:42})),call:jest.fn(async tx=>{
  if(tx.to!==config.contracts.RiskRegistry)throw Error('unexpected call');
  const [account]=riskAbi.decodeFunctionData('isKYCVerified',tx.data);
  return riskAbi.encodeFunctionResult('isKYCVerified',[account!==blocked]);
 })};
 const svc=new MarketplacePayments(db,rpc,config,{journalPool:db,walletService:{},relayerKey:operator.privateKey});
 return {row,svc,db,rpc};
}
afterEach(()=>jest.restoreAllMocks());

test('solo firma vigente, sin pasos y con firmante libre permite revisión manual',async()=>{
 const {svc,db}=fixture();
 expect(await svc.status(11,'op')).toMatchObject({canRetryAuthorization:true,authorization:{message:{amount:'2000000'}}});
 expect(db.query).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_lock'),['signer:11155420:'+operator.address.toLowerCase()]);
 for(const options of [{busy:true},{changed:true}]){
  expect(await fixture(options).svc.status(11,'op')).toMatchObject({requiresSignature:false,canRetryAuthorization:false,authorization:null});
 }
 await expect(svc.status(8,'op')).rejects.toMatchObject({status:404});
});
test('vence solo con tiempo de la cadena y sin pasos',async()=>{
 const {svc,rpc,row}=fixture();
 rpc.getBlock.mockResolvedValueOnce({timestamp:100,number:42}).mockResolvedValue({timestamp:101,number:43});
 expect((await svc.status(11,'op')).canRetryAuthorization).toBe(true);
 expect(await svc.status(11,'op')).toMatchObject({state:'expired',requiresSignature:false,canRenew:true,authorization:null});
 row.steps=[{hash:'tx'}];
 expect(await svc.status(11,'op')).toMatchObject({requiresSignature:false,canRetryAuthorization:false,authorization:null});
 row.state='pending';
 expect(await svc.status(11,'op')).toMatchObject({state:'pending',txHash:'tx',authorization:null});
});
test('archivo vencido sin envío permite revisar un nuevo pago sin indicar cancelación',async()=>{
 const {svc,row}=fixture();
 Object.assign(row,{state:'abandoned',error_code:'EXPIRED_UNSENT'});
 const status=await svc.status(11,'op');
 expect(status).toMatchObject({state:'expired',requiresSignature:false,canRenew:true,authorization:null,success:false});
 expect(status.cancelled).toBeFalsy();
 await expect(svc.status(8,'op')).rejects.toMatchObject({status:404});
 row.steps=[{hash:'tx'}];
 expect((await svc.status(11,'op')).canRenew).toBeUndefined();
});
test('cancelación sin envío termina la consulta sin volver a firmar',async()=>{
 const {svc,row}=fixture();
 Object.assign(row,{state:'abandoned',error_code:'CANCELLED_UNSENT'});
 expect(await svc.status(11,'op')).toMatchObject({state:'expired',cancelled:true,canRenew:true,authorization:null});
 row.steps=[{hash:'tx'}];
 expect((await svc.status(11,'op')).canRenew).toBeUndefined();
});
function mockGate(){
 const result={enabled:true,indexerReady:true,epoch:config.epoch,fingerprint:config.fingerprint};
 jest.spyOn(gate,'assertOperational').mockResolvedValue(result);
 jest.spyOn(safe,'account').mockResolvedValue({address:address(4)});
 return result;
}
test('renovación vencida no pisa un cambio concurrente aunque el reloj local esté atrasado',async()=>{
 const {svc,db,rpc}=fixture();
 mockGate();
 jest.spyOn(Date,'now').mockReturnValue(90000);
 rpc.getBlock.mockResolvedValue({timestamp:101});
 await expect(svc.begin(db,{publicationId:5,payer:'Buyer',payee:'Seller',amount:'2'})).rejects.toThrow('El pago cambió');
 expect(db.query).toHaveBeenCalledWith(expect.stringContaining("state='prepared' AND steps='[]'::jsonb AND payload=$5"),expect.any(Array));
});
test('simulación rechazada por capacidad explica el motivo sin firmar ni exponer datos',async()=>{
 const {svc,row,rpc}=fixture();
 const state=mockGate();
 const validate=jest.spyOn(deployment,'validate').mockResolvedValue({});
 jest.spyOn(policy,'configuration').mockReturnValue({});
 jest.spyOn(policy,'validateAccount').mockResolvedValue({});
 const sponsor=jest.spyOn(safe,'sponsoredStep').mockResolvedValue({});
 const log=jest.spyOn(console,'warn').mockImplementation(()=>{});
 svc.store.authorize=async(_,__,build)=>build(row,null,state);
 const riskRead=rpc.call.getMockImplementation();
 rpc.call.mockImplementation(tx=>tx.to===config.contracts.RiskRegistry?riskRead(tx):
  Promise.reject({code:'CALL_EXCEPTION',data:id('InsufficientCapacity()').slice(0,10),message:'privado'}));
 await expect(svc.authorize(11,'op','0x'+'12'.repeat(65))).rejects.toThrow('límite disponible');
 expect(validate).not.toHaveBeenCalled();
 expect(sponsor).not.toHaveBeenCalled();
 expect(JSON.stringify(log.mock.calls)).not.toContain('privado');
});

test('no guardar un resumen si el pago ha sido cancelado en paralelo',async()=>{
 const {svc,row}=fixture();
 await expect(svc.saveAuthorization(row,row.payload.authorization)).rejects.toMatchObject({status:409});
});
test.each([[4,'PAYER_KYC_REQUIRED'],[5,'PAYEE_KYC_REQUIRED'],[7,'TREASURY_KYC_REQUIRED']])(
 'bloquea antes de mostrar firma y vuelve a comprobar antes de simular para %s',async(index,code)=>{
  const {svc,row,rpc}=fixture({blocked:address(index)});
  expect(await svc.status(11,'op')).toMatchObject({code,operationId:'op',state:'prepared',authorization:null,canRetryAuthorization:false,requiresSignature:false});
  expect(rpc.call).toHaveBeenCalledTimes(3);
  expect(rpc.call.mock.calls.every(([tx])=>tx.blockTag===42)).toBe(true);
  mockGate();
  const sponsor=jest.spyOn(safe,'sponsoredStep');
  svc.store.authorize=async(_,__,build)=>build(row);
  await expect(svc.authorize(11,'op','0x'+'12'.repeat(65))).rejects.toMatchObject({code,operationId:'op'});
  expect(rpc.call).toHaveBeenCalledTimes(6);
  expect(sponsor).not.toHaveBeenCalled();
 });
test.each([true,false])('el motor institucional valida el vínculo sin KYC de tesorería (%s)',async linked=>{
 const {row,rpc}=fixture({blocked:address(7)});
 const check=new Interface(['function linkedTreasury() view returns(bool)']);
 const original=rpc.call.getMockImplementation();
 rpc.call.mockImplementation(tx=>tx.to===config.contracts.PaymentEngine
    ? Promise.resolve(check.encodeFunctionResult('linkedTreasury',[linked])) : original(tx));
 const candidate={...config,manifest:{codeHashes:{PaymentEngine:'0x'+'b'.repeat(64)}}};
 const blocker=await require('../src/services/marketplaceKycV6').paymentBlocker(rpc,candidate,row);
 expect(blocker?.code).toBe(linked?undefined:'TREASURY_LINK_REQUIRED');
 expect(rpc.call.mock.calls.filter(([tx])=>tx.to===config.contracts.RiskRegistry)).toHaveLength(2);
});
test('tesorería del contrato anterior se exige incluso si la comisión redondea a cero, salvo tasa nula',async()=>{
 const {svc,row,rpc}=fixture({blocked:address(7)});
 row.payload.authorization.amount='1';
 expect((await svc.status(11,'op')).code).toBe('TREASURY_KYC_REQUIRED');
 row.payload.authorization.feeBps='0';
 rpc.call.mockClear();
 expect((await svc.status(11,'op')).canRetryAuthorization).toBe(true);
 expect(rpc.call).toHaveBeenCalledTimes(2);
});
test('caída RPC conserva la referencia, sin firma hasta que la misma consulta se recupere',async()=>{
 const {svc,rpc}=fixture();
 rpc.call.mockRejectedValueOnce(Error('privado'));
 const unavailable=await svc.status(11,'op');
 expect(unavailable).toMatchObject({code:'KYC_CHECK_UNAVAILABLE',operationId:'op',authorization:null,requiresSignature:false});
 expect(unavailable.message).not.toContain('privado');
 expect(await svc.status(11,'op')).toMatchObject({operationId:'op',canRetryAuthorization:true});
});
test('si cambió el destinatario del resumen se bloquea antes de consultar permisos',async()=>{
 const {svc,rpc,row}=fixture();
 row.payload.authorization.payee=address(9);
 expect(await svc.status(11,'op')).toMatchObject({authorization:null,requiresSignature:false});
 expect(rpc.call).not.toHaveBeenCalled();
});
test('no simular la firma si el resumen cambió mientras esperaba al firmante',async()=>{
 const {svc,row,rpc}=fixture();
 svc.store.authorize=async(_,__,build)=>build({...row,payload:{...row.payload,authorization:{...row.payload.authorization,nonce:5}}});
 await expect(svc.authorize(11,'op','0x'+'12'.repeat(65))).rejects.toThrow('La autorización cambió');
 expect(rpc.call).not.toHaveBeenCalled();
});

test('resumen autenticado vincula la referencia y el destinatario a la publicación original',async()=>{
 const {svc,row}=fixture();
 row.payload.payee='Seller';
 row.payload.publicationTitle='Venta';
 const expected={operationId:'op',paymentContext:{publicationId:'5',recipient:'Seller',address:address(5),concept:'Venta'}};
 expect(await svc.status(11,'op')).toMatchObject(expected);
 delete row.payload.publicationTitle;
 expect((await svc.status(11,'op')).paymentContext.concept).toBeNull();
 row.state='pending';
 expect((await svc.status(11,'op')).paymentContext.address).toBe(address(5));
 await expect(svc.status(8,'op')).rejects.toMatchObject({status:404});
});
