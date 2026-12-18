'use strict';
const {Contract,getAddress,ZeroAddress}=require('ethers');

// The pilot fixes exactly three members once. Missing configuration can only
// be accepted for a paused, unconfigured reserve with routing disabled.
async function verifyCouncil(provider,address,manifest,{blockTag='latest',allowDormant=false}={}){
    const reserve=new Contract(address,[
        'function member(address) view returns(bool)',
        'function configured() view returns(bool)',
        'function paused() view returns(bool)'
    ],provider);
    const expected=manifest?.reserveCouncil;
    if(allowDormant && expected==null && !(await reserve.configured({blockTag})) && await reserve.paused({blockTag}))return;
    const members=Array.isArray(expected)?expected.map(a=>getAddress(a)):[];
    if(members.length!==3 || new Set(members).size!==3 || members.includes(ZeroAddress) ||
       members.includes(getAddress(address)) || !await reserve.configured({blockTag}))
        throw Error('Faltan tres responsables distintos de la reserva');
    const confirmed=await Promise.all(members.map(a=>reserve.member(a,{blockTag})));
    if(!confirmed.every(Boolean))throw Error('Los responsables de la reserva no coinciden');
}
module.exports={verifyCouncil};
