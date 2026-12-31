'use strict';
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const esbuild=require('esbuild');
const {chromium}=require('playwright');

(async()=>{
  const root=path.resolve(__dirname,'..');
  const built=await esbuild.build({
    stdin:{
      resolveDir:root,
      loader:'jsx',
      contents:`
        import React from 'react';
        import {createRoot} from 'react-dom/client';
        import IncomingPayments from './src/components/IncomingPayments.jsx';
        window.mountIncoming=(streamUrl)=>{
          const el=document.getElementById('app');
          const root=createRoot(el);
          root.render(<IncomingPayments testStreamUrl={streamUrl} onChange={()=>{window.onChangeCount=(window.onChangeCount||0)+1;}} />);
          return root;
        };
      `
    },
    bundle:true,
    write:false,
    plugins:[{name:'css-noop',setup(b){b.onLoad({filter:/\.css$/},()=>({contents:'',loader:'js'}));}}]
  });

  // Servidor SSE local aislado para probar eventos en vivo, duplicados, reorg y cola.
  let activeRes=null;
  const server=http.createServer((req,res)=>{
    if(req.url==='/sse'){
      res.writeHead(200,{
        'Content-Type':'text/event-stream',
        'Cache-Control':'no-store',
        'Access-Control-Allow-Origin':'*'
      });
      res.write(': open\n\n');
      activeRes=res;
      req.on('close',()=>{if(activeRes===res)activeRes=null;});
      return;
    }
    if(req.url==='/'){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="app"></div></body></html>');
      return;
    }
    res.writeHead(404);res.end();
  });

  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  const baseUrl=`http://127.0.0.1:${port}`;
  const sendEvent=items=>{if(activeRes&&!activeRes.writableEnded)activeRes.write('data: '+JSON.stringify(items)+'\n\n');};

  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage({viewport:{width:360,height:780}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(baseUrl);
    await page.evaluate(()=>{localStorage.setItem('token','synthetic-jwt');sessionStorage.clear();});
    await page.addScriptTag({content:built.outputFiles[0].text});
    await page.evaluate(u=>window.mountIncoming(u),`${baseUrl}/sse`);
    await page.waitForFunction(()=>true);
    await page.waitForTimeout(100);

    // 1. Provisional del receptor: abre modal accesible, NO cierra al tocar fuera del backdrop.
    const item1={id:'11111111-1111-4111-8111-111111111111',kind:'marketplace',amount:'2.0',payer:'Test5',concept:'Lavar auto',settled:false};
    activeRes.write('data: '+JSON.stringify([item1])+'\r\n\r\n');
    const dialog=page.getByRole('dialog');
    await dialog.waitFor();
    assert.match(await dialog.innerText(),/Pago en camino/);
    assert.match(await dialog.innerText(),/2\.0 BLUE/);
    assert.doesNotMatch(await dialog.innerText(),/\+2\.0 BLUE/);
    assert.equal(await page.evaluate(()=>window.onChangeCount||0),0);
    assert.match(await dialog.innerText(),/@Test5/);
    assert.match(await dialog.innerText(),/Lavar auto/);
    assert.match(await dialog.innerText(),/Espera la confirmación antes de entregar/);

    // Verificar cero desbordamiento horizontal en móvil 360px.
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth);
    assert.equal(overflow,false,'No debe haber overflow horizontal en 360px');

    // Tocar fuera (backdrop) NO debe cerrar el modal.
    await page.mouse.click(5,5);
    assert.equal(await dialog.count(),1);

    // Cierre explícito mediante botón "Cerrar".
    await page.getByRole('button',{name:'Cerrar',exact:true}).click();
    assert.equal(await dialog.count(),0);

    // Evento duplicado provisional NO debe reabrirlo.
    sendEvent([item1]);
    await page.waitForTimeout(120);
    assert.equal(await dialog.count(),0);

    // Al llegar settled: true debe reabrir una vez con "¡Cobro confirmado!".
    sendEvent([{...item1,settled:true}]);
    await dialog.waitFor();
    assert.match(await dialog.innerText(),/¡Cobro confirmado!/);
    await page.getByRole('button',{name:'Listo',exact:true}).click();
    assert.equal(await dialog.count(),0);

    // Evento duplicado confirmado NO debe reabrirlo.
    sendEvent([{...item1,settled:true}]);
    await page.waitForTimeout(120);
    assert.equal(await dialog.count(),0);

    // 2. Cola sin tapar firma activa + actualización en sitio si sigue abierto + reorg.
    await page.evaluate(()=>{
      const sig=document.createElement('div');
      sig.id='fake-sig';
      sig.setAttribute('data-priority','signature');
      document.body.appendChild(sig);
    });
    const item2={id:'22222222-2222-4222-8222-222222222222',kind:'marketplace',amount:'5.0',payer:'Ana',concept:'Entrega',settled:false};
    sendEvent([item2]);
    await page.waitForTimeout(500);
    assert.equal(await dialog.count(),0,'No debe tapar una firma activa');

    // Al finalizar la firma, se muestra el modal encolado.
    await page.evaluate(()=>document.getElementById('fake-sig')?.remove());
    await dialog.waitFor();
    assert.match(await dialog.innerText(),/Pago en camino/);

    // Si desaparece del stream antes de liquidarse (reorg simulado), cambia a verificación adicional.
    sendEvent([]);
    await page.waitForFunction(()=>document.querySelector('[role="dialog"]')?.innerText.includes('Pago en verificación adicional'));
    await page.getByRole('button',{name:'Cerrar',exact:true}).click();
    assert.equal(await dialog.count(),0);

    // Un provisional retirado mientras espera en cola no puede mostrarse al cerrar otro.
    const item3={...item2,id:'44444444-4444-4444-8444-444444444444',payer:'Otro'};
    sendEvent([item2,item3]);
    await dialog.waitFor();
    await page.getByRole('status').getByText(/Otro/).waitFor();
    sendEvent([{...item2,settled:true}]);
    await page.getByRole('button',{name:'Listo',exact:true}).waitFor();
    sendEvent([item2]);
    await page.waitForTimeout(150);
    assert.match(await dialog.innerText(),/¡Cobro confirmado!/);
    assert.equal(await page.getByRole('status').count(),0,'No duplicar el mismo recibo en el banner');
    await page.getByRole('button',{name:'Listo',exact:true}).click();
    assert.equal(await dialog.count(),0,'La cola descartó el provisional retirado');
    sendEvent([item3]);
    await dialog.waitFor();
    await page.getByRole('button',{name:'Cerrar',exact:true}).click();

    // Política de entrega. El saldo observado o settled por sí solos no autorizan la entrega.
    const rapid={...item1,id:'55555555-5555-4555-8555-555555555555',amount:'9.6',deliveryState:'authorized'};
    const slow={...item1,id:'66666666-6666-4666-8666-666666666666',settled:true,deliveryState:'waiting'};
    const changes=await page.evaluate(()=>window.onChangeCount);
    sendEvent([rapid,slow]);
    await dialog.getByText('Pago recibido',{exact:true}).waitFor();
    assert.match(await dialog.innerText(),/Importe neto · 9\.6 BLUE/);
    assert.doesNotMatch(await dialog.innerText(),/Puedes entregar|Confirmación pendiente|asume el riesgo|fondo de cobertura|compensación automática/);
    assert.doesNotMatch(await dialog.innerText(),/Espera la confirmación|Cobro confirmado|\+9\.6 BLUE/);
    assert.match(await page.getByRole('status').innerText(),/Pago en camino/);
    assert.doesNotMatch(await page.getByRole('status').innerText(),/Espera la confirmación|Cobro confirmado|Puedes entregar/);
    assert.equal(await page.evaluate(()=>window.onChangeCount),changes);
    sendEvent([{...rapid,deliveryState:'review'},slow]);
    await dialog.getByText('Reclamo abierto').waitFor();
    assert.match(await dialog.innerText(),/espera la resolución/);
    assert.doesNotMatch(await dialog.innerText(),/Puedes entregar/);
    await page.getByRole('button',{name:'Cerrar',exact:true}).click();
    await dialog.getByText('Pago en camino',{exact:true}).waitFor();
    sendEvent([{...slow,deliveryState:'confirmed'}]);
    await dialog.getByText('¡Cobro confirmado!',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.onChangeCount),changes+1);
    await page.getByRole('button',{name:'Listo',exact:true}).click();

    const bad={...rapid,id:'77777777-7777-4777-8777-777777777777',deliveryState:'unknown',settled:true};
    sendEvent([bad]);
    await dialog.getByText('Pago en verificación adicional').waitFor();
    sendEvent([{...bad,deliveryState:'authorized',amount:'0'}]);
    await dialog.getByText('0 BLUE',{exact:true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/Puedes entregar|Cobro confirmado|Pago recibido|Pagos recibidos/);
    sendEvent([{...bad,deliveryState:'authorized'}]);
    await dialog.getByText('Pago recibido',{exact:true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/Puedes entregar|Confirmación pendiente|asume el riesgo|fondo de cobertura|compensación automática/);
    await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
    await dialog.getByText('Pago en verificación adicional').waitFor();
    assert.doesNotMatch(await dialog.innerText(),/Puedes entregar|Cobro confirmado|Pago recibido|Pagos recibidos/);
    assert.equal(await page.evaluate(()=>window.onChangeCount),changes+1);
    assert.deepEqual(errors,[]);
    console.log('PASS: avisos de entrega, espera reforzada, reclamo, desconexión y confirmación sin duplicar saldo');
    await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'token'})));
    await dialog.waitFor({state:'detached'});
    assert.equal(await page.getByRole('status').count(),0);

    // 3. Verificar comprobante unificado del pagador y confirmed_paid de tareas en publication-detail.js.
    const pubSource=fs.readFileSync(path.join(root,'src/pages/publication-detail.js'),'utf8');
    const recoveryBlock=require('./payment-progress-fixture.cjs')+pubSource.slice(pubSource.indexOf('    const recoveryKey='),pubSource.indexOf('    let modalDismissed'));
    const paidBranch=pubSource.slice(pubSource.indexOf("                    case 'confirmed_paid':",pubSource.indexOf('switch (userStatus)')),pubSource.indexOf("                    case 'not_participating':",pubSource.indexOf('switch (userStatus)'))).replace("case 'confirmed_paid':",'').replace(/break;\s*$/, '');
    const renderPaid=new Function('pub','escapeHtml',`let messageHTML='',acceptButtonHTML='';const verb='Aceptar Tarea';${paidBranch}return {messageHTML,acceptButtonHTML};`);
    const taskPaid=renderPaid({is_sell_post:false,blue_cost:'2.0000',author_username:'Test5'},s=>String(s).replace(/</g,'&lt;'));
    assert.match(taskPaid.messageHTML,/¡Cobro confirmado!/);
    assert.match(taskPaid.messageHTML,/2\.0000 BLUE/);
    assert.doesNotMatch(taskPaid.messageHTML,/30 días/);

    const payerPage=await browser.newPage({viewport:{width:360,height:780}});
    payerPage.on('pageerror',e=>errors.push(e.message));
    await payerPage.goto(baseUrl);
    const markup=fs.readFileSync(path.join(root,'publication-detail.html'),'utf8');
    const start=markup.indexOf('<div id="ratingModal"');
    await payerPage.setContent('<style>.modal{display:none}</style><button id="origin">Abrir</button>'+markup.slice(start,markup.indexOf('</form>',start)+7)+'</div></div>');
    await payerPage.focus('#origin');
    const part=(a,b)=>pubSource.slice(pubSource.indexOf(a),pubSource.indexOf(b,pubSource.indexOf(a)));
    const listeners=part("elements.ratingForm.addEventListener('submit'",'if (event.target == elements.completeTaskModal)');
    const opened=pubSource.slice(pubSource.indexOf('function openRatingModal('),pubSource.lastIndexOf('});'));
    const submitted=part('async function handleRatingSubmit(', 'async function submitCompleteTask(');
    const attempts=[];
    await payerPage.route('**/rate',async route=>{
      attempts.push(route.request().postDataJSON());
      await route.fulfill({status:attempts.length===1?400:attempts.length===2?201:503,headers:{'Access-Control-Allow-Origin':baseUrl,'Access-Control-Allow-Credentials':'true'},json:{message:'ok'}});
    });
    await payerPage.addScriptTag({content:`
      const storedUsername='Test5',publicationId='55';
      window.currentPublication={category:'request',title:'Lavar auto',blue_cost:'2.0'};
      const elements=Object.fromEntries([...document.querySelectorAll('[id]')].map(el=>[el.id,el]));
      const API_URL=location.origin,storedToken=null;
      let ratingModalMandatory=false,ratingPreviousFocus=null,ratingSubmitting=false;
      ${opened}
      ${submitted}
      ${listeners} });
      const showCustomAlert=()=>{};
      const initializePage=async()=>{};
      const authorizeMarketplace=async()=>null;
      const operationRequest=async()=>({
        state:'confirmed',settled:true,operationId:'33333333-3333-4333-8333-333333333333',
        paymentContext:{publicationId:'55',recipient:'Test8',address:'0x'+'2'.repeat(40),concept:'Lavar auto'},
        receipt:{reference:'33333333-3333-4333-8333-333333333333',concept:'Lavar auto',recipient:'Test8',amount:'2.0',fee:'0.1',total:'2.1',blueUsed:'0.5',redAssumed:'1.6',durationDays:30,amortizedBlue:'0.25'}
      });
      ${recoveryBlock}
      sessionStorage.setItem('winton-publication-payment:Test5:55','33333333-3333-4333-8333-333333333333');
      window.runRecover=()=>recoverPayment(true);
    `});
    assert.deepEqual(errors,[]); await payerPage.evaluate(()=>window.runRecover());
    const receiptDialog=payerPage.getByRole('dialog');
    await receiptDialog.waitFor();
    const receiptText=await receiptDialog.innerText();
    assert.match(receiptText,/¡Pago confirmado!/);
    assert.match(receiptText,/2\.0 BLUE/);
    assert.match(receiptText,/1\.6 RED/);
    assert.match(receiptText,/30 días/);
    assert.match(receiptText,/0\.25 BLUE/);
    assert.equal(await payerPage.locator('#ratingModal').isVisible(),false);
    // Clic fuera no cierra.
    await payerPage.mouse.click(5,5);
    assert.equal(await receiptDialog.count(),1);
    // Botón único de calificación funciona y cierra comprobante.
    await payerPage.getByRole('button',{name:/Calificar a @Test8/}).click();
    assert.equal(await receiptDialog.count(),0);
    const modal=payerPage.locator('#ratingModal');
    await payerPage.keyboard.press('Escape');
    await modal.dispatchEvent('click');
    await modal.locator('.rating-close-button').dispatchEvent('click');
    assert.equal(await modal.isVisible(),true);
    await payerPage.check('[name=rating][value="5"]');
    await payerPage.fill('#ratingComment','Excelente');
    const send=modal.locator('button[type=submit]');
    await send.click();
    await modal.locator('[data-rating-error]').waitFor({timeout:3000});
    assert.equal(await payerPage.inputValue('#ratingComment'),'Excelente');
    await send.click({timeout:3000});
    await modal.waitFor({state:'hidden',timeout:3000});
    assert.equal(attempts.length,2);
    assert.equal(attempts[1].ratee_username,'Test8');
    assert.equal(await payerPage.evaluate(()=>document.activeElement.id),'origin');
    await payerPage.evaluate(()=>{
      window.currentPublication.category='sell';
      openRatingModal('55','Test5','Test8',true,document.getElementById('origin'));
    });
    await payerPage.check('[name=rating][value="4"]');
    await send.click();
    await modal.locator('[data-rating-error]').waitFor({timeout:3000});
    assert.equal(await send.isDisabled(),true);
    await modal.locator('[data-rating-error] button').click();
    assert.equal(await modal.isVisible(),false);
    assert.equal(attempts.length,3);
    assert.equal(await payerPage.evaluate(()=>document.activeElement.id),'origin');
    assert.deepEqual(errors,[]);

    console.log('PASS: receptor modal (cierre explícito, no backdrop, reapertura única, cola sin tapar firma, reorg, 360px) y comprobante pagador verificados.');
  }finally{
    await browser.close();
    server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
