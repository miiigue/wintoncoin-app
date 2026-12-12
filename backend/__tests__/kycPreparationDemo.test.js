'use strict';
const {Interface}=require('ethers');
const svc=require('../src/services/externalOwnerAdministration');
const bridge=require('../src/services/v6ChainBridge');
const gate=require('../src/services/economicWriteGate');
const wallet='0x'+'11'.repeat(20),owner='0x'+'22'.repeat(20),target='0x'+'33'.repeat(20);
const config={epoch:'V6_DEMO',chainId:'11155420',contracts:{ProtocolModeController:target},fingerprint:'pin'};
const abi=new Interface(['function mode() view returns(uint8)','function owner() view returns(address)',
 'function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))']);
afterEach(()=>jest.restoreAllMocks());
function setup(matches=true,verified=false,old={state:'prepared',value:true}){
 const order=[];
 jest.spyOn(bridge,'activeV6Config').mockReturnValue(config);
 jest.spyOn(bridge,'buildV6OwnerActionPlan').mockResolvedValue({target,data:'0x1234',projection:{wallet},resource:'kyc'});
 jest.spyOn(gate,'assertOperational').mockImplementation(async()=>{order.push('gate');return {enabled:true,preLaunchActive:false};});
 const provider={call:async ({data})=>{
   const name=abi.parseTransaction({data}).name;
   return abi.encodeFunctionResult(name,[{mode:0,owner,profile:[0,0,verified]}[name]]);
 }};
 const client={release:jest.fn(),query:async(sql,args)=>{
   if(sql.includes('try_advisory')){order.push('lock');return {rows:[{acquired:true}]};}
   if(sql.includes('advisory_unlock'))return {};
   if(sql.includes('AS matches')){
     expect(args).toEqual(['Test5',wallet,'pre_launch_mode_enabled',9]);
     expect(sql).toContain('AND LOWER(web3_wallet_address)=$2 AND id=$4');
     return {rowCount:1,rows:[{matches,launch:'false'}]};
   }
   if(sql.includes('SELECT * FROM chain_operations'))return {rows:old?[{id:'existing',kind:'owner:kyc',state:old.state,sender:owner,
     payload:{fingerprint:'pin',to:target,data:'0x1234'},projection:{wallet,value:old.value,initialCredit:old.initialCredit},steps:[]}]:[]};
   if(sql.includes('SELECT id FROM chain_operations')||sql.includes('SELECT id, resource_key'))return {rows:[]};
   throw Error('Unexpected SQL');
 }};
 const run=(extra={})=>svc.prepare({pool:{connect:async()=>client},provider,action:'kyc',targetId:9,
    input:{username:'@Test5',walletAddress:wallet,userId:777,status:true,...extra}});
 return {run,order};
}
test.each([false,true])('reuses KYC reference without requesting another signature when verified=%s',async verified=>{
 const {run,order}=setup(true,verified);
 await expect(run()).resolves.toMatchObject({operationId:'existing',pending:verified});
 expect(order).toEqual(['gate','lock']);
});
test('rejects changed account under the wallet lock',async()=>{
 await expect(setup(false).run()).rejects.toThrow(/identidad/);
});
test('failed suite verification never reaches wallet lock',async()=>{
 const {run,order}=setup();
 gate.assertOperational.mockRejectedValue(new Error('blocked'));
 await expect(run()).rejects.toThrow('blocked');
 expect(order).toEqual([]);
});
test.each(['prepared','pending','conflict'])('opposite KYC intents never reuse a %s reference',async state=>{
 for(const value of [true,false]){
   const {run}=setup(true,!value,{state,value,initialCredit:value?{userId:9}:undefined});
   await expect(run({status:!value})).rejects.toThrow(/conciliación/);
   jest.restoreAllMocks();
 }
});
test('preview does not reserve profile and stale acceptance never persists',async()=>{
 const {run}=setup(true,false,null);
 bridge.buildV6OwnerActionPlan.mockResolvedValue({target,data:'0x1234',resource:'kyc',projection:{wallet,
   initialCredit:{level:0,expectedLimit:'100.000000',policyVersionId:1}}});
 const preview=await run({supportsInitialCredit:true});
 expect(preview).toMatchObject({preview:true,initialCreditLimit:'100.000000',policyVersionId:1});
 expect(preview.operationId).toBeUndefined();
 await expect(run({supportsInitialCredit:true,acceptedInitialCredit:{...preview,policyVersionId:2}})).rejects.toThrow(/cambió/);
});
