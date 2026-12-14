'use strict';
const {randomUUID}=require('crypto');
const {Contract,Interface,Wallet,parseUnits,formatEther,getAddress}=require('ethers');
const deployment=require('./marketplaceDeployment');
const {buildV6WalletPlan,capabilities:v6Capabilities,splitCollateralizedBuy}=require('./v6WalletPlan');
const {ChainOperationStore,publicResult,error}=require('./chainOperationStore');
const {signStep}=require('./chainSigning');
const safePolicy=require('./safeAccountPolicy');
const safeExecution=require('./safeExecution');
const tokenABI=['function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)','function transfer(address,uint256) returns(bool)','function balanceOf(address) view returns(uint256)'];
const coreABI=['function isKYCVerified(address) view returns(bool)','function amortizeWithBlue(uint256)'];
const vaultABI=['function deposit(uint256)','function depositAndRepayWithCollateral(uint256)','function withdraw(uint256)','function getFreeCollateral(address) view returns(uint256)','function repayWithCollateral(address,uint256)','function collateralizeUsdtOrder(uint64,uint128)','function setAutomaticExchangeCollateral(bool)','function automaticExchangeCollateral(address) view returns(bool)','function exchangeReserved(address) view returns(uint256)','function pendingReserve(address) view returns(uint256)'];
const exchangeABI=['function createBlueOrder(uint128)','function createUsdtOrder(uint128)','function cancelOrder(uint64)','function resumeOrder(uint64)','function claimPendingRefunds()','function feeBps() view returns(uint16)'];
const labels={deposit:'Depositar garantía USDT',withdraw:'Retirar garantía libre',transfer:'Retirar USDT a otra dirección',amortize:'Amortizar compromiso con BLUE',sell:'Vender BLUE',buy:'Comprar BLUE',repayCollateral:'Reservar garantía para amortizar',secureOrder:'Bloquear USDT de una orden como garantía RED',autoCollateral:'Configurar garantía automática al vencimiento',cancel:'Cancelar orden',resume:'Reactivar orden',claim:'Reclamar devoluciones'};
function normalized(input) {
    if(!Object.hasOwn(labels,input.action))throw error('Operación no admitida.',400);
    const out={action:input.action};
    if(['deposit','withdraw','transfer','amortize','sell','buy','repayCollateral','secureOrder'].includes(out.action)) {
        if(typeof input.amount!=='string'||!/^\d{1,12}(\.\d{1,6})?$/.test(input.amount)||parseUnits(input.amount,6)<=0n)throw error('Introduce un importe positivo con hasta seis decimales.',400);
        out.amount=input.amount;
    }
    if(['cancel','resume','secureOrder'].includes(out.action)) {
        if(!/^\d{1,20}$/.test(String(input.orderId))||BigInt(input.orderId)<1n||BigInt(input.orderId)>(1n<<64n)-1n)throw error('Orden inválida.',400);
        out.orderId=String(input.orderId);
    }
    if(out.action==='autoCollateral')out.enabled=input.enabled===true;
    if(out.action==='transfer') {
        try {out.destination=getAddress(input.destination);}catch {throw error('Dirección de destino inválida.',400);}
        if(/^0x0{40}$/i.test(out.destination))throw error('Destino inválido.',400);
    }
    return out;
}
function call(address,abi,name,args,label) {return {to:address,data:new Interface(abi).encodeFunctionData(name,args),value:'0',label};}
const orderInterface=new Interface(['function createOrder(uint8,uint128)','function depositAndCreateAmortizationOrder(uint128)','function approve(address,uint256)']);
function orderDetails(config,kind,plan) {
    if(config.epoch!=='V6_DEMO'||!['buy','sell'].includes(kind))return undefined;
    const c=config.contracts,buy=kind==='buy',token=buy?'USDT':'BLUE',asset=buy?c.USDT:c.BlueTokenV6;
    return plan.map(step=>{
        const to=getAddress(step.to), decoded=orderInterface.parseTransaction({data:step.data});
        const permission=decoded?.name==='approve';
        let target,units;
        if(permission && to===getAddress(asset)) {
            [target,units]=decoded.args;
            if(target!==getAddress(c.ExchangeCustody)&&(!buy||target!==getAddress(c.CollateralVaultV6)))throw error('Permiso de orden no reconocido.',409);
        } else if(decoded?.name==='createOrder' && to===getAddress(c.ExchangeRouter) && decoded.args[0]===(buy?1n:0n)) {
            target=getAddress(c.ExchangeCustody);units=decoded.args[1];
        } else if(buy && decoded?.name==='depositAndCreateAmortizationOrder' && to===getAddress(c.CollateralVaultV6)) {
            target=to;units=decoded.args[0];
        } else throw error('El paso de la orden no corresponde al despliegue.',409);
        return {token,target,amount:require('ethers').formatUnits(units,6),permission};
    });
}
const staleMessage='Cambió el permiso de tokens que necesita este paso. Abandona los pasos sin firmar y revisa la orden antes de iniciar otra. Los pasos confirmados se conservan.';
function checkedDemo(config,gate) {
    return config.epoch==='V6_DEMO' && config.chainId==='11155420' && gate?.epoch===config.epoch &&
        gate.enabled===true && gate.indexerReady===true && !!config.fingerprint && gate.fingerprint===config.fingerprint;
}
class WalletOperations {
    constructor(pool,rpc=deployment.provider(),config=deployment.configuration(),walletService=require('./walletService'),options={}) {
        this.pool=pool;this.rpc=rpc;this.config=config;this.walletService=walletService;
        this.ContractClass=options.ContractClass||Contract;
        this.safeExecution=options.safeExecution||safeExecution;
        this.consentService=options.consentService||require('./exchangeCollateralConsent');
        this.store=new ChainOperationStore(pool,rpc,{...options,deployment});
    }
    async identity(userId) {
        const row=(await this.pool.query('SELECT id,web3_wallet_address,has_transaction_pin,account_status FROM users WHERE id=$1',[userId])).rows[0];
        if(row?.account_status!=='active')throw error('La cuenta no está habilitada para operar.',403);
        const account=await this.safeExecution.account(this.pool,userId,this.config.chainId);
        try {row.address=getAddress(row.web3_wallet_address);}catch {throw error('Tu cuenta necesita revisar su billetera.',409);}
        const count=await this.pool.query('SELECT id FROM users WHERE LOWER(web3_wallet_address)=LOWER($1)',[row.address]);
        if(count.rowCount!==1)throw error('La billetera está asociada a más de una cuenta.');
        if(account.address!==row.address.toLowerCase())throw error('La identidad y la cuenta no coinciden.');
        return row;
    }
    async staleOrder(row) {
        if(this.config.epoch!=='V6_DEMO'||!['buy','sell'].includes(row.kind))return false;
        const next=orderDetails(this.config,row.kind,row.payload.plan)[row.steps.length],c=this.config.contracts;
        if(!next||next.permission)return false;
        const token=new this.ContractClass(row.kind==='buy'?c.USDT:c.BlueTokenV6,tokenABI,this.rpc);
        return (await token.allowance(row.payload.account,next.target))<parseUnits(next.amount,6);
    }
    async prepare(userId,input) {
        const gate=await require('./economicWriteGate').assertOperational({pool:this.pool,config:this.config,operation:'wallet_prepare'});
        const p=normalized(input),user=await this.identity(userId),c=this.config.contracts;
        const isV6=deployment.isV6Epoch(this.config.epoch);
        if(isV6 && v6Capabilities[p.action]===false)throw error('Esta modalidad todavía no está disponible en V6.',409);
        if(p.action==='autoCollateral'&&p.enabled)await this.consentService.assertCurrentConsent(this.pool,userId,user.address);
        if(!checkedDemo(this.config,gate))await deployment.validate(this.rpc,this.config);
        const kycContract=isV6?c.RiskRegistry:c.CoreProtocol;
        if(!await new this.ContractClass(kycContract,coreABI,this.rpc).isKYCVerified(user.address))throw error('Necesitas KYC aprobado para esta operación.',403);
        const plan=[],amount=p.amount?parseUnits(p.amount,6):null;
        const approve=async(token,spender,value=amount)=>{
            const erc=new Contract(token,tokenABI,this.rpc);
            if(await erc.balanceOf(user.address)<value)throw error('Saldo insuficiente.');
            const allowance=await erc.allowance(user.address,spender);
            if(allowance<value) {
                if(allowance>0n)plan.push(call(token,tokenABI,'approve',[spender,0n],'Restablecer autorización del token'));
                plan.push(call(token,tokenABI,'approve',[spender,value],'Autorizar únicamente este importe'));
            }
        };
        if(isV6) {
            plan.push(...await buildV6WalletPlan({action:p.action,amount,orderId:p.orderId,destination:p.destination,enabled:p.enabled,user:user.address,contracts:c,rpc:this.rpc,ContractClass:this.ContractClass}));
        } else switch(p.action) {
            case 'deposit': await approve(c.USDT,c.CollateralVault);plan.push(call(c.CollateralVault,vaultABI,'deposit',[amount],labels.deposit));break;
            case 'withdraw':
                if(await new Contract(c.CollateralVault,vaultABI,this.rpc).getFreeCollateral(user.address)<amount)throw error('Ese importe respalda compromisos o no está disponible.');
                plan.push(call(c.CollateralVault,vaultABI,'withdraw',[amount],labels.withdraw));break;
            case 'transfer':
                if(await new Contract(c.USDT,tokenABI,this.rpc).balanceOf(user.address)<amount)throw error('Saldo USDT disponible insuficiente. Retira primero la garantía libre.');
                plan.push(call(c.USDT,tokenABI,'transfer',[p.destination,amount],labels.transfer));break;
            case 'amortize':plan.push(call(c.CoreProtocol,coreABI,'amortizeWithBlue',[amount],labels.amortize));break;
            case 'repayCollateral':plan.push(call(c.CollateralVault,vaultABI,'repayWithCollateral',[user.address,amount],labels.repayCollateral));break;
            case 'secureOrder':plan.push(call(c.CollateralVault,vaultABI,'collateralizeUsdtOrder',[p.orderId,amount],labels.secureOrder));break;
            case 'autoCollateral':plan.push(call(c.CollateralVault,vaultABI,'setAutomaticExchangeCollateral',[p.enabled],labels.autoCollateral));break;
            case 'sell':await approve(c.BlueToken,c.FifoExchange);plan.push(call(c.FifoExchange,exchangeABI,'createBlueOrder',[amount],labels.sell));break;
            case 'buy': {
                if(await new Contract(c.USDT,tokenABI,this.rpc).balanceOf(user.address)<amount)throw error('Saldo USDT insuficiente.');
                const redDebt=await new Contract(c.RedToken,tokenABI,this.rpc).balanceOf(user.address);
                if(redDebt>0n) {
                    const vault=new Contract(c.CollateralVault,vaultABI,this.rpc),exchange=new Contract(c.FifoExchange,exchangeABI,this.rpc);
                    const [fee,reserved,pending]=await Promise.all([exchange.feeBps(),vault.exchangeReserved(user.address),vault.pendingReserve(user.address)]);
                    const {secured,ordinary}=splitCollateralizedBuy(amount,redDebt,BigInt(fee),reserved,pending);
                    if(secured>0n) {
                        await approve(c.USDT,c.CollateralVault,secured);
                        plan.push(call(c.CollateralVault,vaultABI,'depositAndRepayWithCollateral',[secured],'Bloquear USDT como garantía y amortizar RED'));
                    }
                    if(ordinary>0n) {
                        await approve(c.USDT,c.FifoExchange,ordinary);
                        plan.push(call(c.FifoExchange,exchangeABI,'createUsdtOrder',[ordinary],'Comprar BLUE adicional en FIFO'));
                    }
                    p.collateralized=secured>0n;
                    p.collateralizedAmount=secured.toString();
                    p.ordinaryAmount=ordinary.toString();
                } else {
                    await approve(c.USDT,c.FifoExchange);
                    plan.push(call(c.FifoExchange,exchangeABI,'createUsdtOrder',[amount],labels.buy));
                    p.collateralized=false;
                }
                break;
            }
            case 'cancel':case 'resume':plan.push(call(c.FifoExchange,exchangeABI,p.action==='cancel'?'cancelOrder':'resumeOrder',[p.orderId],labels[p.action]));break;
            case 'claim':plan.push(call(c.FifoExchange,exchangeABI,'claimPendingRefunds',[],labels.claim));break;
        }
        const maxFeeWei=String(process.env.WALLET_MAX_STEP_FEE_WEI || '100000000000000');
        if(!/^\d+$/.test(maxFeeWei)||BigInt(maxFeeWei)<=0n)throw error('Presupuesto de red no configurado.',503);
        const id=randomUUID();
        const row=await this.store.prepare({id,userId,key:'wallet:'+id,chainId:this.config.chainId,sender:this.safeExecution.relayer().address,resource:'wallet:'+user.address.toLowerCase(),kind:p.action,
            payload:{...p,account:user.address.toLowerCase(),kycAccount:user.address,kycContract,fingerprint:this.config.fingerprint,plan,planLength:plan.length,maxFeeWei,expiresAt:Date.now()+15*60*1000}});
        return {...publicResult(row),title:labels[p.action],amount:p.amount,destination:p.destination||user.address.toLowerCase(),chainId:this.config.chainId,
            maxNetworkFeeEth:formatEther(BigInt(maxFeeWei)*BigInt(plan.length)),stepsCount:plan.length,stepLabels:plan.map(x=>x.label),
            stepDetails:orderDetails(this.config,p.action,plan)};
    }
    async authorize(userId,id,authorization) {
        await require('./economicWriteGate').assertOperational({pool:this.pool,config:this.config,operation:'wallet_authorize'});
        const user=await this.identity(userId);
        return this.store.authorize(id,userId,async(row,client)=>{
            await this.identity(userId);
            if(row.payload.account!==user.address.toLowerCase()||row.payload.fingerprint!==this.config.fingerprint)throw error('La cuenta o el despliegue cambió.');
            if(!row.steps.length && row.payload.expiresAt<Date.now())throw error('La autorización venció. Consulta el estado antes de preparar otra operación.');
            if(await this.staleOrder(row))throw error(staleMessage,409);
            await deployment.validate(this.rpc,this.config);
            if(row.kind==='autoCollateral'&&row.payload.enabled===true)
                await this.consentService.assertCurrentConsent(client,userId,user.address);
            const kycContract=deployment.isV6Epoch(this.config.epoch)?this.config.contracts.RiskRegistry:this.config.contracts.CoreProtocol;
            if(!await new this.ContractClass(kycContract,coreABI,this.rpc).isKYCVerified(user.address))throw error('Tu KYC no está aprobado.',403);
            const config=safePolicy.configuration();
            if(String(config.chainId)!==this.config.chainId)throw error('Red de cuenta incorrecta.');
            const quote=await this.safeExecution.quote(this.pool,this.rpc,config,userId,row.payload.plan[row.steps.length]);
            if(!authorization||quote.hash!==authorization.hash)throw error('Revisa y confirma la operación en tu dispositivo.');
            const call=await this.safeExecution.build(this.rpc,config,quote,authorization.signature);
            return [await this.safeExecution.sponsoredStep(this.pool,this.rpc,row.chain_id,userId,row,call)];
        });
    }
    async abandon(userId,id) {
        await this.identity(userId);
        return this.store.abandon(id,userId);
    }
    async status(userId,id) {
        const row=await this.store.get(id,userId); // Ownership check before any reconciliation.
        const result=await this.store.reconcile(id);
        const current=await this.store.get(id,userId);
        const ready=result.requiresSignature && current.state==='prepared' && current.steps.length===result.steps.length;
        const stalePlan=ready && await this.staleOrder(current);
        const authorization=ready&&!stalePlan&&current.payload.account?await this.safeExecution.quote(this.pool,this.rpc,safePolicy.configuration(),userId,current.payload.plan[current.steps.length]):null;
        return {...result,requiresSignature:ready&&!stalePlan,stalePlan,...(stalePlan?{message:staleMessage}:{}),
            stepLabels:current.payload.plan?.map(x=>x.label),stepDetails:current.state==='prepared'?orderDetails(this.config,row.kind,current.payload.plan):undefined,
            authorization,title:labels[row.kind]||'Patrocinio de gas',amount:row.payload.amount,
            destination:row.payload.destination||row.payload.account||row.sender,chainId:row.chain_id,stepsCount:row.payload.planLength||1,
            maxNetworkFeeEth:row.payload.maxFeeWei?formatEther(BigInt(row.payload.maxFeeWei)*BigInt(row.payload.planLength||1)):'0'};
    }
}
module.exports={WalletOperations,normalized,splitCollateralizedBuy};
