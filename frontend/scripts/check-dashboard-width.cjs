const {chromium}=require('playwright');

const fs=require('node:fs');
const assert=require('node:assert/strict');
const root=require('node:path').resolve(__dirname,'..');
(async()=>{
 const errors=[];
 const browser=await chromium.launch();
 try{
 for(const preLaunch of [false,true]){
 const page=await browser.newPage({viewport:{width:360,height:780},serviceWorkers:'block'});
 await page.route('**/*',r=>{
  const url=new URL(r.request().url());
  const path=url.pathname;
  if(url.hostname==='demo.wintoncoin.com'&&path==='/dashboard')return r.fulfill({path:root+'/dist-demo/dashboard.html'});
  if(url.hostname==='demo.wintoncoin.com'&&/^\/(assets\/)?[\w.-]+\.(js|css|png|webp|svg|woff2)$/.test(path)&&fs.existsSync(root+'/dist-demo'+path))return r.fulfill({path:root+'/dist-demo'+path});
  if(path.endsWith('/api/platform-settings'))return r.fulfill({json:{pre_launch_mode_enabled:preLaunch}});
  if(path.includes('/publications/active'))return r.fulfill({json:['Maria','Pedro'].map((author_username,id)=>({author_username,id:id+1,title:'Producto '+id,category:'sell',blue_cost:1,description:'Prueba'}))});
  if(['xhr','fetch'].includes(r.request().resourceType()))return r.fulfill({json:{},headers:{'Access-Control-Allow-Origin':'https://demo.wintoncoin.com','Access-Control-Allow-Credentials':'true'}});
  return r.abort();
 });
 page.on('pageerror',e=>{console.error(e.message);errors.push(e.message);});
 await page.addInitScript(()=>{localStorage.setItem('username','Maria');localStorage.setItem('token','fixture-only');});
 await page.goto('https://demo.wintoncoin.com/dashboard');
 await page.waitForSelector('#publicationFilterChips',{timeout:4000});
 if(!preLaunch)await page.locator('.main-actions-container .button-link').nth(2).waitFor({timeout:4000});
 const measure=()=>page.evaluate(()=>['#root','.interaction-container','.main-actions-container','.publications-title','#publicationFilterChips','.publication-search-input','.publication-sort-select','[aria-label="Ver más filtros a la derecha"]'].map(s=>{
 const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return [Math.round(r.left),Math.round(r.right),e.clientWidth,e.scrollWidth]}));
 const chips=page.locator('#publicationFilterChips');
 const next=page.getByRole('button',{name:'Ver más filtros a la derecha'});
 const back=page.getByRole('button',{name:'Volver al inicio de los filtros'});
 const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 for(const width of [320,360,375,390,412,480,600,610,768,1024,1366,360]){
   await page.setViewportSize({width,height:780});
   await settle();
   const metrics=await measure();
   console.log(width,metrics[0][3]);
   for(const item of metrics.filter(Boolean))assert(item[0]>=0&&item[1]<=width);
   assert(metrics[2][0]>=12&&Math.abs(metrics[2][0]+metrics[2][1]-width)<=1);
   assert.equal(await next.isVisible(),metrics[4][3]>metrics[4][2]+4);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   assert(await page.evaluate(()=>{const r=document.querySelector('.publication-item-link').getBoundingClientRect();return r.left>=12&&r.right<=innerWidth-12;}));
 }
 for(let i=0;i<5&&await next.isVisible();i++){
   const previous=await chips.evaluate(el=>el.scrollLeft);
   await next.click();
   await page.waitForFunction(x=>document.querySelector('#publicationFilterChips').scrollLeft>x,previous,{timeout:2000});
   await chips.evaluate(el=>new Promise(resolve=>{let last=-1;const check=()=>{if(el.scrollLeft===last)return resolve();last=el.scrollLeft;requestAnimationFrame(check);};requestAnimationFrame(check);}));
 }
 assert.equal(await next.isVisible(),false);
 await back.click();
 await page.waitForFunction(()=>document.querySelector('#publicationFilterChips').scrollLeft===0);
 const filter=id=>chips.locator('[data-filter="'+id+'"]');
 await page.getByText('Producto 1',{exact:true}).waitFor({timeout:3000});
 assert.equal(await page.getByText('Producto 0',{exact:true}).count(),0);
 for(const id of ['mine','hidden','mine']){
   await filter(id).press('Enter');
   await page.waitForSelector('[data-filter="'+id+'"][aria-pressed=true]',{timeout:2000});
 }
 await page.getByText('Producto 0',{exact:true}).waitFor({timeout:2000});
 await page.locator('.publication-sort-select').selectOption('oldest');
 await page.locator('#publicationSearchInput').fill('inexistente');
 await page.getByText(/No encontramos publicaciones/).waitFor({timeout:2000});
 await page.locator('#publicationSearchInput').fill('');
 await page.getByText('Producto 0',{exact:true}).waitFor({timeout:2000});
 assert.deepEqual(errors,[]);
 console.log('PASS: dashboard width, arrows, keyboard, ownership and search');
 await page.close();
 }
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
