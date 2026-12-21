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
    'function pendingUnlockAt() view returns(uint48)',
    'function proposeConfig(uint128,uint48,uint16)','function executeConfig()','function cancelConfig()'];
const ACTIVATION_WINDOW_SECONDS=7*24*60*60;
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
    const cfgContract=config.contracts.ProtocolConfig
        ? new Contract(await pinned(provider,config,'ProtocolConfig'),baseAbi,provider)
        : null;
    const blockTag=await provider.getBlockNumber();
    const block=await provider.getBlock(blockTag);
    if(!block||block.timestamp===undefined||block.timestamp===null)throw Error('No se pudo leer la marca temporal del bloque');
    const blockTimestamp=Number(block.timestamp);
    const fields=['sellerFeeBps','stepBps','ceilingBps','capBps','routeToReserve','reserve'];
    const [values,pendingRaw,baseActive,basePending,baseUnlockAt]=await Promise.all([
        Promise.all(fields.map(k=>contract[k]({blockTag}))),
        contract.pending({blockTag}),
        cfgContract?cfgContract.activeConfig({blockTag}):Promise.resolve(null),
        cfgContract?cfgContract.pendingConfig({blockTag}):Promise.resolve(null),
        cfgContract?cfgContract.pendingUnlockAt({blockTag}):Promise.resolve(0n)
    ]);
    const result=Object.fromEntries(fields.map((k,i)=>[k,i<4?Number(values[i])/100:values[i]]));
    result.blockTimestamp=blockTimestamp;
    const saleEta=pendingRaw?Number(pendingRaw.eta):0;
    result.pending=saleEta>0?{
        settler:pendingRaw.settler,
        sellerFeeBps:Number(pendingRaw.fee)/100,
        capBps:Number(pendingRaw.cap)/100,
        stepBps:Number(pendingRaw.step)/100,
        ceilingBps:Number(pendingRaw.ceiling)/100,
        reserve:pendingRaw.reserve,
        routeToReserve:Boolean(pendingRaw.route),
        eta:saleEta,
        expiresAt:saleEta+ACTIVATION_WINDOW_SECONDS
    }:null;
    const commEta=Number(baseUnlockAt||0);
    result.pendingCommission=cfgContract&&commEta>0&&baseActive&&basePending?{
        feePct:Number(basePending.fee)/100,
        maximum:String(basePending.maximum),
        duration:Number(basePending.duration),
        matchesActiveShape:basePending.maximum===baseActive.maximum&&basePending.duration===baseActive.duration,
        eta:commEta,
        expiresAt:commEta+ACTIVATION_WINDOW_SECONDS
    }:null;
    return result;
}
async function policyPlan(provider,config,action,input) {
    const base=action==='commission'||action==='activateCommission'||action==='cancelCommission';
    const target=await pinned(provider,config,base?'ProtocolConfig':'SaleTermsV61');
    const contract=new Contract(target,base?baseAbi:termAbi,provider);
    const [from,latestBlock]=await Promise.all([contract.owner(),provider.getBlock('latest')]);
    if(!latestBlock||latestBlock.timestamp===undefined||latestBlock.timestamp===null)
        throw Error('No se pudo leer la marca temporal del bloque');
    const nowTs=Number(latestBlock.timestamp);
    let method,args=[];
    if(base){
        const [active,unlockAt]=await Promise.all([contract.activeConfig(),contract.pendingUnlockAt()]);
        const unlockSec=Number(unlockAt||0);
        if(action==='cancelCommission'){
            if(unlockSec<=0)throw Error('No existe una propuesta pendiente para cancelar');
            if(nowTs<=unlockSec+ACTIVATION_WINDOW_SECONDS)throw Error('Solo se permite cancelar una propuesta vencida (+7 días)');
            method='cancelConfig';args=[];
        }else if(action==='commission'){
            if(unlockSec>0)throw Error('Ya existe una propuesta pendiente de comisión general');
            const rate=bps(input.value,1000);
            method='proposeConfig';args=[active.maximum,active.duration,rate];
        }else{
            const rate=bps(input.value,1000);
            if(unlockSec<=0)throw Error('No existe una propuesta pendiente de comisión general');
            if(nowTs<unlockSec)throw Error('La propuesta aún no cumple las 48 horas');
            if(nowTs>unlockSec+ACTIVATION_WINDOW_SECONDS)throw Error('La ventana de activación (+7 días) expiró');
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
        const nextEta=Number(next.eta||0);
        if(action==='proposeSalePolicy'){
            const isExpired=nextEta>0&&nowTs>nextEta+ACTIVATION_WINDOW_SECONDS;
            if(nextEta>0&&!isExpired)throw Error('Ya existe una propuesta pendiente vigente');
            method='proposeTermPolicy';args=values;
        }else if(action==='activateSalePolicy'){
            if(nextEta<=0)throw Error('No existe una propuesta pendiente');
            if(nowTs<nextEta)throw Error('La propuesta aún no cumple las 48 horas');
            if(nowTs>nextEta+ACTIVATION_WINDOW_SECONDS)throw Error('La ventana de activación (+7 días) expiró');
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
