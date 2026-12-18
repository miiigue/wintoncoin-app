'use strict';
const {Contract,formatUnits,parseUnits,id}=require('ethers');
const {pinned}=require('./salePolicy');

function offer(author,raw,policy,until) {
    const price=parseUnits(String(raw),6);
    if(price<=0n||price>BigInt(policy.maximum))throw Error('Precio fuera de rango');
    const fee=bps=>price*BigInt(bps)/10000n;
    const options=[0,30,60,90,120,150,180].map(extensionDays=>{
        const extraBps=Math.min(policy.step*extensionDays/30,policy.ceiling);
        return {extensionDays,extraBps,buyerTotalRed:formatUnits(price+fee(policy.base)+fee(extraBps),6)};
    });
    return {id:until+'-'+id(JSON.stringify([author,String(price),policy,until])),
        grossBlue:formatUnits(price,6),netBlue:formatUnits(price-fee(policy.seller),6),normalDays:30,
        sellerFeeBps:policy.seller,baseFeeBps:policy.base,routeToReserve:policy.route,
        options,expiresAt:new Date(until).toISOString()};
}

function settlementConfig(config){
    if(!config?.contracts.SaleTermsV61)return null;
    if(!config.manifest.saleOperator || config.chainId!=='11155420' ||
        config.manifest.contracts.SaleTermsV61!==config.contracts.SaleTermsV61)throw Error('Configuración de ventas no verificada');
    return config;
}
function checkout(){
    const config=require('./v6ChainBridge').activeV6Config();
    if(config?.manifest?.saleCheckoutEnabled!==true || process.env.PAUSE_SALE_CHECKOUT==='true')return null;
    return settlementConfig(config);
}
async function currentPolicy(){
    const config=checkout();
    if(!config)return null;
    const provider=require('./marketplaceDeployment').provider();
    try{
        await require('./marketplaceDeployment').validate(provider,config);
        const target=await pinned(provider,config,'SaleTermsV61');
        const block=await provider.getBlock('latest');
        if(Math.abs(Date.now()/1000-block.timestamp)>120)throw Error('Bloque desactualizado');
        const call={blockTag:block.number};
        const getters=['enabled','sellerFeeBps','stepBps','ceilingBps','routeToReserve','policyVersion'];
        const types=['bool','uint16','uint16','uint16','bool','uint256'];
        const terms=new Contract(target,getters.map((k,i)=>'function '+k+'() view returns('+types[i]+')'),provider);
        const base=new Contract(config.contracts.ProtocolConfig,['function activeConfig() view returns(uint128,uint48,uint16)'],provider);
        const [enabled,seller,step,ceiling,route,version,[maximum,duration,rate]]=await Promise.all([
            ...getters.map(k=>terms[k](call)),base.activeConfig(call)]);
        if(!enabled||duration!==2592000n||(await provider.getBlock(block.number))?.hash!==block.hash)return null;
        if(route)await pinned(provider,config,'LiquidityReserve');
        return {fingerprint:config.fingerprint,policyVersion:String(version),maximum:String(maximum),
            base:Number(rate),seller:Number(seller),step:Number(step),ceiling:Number(ceiling),route};
    }finally{
        provider?.destroy?.();
    }
}

function selectedOffer(author,price,selection,policy,now=Date.now()){
    if(!policy||typeof selection?.quoteId!=='string')throw Error('Cotización no disponible');
    const until=Number(selection.quoteId.split('-')[0]);
    if(!Number.isSafeInteger(until)||until<=now||until>now+300000)throw Error('Cotización vencida');
    const quote=offer(author,price,policy,until);
    const option=quote.options.find(o=>o.extensionDays===selection.extensionDays);
    if(quote.id!==selection.quoteId||!option)throw Error('Cotización incorrecta');
    return {quoteId:quote.id,extensionDays:option.extensionDays,priceUnits:parseUnits(quote.grossBlue,6).toString(),
        buyerFeeBps:policy.base+option.extraBps,sellerFeeBps:policy.seller,routeToReserve:policy.route,
        policyVersion:policy.policyVersion,fingerprint:policy.fingerprint};
}
module.exports={offer,currentPolicy,selectedOffer,checkout,settlementConfig};
