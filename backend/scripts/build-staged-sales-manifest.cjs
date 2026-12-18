'use strict';
// Read-only OP Sepolia verification. Never export journal contents or overwrite an existing file.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {JsonRpcProvider,Contract,getAddress,keccak256,isHexString}=require('ethers');
const {validateV6Demo}=require('../src/services/validateV6Demo');
const previous=require('../../web3-contracts/deployments/v6-demo-candidate.json');
const owner='0x7d2C6c16EDe986a8bea0204A9824b4C264256C77';
const anchorBlock=52907210;
const anchorHash='0xe8670768730f2431c398a20bc8720da7618eadbab9ed7e70a58047992ed0edd6';
let phase='arguments';
async function build(input,out){
  assert(path.isAbsolute(input)&&path.isAbsolute(out)&&!fs.existsSync(out));
  assert(!path.resolve(out).toLowerCase().endsWith('v6-demo-candidate.json'));
  phase='journal';
  const journal=JSON.parse(fs.readFileSync(input,'utf8'));
  assert.equal(journal.verified,true);
  const names=[...Object.keys(previous.contracts).filter(k=>k!=='USDT'),'SaleTermsV61','LiquidityReserve'];
  assert.equal(names.length,20);
  assert.deepEqual(Object.keys(journal.contracts).sort(),names.slice().sort());
  const contracts=Object.fromEntries(names.map(n=>[n,getAddress(journal.contracts[n])]));
  assert.equal(new Set(Object.values(contracts)).size,20);
  assert.equal(contracts.MockERC20,getAddress(previous.contracts.USDT));
  const codeHashes={},owners={},deployTransactions={};
  const provider=new JsonRpcProvider('https://sepolia.optimism.io',11155420,{batchMaxCount:1});
  try{
    phase='network';
    assert.equal((await provider.getNetwork()).chainId,11155420n);
    assert.equal((await provider.getBlock(anchorBlock)).hash,anchorHash);
    const snapshot=await provider.getBlock('latest');
    const entries=Object.entries(journal.steps);
    assert.equal(entries.filter(([key])=>key.startsWith('deploy:')).length,19);
    assert.equal(new Set(entries.map(([,s])=>s.hash)).size,entries.length);
    for(let i=0;i<entries.length;i+=3){
      phase='receipts '+i;
      await Promise.all(entries.slice(i,i+3).map(async ([key,step])=>{
        assert(step.confirmed===true && isHexString(step.hash,32));
        const receipt=await provider.getTransactionReceipt(step.hash);
        assert(receipt && receipt.status===1 && receipt.blockNumber===step.blockNumber);
        assert(receipt.blockNumber>anchorBlock && receipt.blockNumber<snapshot.number);
        assert.equal(getAddress(receipt.from),owner);
        assert.equal((await provider.getBlock(receipt.blockNumber)).hash,receipt.blockHash);
        if(key.startsWith('deploy:'))assert.equal(getAddress(receipt.contractAddress),contracts[key.slice(7)]);
        else assert(Object.values(contracts).includes(getAddress(receipt.to)));
      }));
    }
    for(const name of names){
      phase='code '+name;
      const code=await provider.getCode(contracts[name],snapshot.number);
      assert(code!=='0x' && code.length<=36002);
      codeHashes[name]=keccak256(code);
      deployTransactions[name]=name==='MockERC20'?previous.deployTransactions.MockERC20:journal.steps['deploy:'+name].hash;
      if(name!=='MockERC20' && name!=='ExchangeRouter')owners[name]=owner;
    }
    assert.equal(codeHashes.MockERC20,previous.codeHashes.USDT);
    contracts.USDT=contracts.MockERC20;
    codeHashes.USDT=codeHashes.MockERC20;
    const manifest={epoch:'V6_DEMO',chainId:'11155420',contracts,codeHashes,owners,
      roles:{guardian:owner,riskOperator:owner},deployTransactions,anchorBlock,anchorHash,
      saleOperator:getAddress('0x78992e52508b4094eb487c0540fb1e25c397e1f5'),saleCheckoutEnabled:false};
    phase='bindings and ownership';
    const result=await validateV6Demo({provider,contracts,Contract,getAddress,keccak256,manifest,requireFrozen:true});
    manifest.validatedBlock=result.blockNumber;
    phase='paused reserve';
    const reserve=new Contract(contracts.LiquidityReserve,['function paused() view returns(bool)','function configured() view returns(bool)'],provider);
    const sales=new Contract(contracts.SaleTermsV61,['function routeToReserve() view returns(bool)'],provider);
    const blockTag=result.blockNumber;
    assert(await reserve.paused({blockTag}));
    assert(!await reserve.configured({blockTag}));
    assert(!await sales.routeToReserve({blockTag}));
    assert.equal((await provider.getBlock(snapshot.number)).hash,snapshot.hash);
    phase='new candidate file';
    fs.writeFileSync(out,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log('Verified Demo',result.mode,blockTag,names.length);
  }finally{provider.destroy();}
}
build(process.argv[2],process.argv[3]).catch(err=>{
  console.error('Candidate stopped:',phase,err.code || err.name);
  process.exitCode=1;
});
