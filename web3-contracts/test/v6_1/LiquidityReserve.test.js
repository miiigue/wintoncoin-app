'use strict';
const {ethers}=require('hardhat');
const {expect}=require('chai');
const {time,loadFixture}=require('@nomicfoundation/hardhat-network-helpers');
const U=1_000_000n, D=86400;

async function fixture(){
    expect((await ethers.provider.getNetwork()).chainId).eq(1337n);
    const [admin,guardian,buyer,seller,operator]=await ethers.getSigners();
    const deploy=async(name,...args)=>(await ethers.getContractFactory(name)).deploy(...args);
    const modes=await deploy('ProtocolModeController',guardian.address);
    const risk=await deploy('RiskRegistry',admin.address);
    const blue=await deploy('BlueTokenV6',risk.target),red=await deploy('RedTokenV6');
    const pairs=await deploy('PairedSupplyController',blue.target,red.target,modes.target);
    await blue.setSupplyController(pairs.target);
    await red.setSupplyController(pairs.target);
    const treasury=await deploy('ProtocolTreasuryV6',blue.target);
    const config=await deploy('ProtocolConfig',1000n*U,30*D,500);
    const auth=await deploy('PaymentAuthorization'), ledger=await deploy('CommitmentLedger');
    const engine=await deploy('PaymentEngine',modes.target,risk.target,config.target,auth.target,
        ledger.target,pairs.target,blue.target,red.target,treasury.target);
    await auth.setPaymentEngine(engine.target);
    await ledger.setPaymentEngine(engine.target);
    await pairs.setOperator(engine.target,true);
    await treasury.setCoreProtocol(engine.target);
    const usdt=await deploy('MockERC20','USDT','USDT',6);
    const book=await deploy('FifoOrderBook');
    const custody=await deploy('ExchangeCustody',blue.target,usdt.target);
    const market=await deploy('ExchangeConfig',treasury.target,0);
    const adapter=await deploy('AmortizationAdapter',modes.target,book.target,custody.target);
    const router=await deploy('ExchangeRouter',modes.target,risk.target,book.target,custody.target,market.target,adapter.target);
    await blue.setExchange(custody.target);
    await custody.setIntegration(router.target,market.target);
    await expect(deploy('LiquidityReserve',router.target)).to.be.reverted;
    await book.setRouter(router.target);
    const reserve=await deploy('LiquidityReserve',router.target);
    const vault=await deploy('CollateralVaultV6',usdt.target,modes.target,risk.target,engine.target,router.target,adapter.target,custody.target);
    await engine.setCollateralVault(vault.target);
    await adapter.setIntegration(router.target,vault.target);
    await router.bindReserve(reserve.target);
    await reserve.configureCouncil([admin.address,guardian.address,operator.address]);
    const sales=await deploy('SaleTermsV61',engine.target);
    await engine.setTermSales(sales.target);
    await risk.setProfile(buyer.address,true,107n*U,3);
    await risk.setProfile(seller.address,true,0,3);
    await modes.setMode(0);
    await sales.proposeTermPolicy(operator.address,400,10000,200,2000,reserve.target,true);
    await time.increase(2*D);
    await sales.activatePolicy();
    const types={TermSale:sales.interface.getFunction('settle').inputs[0].components.map(({name,type})=>({name,type}))};
    const domain={name:'WintonTermSale',version:'6.1',chainId:1337,verifyingContract:sales.target};
    const sale={saleId:ethers.id('reserve-test'),buyer:buyer.address,seller:seller.address,price:100n*U,
        buyerFeeBps:700,sellerFeeBps:400,extraDays:30,baseDuration:30*D,deadline:await time.latest()+D,
        agreementHash:ethers.id('example-agreement'),policyVersion:await sales.policyVersion()};
    const tx=await sales.connect(operator).settle(sale,await buyer.signTypedData(domain,types,sale),
        await seller.signTypedData(domain,types,sale),0,0);
    const at=await time.latest();
    return {reserve,risk,blue,red,buyer,seller,usdt,router,custody,book,sales,treasury,tx,sale,at,pairs,guardian,operator};
}

async function enabled(){
    const f=await fixture();
    await f.reserve.proposeLimits(U,U);
    await f.reserve.connect(f.guardian).proposeLimits(U,U);
    await time.increase(2*D);
    await f.reserve.activateLimits();
    return f;
}

describe('Reserva de liquidez de Demo',function(){
    this.timeout(90000);
    it('recibe solo la comisión del vendedor dentro de la venta sin emisión extra',async()=>{
        const {reserve,blue,red,buyer,seller,treasury,sales,tx,sale,pairs}=await loadFixture(fixture);
        await expect(tx).to.emit(sales,'TermFeeDistributed').withArgs(sale.saleId,treasury.target,2n*U,200);
        await expect(tx).to.emit(sales,'SellerFeeDistributed').withArgs(sale.saleId,reserve.target,4n*U);
        expect(await blue.balanceOf(seller.address)).eq(96n*U);
        expect(await blue.balanceOf(treasury.target)).eq(7n*U);
        expect(await blue.balanceOf(reserve.target)).eq(4n*U);
        expect(await red.balanceOf(buyer.address)).eq(107n*U);
        expect(await blue.totalSupply()).eq(await red.totalSupply()).eq(107n*U);
        expect(await pairs.operators(reserve.target)).eq(false);
    });
    it('respeta bloqueo y parking, luego exige elegibilidad real sin asignar identidad a la reserva',async()=>{
        const {reserve,blue,risk,book,custody,at,guardian}=await loadFixture(enabled);
        expect(await blue.strictLockedBalanceOf(reserve.target)).eq(4n*U);
        await expect(reserve.offerBlue(U)).revertedWithCustomError(reserve,'LockedOrInsufficient');
        await time.increaseTo(at+30*D);
        expect(await blue.strictLockedBalanceOf(reserve.target)).eq(0);
        expect(await blue.availableBalanceOf(reserve.target)).eq(0);
        await expect(reserve.offerBlue(U)).revertedWithCustomError(reserve,'LockedOrInsufficient');
        await time.increaseTo(at+60*D);
        expect(await blue.availableBalanceOf(reserve.target)).eq(4n*U);
        expect(await risk.isKYCVerified(reserve.target)).eq(false);
        await reserve.offerBlue(U);
        await expect(reserve.offerBlue(U)).revertedWithCustomError(reserve,'AlreadyApproved');
        await reserve.connect(guardian).offerBlue(U);
        expect(await blue.allowance(reserve.target,custody.target)).eq(0);
        expect(await book.nextOrderId()).eq(2);
        expect(await blue.balanceOf(reserve.target)).eq(3n*U);
        await reserve.cancelOrder(1);
        expect(await blue.balanceOf(reserve.target)).eq(4n*U);
        await expect(reserve.offerBlue(U)).revertedWithCustomError(reserve,'LimitExceeded');
    });
    it('requiere dos miembros, demora y veto inmediato sin reapertura por una propuesta vieja', async()=>{
        const {reserve,guardian,operator}=await loadFixture(fixture);
        await expect(reserve.proposeLimits(101n*U,U)).revertedWithCustomError(reserve,'LimitExceeded');
        await expect(reserve.configureCouncil([guardian.address,operator.address,operator.address])).reverted;
        await reserve.proposeLimits(U,U);
        await reserve.connect(guardian).proposeLimits(U,2n*U);
        expect(await reserve.eta()).eq(0);
        await time.increase(3601);
        await reserve.connect(guardian).proposeLimits(U,U);
        expect(await reserve.eta()).eq(0);
        await reserve.proposeLimits(U,U);
        await expect(reserve.activateLimits()).revertedWithCustomError(reserve,'NotReady');
        await reserve.connect(operator).pause();
        await time.increase(2*D);
        await expect(reserve.activateLimits()).revertedWithCustomError(reserve,'NotReady');
        expect(await reserve.paused()).eq(true);
    });
    it('compra solo en FIFO, bloquea el autocruce y conserva la paridad',async()=>{
        const {reserve,guardian,seller,router,usdt,custody,blue,red,at}=await loadFixture(enabled);
        await time.increaseTo(at+60*D);
        await expect(reserve.buyBlue(U)).revertedWithCustomError(reserve,'LockedOrInsufficient');
        await usdt.mint(reserve.target,U);
        await reserve.buyBlue(U);
        await reserve.connect(guardian).buyBlue(U);
        expect(await usdt.allowance(reserve.target,custody.target)).eq(0);
        await expect(reserve.offerBlue(U)).revertedWithCustomError(reserve,'LiveOrder');
        await blue.connect(seller).approve(custody.target,U);
        await router.connect(seller).createOrder(0,U);
        await router.matchNext(10);
        expect(await blue.balanceOf(reserve.target)).eq(5n*U);
        expect(await usdt.balanceOf(seller.address)).eq(U);
        expect(await blue.totalSupply()).eq(await red.totalSupply()).eq(107n*U);
    });
    it('suspende órdenes vivas en pausa y reintegra USDT exclusivamente a la reserva',async()=>{
        const {reserve,guardian,seller,router,usdt,custody,blue,book,at}=await loadFixture(enabled);
        await time.increaseTo(at+60*D);
        await usdt.mint(reserve.target,U);
        await reserve.buyBlue(U);
        await reserve.connect(guardian).buyBlue(U);
        await blue.connect(seller).approve(custody.target,U);
        await router.connect(seller).createOrder(0,U);
        await reserve.pause();
        await expect(reserve.buyBlue(U)).revertedWithCustomError(reserve,'NotReady');
        await router.matchNext(10);
        expect((await book.order(1)).status).eq(5);
        await reserve.cancelOrder(1);
        expect(await usdt.balanceOf(reserve.target)).eq(U);
        expect(await usdt.balanceOf(seller.address)).eq(0);
    });
    it('no permite a un tercero operar, ni al propietario retirar USDT o ejecutar llamadas arbitrarias',async()=>{
        const {reserve,seller,usdt}=await loadFixture(fixture);
        const stranger=reserve.connect(seller);
        for(const [method,args] of [['offerBlue',[U]],['buyBlue',[U]],['cancelOrder',[1]],['pause',[]],['claimPending',[0]]])
            await expect(stranger[method](...args)).revertedWithCustomError(reserve,'Unauthorized');
        await expect(reserve.renounceOwnership()).revertedWithCustomError(reserve,'RenunciationDisabled');
        await usdt.mint(reserve.target,3n*U);
        const [owner]=await ethers.getSigners();
        const data=usdt.interface.encodeFunctionData('transfer',[seller.address,3n*U]);
        await expect(owner.sendTransaction({to:reserve.target,data})).to.be.reverted;
        const writes=reserve.interface.fragments.filter(f=>f.type==='function'&&f.stateMutability==='nonpayable');
        expect(writes.map(f=>f.name).sort()).deep.eq(['acceptOwnership','activateLimits','buyBlue','cancelOrder','claimPending','configureCouncil','offerBlue','pause','proposeLimits','transferOwnership'].sort());
        expect(await usdt.balanceOf(reserve.target)).eq(3n*U);
    });
});
