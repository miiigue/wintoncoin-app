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
 delete global.__walletScenario;delete global.localStorage;
}
main().catch(e=>{console.error(e);process.exitCode=1;});
