'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../src/pages/publication-detail.js'),'utf8');
function part(start,end){
 const i=source.indexOf(start),j=source.indexOf(end,i+1);
 assert(i>=0&&j>i,'Missing controller: '+start);
 return source.slice(i,j);
}
const controller=[
 require('./payment-progress-fixture.cjs'),
 part('    const recoveryKey=', '    let modalDismissed'),
 part('    async function handleActionClick(', '    async function sharePublication('),
 part('    async function prepareMarketplacePayment(', '    async function handleRatingSubmit('),
 part('    async function fetchFromServer(', '    async function submitCompleteTask(')
].join('\n');
const id='11111111-1111-4111-8111-111111111111',old='22222222-2222-4222-8222-222222222222';
const key='winton-publication-payment:payer:50';
const paymentContext={publicationId:'50',recipient:'worker',address:'0x'+'2'.repeat(40),concept:'Lavar auto'};
const prepared={operationId:id,state:'prepared',paymentContext,authorization:{message:{payee:paymentContext.address}}};
const settled={operationId:id,state:'confirmed',settled:true,paymentContext,receipt:{reference:id,recipient:'worker',concept:'Lavar auto'}};
function fixture({fee=400,status=409,response={code:'PAYMENT_PENDING',operationId:id},result=prepared}={}){
 const storage=new Map(),alerts=[],requests=[],posts=[],reviews=[];
 const button={dataset:{action:'confirm-payment',user:'worker'},innerHTML:'Confirmar Pago',disabled:false,setAttribute(){},removeAttribute(){}};
 const context={
  storedUsername:'payer',publicationId:'50',API_URL:'',storedToken:null,AbortController,
  localStorage:{getItem:()=>null},handleSessionExpired:()=>false,
  document:{querySelector:()=>null,querySelectorAll:()=>[],addEventListener:()=>{}},
  sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)},
  window:{currentPublication:{id:50,blue_cost:'0.0002',title:'Lavar auto',category:'request'},currentUserHasPin:false},
  elements:{},setTimeout(){},clearTimeout(){},
  showCustomAlert:m=>alerts.push(m),initializePage:async()=>{},
  authorizeMarketplace:async(...args)=>{reviews.push(args);return null;},
  fetch:async(endpoint,options)=>{
   posts.push({endpoint,method:options.method,body:JSON.parse(options.body)});
   return Response.json(response,{status});
  },
  operationRequest:async p=>{
   requests.push(p);
   if(p==='/marketplace/terms')return {success:true,feeBps:fee,durationSeconds:2592000};
   return result;
  }
 };
 vm.createContext(context);vm.runInContext(controller,context);
 return {context,storage,alerts,requests,posts,reviews,button,click:()=>context.handleActionClick({target:{closest:()=>button}})};
}

(async()=>{
 for(const fee of [0,400,'0','400']){
  const f=fixture({fee});await f.click();
  assert.deepEqual(f.requests,['/marketplace/terms','/marketplace/'+id]);
  assert.equal(f.posts.length,1);
  assert.equal(f.posts[0].endpoint,'/publications/50/confirm-payment');
  assert.equal(f.posts[0].body.expectedFeeBps,String(fee));
  assert.equal(f.storage.get(key),id);
  assert.equal(f.reviews.length,1);
  assert.equal(f.reviews[0][1].concept,paymentContext.concept);
  assert.equal(f.reviews[0][1].recipient,paymentContext.recipient);
  assert.equal(f.button.disabled,false);
 }
 for(const fee of ['abc',false,[],' 0 ',-1,10001,null,1.2]){
  const f=fixture({fee});await f.click();
  assert.equal(f.posts.length,0);assert.match(f.alerts[0],/comisión/);
 }
 let f=fixture(),release;
 const read=f.context.operationRequest;
 f.context.operationRequest=p=>p.endsWith('/terms')?new Promise(r=>release=r):read(p);
 const pending=f.click();
 assert.equal(f.button.disabled,true);await f.click();
 release({success:true,feeBps:400});await pending;
 assert.equal(f.posts.length,1);assert.equal(f.reviews.length,1);assert.equal(f.button.disabled,false);

 f=fixture();f.context.operationRequest=async()=>{throw Error('Servicio no disponible');};
 await f.click();assert.equal(f.posts.length,0);assert.match(f.alerts[0],/Servicio no disponible/);

 f=fixture();f.storage.set(key,old);
 const normal=f.context.operationRequest;
 f.context.operationRequest=async p=>p.endsWith('/'+old)?{operationId:old,paymentContext,state:'expired',canRenew:true,message:'Vencido'}:normal(p);
 await f.click();assert.equal(f.posts.length,1);assert.equal(f.storage.get(key),id);
 f=fixture({result:{operationId:old,paymentContext,state:'pending'}});f.storage.set(key,old);await f.click();
 assert.equal(f.storage.get(key),old);assert.equal(f.posts.length,0);assert.equal(f.reviews.length,0);
 assert.match(f.alerts[0],/pendiente.*Referencia:/);

 f=fixture();f.storage.set(key,'bad-reference');await f.click();
 assert.equal(f.requests.length,0);assert.equal(f.posts.length,0);assert.equal(f.reviews.length,0);
 for(const operationId of [undefined,'invalid']){
  for(const code of ['PAYMENT_PENDING','PAYMENT_SETTLED']){
   f=fixture({response:{code,operationId,settled:true}});await f.click();
   assert.equal(f.storage.has(key),false);assert.equal(f.reviews.length,0);
   assert.deepEqual(f.requests,['/marketplace/terms']);assert(!f.alerts.some(x=>/confirmado y registrado/.test(x)));
  }
 }
 for(const result of [{...prepared,operationId:old},{...prepared,paymentContext:null},
   ...[{publicationId:'51'},{recipient:'someoneElse'},{address:'0x'+'3'.repeat(40)}]
   .map(overrides=>({...prepared,paymentContext:{...paymentContext,...overrides}}))]){
  f=fixture({result});await f.click();assert.equal(f.storage.get(key),id);assert.equal(f.reviews.length,0);
 }
 f=fixture();f.storage.set(key,id);f.storage.set(key+':recipient','worker');
 await f.context.recoverPayment(false);
 assert.equal(f.reviews.length,0);assert.equal(f.posts.length,0);assert.equal(f.storage.get(key),id);
 for(const result of [settled,{...settled,operationId:old},{...settled,receipt:{...settled.receipt,reference:old}},
   {...settled,settled:false,state:'pending'}]){
  f=fixture({response:{code:'PAYMENT_SETTLED',operationId:id,settled:true},result});await f.click();
  assert.deepEqual(f.requests,['/marketplace/terms','/marketplace/'+id]);
  assert.equal(f.storage.has(key),result!==settled);
  assert.equal(f.alerts.filter(x=>/confirmado y registrado/.test(x)).length,result===settled?1:0);
  assert.equal(f.reviews.length,0);
 }
 console.log('PASS: single payment controller with simulated network, valid and invalid fees and UUIDs, context mismatch, expiration, pending, double click, 409 and matching settlement.');
})().catch(e=>{console.error(e);process.exitCode=1;});
