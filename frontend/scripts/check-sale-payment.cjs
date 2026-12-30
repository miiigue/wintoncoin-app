const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const source=fs.readFileSync(path.join(__dirname,'../src/pages/publication-detail.js'),'utf8');
const recovery=require('./payment-progress-fixture.cjs')+source.slice(source.indexOf('    const recoveryKey='),source.indexOf('    let modalDismissed'));
// Exercise the actual paid-state rendering branch against server eligibility.
const paidBranch=source.slice(source.indexOf("                    case 'confirmed_paid':",source.indexOf('switch (userStatus)')),source.indexOf("                    case 'not_participating':",source.indexOf('switch (userStatus)'))).replace("case 'confirmed_paid':",'').replace(/break;\s*$/, '');
const renderPaid=new Function('pub','escapeHtml',`let messageHTML='',acceptButtonHTML='';const verb='Comprar';${paidBranch}return {messageHTML,acceptButtonHTML};`);
assert.equal(renderPaid({is_sell_post:true,available_slots:3,acceptance_eligibility:{allowed:false,message:'No se permite repetir'}},x=>x).acceptButtonHTML,'');
assert.match(renderPaid({is_sell_post:true,acceptance_eligibility:{allowed:true}},x=>x).acceptButtonHTML,/Comprar de nuevo/);
assert.equal(renderPaid({is_sell_post:true,available_slots:3},x=>x).acceptButtonHTML,'');
(async()=>{
 const browser=await chromium.launch();
 try{
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const handler=source.slice(source.indexOf('    async function handleActionClick('),source.indexOf('    async function sharePublication('));
  const prepare=source.slice(source.indexOf('    async function prepareMarketplacePayment('),source.indexOf('    async function handleRatingSubmit('));
  const api=source.slice(source.indexOf('    async function fetchFromServer('),source.indexOf('    async function submitCompleteTask('));
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<button data-action="complete" data-sale-payment></button><button data-action="complete" data-sale-payment></button><button data-action="desist">Cancelar compra</button><p data-sale-payment-status></p>'}));
  await page.goto('https://fixture.invalid');
  await page.addScriptTag({content:`
    const storedUsername='buyer',publicationId='50',API_URL='',storedToken=null,handleSessionExpired=()=>false;
    const id='33333333-3333-4333-8333-333333333333';
    const paymentContext={publicationId,recipient:'seller',address:'0x'+'2'.repeat(40),concept:'Prueba'};
    const base={operationId:id,paymentContext};
    window.currentPublication={is_sell_post:true,category:'sell',author_username:'seller',title:'Prueba'};
    window.opens=0;window.calls=[];window.alerts=[];window.ratings=[];
    const showCustomAlert=m=>window.alerts.push(m);
    const initializePage=async()=>{};
    const openRatingModal=(pub,payer,recipient)=>window.ratings.push([pub,payer,recipient]);
    const showCustomConfirm=(_,run)=>{window.confirmCancel=run;};
    const authorizeMarketplace=async()=>{window.opens++;return null;};
    let operationRequest=async p=>p.endsWith('/terms')?{success:true,feeBps:0}:{...base,state:'prepared',authorization:{message:{payee:paymentContext.address}}};
    window.fetch=async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return new Promise(resolve=>window.respond=(status,data)=>resolve(Response.json(data,{status})));};
    ${recovery}
    ${prepare}
    ${handler}
    ${api}
    window.test={payWithConsent,recoverPayment,updatePendingPaymentUI};
    window.desist=()=>handleActionClick({target:document.querySelector('[data-action="desist"]')});
  `});
  assert.deepEqual(errors,[]);
  const buttons=page.locator('[data-sale-payment]');
  const cancel=page.locator('[data-action="desist"]');
  const key='winton-publication-payment:buyer:50';
  const uuid='33333333-3333-4333-8333-333333333333';
  const stored=()=>page.evaluate(k=>sessionStorage.getItem(k),key);
  const enabled=()=>page.waitForFunction(()=>!document.querySelector('[data-sale-payment]').disabled);
  await page.evaluate(()=>window.test.updatePendingPaymentUI());
  assert.match(await buttons.first().innerText(),/Realizar pago/);
  await page.evaluate(()=>{window.test.payWithConsent('/complete',{},2,'seller');window.test.payWithConsent('/complete',{},2,'seller');});
  assert.equal(await page.evaluate(()=>calls.length),1);
  assert.equal(await page.evaluate(()=>calls[0].body.expectedFeeBps),'0');
  assert.equal(await page.locator('[data-sale-payment]:disabled').count(),2);
  assert.match(await buttons.first().innerText(),/Preparando/);
  await page.evaluate(()=>window.respond(409,{code:'PAYMENT_PENDING',operationId:id}));
  await enabled();
  assert.equal(await stored(),uuid);
  assert.equal(await page.evaluate(()=>window.opens),1);
  assert.equal(await buttons.first().innerText(),'Consultar pago pendiente');
  assert.equal(await cancel.isDisabled(),false);
  await page.evaluate(()=>{operationRequest=()=>new Promise(r=>window.finishQuery=r);window.test.recoverPayment();});
  assert.equal(await page.locator('[data-sale-payment]:disabled').count(),2);
  assert.match(await page.locator('[data-sale-payment-status]').innerText(),/consultando/);
  await page.evaluate(()=>window.finishQuery({...base,state:'pending',included:true,txHash:'0x'+'e'.repeat(64)}));await enabled();
  assert.equal(await stored(),uuid);
  assert.match(await page.locator('[data-sale-payment-status]').innerText(),/La red incluyó el pago/);
  assert.equal(await page.evaluate(()=>window.opens),1);
  await page.evaluate(()=>{operationRequest=async()=>({...base,state:'confirmed',settled:true,receipt:{reference:id,recipient:'seller',concept:'Prueba',amount:'2',total:'2'}});return window.test.recoverPayment(true);});
  assert.equal(await stored(),null);
  assert.equal(await page.evaluate(()=>window.opens),1);
  assert.equal(await cancel.isDisabled(),false);
  assert.equal(await page.locator('[data-modal="payment-receipt"]').count(),1);
  assert.equal(await page.evaluate(()=>ratings.length),0);
  await page.getByRole('button',{name:/Calificar a @seller/}).click();
  assert.deepEqual(await page.evaluate(()=>ratings),[['50','buyer','seller']]);
  assert.equal(await page.locator('[data-modal="payment-receipt"]').count(),0);

  await page.evaluate(k=>{sessionStorage.setItem(k,id);window.desist();},key);
  assert.equal(await page.evaluate(()=>calls.length),1);
  await page.evaluate(()=>{window.confirmCancel();window.confirmCancel();});
  assert.equal(await page.evaluate(()=>calls.length),2);
  assert.equal(await cancel.isDisabled(),true);
  assert.equal(await page.locator('[data-sale-payment]:disabled').count(),2);
  await page.evaluate(()=>window.respond(409,{code:'PAYMENT_PENDING',operationId:id,message:'En curso'}));
  await enabled();
  assert.equal(await stored(),uuid);
  assert.equal(await page.locator('[data-sale-payment-status]').innerText(),'En curso');
  await page.evaluate(()=>{window.desist();window.confirmCancel();window.respond(200,{success:true});});
  await enabled();
  assert.equal(await stored(),null);
  assert.deepEqual(await page.evaluate(()=>calls.map(x=>x.url)),['/complete','/publications/50/desist','/publications/50/desist']);
  assert.equal(await page.evaluate(()=>window.opens),1);
  assert.deepEqual(errors,[]);
  // A submitted term sale follows the same GET-only path without asking for a signature.
  const build=await require('esbuild').build({
    stdin:{resolveDir:path.resolve(__dirname,'..'),loader:'jsx',contents:`
      import {mountSaleReviews} from './src/components/SaleReview.jsx';
      window.saleReads=0;window.saleWrites=0;
      window.unmountReviews=mountSaleReviews(document.body.appendChild(document.createElement('div')),'50');
    `},
    bundle:true,write:false,plugins:[{name:'sale-fixtures',setup(b){
      b.onLoad({filter:/pinOperations\.js$/},()=>({contents:`
        export async function operationRequest(path,body){
          if(body)window.saleWrites++;
          if(path.includes('?'))return {success:true,saleCheckoutEnabled:true,saleReviewIds:['3']};
          const n=++window.saleReads;
          return {success:true,role:'buyer',publicationId:'50',acceptanceId:'3',txHash:'0x'+'f'.repeat(64),
            state:n<3?'submitted':'confirmed',included:n===2,receipt:n===3?{}:null};
        }
      `}));
      b.onLoad({filter:/recoverableAccount\.js$/},()=>({contents:'export function accountRequest(){throw Error()} export function signSale(){throw Error()}'}));
      b.onLoad({filter:/saleConsent\.js$/},()=>({contents:'export function verifySale(){throw Error()}'}));
      b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
    }}]
  });
  await page.addScriptTag({content:build.outputFiles[0].text});
  await page.getByText('La red incluyó el pago.',{exact:false}).waitFor({timeout:6000});
  await page.getByText('Pago confirmado. Referencia',{exact:false}).waitFor({timeout:6000});
  assert.deepEqual(await page.evaluate(()=>[window.saleReads,window.saleWrites]),[3,0]);
  assert.deepEqual(errors,[]);
  console.log('PASS: sale DOM, duplicate buttons, one preparation, 409, pending cancellation, receipt and single rating. Synthetic network only.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
