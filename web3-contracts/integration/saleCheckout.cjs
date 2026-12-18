'use strict';
// Run only with hardhat.checkout.config.js, on the in-process network.
const {ethers,network}=require('hardhat');
const {expect}=require('chai');
const {time}=require('@nomicfoundation/hardhat-network-helpers');
const {createTermSaleAdapter}=require('../../backend/src/services/termSaleV61');
const day=86400,U=1000000n;
describe('Checkout de ventas con recibos reales en cadena local',function(){
  this.timeout(90000);
  for(const route of [false,true]) it('dos firmas, entrega única y cruce FIFO con reparto a reserva '+route,async()=>{
    const snapshot=await network.provider.send('evm_snapshot');
    try {
    expect(network.name).to.equal('hardhat');
    expect(network.config.forking?.enabled).not.to.equal(true);
    const [owner,guardian,buyer,seller,operator]=await ethers.getSigners();
    const contracts={};
    async function deploy(name,...args){
      const instance=await (await ethers.getContractFactory(name)).deploy(...args);
      contracts[name]=instance.target;
      return instance;
    }
    const modes=await deploy('ProtocolModeController',guardian.address);
    const risk=await deploy('RiskRegistry',owner.address);
    const settings=await deploy('ProtocolConfig',1000n*U,30*day,500);
    const auth=await deploy('PaymentAuthorization'),ledger=await deploy('CommitmentLedger');
    const blue=await deploy('BlueTokenV6',risk.target),red=await deploy('RedTokenV6');
    const pairs=await deploy('PairedSupplyController',blue.target,red.target,modes.target);
    const treasury=await deploy('ProtocolTreasuryV6',blue.target);
    const engine=await deploy('PaymentEngine',modes.target,risk.target,settings.target,auth.target,ledger.target,
        pairs.target,blue.target,red.target,treasury.target);
    const sales=await deploy('SaleTermsV61',engine.target);
    const usdt=await deploy('MockERC20','USDT','USDT',6);
    const exchange=await deploy('ExchangeConfig',treasury.target,0);
    const book=await deploy('FifoOrderBook'),custody=await deploy('ExchangeCustody',blue.target,usdt.target);
    const adapter=await deploy('AmortizationAdapter',modes.target,book.target,custody.target);
    const router=await deploy('ExchangeRouter',modes.target,risk.target,book.target,custody.target,exchange.target,adapter.target);
    const vault=await deploy('CollateralVaultV6',usdt.target,modes.target,risk.target,engine.target,router.target,adapter.target,custody.target);
    await blue.setSupplyController(pairs.target);
    await red.setSupplyController(pairs.target);
    await blue.setExchange(custody.target);
    await auth.setPaymentEngine(engine.target);
    await ledger.setPaymentEngine(engine.target);
    await pairs.setOperator(engine.target,true);
    await engine.setCollateralVault(vault.target);
    await book.setRouter(router.target);
    await custody.setIntegration(router.target,exchange.target);
    await adapter.setIntegration(router.target,vault.target);
    await treasury.setCoreProtocol(engine.target);
    await engine.setTermSales(sales.target);
    for(const user of [buyer,seller])await risk.setProfile(user.address,true,500n*U,3);
    const reserve=await deploy('LiquidityReserve',router.target);
    await router.bindReserve(reserve.target);
    await modes.setMode(0);
    await sales.proposeTermPolicy(operator.address,400,10000,200,2000,route?reserve.target:ethers.ZeroAddress,route);
    await time.increaseTo(Math.floor(Date.now()/1000)-10);
    await sales.activatePolicy();
    const provider=ethers.provider;
    const config={contracts,epoch:'V6_DEMO',chainId:'11155420',fingerprint:ethers.id('integration')};
    config.manifest={...config,codeHashes:{SaleTermsV61:ethers.keccak256(await provider.getCode(sales.target))}};
    const {verifySale}=await import('../../frontend/src/modules/saleConsent.js');
    for(const days of [0,90]){
      const ref=String(days+1);
      const row={acceptanceId:ref,publicationId:'41',category:'sell',buyerId:1,sellerId:2,buyer:buyer.address,
        seller:seller.address,lockedRewardAmount:'100.000000',buyerFeeBps:500+days/30*200,sellerFeeBps:400,
        extraDays:days,deadline:Math.floor(Date.now()/1000)+1800,policyVersion:1,termsHash:ethers.id('venta'),
        reservedBase:'0',reservedTerm:'0'};
      const checkout=createTermSaleAdapter({provider,config,settler:operator.address,loadLocked:async()=>row});
      const quote=await checkout.quote(ref);
      const {request:{domain,types,message},digest}=quote;
      for(const role of ['buyer','seller']){
        const view={role,success:true,signed:false,state:'frozen',publicationId:'41',acceptanceId:ref,termsText:'venta',quote};
        const context={configuration:{saleContract:sales.target,chainId:config.chainId},account:{state:'active',address:message[role]}};
        expect(verifySale(view,ref,'41',context).message.saleId).eq(message.saleId);
        expect(()=>verifySale({...view,termsText:'otra venta'},ref,'41',context)).to.throw();
      }
      const signatures={buyerSignature:await buyer.signTypedData(domain,types,message),
        sellerSignature:await seller.signTypedData(domain,types,message)};
      const plan=await checkout.prepare(ref,signatures,digest);
      const tx=await operator.sendTransaction(plan.call);
      await tx.wait();
      await network.provider.send('hardhat_mine',['0x5']);
      const evidence=await checkout.confirm(plan.evidence,tx.hash);
      expect(evidence.amounts.net).eq('96000000');
      expect(evidence.amounts.total).eq(days?'111000000':'105000000');
      expect(evidence.amounts.reserveFee).eq(route?'4000000':'0');
      expect(evidence.amounts.treasury).eq(String(((days?11n:5n)+(route?0n:4n))*U));
      expect(await blue.strictLockedBalanceOf(reserve.target)).eq(days&&route?4n*U:0n);
      expect(await blue.availableBalanceOf(reserve.target)).eq(0n);
      expect(await blue.totalSupply()).eq(await red.totalSupply());
      await expect(operator.sendTransaction(plan.call)).to.be.reverted;
    }
    expect(await red.balanceOf(buyer.address)).eq(216n*U);
    expect(await blue.balanceOf(seller.address)).eq(192n*U);
    expect(await blue.balanceOf(treasury.target)).eq((route?16n:24n)*U);
    expect(await blue.balanceOf(reserve.target)).eq(route?8n*U:0n);
    expect(await blue.availableBalanceOf(reserve.target)).eq(0n);
    expect(await reserve.paused()).eq(true);
    await risk.setProfile(operator.address,true,0,3);
    await usdt.mint(operator.address,500n*U);
    await usdt.connect(operator).approve(custody.target,10n*U);
    await router.connect(operator).createOrder(1,10n*U);
    await time.increase(31*day);
    await blue.connect(seller).approve(custody.target,10n*U);
    await router.connect(seller).createOrder(0,10n*U);
    await router.matchNext(10);
    expect(await usdt.balanceOf(seller.address)).eq(10n*U);
    expect(await blue.balanceOf(operator.address)).eq(10n*U);
    expect(await blue.totalSupply()).eq(await red.totalSupply());
    } finally { await network.provider.send('evm_revert',[snapshot]); }
  });
});
