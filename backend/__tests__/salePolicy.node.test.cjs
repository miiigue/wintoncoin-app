'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {offer,selectedOffer}=require('../src/services/saleOffer');
const {bps,policyPlan}=require('../src/services/salePolicy');
const {Interface,ZeroAddress,keccak256}=require('ethers');
const settings={base:500,step:200,seller:400,route:true,ceiling:2000,maximum:'999999999999',
    policyVersion:'9',fingerprint:'fixture'};
test('100 BLUE, seis plazos, límite adicional y comisión lineal sin capitalización',()=>{
    const q=offer('seller','100',settings,300000);
    assert.equal(q.netBlue,'96.0');
    assert.deepEqual(q.options.map(o=>o.buyerTotalRed),['105.0','107.0','109.0','111.0','113.0','115.0','117.0']);
    assert.equal(offer('seller','100',{...settings,step:500},300000).options[5].buyerTotalRed,'125.0');
    const tiny=offer('seller','0.000001',settings,300000);
    assert.equal(tiny.netBlue,tiny.options[5].buyerTotalRed);
});
test('Rechaza cambio de vendedor, importe, plazo, vigencia o política',()=>{
    const selection={quoteId:offer('seller','100',settings,300000).id,extensionDays:90};
    const select=(author='seller',price='100',policy=settings,now=1,s=selection)=>selectedOffer(author,price,s,policy,now);
    assert.equal(select().buyerFeeBps,1100);
    for(const args of [['otro'],['seller','101'],['seller','100',{...settings,route:false}],
        ['seller','100',settings,300000],['seller','100',settings,2,{...selection,extensionDays:15}]])
        assert.throws(()=>select(...args));
});
test('Los campos rechazan valores ambiguos, negativos o superiores al tope',()=>{
    assert.equal(bps('2,05',2000),205);
    for(const value of ['20.01','-1','1.002','1e1','','NaN'])assert.throws(()=>bps(value,2000));
});
test('La primera propuesta usa el operador de Demo y una reserva verificada. Nunca firma.',async()=>{
    const addr=n=>'0x'+String(n).padStart(40,'0');
    const contracts={SaleTermsV61:addr(1),LiquidityReserve:addr(2)};
    const manifest={contracts,saleOperator:addr(3),codeHashes:{SaleTermsV61:keccak256('0x01'),LiquidityReserve:keccak256('0x02')}};
    const config={contracts,manifest,epoch:'V6_DEMO',chainId:'11155420'};
    const abi=new Interface(['function owner() view returns(address)','function settler() view returns(address)',
        'function member(address) view returns(bool)','function configured() view returns(bool)','function paused() view returns(bool)',
        'function pending() view returns(address,uint16,uint16,uint48,address,uint16,uint16,bool)',
        'function proposeTermPolicy(address,uint16,uint16,uint16,uint16,address,bool)']);
    const provider={getBlock:async()=>({timestamp:1800000000,number:100}),getCode:async a=>a===addr(1)?'0x01':'0x02',call:async tx=>{
        const {name}=abi.parseTransaction(tx);
        if(name==='configured')return abi.encodeFunctionResult(name,[!!manifest.reserveCouncil]);
        if(name==='paused')return abi.encodeFunctionResult(name,[true]);
        if(name==='member')return abi.encodeFunctionResult(name,[[addr(5),addr(6),addr(7)].includes(abi.parseTransaction(tx).args[0])]);
        if(name==='proposeTermPolicy'){assert.equal(tx.from,addr(4));return '0x';}
        return abi.encodeFunctionResult(name,name==='pending'?[ZeroAddress,0,0,0,ZeroAddress,0,0,false]:
            [name==='owner'?addr(4):ZeroAddress]);
    }};
    const {verifyCouncil}=require('../src/services/reserveCouncil');
    await verifyCouncil(provider,addr(2),manifest,{allowDormant:true});
    const propose=()=>policyPlan(provider,config,'proposeSalePolicy',{route:true,seller:4,step:2,cap:100,ceiling:20});
    await assert.rejects(propose(),/responsables/);
    manifest.reserveCouncil=[addr(5),addr(5),addr(7)];
    await assert.rejects(propose(),/responsables/);
    manifest.reserveCouncil=[addr(5),addr(6),addr(8)];
    await assert.rejects(propose(),/no coinciden/);
    manifest.reserveCouncil=[addr(5),addr(6),addr(7)];
    for(const route of [true,false]){
        const p=await policyPlan(provider,config,'proposeSalePolicy',{route,seller:4,step:2,cap:100,ceiling:20});
        assert.deepEqual([...abi.parseTransaction(p).args],[addr(3),400n,10000n,200n,2000n,route?addr(2):ZeroAddress,route]);
    }
});
