'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {id,keccak256,getAddress,TypedDataEncoder}=require('ethers');
const {abi,createTermSaleAdapter}=require('../src/services/termSaleV61');

function fixture() {
    const addr=n=>getAddress('0x'+String(n).padStart(40,'0'));
    const contracts=Object.fromEntries(['SaleTermsV61','PaymentEngine','RiskRegistry','CommitmentLedger',
        'ProtocolTreasuryV6','PairedSupplyController','ProtocolModeController'].map((k,i)=>[k,addr(i+1)]));
    Object.assign(contracts,{BlueTokenV6:addr(12),CollateralVaultV6:addr(13)});
    const config={chainId:'11155420',epoch:'V6_DEMO',contracts,fingerprint:id('local-manifest')};
    config.manifest={...config,codeHashes:{SaleTermsV61:keccak256('0x6001')}};
    const now=Math.floor(Date.now()/1000), settler=addr(8);
    const row={acceptanceId:'21',publicationId:'12',category:'sell',buyerId:1,sellerId:2,
        buyer:addr(9),seller:addr(10),lockedRewardAmount:'90.000000',buyerFeeBps:500,sellerFeeBps:200,
        extraDays:30,deadline:now+900,policyVersion:1,termsHash:id('texto archivado'),
        reservedBase:'5500000',reservedTerm:'4000000'};
    const block={number:72,hash:id('block'),timestamp:now};
    const state={chainId:11155420n,block,latest:block,code:'0x6001',operator:settler,
        limit:100000000n,owed:0n,used:0n,mode:0n,kyc:true,cap:10000n,simulations:0};
    const provider={
        async getNetwork(){return {chainId:state.chainId};},
        async getBlock(tag){return tag==='latest'?state.latest:state.block;},
        async getTransactionReceipt(){return state.receipt;},
        async getTransaction(){return state.transaction;},
        async send(method,[tx,pin]) {
            assert.deepEqual(pin,{blockHash:block.hash,requireCanonical:true});
            if(method==='eth_getCode'){assert.equal(tx,contracts.SaleTermsV61);return state.code;}
            assert.equal(method,'eth_call');
            const {name,args}=abi.parseTransaction(tx);
            let output;
            if(name==='maturedCoverage')return abi.encodeFunctionResult(name,[0n,0n]);
            if(name==='settle'||name==='settleSale'){
                state.simulations++;
                assert.equal(tx.to,contracts.SaleTermsV61);
                assert.equal(tx.from,settler);
                // Contract-side EOA or ERC-1271 signature checks are simulated by
                // the read-only transport; this is not a cryptography test.
                if(args[1]!=='0xabcd'||args[2]!=='0x123456')throw Error('InvalidConsent');
                output=35n;
            }else if(name==='digest'){
                const type='TermSale(bytes32 saleId,address buyer,address seller,uint128 price,uint16 buyerFeeBps,uint16 sellerFeeBps,uint16 extraDays,uint48 baseDuration,uint256 deadline,bytes32 agreementHash,uint256 policyVersion)';
                const types={TermSale:type.slice(9,-1).split(',').map(x=>{const [type,name]=x.split(' ');return {name,type};})};
                output=state.badDigest?id('wrong'):TypedDataEncoder.hash(
                    {name:'WintonTermSale',version:'6.1',chainId:11155420,verifyingContract:contracts.SaleTermsV61},
                    types,args[0]);
            }else output={quote:[4500000n,1800000n,94500000n,88200000n,state.route?4500000n:6300000n],
                extraRate:100n,routeToReserve:!!state.route,reserve:addr(11),
                eligibleBalanceOf:state.blue??0n,collateralCoverage:state.collateral??0n,
                paymentStateHash:state.paymentHash??id('payer state'),
                creditLimit:state.limit,outstanding:state.owed,matured:state.due??0n,termUsed:state.used,
                uncoveredOutstanding:state.uncovered??state.owed,
                termSales:contracts.SaleTermsV61,engine:contracts.PaymentEngine,settler:state.operator,
                mode:state.mode,capBps:state.cap,isKYCVerified:state.kyc}[name];
            return abi.encodeFunctionResult(name,[output]);
        }
    };
    const adapter=createTermSaleAdapter({config,provider,settler,loadLocked:async acceptanceId=>{
        assert.equal(acceptanceId,'21');
        return row;
    }});
    const proofs={buyerSignature:'0xabcd',sellerSignature:'0x123456'};
    async function confirmedFixture() {
        const {digest}=await adapter.quote(21);
        const {call,evidence}=await adapter.prepare(21,proofs,digest);
        const txHash=id('tx');
        const tx=state.transaction={from:settler,to:call.to,value:0n,data:call.data,hash:txHash,
            blockHash:block.hash,chainId:state.chainId};
        const due=now+(30+row.extraDays)*86400;
        const event=(address,name,args)=>({address,transactionHash:txHash,blockHash:block.hash,
            ...abi.encodeEventLog(abi.getEvent(name),args)});
        const minted=(account,amount)=>event(contracts.PairedSupplyController,'PairMinted',
            [row.buyer,account,amount,due,contracts.PaymentEngine]);
        const receipt=state.receipt={from:settler,to:call.to,hash:txHash,blockHash:block.hash,
            blockNumber:block.number,status:1,logs:[
                event(contracts.CommitmentLedger,'CommitmentCreated',[row.buyer,35,94500000,due,4500000,0]),
                minted(row.seller,88200000),
                ...(state.route?[minted(addr(11),1800000)]:[]),
                minted(contracts.ProtocolTreasuryV6,state.route?4500000:6300000),
                event(call.to,'SellerFeeDistributed',[evidence.message.saleId,state.route?addr(11):contracts.ProtocolTreasuryV6,1800000]),
                event(call.to,'TermFeeDistributed',[evidence.message.saleId,contracts.ProtocolTreasuryV6,900000,100]),
                event(call.to,'TermSaleSettled',[evidence.message.saleId,row.buyer,row.seller,35,94500000,
                    88200000,4500000,1800000,now+30*86400,due,digest])]};
        if(row.extraDays===0){
            const burn=(account,amount,matured)=>[
                event(contracts.PairedSupplyController,'PairBurned',[account,account,amount,contracts.PaymentEngine]),
                event(contracts.CommitmentLedger,'CommitmentAmortized',[account,amount,0,matured]),
                ...(matured?[event(contracts.PaymentEngine,'DebtAmortized',[account,amount,true])]:[])];
            const {blueAmount,redAmount}=evidence.amounts;
            receipt.logs=[
                ...(state.due?burn(row.buyer,state.due,true):[]),
                ...receipt.logs.slice(0,state.route?5:4),
                ...(BigInt(blueAmount)?burn(row.buyer,blueAmount,false):[]),
                ...burn(row.seller,1000000,true),
                event(contracts.PaymentEngine,'PaymentProcessed',[row.buyer,row.seller,90000000,4500000,blueAmount,redAmount,35]),
                event(call.to,'SaleSettled',[evidence.message.saleId,row.buyer,row.seller,35,94500000,88200000,4500000,1800000,blueAmount,digest])
            ];
        }
        return {tx,receipt,evidence,txHash};
    }
    return {adapter,state,config,row,proofs,confirmedFixture};
}

test('Venta ordinaria de dos firmas comprueba fondos, aportación previa y ambas amortizaciones',async()=>{
    const {row,state,adapter,confirmedFixture}=fixture();
    row.extraDays=0;
    state.cap=0n;
    state.limit=80000000n;
    state.due=state.owed=3000000n;
    state.blue=23000000n;
    const {evidence,txHash,tx,receipt}=await confirmedFixture();
    const decoded=abi.parseTransaction(tx);
    assert.equal(decoded.name,'settleSale');
    assert.equal(decoded.args[3].blueAmount,20000000n);
    assert.equal(decoded.args[4],5500000n);
    const result=await adapter.confirm(evidence,txHash);
    assert.deepEqual(result.amortizations,[{user:row.buyer,amount:'3000000'},{user:row.seller,amount:'1000000'}]);
    assert.equal(result.amounts.redAmount,'74500000');
    assert.equal(result.amounts.blueAmount,'20000000');
    const original=receipt.logs;
    for(const log of original){
        receipt.logs=original.filter(x=>x!==log);
        await assert.rejects(adapter.confirm(evidence,txHash));
        receipt.logs=[...original,log];
        await assert.rejects(adapter.confirm(evidence,txHash));
    }
    state.limit--;
    await assert.rejects(adapter.quote(21));
    state.collateral=1n;
    await adapter.quote(21);
});
test('La firma ordinaria vincula el estado, la venta, el plazo y los BLUE elegibles',async()=>{
    for(const blue of [0n,50000000n,150000000n]){
        const {row,state,adapter,proofs,confirmedFixture}=fixture();
        row.extraDays=0;
        state.blue=blue;
        const {evidence,txHash}=await confirmedFixture();
        const {amounts}=await adapter.confirm(evidence,txHash);
        assert.equal(BigInt(amounts.blueAmount),blue>94500000n?94500000n:blue);
        state.paymentHash=id('changed');
        await assert.rejects(adapter.prepare(21,proofs,evidence.digest));
        state.paymentHash=undefined;
        row.extraDays=30;
        await assert.rejects(adapter.prepare(21,proofs,evidence.digest));
    }
});

test('El cupo vuelve con cobertura íntegra y nunca duplica la garantía',async()=>{
    const {adapter,state}=fixture();
    state.owed=state.due=95000000n;
    state.uncovered=1n;
    await assert.rejects(adapter.quote(21));
    state.uncovered=0n;
    await adapter.quote(21);
    state.limit--;
    await assert.rejects(adapter.quote(21));
});

for(const days of [0,30])test('Reserva solo para comisión del vendedor, días adicionales '+days,async()=>{
    const {adapter,state,config,confirmedFixture,row}=fixture();
    row.extraDays=days;
    state.route=true;
    await assert.rejects(adapter.quote(21));
    config.manifest.contracts.LiquidityReserve=getAddress('0x'+'11'.padStart(40,'0'));
    const {evidence,txHash,receipt}=await confirmedFixture();
    const {amounts}=await adapter.confirm(evidence,txHash);
    assert.equal(amounts.reserveFee,'1800000');
    assert.equal(amounts.extraFee,days?'900000':'0');
    assert.equal(amounts.treasury,'4500000');
    if(days){
        const log=receipt.logs[5];
        const topics=log.topics;
        log.topics=receipt.logs[4].topics.map((v,i)=>i===2?v:topics[i]);
        await assert.rejects(adapter.confirm(evidence,txHash));
        log.topics=topics;
    }
    receipt.logs.splice(2,1);
    await assert.rejects(adapter.confirm(evidence,txHash));
});

test('Cotización EIP-712 reproducible, identificador estable por aceptación, dos firmas opacas',async()=>{
    const {adapter,row,proofs,state}=fixture();
    const q=await adapter.quote(21);
    assert.equal(q.request.domain.version,'6.1');
    assert.equal(q.amounts.total,'94500000');
    assert.equal(q.amounts.net,'88200000');
    assert.equal(JSON.parse(JSON.stringify(q)).digest,q.digest);
    const plan=await adapter.prepare(21,{...proofs,reservedBase:'0'},q.digest);
    assert.equal(state.simulations,1);
    assert.equal(abi.decodeFunctionData('settle',plan.call.data)[3],5500000n);
    row.deadline++;
    const updated=await adapter.quote(21);
    assert.equal(updated.request.message.saleId,q.request.message.saleId);
    assert.notEqual(updated.digest,q.digest);
    await assert.rejects(adapter.prepare(21,proofs,q.digest),/condiciones/);
});
test('Cambios de texto, reservas, identidad, precio, cupo, estado y red invalidan la preparación',async()=>{
    for(const change of [
        f=>f.row.termsHash=id('otros términos'),f=>f.row.category='donation',f=>f.row.buyerId=f.row.sellerId,
        f=>f.row.buyer=f.row.seller,f=>f.row.lockedRewardAmount='90.0000009',f=>f.row.lockedRewardAmount='91',
        f=>f.row.deadline=1,f=>f.row.extraDays=15,f=>f.row.reservedBase='0',f=>f.row.reservedBase='5500001',
        f=>f.state.used=1500001n,f=>f.state.owed=1n,f=>f.state.mode=1n,f=>f.state.kyc=false,
        f=>f.state.cap=5000n,f=>f.state.code='0x6000',f=>f.state.operator=f.row.seller,f=>f.state.chainId=1n,
        f=>f.state.badDigest=true,f=>f.state.block={...f.state.block,hash:id('reorganización')},
        f=>f.state.latest={...f.state.latest,timestamp:f.state.latest.timestamp-400}
    ]) {
        const f=fixture(),q=await f.adapter.quote(21);
        change(f);
        await assert.rejects(f.adapter.prepare(21,f.proofs,q.digest),change.toString());
    }
});
test('Las firmas faltantes o rechazadas en simulación impiden devolver una llamada',async()=>{
    const {adapter,proofs}=fixture(),q=await adapter.quote(21);
    for(const sig of [{buyerSignature:'0x'}, {sellerSignature:'0x0001'},{buyerSignature:'0xab'},{sellerSignature:null}]){
        await assert.rejects(adapter.prepare(21,{...proofs,...sig},q.digest));
    }
});
test('El recibo exige lote, destinatarios, desglose, fechas, reservas y emisión pareada',async()=>{
    const f=fixture(), {evidence,txHash}=await f.confirmedFixture();
    const result=await f.adapter.confirm(JSON.parse(JSON.stringify(evidence)),txHash);
    assert.equal(result.lotId,'35');
    assert.equal(result.amounts.treasury,'6300000');
    for(const change of [
        x=>x.tx.value=1n, x=>x.receipt.status=0,x=>x.tx.data='0xdeadbeef',
        x=>x.evidence.reservedTerm='0',x=>x.evidence.message.extraDays='60',x=>x.evidence.amounts.net='1',
        x=>x.receipt.logs.push(x.receipt.logs[3]),x=>x.receipt.logs.splice(1,1),
        x=>x.receipt.logs[0].removed=true,x=>x.receipt.logs[2].transactionHash=id('otra'),
        x=>x.receipt.logs[3].address=x.receipt.from
    ]) {
        const x=await f.confirmedFixture();
        change(x);
        await assert.rejects(f.adapter.confirm(x.evidence,x.txHash),change.toString());
    }
});
test('Sin recibo seguro, la operación sigue pendiente sin emitir una nueva firma',async()=>{
    const f=fixture(), {evidence,txHash}=await f.confirmedFixture();
    f.state.block={...f.state.block,hash:id('reorg')};
    assert.equal(await f.adapter.confirm(evidence,txHash),null);
    f.state.receipt=null;
    assert.equal(await f.adapter.confirm(evidence,txHash),null);
    assert.equal(f.state.simulations,1);
});
