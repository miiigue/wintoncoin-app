const path=require('node:path');
const assert=require('node:assert/strict');
const Module=require('node:module');
const esbuild=require('esbuild');
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {MemoryRouter}=require('react-router-dom');
const root=process.env.WALLET_TEST_ROOT||path.resolve(__dirname,'..');
// Real Wallet rendering, no API calls, credentials or transactions.
async function main(){
 const build=await esbuild.build({entryPoints:[path.join(root,'src/pages/Wallet.jsx')],bundle:true,write:false,platform:'node',format:'cjs',jsx:'transform',plugins:[{name:'wallet-fixtures',setup(b){
  b.onResolve({filter:/^react$/},a=>a.importer.endsWith('Wallet.jsx')?{path:'react-fixture',namespace:'fixture'}:{path:'react',external:true});
  b.onResolve({filter:/react-router-dom/},()=>({path:'react-router-dom',external:true}));
  b.onResolve({filter:/web3OnChainService|AccountSecurity|financialUnits|modules\/config|\.css$/},a=>({path:a.path,namespace:'fixture'}));
  b.onLoad({filter:/.*/,namespace:'fixture'},a=>{
   if(a.path==='react-fixture')return {contents:`import React from 'react'; export default React; let index=0; export function useState(init){const n=index++; return React.useState(n===1?globalThis.__walletScenario.balance:n===3?globalThis.__walletScenario.address:init);} export const useEffect=React.useEffect;`};
   if(a.path.includes('web3OnChainService'))return {contents:'export const web3OnChainService={}; export const CONTRACT_ADDRESSES={chainId:"11155420"};'};
   if(a.path.includes('financialUnits'))return {contents:'export const displayAmount=v=>Number(v).toFixed(4);'};
   if(a.path.includes('config'))return {contents:'export const getApiUrl=()=>"";'};
   if(a.path.includes('AccountSecurity'))return {contents:'export default function AccountSecurity(){return null;}'};
   return {contents:'export default {};'};
  });
 }}]});
 const compiled=new Module(path.join(root,'wallet-render-fixture.cjs'),module);
 compiled.filename=path.join(root,'wallet-render-fixture.cjs');compiled.paths=Module._nodeModulePaths(root);
 global.localStorage={getItem:key=>key==='username'?'prueba':null};
 for(const scenario of [
  {name:'KYC aprobado y USDT',address:'0x'+'1'.repeat(40),balance:{isKYCVerified:true,usdtWalletBalance:25,debtLots:[]}},
  {name:'KYC aprobado sin USDT',address:'0x'+'1'.repeat(40),balance:{isKYCVerified:true,usdtWalletBalance:0,debtLots:[]}},
  {name:'KYC pendiente',address:'0x'+'1'.repeat(40),balance:{isKYCVerified:false,usdtWalletBalance:25,debtLots:[]}},
  {name:'sin datos confirmados',address:null,balance:null}
 ]){
  global.__walletScenario=scenario;compiled._compile(build.outputFiles[0].text,compiled.filename);
  const html=renderToStaticMarkup(React.createElement(MemoryRouter,null,React.createElement(compiled.exports.default)));
  assert(html.includes('USDT en tu billetera'));
  const button=html.match(/<button[^>]*>Enviar USDT<\/button>/)?.[0];assert(button);
  assert.equal(button.includes('disabled'),!(scenario.balance?.isKYCVerified&&scenario.balance.usdtWalletBalance>0));
  console.log('PASS:',scenario.name);
 }
 // Escenarios de los 4 estados reales de settlementState y datos ausentes (CODEX-356)
 for(const s of [
  {
   name:'settlement current',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'current',isDelinquent:false},
   check:html=>{assert(html.includes('● Al día'));assert(!html.includes('Sin cubrir'));assert(!html.includes('compromiso vencido'));}
  },
  {
   name:'settlement awaiting_burn (100 RED / 100 BLUE)',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'awaiting_burn',maturedRed:'100',coveredByBlue:'100',coveredByFifo:'0',uncoveredRed:'0'},
   check:html=>{assert(html.includes('100 RED está cubierto con 100 BLUE elegibles'));assert(html.includes('sin necesidad de intercambio'));assert(!/quema/i.test(html));assert(!html.includes('reserva en intercambio'));assert(!html.includes('Reservado en intercambio'));}
  },
  {
   name:'settlement covered_fifo (con BLUE + FIFO + margen)',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'covered_fifo',maturedRed:'100',coveredByBlue:'30',coveredByFifo:'70',uncoveredRed:'0',canBuyBeforeFifoMatch:false},
   check:html=>{assert(html.includes('Cubierto con BLUE: 30 BLUE'));assert(html.includes('Reservado en intercambio: 70 RED'));assert(html.includes('margen adicional'));}
  },
  {
   name:'settlement covered_fifo (con coveredByBlue ausente -> No disponible)',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'covered_fifo',maturedRed:'100',coveredByBlue:null,coveredByFifo:'70',uncoveredRed:'0'},
   check:html=>{assert(html.includes('Desglose cubierto con BLUE: No disponible'));assert(html.includes('Reservado en intercambio: 70 RED'));assert(!html.includes('con reserva en intercambio (70 RED)'));}
  },
  {
   name:'settlement uncovered (100 RED / 30 BLUE / 20 FIFO / 50 sin cubrir)',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'uncovered',isDelinquent:true,maturedRed:'100',coveredByBlue:'30',coveredByFifo:'20',uncoveredRed:'50'},
   check:html=>{assert(html.includes('Vencido 100 RED'));assert(html.includes('Cubierto con BLUE 30 BLUE'));assert(html.includes('Con reserva en intercambio 20 RED'));assert(html.includes('Sin cubrir 50 RED'));assert(html.includes('Ya tienes un saldo vencido sin cubrir'));assert(html.includes('Para regularizarlo'));assert(!html.includes('evitar mora'));}
  },
  {
   name:'settlement datos ausentes (sin 0 falso)',
   balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[],settlementState:'uncovered',isDelinquent:true,maturedRed:'100',coveredByBlue:null,coveredByFifo:undefined,uncoveredRed:'100'},
   check:html=>{assert(html.includes('Cubierto con BLUE No disponible'));assert(html.includes('Con reserva en intercambio No disponible'));assert(!html.includes('Cubierto con BLUE 0'));}
  }
 ]){
  global.__walletScenario={address:'0x'+'1'.repeat(40),balance:s.balance};
  compiled._compile(build.outputFiles[0].text,compiled.filename);
  const html=renderToStaticMarkup(React.createElement(MemoryRouter,null,React.createElement(compiled.exports.default)));
  s.check(html);
  console.log('PASS:',s.name);
 }
 // Verificar layout de dirección de billetera en 1 línea y sin recorte (CODEX-376):
 // Etiqueta y botón Copiar comparten la fila superior; <code> ocupa 100% de ancho sin overflow:hidden ni nowrap.
 {
  const testAddress='0x89902e67aa4b89d153b2772d099cd39e0937ab34';
  global.__walletScenario={address:testAddress,balance:{isKYCVerified:true,usdtWalletBalance:10,debtLots:[]}};
  compiled._compile(build.outputFiles[0].text,compiled.filename);
  const html=renderToStaticMarkup(React.createElement(MemoryRouter,null,React.createElement(compiled.exports.default)));
  assert(html.includes(testAddress),'La dirección completa de 42 caracteres debe renderizarse');
  assert(html.includes('Dirección de tu billetera:'),'Debe mostrar etiqueta de dirección');
  assert(html.includes('aria-label="Copiar dirección de billetera"'),'Debe incluir botón Copiar accesible');
  const codeTag=html.match(/<code[^>]*>0x89902e67aa4b89d153b2772d099cd39e0937ab34<\/code>/)?.[0]||'';
  assert(codeTag,'Debe encontrar el <code> con la dirección completa');
  assert(!/overflow:\s*hidden/i.test(codeTag),'La dirección nunca debe usar overflow:hidden');
  assert(!/white-space:\s*nowrap/i.test(codeTag),'La dirección no debe bloquear salto si la fuente crece');
  assert(/overflow-wrap:\s*anywhere/i.test(codeTag),'La dirección debe permitir salto limpio en fuentes ampliadas');
  assert(/width:\s*100%/i.test(codeTag),'La dirección debe ocupar todo el ancho disponible');
  console.log('PASS: dirección completa sin recorte ni overflow:hidden');

  // Si Playwright está disponible, medir en Chromium real a 320, 340, 360, 390px y con fuente ampliada antes/después de Copiar.
  let chromium;
  try{({chromium}=require('playwright'));}catch{chromium=null;}
  if(chromium){
   const fs=require('node:fs');
   const walletCss=fs.readFileSync(path.join(root,'src/pages/Wallet.module.css'),'utf8');
   const browser=await chromium.launch({headless:true});
   try{
    const page=await browser.newPage();
    for(const copied of [false,true]){
     for(const [width,rootFont] of [[320,16],[340,16],[360,16],[390,16],[320,20],[360,20]]){
      await page.setViewportSize({width,height:700});
      const copyText=copied?'✓ Copiado':'Copiar';
      const escapedCss=walletCss.replace(/\.([a-zA-Z0-9_-]+)/g,(m,cls)=>`.w-${cls}`);
      const cardHtml=html
       .replace(/class="([^"]*)"/g,'class="w-$1"')
       .replace(/>Copiar<\/button>/,`>${copyText}</button>`);
      await page.setContent(`<!doctype html><html><head><style>
       html{font-size:${rootFont}px}
       body{margin:0;box-sizing:border-box}
       *,*::before,*::after{box-sizing:border-box}
       ${escapedCss}
      </style></head><body>${cardHtml}</body></html>`);
      const metrics=await page.evaluate(()=>{
       const code=document.querySelector('code');
       if(!code)return null;
       const rect=code.getBoundingClientRect();
       const range=document.createRange();
       range.selectNodeContents(code);
       const textRect=range.getBoundingClientRect();
       const card=code.parentElement;
       const cardRect=card.getBoundingClientRect();
       return {
        scrollW:code.scrollWidth,
        clientW:code.clientWidth,
        codeRight:rect.right,
        cardRight:cardRect.right,
        textW:textRect.width,
        fullText:code.textContent
       };
      });
      assert(metrics && metrics.fullText===testAddress,`Dirección completa alterada en ${width}px (copied=${copied}, font=${rootFont})`);
      assert(metrics.scrollW<=metrics.clientW+1,`Recorte horizontal en ${width}px (copied=${copied}, font=${rootFont}): ${metrics.scrollW}/${metrics.clientW}`);
     }
    }
    console.log('PASS: Chromium real sin recorte de dirección antes/después de copiar (320/340/360/390px y fuente ampliada)');
   }finally{await browser.close();}
  }
 }
 delete global.__walletScenario;delete global.localStorage;
}
main().catch(e=>{console.error(e);process.exitCode=1;});
