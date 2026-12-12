const {Interface}=require('ethers');
jest.mock('../src/services/chainConfirmation',()=>({confirmedReceipt:async()=>({blockHash:'block',status:1})}));
const {ChainOperationStore}=require('../src/services/chainOperationStore');
const wallet='0x'+'11'.repeat(20),target='0x'+'22'.repeat(20),ledger='0x'+'33'.repeat(20);
const abi=new Interface(['function setProfile(address,bool,uint128,uint8)','function profile(address) view returns(tuple(uint128 creditLimit,uint8 level,bool kycVerified))','function matured(address) view returns(uint256)']);
function fixture(){
 const sql=[];
 const db={query:async(statement)=>{
   sql.push(statement);
   const obj=statement.includes('credit_policy_versions')?{id:1}:
    {id:9,web3_wallet_address:wallet,wallet_address:wallet,smart_account_state:'active'};
   return {rowCount:1,rows:[obj]};
 }};
 const config={epoch:'V6_DEMO',chainId:'11155420',contracts:{RiskRegistry:target,CommitmentLedger:ledger},fingerprint:'pin'};
 const provider={getNetwork:async()=>({chainId:11155420n}),getTransactionReceipt:async()=>({blockHash:'block',status:1}),
   call:async({data})=>{
     const name=abi.parseTransaction({data}).name;
     return abi.encodeFunctionResult(name,[name==='profile'?[100000000n,2,true]:0n]);
   }};
 const row={id:'op',chain_id:config.chainId,kind:'owner:kyc',state:'pending',steps:[{hash:'0x'+'aa'.repeat(32)}],
   payload:{to:target,data:abi.encodeFunctionData('setProfile',[wallet,true,100000000n,2]),fingerprint:'pin'},
   projection:{type:'kyc',value:true,wallet,initialCredit:{type:'credit_policy_sync',wallet,userId:9,policyVersionId:1,
      expectedLimitUnits:'100000000',expectedLimit:'100.000000',previousOnChainLimitUnits:'0',level:2}}};
 const store=new ChainOperationStore(db,provider,{deployment:{configuration:()=>config},creditScoringService:{calculateUserScore:async()=>100}});
 return {row,sql,run:()=>store.advanceLocked(row,db)};
}
test('one safe receipt projects KYC and policy together without a second credit job',async()=>{
 const {run,sql}=fixture();
 await expect(run()).resolves.toMatchObject({success:true});
 expect(sql.join(' ')).toMatch(/UPDATE credit_policy_issues[\s\S]*INSERT INTO credit_policy_evaluations[\s\S]*UPDATE users SET kyc_verified/);
 expect(sql.join(' ')).not.toMatch(/INSERT INTO credit_policy_issues|SET red_credit_limit_override/);
 expect(sql.at(-1)).toBe('COMMIT');
});
test.each(['wrongLevel','wrongAmount','wrongContract','wrongWallet'])('rejects inconsistent combined approval %s',async kind=>{
 const {run,sql,row}=fixture();
 if(kind==='wrongLevel')row.projection.initialCredit.level=3;
 if(kind==='wrongAmount')row.payload.data=abi.encodeFunctionData('setProfile',[wallet,true,50000000n,2]);
 if(kind==='wrongContract')row.payload.to=ledger;
 if(kind==='wrongWallet')row.projection.wallet=target;
 await expect(run()).rejects.toThrow();
 expect(sql.at(-1)).toBe('ROLLBACK');
 expect(sql.join(' ')).not.toMatch(/UPDATE users SET kyc_verified/);
});
