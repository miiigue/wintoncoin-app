'use strict';
const {chromium}=require('playwright');
const esbuild=require('esbuild');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

(async()=>{
  const base=path.resolve(__dirname,'..');
  const html=fs.readFileSync(path.join(base,'publish.html'),'utf8')
    .replace(/<script[\s\S]*?<\/script>/gi,'')
    .replace(/<link[^>]*>/gi,'');
  const bundle=await esbuild.build({
    absWorkingDir:base,entryPoints:['src/pages/publish.js'],write:false,outdir:'out',bundle:true,
    plugins:[{name:'offline-session',setup(build){
      build.onResolve({filter:/modules\/(index|publicationAccess)\.js$/},()=>({path:'session',namespace:'test'}));
      build.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        export const getApiUrl=()=>"https://wintoncoin-backend-demo.onrender.com";
        export const showCustomAlert=value=>window.messages.push(value);
        export const handleSessionExpired=()=>false;
        export const protectPublicationForm=async()=>{};
      `}));
    }}]
  });
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage({viewport:{width:360,height:740}});
    page.setDefaultTimeout(4000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    let enabled=true, prelaunch=false, quotes=0, confirmed=false,ordinary=false;
    const posts=[];
    await page.addInitScript(()=>{
      localStorage.setItem('username','seller');
      localStorage.setItem('token','test-only');
      window.messages=[];
    });
    await page.route('**/*',async route=>{
      const req=route.request(), url=new URL(req.url());
      if(req.isNavigationRequest())return route.fulfill({contentType:'text/html',body:html.replace('</body>','<script src="/test-bundle.js"></script></body>')});
      if(url.pathname==='/test-bundle.js')return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles.find(file=>file.path.endsWith('.js')).text});
      if(url.hostname!=='wintoncoin-backend-demo.onrender.com')return route.abort();
      if(req.method()==='OPTIONS')return route.fulfill({headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'authorization,content-type'}});
      let json={pre_launch_mode_enabled:prelaunch,hasPin:true};
      if(url.pathname==='/api/publications/term-quote'){
        const body=req.postDataJSON();
        assert.equal(body.authorUsername,'seller');
        assert.equal(req.headers().authorization,'Bearer test-only');
        quotes++;
        json=enabled?{enabled:true,quote:{id:'offer-'+quotes,normalDays:30,grossBlue:body.blueSell,
          netBlue:'96',sellerFeeBps:400,baseFeeBps:500,routeToReserve:true,
          options:[...(ordinary?[{extensionDays:0,extraBps:0,buyerTotalRed:'105'}]:[]),{extensionDays:30,extraBps:200,buyerTotalRed:'107'}],
          expiresAt:new Date(Date.now()+60000).toISOString()}}:{enabled:false};
      }
      if(url.pathname==='/publish'){
        posts.push(req.postDataJSON());
        json=confirmed?{saleTerm:posts.at(-1).saleTerm}:{};
      }
      return route.fulfill({json,headers:{'Access-Control-Allow-Origin':'*'}});
    });
    const load=async type=>{
      await page.goto('https://demo.wintoncoin.com/publish.html?type='+type);
      await page.locator('#title').fill('Zapatos');
      await page.locator('#description').fill('Zapatos negros');
      await page.locator('#blueSell').evaluate(el=>{el.value='100,00';el.dispatchEvent(new Event('input'));});
    };
    const choose=async()=>{
      await page.locator('.sale-extension [role=switch]').click();
      const dialog=page.locator('.sale-extension dialog');
      assert.match(await dialog.innerText(),/107 RED/);
      assert.match(await dialog.innerText(),/96 BLUE netos/);
      await dialog.getByRole('checkbox').check();
      await dialog.getByText('Aceptar plazo').click();
    };
    const submit=()=>page.locator('#publishForm').evaluate(el=>el.requestSubmit());
    for(const type of ['request','donation','sell']){
      prelaunch=type==='sell';
      await load(type);
      await page.waitForTimeout(650);
      assert.equal(quotes,0);
    }
    prelaunch=false;
    enabled=false;
    await load('sell');
    await page.waitForTimeout(800);
    assert.equal(quotes,1);
    assert.equal(await page.locator('.sale-extension').count(),0);
    enabled=true;
    await load('sell');
    await choose();
    await page.locator('#title').fill('Zapatos nuevos');
    await submit();
    await page.waitForFunction(()=>window.messages.some(m=>m.includes('Revisa el plazo')));
    assert.equal(posts.length,0);
    await choose();
    await submit();
    await page.waitForFunction(()=>window.messages.some(m=>m.includes('No se pudo confirmar el plazo')));
    assert.deepEqual(posts[0].saleTerm,{quoteId:'offer-3',extensionDays:30});
    assert.equal(posts[0].blueSell,'100.00');
    assert.equal(await page.locator('#publishForm button[type=submit]').isDisabled(),true);
    confirmed=true;
    await load('sell');
    await choose();
    await Promise.all([submit(),submit()]);
    await page.waitForFunction(()=>window.messages.some(m=>m.includes('creada con éxito')));
    assert.equal(posts.length,2);
    ordinary=true;
    await load('sell');
    await page.getByText('Revisar comisión y plazo').click();
    const modal=page.locator('.sale-extension dialog');
    assert.match(await modal.innerText(),/105 BLUE/);
    assert.equal(await modal.getByText('Aceptar plazo').isDisabled(),true);
    await modal.getByRole('checkbox').check();
    await modal.getByText('Aceptar plazo').click();
    await submit();
    await page.waitForFunction(()=>window.messages.some(m=>m.includes('creada con éxito')));
    assert.equal(posts[2].saleTerm.extensionDays,0);
    assert.deepEqual(errors,[]);
    console.log('PASS mobile offline sale terms: eligibility, quote, invalidation, receipt and double submit');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
