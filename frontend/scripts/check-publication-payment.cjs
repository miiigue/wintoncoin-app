'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../src/pages/publication-detail.js'),'utf8');
const recovery=source.slice(source.indexOf('    let pendingPaymentAction='),source.indexOf('    let modalDismissed'));
const handler=source.slice(source.indexOf('    async function handleActionClick('),source.indexOf('    async function sharePublication('));
const modal=source.slice(source.indexOf('    async function openPaymentAuthorizationModal('),source.indexOf('    /**',source.indexOf('    async function openPaymentAuthorizationModal(')));

function fixture(){
 const storage=new Map(),alerts=[],requests=[],posts=[];
 const button={dataset:{action:'confirm-payment',user:'worker'},innerHTML:'Confirmar Pago',disabled:false,setAttribute(){},removeAttribute(){}};
 const context={
  storedUsername:'payer',
  publicationId:'50',
  document:{querySelector:()=>null,querySelectorAll:()=>[],addEventListener:()=>{}},
  sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
  window:{currentPublication:{blue_cost:'0.0002',title:'Lavar auto',category:'request'},currentUserHasPin:false},
  elements:{paymentAuthorizationModal:null,authModalConfirmBtn:{}},
  setTimeout(){},clearTimeout(){},
  showCustomAlert:m=>alerts.push(m),
  formatBalance:String,
  initializePage:async()=>{},
  authorizeMarketplace:async()=>{},
  openRatingModal:()=>{},
  fetchFromServer:async(endpoint,method,body)=>{posts.push({endpoint,method,body});return {pending:true};},
  operationRequest:async p=>{requests.push(p);return {success:true,feeBps:400,durationSeconds:2592000};}
 };
 vm.createContext(context);vm.runInContext(recovery+handler+modal,context);
 return {context,storage,alerts,requests,posts,button,click:()=>context.handleActionClick({target:{closest:()=>button}}),key:'winton-publication-payment:payer:50'};
}

(async()=>{
 // 1. Flujo directo pantalla única: consulta /marketplace/terms y prepara POST con expectedFeeBps sin abrir 1er modal.
 let f=fixture();await f.click();
 assert.deepEqual(f.requests,['/marketplace/terms']);
 assert.equal(f.posts.length,1);
 assert.equal(f.posts[0].body.expectedFeeBps,'400');
 assert.equal(f.storage.get(f.key+':concept'),'Lavar auto');
 assert.equal(f.button.disabled,false);

 // 2. feeBps === 0 es válido y se envía correctamente.
 f=fixture();f.context.operationRequest=async()=>({success:true,feeBps:0,durationSeconds:2592000});
 await f.click();
 assert.equal(f.posts.length,1);
 assert.equal(f.posts[0].body.expectedFeeBps,'0');

 // 3. feeBps inválido (incluyendo false, [], espacios) bloquea el POST antes de enviar.
 for(const badFee of ['abc', false, [], ' 0 ', -1, 10001]){
  f=fixture();f.context.operationRequest=async()=>({success:true,feeBps:badFee,durationSeconds:2592000});
  await f.click();
  assert.equal(f.posts.length,0,`badFee=${JSON.stringify(badFee)} no debe hacer POST`);
  assert.match(f.alerts[0],/comisión/);
 }

 // 4. Bloqueo de doble clic mientras consulta /marketplace/terms.
 f=fixture();let release;f.context.operationRequest=()=>new Promise(r=>release=r);
 const pending=f.click();
 assert.equal(f.button.disabled,true);
 await f.click();
 release({success:true,feeBps:400,durationSeconds:2592000});
 await pending;
 assert.equal(f.posts.length,1);
 assert.equal(f.button.disabled,false);

 // 5. Error de servicio en /marketplace/terms muestra alerta y no hace POST.
 f=fixture();f.context.operationRequest=async()=>{throw Error('Servicio no disponible');};
 await f.click();
 assert.equal(f.posts.length,0);
 assert.match(f.alerts[0],/Servicio no disponible/);

 // 6. Pago anterior vencido se limpia y prepara uno nuevo en pantalla única.
 f=fixture();f.storage.set(f.key,'old');
 f.context.operationRequest=async p=>{f.requests.push(p);return p.endsWith('/old')?{state:'expired',canRenew:true,message:'Vencido'}:{success:true,feeBps:400,durationSeconds:2592000};};
 await f.click();
 assert.equal(f.storage.has(f.key),false);
 assert.equal(f.posts.length,1);

 // 7. Pago anterior pendiente no prepara otro POST ni abre segunda firma.
 f=fixture();f.storage.set(f.key,'old');
 f.context.operationRequest=async()=>({state:'pending'});
 await f.click();
 assert.equal(f.storage.get(f.key),'old');
 assert.equal(f.posts.length,0);
 assert.match(f.alerts[0],/pendiente.*Referencia: old/);

 console.log('PASS: 7 single-screen publication payment scenarios (expectedFeeBps, feeBps=0, invalid feeBps, double-click, service error, expired renew, pending guard).');
})().catch(e=>{console.error(e);process.exitCode=1;});
