'use strict';
const {id}=require('ethers');
const {MarketplacePayments}=require('../src/services/marketplacePayments');
const gate=require('../src/services/economicWriteGate');
const safe=require('../src/services/safeExecution');
const policy=require('../src/services/safeAccountPolicy');
const deployment=require('../src/services/marketplaceDeployment');

const address=n=>'0x'+String(n).repeat(40);
const config={chainId:'11155420',epoch:'V6_DEMO',fingerprint:'0x'+'a'.repeat(64),
 contracts:{PaymentAuthorization:address(1),PaymentEngine:address(2)}};
const publication={id:5,title:'Venta'};
function fixture({busy=false,changed=false}={}){
 const row={id:'op',kind:'marketplace',chain_id:config.chainId,sender:address(3),steps:[],state:'prepared',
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
 const rpc={getBlock:jest.fn(async()=>({timestamp:99})),call:jest.fn()};
 const svc=new MarketplacePayments(db,rpc,config,{journalPool:db,walletService:{},relayerKey:'0x'+'1'.repeat(64)});
 return {row,svc,db,rpc};
}
afterEach(()=>jest.restoreAllMocks());

test('solo firma vigente, sin pasos y con firmante libre permite revisión manual',async()=>{
 const {svc,db}=fixture();
 expect(await svc.status(11,'op')).toMatchObject({canRetryAuthorization:true,authorization:{message:{amount:'2000000'}}});
 expect(db.query).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_lock'),['signer:11155420:'+address(3)]);
 for(const options of [{busy:true},{changed:true}]){
  expect(await fixture(options).svc.status(11,'op')).toMatchObject({requiresSignature:false,canRetryAuthorization:false,authorization:null});
 }
 await expect(svc.status(8,'op')).rejects.toMatchObject({status:404});
});
test('vence solo con tiempo de la cadena y sin pasos',async()=>{
 const {svc,rpc,row}=fixture();
 rpc.getBlock.mockResolvedValueOnce({timestamp:100}).mockResolvedValue({timestamp:101});
 expect((await svc.status(11,'op')).canRetryAuthorization).toBe(true);
 expect(await svc.status(11,'op')).toMatchObject({state:'expired',requiresSignature:false,canRenew:true,authorization:null});
 row.steps=[{hash:'tx'}];
 expect(await svc.status(11,'op')).toMatchObject({requiresSignature:false,canRetryAuthorization:false,authorization:null});
 row.state='pending';
 expect(await svc.status(11,'op')).toMatchObject({state:'pending',txHash:'tx',authorization:null});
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
 jest.spyOn(safe,'relayer').mockReturnValue({address:row.sender});
 const sponsor=jest.spyOn(safe,'sponsoredStep').mockResolvedValue({});
 const log=jest.spyOn(console,'warn').mockImplementation(()=>{});
 svc.store.authorize=async(_,__,build)=>build(row,null,state);
 rpc.call.mockRejectedValue({code:'CALL_EXCEPTION',data:id('InsufficientCapacity()').slice(0,10),message:'privado'});
 await expect(svc.authorize(11,'op','0x'+'12'.repeat(65))).rejects.toThrow('límite disponible');
 expect(validate).not.toHaveBeenCalled();
 expect(sponsor).not.toHaveBeenCalled();
 expect(JSON.stringify(log.mock.calls)).not.toContain('privado');
});

test('no guardar un resumen si el pago ha sido cancelado en paralelo',async()=>{
 const {svc,row}=fixture();
 await expect(svc.saveAuthorization(row,row.payload.authorization)).rejects.toMatchObject({status:409});
});
test('no simular la firma si el resumen cambió mientras esperaba al firmante',async()=>{
 const {svc,row,rpc}=fixture();
 svc.store.authorize=async(_,__,build)=>build({...row,payload:{...row.payload,authorization:{...row.payload.authorization,nonce:5}}});
 await expect(svc.authorize(11,'op','0x'+'12'.repeat(65))).rejects.toThrow('La autorización cambió');
 expect(rpc.call).not.toHaveBeenCalled();
});
