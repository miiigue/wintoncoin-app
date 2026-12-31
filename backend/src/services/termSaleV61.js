'use strict';

// Server-only. The caller must hold both the acceptance and buyer locks until
// it journals the prepared call, retain reservations while confirmation is
// uncertain, and use the normal operational gate before any signing/sending.
// loadLocked must return the frozen SQL acceptance and *other* reservations,
// never request-body values. No signer or broadcasting capability lives here.
const {Interface, TypedDataEncoder, AbiCoder, getAddress, ZeroAddress, ZeroHash, id,
    keccak256, parseUnits, isHexString} = require('ethers');
const {confirmedReceipt} = require('./chainConfirmation');

const CHAIN = '11155420';
const fields = [
    ['saleId','bytes32'], ['buyer','address'], ['seller','address'], ['price','uint128'],
    ['buyerFeeBps','uint16'], ['sellerFeeBps','uint16'], ['extraDays','uint16'],
    ['baseDuration','uint48'], ['deadline','uint256'], ['agreementHash','bytes32'], ['policyVersion','uint256']
].map(([name,type])=>({name,type}));
const tuple = '(' + fields.map(f=>f.type+' '+f.name).join(',') + ')';
const splitTuple='(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)';
function saleHash(split){
    const type=id('SaleSplit(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)');
    return keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32',splitTuple],[type,split]));
}
const abi = new Interface([
    'function settleSale('+tuple+',bytes,bytes,'+splitTuple+',uint256) returns(uint256)',
    'function eligibleBalanceOf(address) view returns(uint256)',
    'function collateralCoverage(address) view returns(uint256)',
    'function paymentStateHash(address) view returns(bytes32)',
    'function maturedCoverage(address) view returns(uint256,uint256)',
    'event SaleSettled(bytes32 indexed saleId,address indexed buyer,address indexed seller,uint256 lotId,uint256 total,uint256 sellerNet,uint256 buyerFee,uint256 sellerFee,uint256 blueAmount,bytes32 digest)',
    'event PaymentProcessed(address indexed payer,address indexed payee,uint256 amount,uint256 fee,uint256 blueUsed,uint256 redCreated,uint256 lotId)',
    'event DebtAmortized(address indexed user,uint256 amount,bool maturedOnly)',
    'event CommitmentAmortized(address indexed account,uint256 amount,uint256 releasedMargin,bool maturedOnly)',
    'function quote('+tuple+') view returns ((uint256 payerFee,uint256 publisherFee,uint256 total,uint256 net,uint256 treasury))',
    'function extraRate(uint16) view returns(uint16)',
    'function routeToReserve() view returns(bool)',
    'function reserve() view returns(address)',
    'function uncoveredOutstanding(address) view returns(uint256)',
    'event TermFeeDistributed(bytes32 indexed saleId,address indexed destination,uint256 amount,uint16 extraBps)',
    'event SellerFeeDistributed(bytes32 indexed saleId,address indexed destination,uint256 amount)',
    'function digest('+tuple+') view returns (bytes32)',
    'function settle('+tuple+',bytes,bytes,uint256,uint256) returns (uint256)',
    'function settler() view returns(address)',
    'function engine() view returns(address)',
    'function termSales() view returns(address)',
    'function creditLimit(address) view returns(uint256)',
    'function outstanding(address) view returns(uint256)',
    'function matured(address) view returns(uint256)',
    'function termUsed(address) view returns(uint256)',
    'function capBps() view returns(uint16)',
    'function isKYCVerified(address) view returns(bool)',
    'function mode() view returns(uint8)',
    'event TermSaleSettled(bytes32 indexed saleId,address indexed buyer,address indexed seller,uint256 lotId,uint256 total,uint256 sellerNet,uint256 buyerFee,uint256 sellerFee,uint256 parkingAt,uint256 dueAt,bytes32 digest)',
    'event PairMinted(address indexed redAccount,address indexed blueAccount,uint256 amount,uint256 releaseAt,address operator)',
    'event PairBurned(address indexed redAccount,address indexed blueAccount,uint256 amount,address operator)',
    'event CommitmentCreated(address indexed account,uint256 indexed lotId,uint256 amount,uint256 dueAt,uint256 fee,uint256 margin)'
]);

function check(ok, message='Venta no verificable') {
    if (!ok) throw Error(message);
}
function uint(value, min=0n, max=(1n<<256n)-1n) {
    check(['string','bigint'].includes(typeof value)||Number.isSafeInteger(value));
    check(/^(0|[1-9]\d{0,77})$/.test(String(value)));
    const n=BigInt(value);
    check(n>=min && n<=max);
    return String(n);
}
function address(raw) {
    const result=getAddress(raw);
    check(result!==ZeroAddress);
    return result;
}
function hash(raw) {
    check(isHexString(raw,32) && raw!==ZeroHash);
    return raw.toLowerCase();
}
function terms(row, acceptanceId, treasury) {
    const reference=uint(acceptanceId,1n);
    check(row.category==='sell' && uint(row.acceptanceId,1n)===reference);
    const publication=uint(row.publicationId,1n);
    check(uint(row.buyerId,1n)!==uint(row.sellerId,1n));
    const buyer=address(row.buyer), seller=address(row.seller);
    check(new Set([buyer,seller,treasury]).size===3);
    check(typeof row.lockedRewardAmount==='string' && /^\d{1,12}(\.\d{1,6})?$/.test(row.lockedRewardAmount));
    const price=uint(parseUnits(row.lockedRewardAmount,6),1n,(1n<<128n)-1n);
    const extraDays=uint(row.extraDays,0n,180n);
    check(BigInt(extraDays)%30n===0n);
    const saleId=id('WintonTermSale:'+CHAIN+':acceptance:'+reference);
    // Same acceptance always has the same id, including after expiry/re-quote.
    const agreementHash=id(JSON.stringify(['WintonTermSale/6.1',publication,reference,hash(row.termsHash)]));
    return {saleId,buyer,seller,price,buyerFeeBps:uint(row.buyerFeeBps,0n,3000n),
        sellerFeeBps:uint(row.sellerFeeBps,0n,1000n),extraDays,baseDuration:'2592000',
        deadline:uint(row.deadline,1n),agreementHash,policyVersion:uint(row.policyVersion,1n)};
}
function events(receipt, emitter, name) {
    const topic=abi.getEvent(name).topicHash;
    return receipt.logs.filter(l=>getAddress(l.address)===emitter && l.topics[0]===topic)
        .map(l=>{
            check(!l.removed && l.transactionHash===receipt.hash && l.blockHash===receipt.blockHash);
            return abi.decodeEventLog(name,l.data,l.topics);
        });
}
function createTermSaleAdapter({provider,config,settler,loadLocked}) {
    const {manifest,contracts}=config;
    check(config.epoch==='V6_DEMO' && String(config.chainId)===CHAIN &&
        manifest?.epoch===config.epoch && String(manifest.chainId)===CHAIN,'Solo disponible en Demo');
    const fingerprint=hash(config.fingerprint);
    const names=['SaleTermsV61','PaymentEngine','RiskRegistry','CommitmentLedger',
        'ProtocolTreasuryV6','PairedSupplyController','ProtocolModeController'];
    const c={};
    for (const name of names) {
        c[name]=address(contracts[name]);
        check(c[name]===address(manifest.contracts[name]));
    }
    check(new Set(Object.values(c)).size===names.length);
    const target=c.SaleTermsV61, codeHash=hash(manifest.codeHashes.SaleTermsV61);
    const sender=address(settler);
    const domain={name:'WintonTermSale',version:'6.1',chainId:CHAIN,verifyingContract:target};
    const digestOf=message=>TypedDataEncoder.hash(domain,{TermSale:fields},message);

    async function read(acceptanceId,proofs) {
        check(String((await provider.getNetwork()).chainId)===CHAIN);
        const row=await loadLocked(uint(acceptanceId,1n));
        const m=terms(row,acceptanceId,c.ProtocolTreasuryV6);
        const standard=m.extraDays==='0';
        const base=uint(row.reservedBase), term=uint(row.reservedTerm,0n,BigInt(base));
        const block=await provider.getBlock('latest');
        const now=Math.floor(Date.now()/1000);
        check(Number.isSafeInteger(block.number) && block.number>0 && Number.isSafeInteger(block.timestamp) &&
            now-block.timestamp<=300 && block.timestamp-now<=60 && BigInt(m.deadline)>BigInt(Math.max(now,block.timestamp)),
            'Bloque desactualizado o venta vencida');
        const anchor={blockHash:hash(block.hash),requireCanonical:true};
        const call=async(to,name,...args)=>{
            const data=abi.encodeFunctionData(name,args);
            const bytes=await provider.send('eth_call',[{to,data},anchor]);
            const result=abi.decodeFunctionResult(name,bytes);
            return result.length===1 ? result[0] : result;
        };
        let split,capacity,preBurn=0n;
        if(standard){
            const blue=address(contracts.BlueTokenV6),vault=address(contracts.CollateralVaultV6);
            check(blue===address(manifest.contracts.BlueTokenV6) && vault===address(manifest.contracts.CollateralVaultV6));
            const [eligible,matured,payerStateHash,collateral,[protectedRed,budget]]=await Promise.all([
                call(blue,'eligibleBalanceOf',m.buyer),call(c.CommitmentLedger,'matured',m.buyer),
                call(c.PaymentEngine,'paymentStateHash',m.buyer),call(vault,'collateralCoverage',m.buyer),
                call(c.PaymentEngine,'maturedCoverage',m.buyer)
            ]);
            check(protectedRed<=matured && budget>=protectedRed && budget<=collateral);
            preBurn=eligible<matured?eligible:matured;
            check(preBurn+protectedRed>=matured,'Saldo vencido sin cobertura');
            capacity=collateral-(matured>preBurn?budget-protectedRed:0n);
            const total=BigInt(m.price)+BigInt(m.price)*BigInt(m.buyerFeeBps)/10000n;
            const available=eligible-preBurn;
            split={blueAmount:String(available<total?available:total),payerStateHash:hash(payerStateHash),termsHash:m.agreementHash};
            m.agreementHash=saleHash(split);
        }
        const digest=digestOf(m);
        const [code,engine,link,operator,chainDigest,q,limit,owed,due,used,cap,buyerKyc,sellerKyc,mode,extra,route,reserve,uncovered]=await Promise.all([
            provider.send('eth_getCode',[target,anchor]),call(target,'engine'),call(c.PaymentEngine,'termSales'),
            call(target,'settler'),call(target,'digest',m),call(target,'quote',m),
            call(c.RiskRegistry,'creditLimit',m.buyer),call(c.CommitmentLedger,'outstanding',m.buyer),
            standard?0n:call(c.CommitmentLedger,'matured',m.buyer),standard?0n:call(target,'termUsed',m.buyer),standard?0n:call(target,'capBps'),
            call(c.RiskRegistry,'isKYCVerified',m.buyer),call(c.RiskRegistry,'isKYCVerified',m.seller),
            call(c.ProtocolModeController,'mode'),standard?0n:call(target,'extraRate',m.extraDays),
            call(target,'routeToReserve'),call(target,'reserve'),standard?0n:call(c.PaymentEngine,'uncoveredOutstanding',m.buyer)
        ]);
        check(code!=='0x' && keccak256(code)===codeHash && engine===c.PaymentEngine &&
            link===target && operator===sender && chainDigest===digest,'Contrato o autorización incoherente');
        check(mode===0n && buyerKyc && sellerKyc && (standard?preBurn<=owed:uncovered+due===owed),'Venta no habilitada');
        const price=BigInt(m.price), ordinary=BigInt(m.buyerFeeBps)-extra;
        const extraFee=price*extra/10000n, reserveFee=route?q.publisherFee:0n;
        const destination=route?address(reserve):c.ProtocolTreasuryV6;
        if(route)check(destination===address(manifest.contracts.LiquidityReserve) &&
            ![...Object.values(c),sender,m.buyer,m.seller].includes(destination));
        check(extra<=2000n && ordinary>=0n && ordinary<=1000n &&
            q.payerFee===price*ordinary/10000n+extraFee && q.publisherFee===price*BigInt(m.sellerFeeBps)/10000n &&
            q.total===price+q.payerFee && q.net+q.publisherFee===price &&
            q.treasury+reserveFee===q.publisherFee+q.payerFee && q.net>0n);
        const blueAmount=split?.blueAmount??'0', redAmount=String(q.total-BigInt(blueAmount));
        if(standard)check(owed-preBurn+BigInt(redAmount)+BigInt(base)<=limit+capacity,'Cupo RED insuficiente');
        else check(cap>0n && cap<=10000n && uncovered+q.total+BigInt(base)<=limit &&
            used+q.total+BigInt(term)<=limit*cap/10000n,'Cupo RED insuficiente');
        const amounts=Object.fromEntries(['total','payerFee','publisherFee','net','treasury'].map(k=>[k,String(q[k])]));
        Object.assign(amounts,{extraFee:String(extraFee),extraBps:String(extra),reserveFee:String(reserveFee),destination});
        Object.assign(amounts,{blueAmount,redAmount});
        if(standard)Object.assign(amounts,{payerStateHash:split.payerStateHash,termsHash:split.termsHash});
        let result;
        if (proofs) {
            check(hash(proofs.digest)===digest,'Las condiciones firmadas cambiaron');
            const signatures=[proofs.buyerSignature,proofs.sellerSignature];
            for(const sig of signatures)check(isHexString(sig,true)&&sig.length>2&&sig.length<=32770,'Firma inválida');
            const method=standard?'settleSale':'settle';
            const data=abi.encodeFunctionData(method,[m,...signatures,...(standard?[split,base]:[base,term])]);
            // Simulate the exact call, including msg.sender. SaleTermsV61 checks
            // both ECDSA/ERC-1271 proofs and the one-use id atomically.
            let simulation;
            try {simulation=await provider.send('eth_call',[{from:sender,to:target,data},anchor]);}
            catch {throw Error('No se validaron las firmas o la liquidación');}
            check(abi.decodeFunctionResult(method,simulation)[0]>0n);
            result={call:{to:target,value:'0',data},evidence:{fingerprint,message:m,digest,
                amounts,calldataHash:keccak256(data),reservedBase:base,reservedTerm:term,blockHash:block.hash}};
        } else {
            result={request:{domain:{...domain},types:{TermSale:fields.map(f=>({...f}))},primaryType:'TermSale',message:m},
                digest,amounts,blockHash:block.hash};
        }
        check((await provider.getBlock(block.number))?.hash===block.hash,'Bloque reemplazado');
        return result;
    }

    // evidence and txHash must come from the durable server journal. Return
    // null on pending finality. Do not re-quote an already consumed sale.
    async function confirm(evidence,txHash,level='safe') {
        const {message:m,amounts:q,digest}=evidence;
        check(fingerprint===evidence.fingerprint && digestOf(m)===digest &&
            String((await provider.getNetwork()).chainId)===CHAIN);
        const receipt=await confirmedReceipt(provider,hash(txHash),{finality:level==='finalized'?'finalized':'safe'});
        if(!receipt)return null;
        check(receipt.status===1 && receipt.hash===txHash && address(receipt.to)===target && address(receipt.from)===sender);
        const [block,tx]=await Promise.all([provider.getBlock(receipt.blockNumber),provider.getTransaction(txHash)]);
        check(block?.hash===receipt.blockHash && Number.isSafeInteger(block.timestamp) &&
            tx?.hash===txHash && tx.blockHash===receipt.blockHash && String(tx.chainId)===CHAIN &&
            address(tx.to)===target && address(tx.from)===sender && tx.value===0n && keccak256(tx.data)===evidence.calldataHash);
        const standard=m.extraDays==='0';
        const decoded=abi.decodeFunctionData(standard?'settleSale':'settle',tx.data);
        check(digestOf(decoded[0])===digest && String(decoded[standard?4:3])===evidence.reservedBase);
        if(standard){
            const split=decoded[3];
            check(m.agreementHash===saleHash(split) && String(split.blueAmount)===q.blueAmount &&
                split.payerStateHash===q.payerStateHash && split.termsHash===q.termsHash &&
                q.extraFee==='0' && q.extraBps==='0');
        }else check(String(decoded[4])===evidence.reservedTerm && q.blueAmount==='0');
        check(BigInt(q.blueAmount)+BigInt(q.redAmount)===BigInt(q.total));
        const settled=events(receipt,target,standard?'SaleSettled':'TermSaleSettled');
        check(settled.length===1 && !events(receipt,target,standard?'TermSaleSettled':'SaleSettled').length);
        const e=settled[0];
        const parkingAt=BigInt(block.timestamp)+BigInt(m.extraDays)*86400n;
        const dueAt=parkingAt+BigInt(m.baseDuration);
        check(e.saleId===m.saleId && e.buyer===m.buyer && e.seller===m.seller && e.digest===digest && e.lotId>0n &&
            e.total===BigInt(q.total) && e.sellerNet===BigInt(q.net) && e.sellerFee===BigInt(q.publisherFee) &&
            e.buyerFee===BigInt(q.payerFee) && e.sellerNet+BigInt(q.treasury)+BigInt(q.reserveFee)===e.total &&
            e.sellerNet+e.sellerFee===BigInt(m.price) && e.total===BigInt(m.price)+e.buyerFee &&
            BigInt(block.timestamp)<=BigInt(m.deadline));
        const distribution=events(receipt,target,'TermFeeDistributed');
        const sellerFee=events(receipt,target,'SellerFeeDistributed');
        const routed=q.destination!==c.ProtocolTreasuryV6;
        check(sellerFee.length===1 && sellerFee[0].saleId===m.saleId &&
            sellerFee[0].destination===q.destination && sellerFee[0].amount===e.sellerFee &&
            (!routed || q.destination===address(manifest.contracts.LiquidityReserve)) &&
            BigInt(q.reserveFee)===(routed?e.sellerFee:0n));
        const payments=events(receipt,c.PaymentEngine,'PaymentProcessed');
        if(standard){
            const p=payments[0];
            check(!distribution.length && payments.length===1 && p.payer===m.buyer && p.payee===m.seller &&
                p.amount===BigInt(m.price) && p.fee===e.buyerFee && p.blueUsed===e.blueAmount &&
                p.blueUsed===BigInt(q.blueAmount) && p.redCreated===BigInt(q.redAmount) && p.lotId===e.lotId);
        }else check(!payments.length && e.parkingAt===parkingAt && e.dueAt===dueAt &&
            distribution.length===1 && distribution[0].saleId===m.saleId &&
            distribution[0].amount===BigInt(q.extraFee) && distribution[0].extraBps===BigInt(q.extraBps) &&
            distribution[0].destination===c.ProtocolTreasuryV6);
        const commitments=events(receipt,c.CommitmentLedger,'CommitmentCreated');
        const lot=commitments[0];
        check(commitments.length===1 && lot.account===m.buyer && lot.lotId===e.lotId &&
            lot.amount===e.total && lot.dueAt===dueAt && lot.fee===e.buyerFee && !lot.margin);
        const minted=events(receipt,c.PairedSupplyController,'PairMinted');
        const expected=[[m.seller,e.sellerNet]];
        if(BigInt(q.reserveFee))expected.push([address(q.destination),BigInt(q.reserveFee)]);
        if(BigInt(q.treasury))expected.push([c.ProtocolTreasuryV6,BigInt(q.treasury)]);
        check(minted.length===expected.length &&
            minted.every((entry,i)=>entry.redAccount===m.buyer && entry.blueAccount===expected[i][0] &&
                entry.amount===expected[i][1] && entry.releaseAt===dueAt && entry.operator===c.PaymentEngine));
        // Ordered: buyer's overdue lots, payment split, seller's overdue lots.
        const auto=events(receipt,c.PaymentEngine,'DebtAmortized');
        check(standard?auto.length<=2:auto.length===0);
        check(auto.every((a,i)=>a.amount>0n && a.maturedOnly &&
            ((a.user===m.buyer && i===0)||(a.user===m.seller && i===auto.length-1))));
        const amortizations=auto.map(a=>({user:a.user,amount:String(a.amount)}));
        const reductions=[
            ...auto.filter(a=>a.user===m.buyer),
            ...(BigInt(q.blueAmount)?[{user:m.buyer,amount:BigInt(q.blueAmount),maturedOnly:false}]:[]),
            ...auto.filter(a=>a.user===m.seller)
        ];
        const burns=events(receipt,c.PairedSupplyController,'PairBurned');
        const ledger=events(receipt,c.CommitmentLedger,'CommitmentAmortized');
        check(burns.length===reductions.length && ledger.length===reductions.length &&
            reductions.every((r,i)=>burns[i].operator===c.PaymentEngine && burns[i].redAccount===r.user &&
                burns[i].blueAccount===r.user && burns[i].amount===r.amount && ledger[i].account===r.user &&
                ledger[i].amount===r.amount && ledger[i].maturedOnly===r.maturedOnly));
        return {txHash,blockHash:receipt.blockHash,blockNumber:receipt.blockNumber,saleId:m.saleId,digest,
            lotId:String(e.lotId),parkingAt:String(parkingAt),dueAt:String(dueAt),amounts:{...q},amortizations};
    }
    return {quote:acceptanceId=>read(acceptanceId),
        prepare:(acceptanceId,{buyerSignature,sellerSignature},digest)=>read(acceptanceId,{buyerSignature,sellerSignature,digest}),
        confirm};
}
module.exports={createTermSaleAdapter,abi};
