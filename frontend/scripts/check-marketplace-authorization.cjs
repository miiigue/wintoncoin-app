const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const esbuild=require('esbuild');const {chromium}=require('playwright');
(async()=>{
 const root=path.resolve(__dirname,'..');
 const {publicationKycWarning}=await import('data:text/javascript;base64,'+fs.readFileSync(path.join(root,'src/modules/publicationKyc.js')).toString('base64'));
 for(const [state,expected] of [[{isKYCVerified:true},false],[{isKYCVerified:false},true],[null,null]])assert.equal(await publicationKycWarning({getAssociatedAccount:async()=>({web3_wallet_address:'fixture'}),fetchUserOnChainState:async()=>state}),expected);
 assert.equal(await publicationKycWarning({getAssociatedAccount:async()=>({})}),true);
 assert.equal(await publicationKycWarning({getAssociatedAccount:async()=>{throw Error('offline');}}),null);
 // Exercise the actual request helper, including abort and timer cleanup.
 const source=fs.readFileSync(path.join(root,'src/modules/pinOperations.js'),'utf8').replace("import {getApiUrl} from './config.js';","const getApiUrl=()=> 'https://fixture.invalid';");
 const {operationRequest}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
 const originalFetch=global.fetch,originalTimer=global.setTimeout,originalStorage=global.localStorage;
 try {
  global.localStorage={getItem:()=>null};global.setTimeout=(fn,ms,...args)=>originalTimer(fn,[8000,15000,25000].includes(ms)?5:ms,...args);
  global.fetch=(_url,options)=>new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'}))));
  await assert.rejects(operationRequest('/marketplace/fixture/authorize',{signature:'synthetic'}),e=>e.uncertain===true);
  await assert.rejects(operationRequest('/sponsorship-quota'),e=>e.uncertain===false&&/cupo/.test(e.message));
  await assert.rejects(operationRequest('/marketplace/fixture'),e=>e.uncertain===false);
 }finally{global.fetch=originalFetch;global.setTimeout=originalTimer;global.localStorage=originalStorage;}
 const built=await esbuild.build({stdin:{resolveDir:root,loader:'jsx',contents:"import {authorizeMarketplace} from './src/components/MarketplaceAuthorization.jsx';window.openPayment=()=>authorizeMarketplace('fixture').then(r=>window.result=r);"},bundle:true,write:false,plugins:[{name:'fixtures',setup(b){
 b.onLoad({filter:/pinOperations\.js$/},()=>({contents:`const ctx={operationId:'fixture',paymentContext:{publicationId:'1',recipient:'seller',address:'0x'+'2'.repeat(40),concept:'Prueba'}};const quote={...ctx,authorization:{domain:{name:'fixture',version:'1',chainId:1,verifyingContract:'0x'+'1'.repeat(40)},types:{Payment:[{name:'amount',type:'uint256'},{name:'feeBps',type:'uint256'},{name:'payee',type:'address'}]},message:{amount:'200',feeBps:'400',payee:'0x'+'2'.repeat(40)}}};export async function operationRequest(p,body){if(p==='/sponsorship-quota'){
   if(body)throw Error('Unexpected quota write');
   window.quotaCalls++;
   const mode=window.quotaMode;
   if(mode==='slow')await new Promise(resolve=>{window.releaseQuota=resolve;});
   if(mode==='disabled')return {success:true,enabled:false,limit:0,used:0,remaining:0,globalExhausted:true};
   if(mode==='failure')throw Error('offline');
   if(mode==='malformed')return {success:true,enabled:true,limit:5};
   const used=mode==='personal'?5:1;
   return {success:true,enabled:true,globalExhausted:mode==='global',limit:5,used,remaining:mode==='global'?0:5-used};
 }
 if(!body)window.paymentReads++;
 if(window.inclusion && body)window.posts++;
 if(window.inclusion && (body||window.posts))return {...ctx,state:'pending',included:window.inclusion===true,txHash:window.badHash?'bad':'0x'+'f'.repeat(64)};
 if(body){window.posts++;if(window.failPost)throw Error('timeout');return {...ctx,state:'pending'};}if(window.settled)return {...ctx,receipt:{reference:'fixture',recipient:'seller'},settled:true,state:'confirmed'};if(window.expired)return {...ctx,state:'expired',canRenew:true,authorization:null};if(window.retryAllowed)return {...quote,state:'prepared',canRetryAuthorization:true,message:'Revisa y autoriza el pago V6 en tu dispositivo.'};return quote;}`}));
 b.onLoad({filter:/recoverableAccount\.js$/},()=>({contents:"export async function signMarketplace(){window.signs++;if(window.hangSign)return new Promise(r=>window.finishSign=()=>r('synthetic'));return 'synthetic';}"}));
 b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));
 }}]});
 const browser=await chromium.launch({headless:true});
 try{const page=await browser.newPage();page.setDefaultTimeout(7000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html',body:'<body></body>'}));
 async function start(extra={}){await page.goto('https://fixture.invalid');await page.evaluate(extra=>{sessionStorage.clear();window.posts=0;window.paymentReads=0;window.quotaCalls=0;if(extra.alreadySubmitted)sessionStorage.setItem('winton-marketplace-submitted:fixture','true');window.signs=0;Object.assign(window,extra);const original=window.setTimeout;window.setTimeout=(fn,ms,...args)=>original(fn,ms===90000?30:ms,...args);},extra);await page.addScriptTag({content:built.outputFiles[0].text});await page.evaluate(()=>{window.openPayment();});await page.getByRole('dialog').waitFor();}
 // No external requests, real signatures or transactions in these browser cases.
 const confirmButton=page.getByRole('button',{name:'Confirmar con mi dispositivo',exact:true});
 const refresh=page.getByRole('button',{name:'Actualizar cupo',exact:true});
 const close=page.getByRole('button',{name:'Cerrar',exact:true});
 const check=page.getByRole('button',{name:'Consultar estado del pago'});
 const exhaustedText={disabled:'Patrocinio no disponible en este momento.',personal:'Agotaste tu cupo diario.',global:'Se agotó el cupo general.'};
 async function expectNoSubmission(){
   assert.deepEqual(await page.evaluate(()=>[window.signs,window.posts]),[0,0]);
 }
 async function expectBlocked(){
   assert.equal(await confirmButton.isDisabled(),true);
   await confirmButton.evaluate(b=>b.click());
   await expectNoSubmission();
 }
 async function expectReady(){
   await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='Confirmar con mi dispositivo'&&!b.disabled));
 }
 await start({quotaMode:'slow'});
 await page.waitForFunction(()=>typeof window.releaseQuota==='function');
 await expectBlocked();
 await page.evaluate(()=>window.releaseQuota());
 await expectReady();
 await expectNoSubmission();

 for(const quotaMode of ['failure','malformed']){
   await start({quotaMode});
   await refresh.waitFor();
   await expectBlocked();
   await page.evaluate(()=>window.quotaMode='ok');
   await refresh.click();
   await expectReady();
   await expectNoSubmission();
 }

 for(const quotaMode of ['disabled','personal','global']){
   await start({quotaMode});
   await page.getByText(exhaustedText[quotaMode],{exact:false}).waitFor();
   await expectBlocked();
   await page.evaluate(()=>{
     window.quotaMode='ok';
     document.dispatchEvent(new Event('visibilitychange'));
   });
   await expectReady();
   assert.ok(await page.evaluate(()=>window.quotaCalls>=2));
   await expectNoSubmission();
 }

 // Availability can change between opening the summary and confirming.
 await start();
 await expectReady();
 await page.evaluate(()=>window.quotaMode='global');
 await confirmButton.click();
 await page.getByText(exhaustedText.global,{exact:false}).waitFor();
 await expectBlocked();
 await close.click();
 await start({quotaMode:'failure',alreadySubmitted:true});
 await check.click();
 await page.waitForFunction(()=>window.paymentReads>=2);
 await expectNoSubmission();
 await close.click();
 await expectNoSubmission();

 await start();
 await expectReady();
 const info=page.getByRole('button',{name:/Has usado/i});
 const understood=page.getByRole('button',{name:'Entendido',exact:true});
 const focused=locator=>locator.evaluate(b=>document.activeElement===b);
 for(const viaEscape of [true,false]){
   await info.click();
   await understood.waitFor();
   assert.ok(await focused(understood));
   for(const key of ['Tab','Shift+Tab']){
     await page.keyboard.press(key);
     assert.ok(await focused(understood));
   }
   // The underlying confirmation must stay inert while the explanation is open.
   await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Confirmar con mi dispositivo').focus());
   assert.ok(await focused(understood));
   if(viaEscape)await page.keyboard.press('Escape');
   else await understood.click();
   await understood.waitFor({state:'hidden'});
   assert.ok(await focused(info));
   await expectNoSubmission();
 }
 await close.click();
 await expectNoSubmission();
 console.log('PASS: slow, failed, malformed, exhausted, refreshed and changed quota; check-only; keyboard focus, Escape and dialog dismissal.');
 await start({inclusion:true});await expectReady();await confirmButton.click();
 await page.getByText('Pago enviado',{exact:true}).waitFor();
 assert.match(await page.getByRole('dialog').innerText(),/Falta la confirmación/);
 await page.evaluate(()=>window.inclusion='recheck');await check.click();
 await page.getByText('Pago en proceso',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>[window.signs,window.posts]),[1,1]);
 await start({inclusion:true,badHash:true});await expectReady();await confirmButton.click();await check.waitFor();
 assert.doesNotMatch(await page.getByRole('dialog').innerText(),/Pago enviado|Pago incluido|Pago confirmado/);
 await start({failPost:true});await page.getByRole('button',{name:'Confirmar con mi dispositivo',exact:true}).click();await page.getByRole('button',{name:'Consultar estado del pago'}).waitFor();assert.doesNotMatch(await page.getByRole('dialog').innerText(),/Pago enviado|Pago confirmado/i);await page.getByRole('button',{name:'Consultar estado del pago'}).click();assert.equal(await page.evaluate(()=>window.posts),1);assert.equal(await page.evaluate(()=>window.signs),1);
 await page.getByRole('button',{name:'Cerrar',exact:true}).click();assert.equal(await page.getByRole('dialog').count(),0);
 await page.evaluate(()=>{window.openPayment();});await page.getByRole('button',{name:'Consultar estado del pago'}).waitFor();await page.getByRole('button',{name:'Consultar estado del pago'}).click();assert.equal(await page.evaluate(()=>window.posts),1);assert.equal(await page.evaluate(()=>window.signs),1);await page.getByRole('button',{name:'Cerrar',exact:true}).click();
 await start({failPost:true,retryAllowed:true});
 await page.getByRole('button',{name:'Confirmar con mi dispositivo'}).click();
 await page.getByRole('button',{name:'Consultar estado del pago'}).click();
 await page.getByRole('button',{name:'Revisar pago sin enviar'}).waitFor();
 assert.doesNotMatch(await page.getByRole('dialog').innerText(),/Revisa y autoriza el pago V6/);
 await page.getByRole('button',{name:'Revisar pago sin enviar'}).click();
 assert.equal(await page.evaluate(()=>window.posts+window.signs),2);
 await page.evaluate(()=>window.retryAllowed=false);
 await page.getByRole('button',{name:'Confirmar con mi dispositivo'}).click();
 await page.getByRole('button',{name:'Consultar estado del pago'}).waitFor();
 assert.equal(await page.evaluate(()=>window.posts+window.signs),2);
 await page.evaluate(()=>{window.retryAllowed=true;window.failPost=false;});
 await page.getByRole('button',{name:'Consultar estado del pago'}).click();
 await page.getByRole('button',{name:'Revisar pago sin enviar'}).click();
 await page.getByRole('button',{name:'Confirmar con mi dispositivo'}).click();
 await page.waitForFunction(()=>window.posts===2);
 assert.equal(await page.evaluate(()=>window.signs),2);
 await start({hangSign:true});await page.getByRole('button',{name:'Confirmar con mi dispositivo',exact:true}).click();await page.getByText('No se completó la firma a tiempo.',{exact:false}).waitFor();await page.evaluate(()=>window.finishSign());await page.waitForTimeout(50);assert.equal(await page.evaluate(()=>window.posts),0);
 await start();await expectReady();await page.getByRole('button',{name:'Confirmar con mi dispositivo',exact:true}).evaluate(b=>{b.click();b.click();});await page.waitForFunction(()=>window.posts===1);await page.getByRole('button',{name:'Consultar estado del pago'}).waitFor();assert.equal(await page.getByRole('dialog').count(),1);await page.evaluate(()=>window.settled=true);await page.getByRole('button',{name:'Consultar estado del pago'}).click();await page.waitForFunction(()=>window.result?.settled===true);assert.equal(await page.evaluate(()=>window.posts),1);assert.deepEqual(errors,[]);
 await start();await page.evaluate(()=>window.expired=true);await page.getByRole('button',{name:'Confirmar con mi dispositivo',exact:true}).click();await page.waitForFunction(()=>window.result?.state==='expired');assert.equal(await page.evaluate(()=>window.posts+window.signs),0);
 console.log('PASS: 5 viewer KYC cases; uncertain payment no resubmit, close, late signature no submit, double-click one submit. Synthetic only.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
