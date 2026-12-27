const fs=require('fs'),path=require('path'),assert=require('assert/strict');const esbuild=require('esbuild');const {chromium}=require('playwright');
(async()=>{const root=path.resolve(__dirname,'..');const built=await esbuild.build({stdin:{resolveDir:root,contents:"import {showWalletRequiredModal,installPublicationEntryGuards,protectPublicationForm} from './src/modules/publicationAccess.js';window.showSetup=showWalletRequiredModal;window.install=installPublicationEntryGuards;window.protect=protectPublicationForm;"},bundle:true,write:false,plugins:[{name:'fixture',setup(b){b.onLoad({filter:/recoverableAccount\.js$/},()=>({contents:"export async function accountRequest(path){if(path!=='/status'||window.offline)throw Error();return {userId:8,configuration:{chainId:'11155420'},activationId:window.activationId};}"}));b.onLoad({filter:/pinOperations\.js$/},()=>({contents:"export async function operationRequest(){window.reads++;if(window.fail)throw Error('offline');return {hasWallet:window.hasWallet,approved:window.approved};}"}));b.onLoad({filter:/config\.js$/},()=>({contents:"export function getApiUrl(){return 'https://fixture.invalid';}"}));}}]});const browser=await chromium.launch();try{const page=await browser.newPage();let prelaunch=false;await page.route('https://fixture.invalid/**',r=>r.request().url().endsWith('/api/platform-settings')?r.fulfill({body:JSON.stringify({pre_launch_mode_enabled:prelaunch}),contentType:'application/json'}):r.fulfill({body:'<button id="openPublicationModalBtn">Crear publicación</button><div id="createPostPrelaunchModal" style="display:none">Prelanzamiento activo</div><form id="form"><input></form>',contentType:'text/html'}));
async function start(approved,hasWallet=true,fail=false,prelaunchMode=false){prelaunch=prelaunchMode;await page.goto('https://fixture.invalid');await page.evaluate(({approved,hasWallet,fail})=>{Object.assign(window,{approved,hasWallet,fail,reads:0,opened:0});document.querySelector('button').onclick=()=>window.opened++;},{approved,hasWallet,fail});await page.addScriptTag({content:built.outputFiles[0].text});}
await start(false,false,false,true);await page.evaluate(()=>window.install());await page.click('#openPublicationModalBtn');await page.locator('#createPostPrelaunchModal').waitFor({state:'visible'});assert.equal(await page.getByRole('dialog',{name:'Requisitos para continuar'}).count(),0);assert.equal(await page.evaluate(()=>window.opened),0);
await start(false,false);await page.evaluate(()=>{window.install();window.install();});await page.click('#openPublicationModalBtn');await page.getByText('primero crea tu billetera',{exact:false}).waitFor();assert.equal(await page.evaluate(()=>window.opened),0);assert.equal(await page.getByRole('link',{name:'Crear mi billetera'}).getAttribute('href'),'/wallet.html?mode=setup');assert.equal(await page.evaluate(()=>window.reads),1);
for(const vp of [{width:640,height:320},{width:360,height:640}]){await page.setViewportSize(vp);const box=await page.getByRole('dialog',{name:'Requisitos para continuar'}).locator('section').boundingBox();assert.ok(box&&box.y>=0&&box.y+box.height<=vp.height+1,`Modal fuera de viewport en ${vp.width}x${vp.height}: y=${box?.y}, h=${box?.height}`);const titleBox=await page.getByRole('heading',{name:'Antes de continuar'}).boundingBox();const closeBox=await page.getByRole('button',{name:'Cerrar'}).first().boundingBox();assert.ok(titleBox&&titleBox.y>=0&&closeBox&&closeBox.y>=0,`Encabezado/X recortado en ${vp.width}x${vp.height}`);}
await page.getByRole('button',{name:'Cerrar',exact:true}).last().click();assert.equal(await page.getByRole('dialog').count(),0);
await start(false,true);await page.evaluate(()=>window.install());await page.click('#openPublicationModalBtn');await page.getByText('Tu billetera ya está lista',{exact:false}).waitFor();assert.equal(await page.evaluate(()=>window.opened),0);assert.equal(await page.getByRole('link',{name:'Verificar mi identidad'}).getAttribute('href'),'/wallet.html');await page.getByRole('button',{name:'Cerrar',exact:true}).last().click();assert.equal(await page.getByRole('dialog').count(),0);
await start(true,true);await page.evaluate(()=>window.install());await page.click('#openPublicationModalBtn');await page.waitForFunction(()=>window.opened===1);
await start(false,false,true);await page.evaluate(()=>window.install());await page.click('#openPublicationModalBtn');await page.getByText('No pudimos comprobar',{exact:false}).waitFor();assert.equal(await page.evaluate(()=>window.opened),0);
await start(false,true);await page.evaluate(()=>{window.protect(document.querySelector('form')).then(()=>window.ready=true);});await page.getByRole('link',{name:'Verificar mi identidad'}).waitFor();assert.equal(await page.locator('form').isVisible(),false);await page.evaluate(()=>window.approved=true);await page.getByRole('button',{name:'Volver a comprobar'}).click();await page.waitForFunction(()=>window.ready);assert.equal(await page.locator('form').isVisible(),true);
for(const [reason,pubId,width,height] of [['buy','123',360,740],['task','https://invalid.test',640,320],['publish',null,320,568]]){
  await start(false,false);
  await page.setViewportSize({width,height});
  await page.focus('#openPublicationModalBtn');
  await page.evaluate(args=>window.showSetup(args),{reason,pubId});
  const box=page.getByRole('dialog');
  const link=box.getByRole('link',{name:'Crear mi billetera'});
  await link.waitFor({timeout:4000});
  assert.equal(await link.getAttribute('href'),'/wallet.html?mode=setup'+(reason==='buy'?'&pub=123':''));
  await page.keyboard.press('Tab');
  assert.equal(await link.evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.querySelector('dialog'));
  assert.equal(await page.evaluate(()=>document.activeElement.id),'openPublicationModalBtn');
  await page.evaluate(()=>{window.activationId='existing';window.showSetup()});
  await page.getByRole('link',{name:'Continuar activación'}).waitFor({timeout:4000});
  await page.getByText('Ahora no',{exact:true}).click();
  assert.equal(await page.evaluate(()=>window.opened),0);
}
await start(false,false);
await page.evaluate(()=>{window.offline=true;window.showSetup()});
await page.getByText('Volver a intentar',{exact:true}).waitFor({timeout:4000});
await page.evaluate(()=>{window.offline=false});
await page.getByText('Volver a intentar',{exact:true}).click();
await page.getByRole('link',{name:'Crear mi billetera'}).waitFor({timeout:4000});
console.log('PASS: compra, tarea, publicación, retorno interno, teclado, reanudación y reintento.');
console.log('PASS: Prelanzamiento precede a KYC; sin billetera y pendiente de KYC cubiertos; solicitud compartida; instaladores idempotentes; acceso aprobado; fallo de identidad y reintento del formulario cubiertos.');}finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
