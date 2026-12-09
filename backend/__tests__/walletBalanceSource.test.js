jest.mock('../src/config/db',()=>({connect:jest.fn()}));
jest.mock('../src/services/auditService',()=>({logAuditEvent:jest.fn()}));
jest.mock('../src/services/web3BridgeService',()=>({getUserAuditDetailed:jest.fn()}));
const db=require('../src/config/db'),bridge=require('../src/services/web3BridgeService');
const controller=require('../src/controllers/userController');
const address='0x'+'1'.repeat(40);
let client;
beforeEach(()=>{
 client={query:jest.fn(async sql=>sql.includes('FROM users')?{rows:[{username:'Prueba',web3_wallet_address:address,has_transaction_pin:true,liquid_blue_balance:'999',escrow_blue_balance:'0',red_balance:'999'}]}:{rows:[{setting_value:'false'}]}),release:jest.fn()};db.connect.mockResolvedValue(client);
});
const response=()=>{const res={};res.status=jest.fn().mockReturnValue(res);res.json=jest.fn().mockReturnValue(res);return res;};
test('dashboard usa saldos actuales del contrato y no los contadores antiguos de SQL',async()=>{
 bridge.getUserAuditDetailed.mockResolvedValue({success:true,wallet:address,blueAvailable:'35',blueLocked:'65',redCommitment:'10',credit:{isKYCVerified:true,baseLimit:'100',availableCapacity:'150',isDelinquent:false},collateralVault:{totalLocked:'60'},blockNumber:12,debtLots:[],pagination:{total:'0'}});
 const res=response();await controller.getMyBalance({user:{userId:1}},res);
 expect(res.status).toHaveBeenCalledWith(200);expect(res.json.mock.calls[0][0]).toMatchObject({blue_balance:'35',escrow_blue_balance:'65',red_balance:'10',available_capacity:'150',balance_source:'blockchain'});expect(client.release).toHaveBeenCalled();
});
test('fallo RPC no vuelve a presentar los saldos antiguos como actuales',async()=>{
 bridge.getUserAuditDetailed.mockResolvedValue({success:false});const res=response();await controller.getMyBalance({user:{userId:1}},res);expect(res.status).toHaveBeenCalledWith(503);expect(res.json.mock.calls[0][0].blue_balance).toBeUndefined();
});
test('sin billetera en modo económico real no usa el saldo antiguo',async()=>{
 client.query.mockImplementation(async sql=>sql.includes('FROM users')?{rows:[{username:'Prueba',web3_wallet_address:null,liquid_blue_balance:'999'}]}:{rows:[{setting_value:'false'}]});
 const res=response();await controller.getMyBalance({user:{userId:1}},res);expect(res.status).toHaveBeenCalledWith(503);expect(res.json.mock.calls[0][0].blue_balance).toBeUndefined();
});
test('rutas antiguas no queman saldos ni aceptan depósitos declarados por el navegador',async()=>{
 for(const name of ['burnTokens','syncCollateral']){
  const res=response();await controller[name]({body:{username:'victima',amount:100}},res);expect(res.status).toHaveBeenCalledWith(410);
 }
 expect(client.query).not.toHaveBeenCalled();
});
test('descuenta exactamente (6 decimales) las reservas en tareas abiertas sobre la capacidad disponible',async()=>{
 bridge.getUserAuditDetailed.mockResolvedValue({success:true,wallet:address,blueAvailable:'0.0',blueLocked:'0.0',redCommitment:'0.0',credit:{isKYCVerified:true,baseLimit:'100.0',availableCapacity:'100.0',paymentCapacity:'100.0',isDelinquent:false},collateralVault:{totalLocked:'0.0'},blockNumber:52471237,debtLots:[],pagination:{total:'0'}});
 client.query.mockImplementation(async sql=>{
  if(sql.includes('FROM users'))return{rows:[{username:'Test8',web3_wallet_address:address,has_transaction_pin:true}]};
  if(sql.includes('FROM web3_escrow_holds'))return{rows:[{total_locked:'28.350000'}]};
  return{rows:[{setting_value:'false'}]};
 });
 const res=response();await controller.getMyBalance({user:{userId:7}},res);
 expect(res.status).toHaveBeenCalledWith(200);
 expect(res.json.mock.calls[0][0]).toMatchObject({credit_limit:'100.0',available_capacity:'71.65',reserved_in_tasks:'28.35',onchain_available_capacity:'100.0',balance_source:'blockchain'});
 expect(client.release).toHaveBeenCalled();
});
test('falla cerrado con 503 si amount_locked en BD tiene formato corrupto (nunca devuelve 0n silencioso)',async()=>{
 bridge.getUserAuditDetailed.mockResolvedValue({success:true,wallet:address,blueAvailable:'0.0',blueLocked:'0.0',redCommitment:'0.0',credit:{isKYCVerified:true,baseLimit:'100.0',availableCapacity:'100.0',isDelinquent:false},collateralVault:{totalLocked:'0.0'},blockNumber:52471237,debtLots:[],pagination:{total:'0'}});
 client.query.mockImplementation(async sql=>{
  if(sql.includes('FROM users'))return{rows:[{username:'Test8',web3_wallet_address:address,has_transaction_pin:true}]};
  if(sql.includes('FROM web3_escrow_holds'))return{rows:[{total_locked:'corrupto'}]};
  return{rows:[{setting_value:'false'}]};
 });
 const res=response();await controller.getMyBalance({user:{userId:7}},res);
 expect(res.status).toHaveBeenCalledWith(503);
 expect(res.json.mock.calls[0][0].available_capacity).toBeUndefined();
});
