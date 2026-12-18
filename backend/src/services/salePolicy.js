'use strict';
const {Contract,getAddress,ZeroAddress,keccak256}=require('ethers');
const termAbi=[
    'function owner() view returns(address)','function settler() view returns(address)',
    'function capBps() view returns(uint16)','function sellerFeeBps() view returns(uint16)',
    'function stepBps() view returns(uint16)','function ceilingBps() view returns(uint16)',
    'function reserve() view returns(address)','function routeToReserve() view returns(bool)',
    'function pending() view returns(address settler,uint16 fee,uint16 cap,uint48 eta,address reserve,uint16 step,uint16 ceiling,bool route)',
    'function proposeTermPolicy(address,uint16,uint16,uint16,uint16,address,bool)','function activatePolicy()'
];
const baseAbi=['function owner() view returns(address)',
    'function activeConfig() view returns(uint128 maximum,uint48 duration,uint16 fee)',
    'function pendingConfig() view returns(uint128 maximum,uint48 duration,uint16 fee)',
    'function proposeConfig(uint128,uint48,uint16)','function executeConfig()'];
function bps(raw,max) {
    const value=String(raw).replace(',','.');
    if(!/^\d{1,3}(?:\.\d{1,2})?$/.test(value))throw Error('Porcentaje inválido');
    const [a,b='']=value.split('.');
    const n=Number(a)*100+Number(b.padEnd(2,'0'));
    if(n>max)throw Error('Porcentaje fuera del límite');
    return n;
}
async function pinned(provider,config,name) {
    const target=getAddress(config.contracts[name]);
    if(config.epoch!=='V6_DEMO'||String(config.chainId)!=='11155420'||
        getAddress(config.manifest.contracts[name])!==target ||
        keccak256(await provider.getCode(target))!==config.manifest.codeHashes[name])
        throw Error('Contrato de Demo no verificado');
    return target;
}
async function readPolicy(provider,config) {
    if(!config.contracts.SaleTermsV61)return null;
    const contract=new Contract(await pinned(provider,config,'SaleTermsV61'),termAbi,provider);
    const blockTag=await provider.getBlockNumber();
    const fields=['sellerFeeBps','stepBps','ceilingBps','capBps','routeToReserve','reserve'];
    const values=await Promise.all(fields.map(k=>contract[k]({blockTag})));
    return Object.fromEntries(fields.map((k,i)=>[k,i<4?Number(values[i])/100:values[i]]));
}
async function policyPlan(provider,config,action,input) {
    const base=action==='commission'||action==='activateCommission';
    const target=await pinned(provider,config,base?'ProtocolConfig':'SaleTermsV61');
    const contract=new Contract(target,base?baseAbi:termAbi,provider);
    const from=await contract.owner();
    let method,args=[];
    if(base){
        const active=await contract.activeConfig();
        const rate=bps(input.value,1000);
        if(action==='commission'){
            method='proposeConfig';args=[active.maximum,active.duration,rate];
        }else{
            const next=await contract.pendingConfig();
            if(next.maximum!==active.maximum||next.duration!==active.duration||next.fee!==BigInt(rate))
                throw Error('La propuesta no coincide con la comisión revisada');
            method='executeConfig';
        }
    }else{
        const [current,next]=await Promise.all([contract.settler(),contract.pending()]);
        const settler=getAddress(config.manifest.saleOperator);
        if(settler===ZeroAddress||(current!==ZeroAddress&&current!==settler)||typeof input.route!=='boolean')
            throw Error('Operador de ventas sin verificar');
        const dest=input.route?await pinned(provider,config,'LiquidityReserve'):ZeroAddress;
        if(input.route)await require('./reserveCouncil').verifyCouncil(provider,dest,config.manifest);
        const values=[settler,bps(input.seller,1000),bps(input.cap,10000),bps(input.step,2000),bps(input.ceiling,2000),dest,input.route];
        if(action==='proposeSalePolicy'){
            if(next.eta!==0n)throw Error('Ya existe una propuesta pendiente');
            method='proposeTermPolicy';args=values;
        }else if(action==='activateSalePolicy'){
            if([next.settler,next.fee,next.cap,next.step,next.ceiling,next.reserve,next.route]
                .some((v,i)=>String(v)!==String(values[i])))throw Error('La propuesta cambió');
            method='activatePolicy';
        }else throw Error('Acción inválida');
    }
    const data=contract.interface.encodeFunctionData(method,args);
    await provider.call({from,to:target,data,value:0n});
    return {target,method,data,projection:{},resource:'external-owner:'+(base?'commission':'sale-policy')};
}
module.exports={policyPlan,readPolicy,bps,pinned};
