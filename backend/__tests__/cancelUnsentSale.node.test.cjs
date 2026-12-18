const test=require('node:test');
const assert=require('node:assert/strict');
const {cancelUnsentSale}=require('../src/services/cancelUnsentSale');
const buyer={publicationId:5,acceptanceId:5,payerId:8,username:'Test11',acceptorUsername:'Test11'};
function fixture(overrides={},acquired=true){
 const calls=[];
 const client={async query(sql,params){
  if(sql.includes('term_sale_acceptances')||sql.includes("kind='sale'"))return {rows:[],rowCount:0};
  calls.push({sql,params});
  if(sql.includes('FOR UPDATE'))return {rows:[{id:'sale',payer_id:'8',state:'prepared',chain_id:'11155420',step_count:0,settled:false,sender:'abc',...overrides}]};
  if(sql.includes('pg_try'))return {rows:[{acquired}]};
  assert.match(sql,/CANCELLED_UNSENT/);
  return {rowCount:1};
 }};
 return {calls,client};
}
test('abandons only buyer’s unsent operation under signer lock',async()=>{
 const {client,calls}=fixture();
 await cancelUnsentSale(client,buyer);
 assert.deepEqual(calls.map(c=>c.params),[['5','5'],['signer:11155420:abc'],['sale','8']]);
});
for(const value of [{payer_id:'9'},{state:'confirmed'},{state:'conflict'},{state:'pending'},{settled:true},{step_count:1},{chain_id:'1'},{}]){
 test('refuses inconsistent or busy sale '+JSON.stringify(value),async()=>{
  const {client,calls}=fixture(value,false);
  await assert.rejects(cancelUnsentSale(client,buyer),{status:409});
  assert.ok(!calls.some(c=>c.sql.includes('CANCELLED_UNSENT')));
 });
}
