'use strict';
// node stage-demo-profiles.cjs <absolute staged manifest path> [--apply]
// Single operator only. Recheck after freezing the old suite, before switching.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {Client}=require('pg');
const {parse}=require('dotenv');
const {Contract,Wallet,JsonRpcProvider,getAddress,ZeroAddress,keccak256}=require('ethers');
const {validateV6Demo}=require('../src/services/validateV6Demo');
const web=path.resolve(__dirname,'../../web3-contracts');
const owner='0x7d2C6c16EDe986a8bea0204A9824b4C264256C77';
const guard=(ok,message)=>{if(!ok)throw Object.assign(Error(message),{controlled:true});};
const abi=['function profile(address) view returns(uint128 creditLimit,uint8 level,bool kycVerified)',
 'function riskOperator() view returns(address)','function owner() view returns(address)',
 'function setProfile(address,bool,uint128,uint8)'];
async function wallets(){
 const env=parse(fs.readFileSync(path.resolve(__dirname,'../.env.demo.local')));
 const u=new URL(env.DATABASE_URL);
 guard(env.IS_DEMO_ENV==='true'&&['postgres:','postgresql:'].includes(u.protocol)&&
   u.hostname.endsWith('.render.com')&&u.pathname==='/wintoncoin_demo_db','Base no autorizada');
 const c=new Client({host:u.hostname,port:Number(u.port||5432),database:'wintoncoin_demo_db',
  user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),
  ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000,statement_timeout:10000});
 try{
  await c.connect();
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  guard((await c.query('SELECT current_database() AS db')).rows[0].db==='wintoncoin_demo_db','Base incorrecta');
  const {rows}=await c.query("SELECT web3_wallet_address AS wallet FROM public.users WHERE nullif(trim(web3_wallet_address),'') IS NOT NULL ORDER BY id");
  await c.query('ROLLBACK');
  const list=rows.map(r=>getAddress(r.wallet));
  guard(list.length>0&&list.length<=50&&!list.includes(ZeroAddress)&&new Set(list).size===list.length,'Revisar cantidad, direcciones o duplicados');
  return list;
 }finally{await c.end();}
}
const same=(a,b)=>a.every((v,i)=>v===b[i]);
async function run(){
 const [file,flag,...rest]=process.argv.slice(2);
 guard(file&&path.isAbsolute(file)&&(!flag||flag==='--apply')&&!rest.length,'Ruta absoluta y opción --apply únicamente');
 const raw=fs.readFileSync(path.join(web,'deployments/v6-demo-candidate.json'));
 guard(createHash('sha256').update(raw).digest('hex')===require('../src/services/v6ReleasePin').manifestSha256,'Huella de origen incorrecta');
 const old=JSON.parse(raw),next=JSON.parse(fs.readFileSync(file));
 guard(next.saleCheckoutEnabled===false&&next.contracts.LiquidityReserve&&next.contracts.SaleTermsV61&&
  getAddress(next.contracts.RiskRegistry)!==getAddress(old.contracts.RiskRegistry)&&
  getAddress(next.contracts.ProtocolModeController)!==getAddress(old.contracts.ProtocolModeController)&&
  next.codeHashes.RiskRegistry===old.codeHashes.RiskRegistry,'Candidato incompatible');
 const provider=new JsonRpcProvider('https://sepolia.optimism.io',11155420,{batchMaxCount:1,cacheTimeout:-1});
 try{
  guard((await provider.getNetwork()).chainId===11155420n,'Red incorrecta');
  const block=await provider.getBlock('finalized');
  guard(block?.hash,'Sin bloque finalizado');
  await validateV6Demo({provider,contracts:next.contracts,manifest:next,Contract,getAddress,keccak256,requireFrozen:true});
  const registry=m=>new Contract(m.contracts.RiskRegistry,abi,provider);
  const src=registry(old),dst=registry(next);
  const mode=new Contract(next.contracts.ProtocolModeController,['function mode() view returns(uint8)'],provider);
  const reserve=new Contract(next.contracts.LiquidityReserve,['function paused() view returns(bool)','function configured() view returns(bool)'],provider);
  const sales=new Contract(next.contracts.SaleTermsV61,['function routeToReserve() view returns(bool)'],provider);
  async function check(){
   const [state,paused,configured,routed]=await Promise.all([mode.mode(),reserve.paused(),reserve.configured(),sales.routeToReserve()]);
   guard(state===1n&&paused&&!configured&&!routed,'Candidato o reserva fuera de pausa');
   for(const r of [src,dst]){
    const [a,b]=await Promise.all([r.owner(),r.riskOperator()]);
    guard(a===owner&&b===owner,'Roles inesperados');
   }
  }
  await check();
  guard(keccak256(await provider.getCode(src.target,block.number))===old.codeHashes.RiskRegistry,'Registro anterior inválido');
  const accounts=await wallets(),todo=[];
  for(const a of accounts){
   const [expected,actual,live]=await Promise.all([src.profile(a,{blockTag:block.number}),dst.profile(a),src.profile(a)]);
   guard(same(expected,live),'Esperar finalidad de cambios de origen');
   if(same(expected,actual))continue;
   guard(same(actual,[0n,0n,false]),'Perfil divergente. No se sobrescribirá');
   todo.push({a,expected});
  }
  console.log({finalized:block.number,wallets:accounts.length,equal:accounts.length-todo.length,pending:todo.length});
  if(flag!=='--apply'||!todo.length)return;
  const signer=new Wallet(parse(fs.readFileSync(path.join(web,'.env'))).DEPLOYER_PRIVATE_KEY,provider);
  guard(signer.address===owner,'Firmante incorrecto');
  for(const {a,expected} of todo){
   await check();
   guard(same(await src.profile(a),expected)&&same(await dst.profile(a),[0n,0n,false]),'Cambió un perfil');
   guard(await provider.getTransactionCount(owner,'latest')===await provider.getTransactionCount(owner,'pending'),'Firmante ocupado');
   const [limit,level,kyc]=expected;
   const tx=await dst.connect(signer).setProfile(a,kyc,limit,level,{chainId:11155420,gasLimit:100000n,maxFeePerGas:50000000n,maxPriorityFeePerGas:1000000n});
   console.log('Transacción de prueba',tx.hash);
   const receipt=await tx.wait(2,120000);
   guard(receipt?.status===1&&same(await dst.profile(a),expected),'Comprobar recibo antes de continuar');
  }
  console.log('Perfiles verificados',todo.length);
 }finally{provider.destroy();}
}
run().catch(e=>{console.error(e.controlled?e.message:'Operación detenida '+(e.code||'sin código'));process.exitCode=1;});
