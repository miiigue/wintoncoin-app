'use strict';
const {expect}=require('chai');
const {ethers,artifacts}=require('hardhat');
const {time,loadFixture}=require('@nomicfoundation/hardhat-network-helpers');
const U=1000000n, DAY=86400, BASE=30*DAY;

async function fixture() {
  expect((await ethers.provider.getNetwork()).chainId).eq(1337n);
  const [owner, guardian, alice, bob, carol, treasury, relayer, outsider] = await ethers.getSigners();
  const modes = await (await ethers.getContractFactory('ProtocolModeController')).deploy(guardian.address);
  const risk = await (await ethers.getContractFactory('RiskRegistry')).deploy(owner.address);
  const config = await (await ethers.getContractFactory('ProtocolConfig')).deploy(1_000n * U, BASE, 500);
  const authorization = await (await ethers.getContractFactory('PaymentAuthorization')).deploy();
  const ledger = await (await ethers.getContractFactory('CommitmentLedger')).deploy();
  const blue = await (await ethers.getContractFactory('BlueTokenV6')).deploy(risk.target);
  const red = await (await ethers.getContractFactory('RedTokenV6')).deploy();
  const pairs = await (await ethers.getContractFactory('PairedSupplyController'))
    .deploy(blue.target, red.target, modes.target);
  const vault = await (await ethers.getContractFactory('ProtocolTreasuryV6')).deploy(blue.target);
  const engine = await (await ethers.getContractFactory('PaymentEngine')).deploy(
    modes.target, risk.target, config.target, authorization.target, ledger.target,
    pairs.target, blue.target, red.target, vault.target
  );
  await blue.setSupplyController(pairs.target);
  await red.setSupplyController(pairs.target);
  await authorization.setPaymentEngine(engine.target);
  await ledger.setPaymentEngine(engine.target);
  await pairs.setOperator(engine.target, true);
  for (const user of [owner, alice, bob, carol, treasury, relayer]) {
    await risk.setProfile(user.address, true, 10_000n * U, 3);
  }
  await modes.setMode(0);
  await vault.setCoreProtocol(engine.target);
  const sales = await (await ethers.getContractFactory('SaleTermsV61')).deploy(engine.target);
  await engine.setTermSales(sales.target);
  const extension = await (await ethers.getContractFactory('ExtensionManager'))
    .deploy(modes.target,risk.target,ledger.target,engine.target);
  await engine.setExtensionManager(extension.target);
  await extension.proposeOption(15*DAY,500,3,true);
  expect(await sales.enabled()).eq(false);
  await sales.proposeTermPolicy(relayer.address,0,10000,0,2000,ethers.ZeroAddress,false);
  await expect(sales.activatePolicy()).to.be.revertedWithCustomError(sales,'InvalidPolicy');
  await time.increase(2*DAY);
  await sales.activatePolicy();
  await extension.executeOption(15*DAY);
  await risk.setCreditLimit(alice.address,100n*U);
  return {alice,bob,carol,relayer,outsider,modes,risk,ledger,blue,red,engine,vault,sales,extension};
}

const schema={TermSale:[
  ['saleId','bytes32'],['buyer','address'],['seller','address'],['price','uint128'],
  ['buyerFeeBps','uint16'],['sellerFeeBps','uint16'],['extraDays','uint16'],
  ['baseDuration','uint48'],['deadline','uint256'],['agreementHash','bytes32'],
  ['policyVersion','uint256']
].map(([name,type])=>({name,type}))};

async function signed(f,overrides={},buyer=f.alice,seller=f.bob) {
  const domain={name:'WintonTermSale',version:'6.1',chainId:1337,verifyingContract:f.sales.target};
  const order={saleId:ethers.id('sale-1'),buyer:buyer.address,seller:seller.address,price:90n*U,
    buyerFeeBps:500,sellerFeeBps:await f.sales.sellerFeeBps(),extraDays:30,baseDuration:BASE,
    deadline:(await time.latest())+DAY,agreementHash:ethers.id('consent-v1'),
    policyVersion:await f.sales.policyVersion(),...overrides};
  const digest=ethers.TypedDataEncoder.hash(domain,schema,order);
  expect(await f.sales.digest(order)).eq(digest);
  const buyerSig=await buyer.signTypedData(domain,schema,order);
  const sellerSig=await seller.signTypedData(domain,schema,order);
  const settle=(reserved=0n,reservedTerm=0n)=>f.sales.connect(f.relayer)
    .settle(order,buyerSig,sellerSig,reserved,reservedTerm);
  return {order,buyerSig,sellerSig,digest,settle};
}
async function balanced(f) {
  expect(await f.blue.totalSupply()).eq(await f.red.totalSupply());
  for(const a of [f.alice.address,f.bob.address,f.vault.target,f.carol.address])
    expect(await f.red.balanceOf(a)).eq(await f.ledger.outstanding(a));
}
async function buy(f,overrides) {
  const sale=await signed(f,overrides);
  const receipt=await (await sale.settle()).wait();
  const event=receipt.logs.find(x=>x.fragment?.name==='TermSaleSettled');
  expect(event.args.digest).eq(sale.digest);
  expect(await f.sales.consumed(sale.order.saleId)).eq(true);
  await balanced(f);
  return {receipt,...sale,id:event.args.lotId,at:Number(event.args.parkingAt),due:Number(event.args.dueAt)};
}

describe('Demo V6.1 · Compras a plazo con doble consentimiento',function(){
  this.timeout(90000);
  for(const route of [true,false]) it('venta ordinaria mixta, dos firmas, capacidad neta y reserva '+route,async()=>{
    const f=await loadFixture(fixture);
    expect(await f.blue.name()).eq('BLUE Token');
    expect(await f.red.name()).eq('RED Commitment Token');
    const reserve=await (await ethers.getContractFactory('MockSignatureWallet')).deploy(f.carol.address);
    if(route)await f.sales.proposeTermPolicy(f.relayer.address,400,10000,200,2000,reserve.target,true);
    else await f.sales.proposePolicy(f.relayer.address,400,10000);
    await time.increase(2*DAY);
    await f.sales.activatePolicy();
    await f.engine.connect(f.carol).processPayment(f.alice.address,20n*U);
    const split=[20n*U,await f.engine.paymentStateHash(f.alice.address),ethers.id('terms')];
    const agreementHash=ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32','uint256','bytes32','bytes32'],
      [ethers.id('SaleSplit(uint256 blueAmount,bytes32 payerStateHash,bytes32 termsHash)'),...split]));
    expect(await f.sales.saleAgreement(split)).eq(agreementHash);
    const sale=await signed(f,{price:100n*U,extraDays:0,agreementHash});
    const run=(hold,s=split,sig=sale.sellerSig)=>f.sales.connect(f.relayer).settleSale(
      sale.order,sale.buyerSig,sig,s,hold);
    await expect(sale.settle()).revertedWithCustomError(f.sales,'InvalidSale');
    await expect(run(0,[0,...split.slice(1)])).revertedWithCustomError(f.sales,'InvalidSale');
    await expect(run(0,split,'0x')).revertedWithCustomError(f.sales,'InvalidConsent');
    await expect(run(15n*U+1n)).revertedWithCustomError(f.engine,'InsufficientCapacity');
    expect(await f.sales.consumed(sale.order.saleId)).eq(false);
    const receipt=await (await run(15n*U)).wait();
    console.log('Gas venta mixta ordinaria',receipt.gasUsed.toString());
    const e=receipt.logs.find(x=>x.fragment?.name==='SaleSettled').args;
    expect(e.digest).eq(sale.digest);
    expect(e.total).eq(105n*U);
    expect(e.buyerFee).eq(5n*U);
    expect(e.sellerFee).eq(4n*U);
    expect(e.sellerNet).eq(96n*U);
    expect(e.blueAmount).eq(20n*U);
    expect(await f.sales.termUsed(f.alice.address)).eq(0);
    expect(await f.engine.isTermSale(e.lotId)).eq(false);
    expect(await f.blue.strictLockedBalanceOf(f.bob.address)).eq(0);
    expect(await f.blue.availableBalanceOf(f.bob.address)).eq(0);
    expect(await f.blue.eligibleBalanceOf(f.bob.address)).eq(96n*U);
    const destination=receipt.logs.find(x=>x.fragment?.name==='SellerFeeDistributed').args;
    expect(destination.destination).eq(route?reserve.target:f.vault.target);
    expect(destination.amount).eq(4n*U);
    expect(await f.blue.balanceOf(f.vault.target)).eq((route?6n:10n)*U);
    expect(await f.blue.eligibleBalanceOf(reserve.target)).eq(route?4n*U:0n);
    expect(await f.blue.availableBalanceOf(reserve.target)).eq(0n);
    expect(await f.red.balanceOf(f.alice.address)).eq(85n*U);
    await expect(run(0)).reverted;
    await expect((await signed(f,{buyerFeeBps:route?700:500})).settle()).revertedWithCustomError(f.sales,'InvalidSale');
    await balanced(f);
    await time.increase(BASE);
    expect(await f.blue.availableBalanceOf(f.bob.address)).eq(96n*U);
    expect(await f.blue.availableBalanceOf(reserve.target)).eq(route?4n*U:0n);
  });
  it('la comisión del vendedor no se descuenta de un trabajo ni se aplica sin consentimiento',async()=>{
    const f=await loadFixture(fixture);
    await f.sales.proposePolicy(f.relayer.address,400,10000);
    await time.increase(2*DAY);
    await f.sales.activatePolicy();
    await expect(f.engine.connect(f.relayer).processSale(f.alice.address,f.bob.address,10n*U,0,400000,0,f.vault.target))
      .revertedWithCustomError(f.engine,'InvalidContract');
    const split=[0,await f.engine.paymentStateHash(f.alice.address),ethers.id('terms')];
    const sale=await signed(f,{extraDays:0,agreementHash:await f.sales.saleAgreement(split)});
    await f.engine.connect(f.alice).processPayment(f.bob.address,10n*U);
    expect(await f.blue.balanceOf(f.bob.address)).eq(10n*U);
    await expect(f.sales.connect(f.relayer).settleSale(sale.order,sale.buyerSig,sale.sellerSig,split,0))
      .revertedWithCustomError(f.sales,'InvalidConsent');
    await balanced(f);
  });
  it('libera el cupo a plazo solo al vencimiento cubierto y conserva el respaldo tras reutilizarlo',async()=>{
    const f=await loadFixture(fixture);
    const deploy=async(name,...args)=>(await ethers.getContractFactory(name)).deploy(...args);
    const token=await deploy('MockERC20','USDT','USDT',6);
    const config=await deploy('ExchangeConfig',f.carol.address,500);
    const book=await deploy('FifoOrderBook');
    const custody=await deploy('ExchangeCustody',f.blue.target,token.target);
    const adapter=await deploy('AmortizationAdapter',f.modes.target,book.target,custody.target);
    const router=await deploy('ExchangeRouter',f.modes.target,f.risk.target,book.target,custody.target,config.target,adapter.target);
    const vault=await deploy('CollateralVaultV6',token.target,f.modes.target,f.risk.target,f.engine.target,router.target,adapter.target,custody.target);
    await f.blue.setExchange(custody.target);
    await f.engine.setCollateralVault(vault.target);
    await book.setRouter(router.target);
    await custody.setIntegration(router.target,config.target);
    await adapter.setIntegration(router.target,vault.target);
    await f.risk.setProfile(vault.target,true,0,3);
    await token.mint(f.alice.address,100n*U);
    await token.connect(f.alice).approve(vault.target,100n*U);
    const {due}=await buy(f);
    const a=f.alice.address;
    await time.increaseTo(due);
    const second=await signed(f,{saleId:ethers.id('second')});
    await expect(second.settle()).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    expect(await f.sales.termUsed(a)).eq(94500000n);
    await vault.connect(f.alice).depositAndCreateAmortizationOrder(99473684n);
    expect(await f.sales.termUsed(a)).eq(0);
    await second.settle();
    expect(await f.sales.termUsed(a)).eq(94500000n);
    expect(await f.red.balanceOf(a)).eq(189n*U);
    await expect(router.connect(f.alice).cancelOrder(1)).to.be.reverted;
    await balanced(f);
  });
  for (const route of [true,false]) it('5% + 2% por período, vendedor 4%, reserva '+route,async()=>{
    const f=await loadFixture(fixture);
    const reserve=await (await ethers.getContractFactory('MockSignatureWallet')).deploy(f.carol.address);
    await f.risk.setCreditLimit(f.alice.address,111n*U);
    const args=[f.relayer.address,400,10000,200,2000,reserve.target,route];
    await expect(f.sales.connect(f.bob).proposeTermPolicy(...args)).to.be.reverted;
    await f.sales.proposeTermPolicy(...args);
    await time.increase(2*DAY);
    await f.sales.activatePolicy();
    for(let n=1;n<=6;n++)expect(await f.sales.extraRate(30*n)).eq(200*n);
    const data={price:100n*U,extraDays:90,buyerFeeBps:1100};
    const stale=await signed(f,{...data,buyerFeeBps:500});
    await expect(stale.settle()).to.be.revertedWithCustomError(f.sales,'InvalidPolicy');
    const {receipt,order,at,due}=await buy(f,data);
    const distributed=receipt.logs.find(x=>x.fragment?.name==='TermFeeDistributed').args;
    expect(distributed.destination).eq(f.vault.target);
    const sellerFee=receipt.logs.find(x=>x.fragment?.name==='SellerFeeDistributed').args;
    expect(sellerFee.destination).eq(route?reserve.target:f.vault.target);
    expect(sellerFee.amount).eq(4n*U);
    expect(sellerFee.saleId).eq(order.saleId);
    expect(distributed.amount).eq(6n*U);
    expect(distributed.extraBps).eq(600);
    expect(distributed.saleId).eq(order.saleId);
    expect(await f.red.totalSupply()).eq(111n*U);
    const expected=[[reserve.target,route?4n:0n],[f.bob.address,96n],[f.vault.target,route?11n:15n]];
    for(const [a,x] of expected)expect(await f.blue.strictLockedBalanceOf(a)).eq(x*U);
    await time.increaseTo(at);
    for(const [a,x] of expected){
      expect(await f.blue.eligibleBalanceOf(a)).eq(x*U);
      expect(await f.blue.availableBalanceOf(a)).eq(0);
    }
    await time.increaseTo(due);
    for(const [a,x] of expected)expect(await f.blue.availableBalanceOf(a)).eq(x*U);
    console.log('Gas, reserva '+route,receipt.gasUsed.toString());
  });
  it('limita el extra y redondea cada concepto una sola vez sin perder micros',async()=>{
    const f=await loadFixture(fixture);
    const propose=(rate,max,dest,route)=>f.sales.proposeTermPolicy(f.relayer.address,400,10000,rate,max,dest,route);
    for(const args of [[200,2001,ethers.ZeroAddress,false],[200,100,ethers.ZeroAddress,false],
      [200,2000,f.vault.target,true],[200,2000,ethers.ZeroAddress,true],[200,2000,f.bob.address,true]])
      await expect(propose(...args)).to.be.revertedWithCustomError(f.sales,'InvalidPolicy');
    await propose(200,700,ethers.ZeroAddress,false);
    await time.increase(2*DAY);
    await f.sales.activatePolicy();
    const info=await signed(f,{price:1000019n,extraDays:180,buyerFeeBps:1200});
    const q=await f.sales.quote(info.order);
    expect(q.total).eq(1120020n);
    expect(q.net).eq(960019n);
    expect(q.treasury).eq(160001n);
    await info.settle();
    expect(await f.blue.totalSupply()).eq(q.total);
    await balanced(f);
  });
  it('precio + comisión, oferta íntegra y dos bloqueos de 30 + 30 días',async()=>{
    const f=await loadFixture(fixture);
    const {receipt,at,due,id}=await buy(f);
    const start=(await ethers.provider.getBlock(receipt.blockNumber)).timestamp;
    expect(at).eq(start+BASE);
    expect(due).eq(start+2*BASE);
    expect(await f.red.balanceOf(f.alice.address)).eq(94500000n);
    expect((await f.ledger.lot(f.alice.address,id)).dueAt).eq(due);
    expect(await f.ledger.dueThrough(f.alice.address,due-1)).eq(0);
    expect(await f.ledger.dueThrough(f.alice.address,due)).eq(94500000n);
    const accounts=[[f.bob.address,90n*U],[f.vault.target,4500000n]];
    await time.increaseTo(at-1);
    for(const [a,amount] of accounts){
      expect(await f.blue.balanceOf(a)).eq(amount);
      expect(await f.blue.strictLockedBalanceOf(a)).eq(amount);
      expect(await f.blue.eligibleBalanceOf(a)).eq(0);
    }
    await time.increaseTo(at);
    for(const [a,amount] of accounts){
      expect(await f.blue.eligibleBalanceOf(a)).eq(amount);
      expect(await f.blue.availableBalanceOf(a)).eq(0);
    }
    await time.increaseTo(due-1);
    expect(await f.ledger.matured(f.alice.address)).eq(0);
    await time.increaseTo(due);
    expect(await f.ledger.matured(f.alice.address)).eq(94500000n);
    for(const [a,amount] of accounts) expect(await f.blue.availableBalanceOf(a)).eq(amount);
    console.log('TermSale gas, primera compra',receipt.gasUsed.toString());
  });
  it('exige ambas firmas sobre las mismas condiciones, liquidador autorizado y ejecución única',async()=>{
    const f=await loadFixture(fixture);
    const {order,buyerSig,sellerSig,settle}=await signed(f);
    const run=(o,b,s)=>f.sales.connect(f.relayer).settle(o,b,s,0,0);
    await expect(f.sales.connect(f.alice).settle(order,buyerSig,sellerSig,0,0)).to.be.revertedWithCustomError(f.sales,'Closed');
    for(const args of [[order,buyerSig,'0x'],[order,'0x',sellerSig],[order,sellerSig,buyerSig],
      [{...order,extraDays:60},buyerSig,sellerSig],[{...order,agreementHash:ethers.id('new')},buyerSig,sellerSig]])
      await expect(run(...args)).to.be.revertedWithCustomError(f.sales,'InvalidConsent');
    expect(await f.sales.consumed(order.saleId)).eq(false);
    await settle();
    await expect(settle()).to.be.revertedWithCustomError(f.sales,'InvalidSale');
    expect(await f.blue.totalSupply()).eq(94500000n);
    await balanced(f);
  });
  it('respeta KYC de comprador y vendedor, modo y prohibición de autocompra',async()=>{
    const f=await loadFixture(fixture);
    // A positive limit isolates KYC from the earlier capacity check.
    await f.risk.setCreditLimit(f.outsider.address,100n*U);
    for (const [a,b] of [[f.outsider,f.bob],[f.alice,f.outsider]]){
      const s=await signed(f,{},a,b);
      await expect(s.settle()).to.be.revertedWithCustomError(f.engine,'KycNotVerified');
    }
    const own=await signed(f,{},f.alice,f.alice);
    await expect(own.settle()).to.be.revertedWithCustomError(f.sales,'InvalidSale');
    const s=await signed(f);
    await f.modes.setMode(1);
    await expect(s.settle()).to.be.revertedWithCustomError(f.engine,'NotNormal');
    expect(await f.sales.consumed(s.order.saleId)).eq(false);
    expect(await f.blue.totalSupply()).eq(0);
  });
  it('no suma BLUE propios al límite ni reutiliza la capacidad ocupada por reservas',async()=>{
    const f=await loadFixture(fixture);
    await f.engine.connect(f.carol).processPayment(f.alice.address,200n*U);
    const large=await signed(f,{price:100n*U});
    await expect(large.settle()).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    const s=await signed(f);
    await expect(s.settle(5500001n,0n)).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    await expect(s.settle(0n,1n)).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    await s.settle(5500000n,5500000n);
    expect(await f.blue.balanceOf(f.alice.address)).eq(200n*U);
    expect(await f.sales.termUsed(f.alice.address)).eq(94500000n);
    await balanced(f);
  });
  it('la amortización inmediata libera capacidad general y conserva el cupo especial hasta el día 30',async()=>{
    const f=await loadFixture(fixture), a=f.alice.address;
    await f.engine.connect(f.carol).processPayment(a,200n*U);
    const {at}=await buy(f);
    const before=await f.blue.totalSupply();
    await f.engine.connect(f.alice).amortizeWithBlue(94500000n);
    expect(await f.blue.totalSupply()).eq(before-94500000n);
    expect(await f.red.balanceOf(a)).eq(0);
    expect(await f.sales.termUsed(a)).eq(94500000n);
    await f.engine.connect(f.alice).processPayment(f.bob.address,10n*U);
    const next=await signed(f,{saleId:ethers.id('sale-2'),price:50n*U});
    await expect(next.settle()).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    await time.increaseTo(at);
    expect(await f.sales.termUsed(a)).eq(0);
    await buy(f,{saleId:next.order.saleId,price:50n*U});
    expect(await f.sales.termUsed(a)).eq(52500000n);
  });
  it('mantiene RED parcial hasta el vencimiento y no duplica quema al reintentar',async()=>{
    const f=await loadFixture(fixture), a=f.alice.address;
    await f.engine.connect(f.carol).processPayment(a,100n*U);
    const {at,due}=await buy(f);
    await f.engine.connect(f.alice).amortizeWithBlue(40n*U);
    await time.increaseTo(at);
    expect(await f.sales.termUsed(a)).eq(54500000n);
    await f.engine.settleMatured(a);
    expect(await f.red.balanceOf(a)).eq(54500000n);
    await time.setNextBlockTimestamp(due);
    await f.engine.settleMatured(a);
    expect(await f.blue.balanceOf(a)).eq(5500000n);
    expect(await f.sales.termUsed(a)).eq(0);
    await f.engine.settleMatured(a);
    expect(await f.blue.balanceOf(a)).eq(5500000n);
    await balanced(f);
  });
  it('impide prórrogas tanto antes como después del bloqueo',async()=>{
    const f=await loadFixture(fixture);
    const {at,due,id}=await buy(f);
    for(const when of [at-1,at+1]){
      await time.increaseTo(when);
      await expect(f.extension.quoteExtension(f.alice.address,id,15*DAY)).to.be.revertedWithCustomError(f.extension,'InvalidLot');
      await expect(f.extension.connect(f.alice).requestExtension(id,15*DAY,4500000n,due+15*DAY,due)).to.be.revertedWithCustomError(f.extension,'InvalidLot');
    }
  });
  it('no quema BLUE del vendedor hasta habilitar el parking y protege la comisión de Tesorería',async()=>{
    const f=await loadFixture(fixture), a=f.bob.address;
    await f.engine.connect(f.bob).processPayment(f.carol.address,10n*U);
    const {at}=await buy(f);
    await expect(f.engine.connect(f.bob).amortizeWithBlue(U)).to.be.revertedWithCustomError(f.engine,'InsufficientBlue');
    await expect(f.engine.connect(f.bob).processMixedPayment(f.carol.address,U,U)).to.be.revertedWithCustomError(f.engine,'InsufficientBlue');
    const leaf=ethers.keccak256(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint256','address','uint256','address','uint256'],
      [1337,f.vault.target,(await f.vault.rewardEpoch())+1n,f.carol.address,U])));
    await f.vault.setMerkleRoot(leaf);
    await expect(f.vault.connect(f.carol).claimBoosterReward(U,[])).to.be.revertedWith('Treasury: Insufficient BLUE liquidity in treasury');
    await time.increaseTo(at-1);
    expect(await f.engine.settleMatured.staticCall(a)).eq(0);
    await time.increaseTo(at);
    await f.engine.settleMatured(a);
    expect(await f.red.balanceOf(a)).eq(0);
    expect(await f.blue.balanceOf(a)).eq(79500000n);
    await f.vault.connect(f.carol).claimBoosterReward(U,[]);
    await balanced(f);
  });
  it('separa las comisiones, exige nueva firma si cambia política y calcula el cupo parcial',async()=>{
    const f=await loadFixture(fixture);
    const old=await signed(f,{deadline:(await time.latest())+10*DAY});
    await f.sales.proposePolicy(f.relayer.address,200,5000);
    await time.increase(2*DAY);
    await f.sales.activatePolicy();
    await expect(old.settle()).to.be.revertedWithCustomError(f.sales,'InvalidPolicy');
    const q=await signed(f,{price:40n*U});
    await expect(q.settle(10n*U,10n*U)).to.be.revertedWithCustomError(f.sales,'CapacityExceeded');
    await q.settle(10n*U,8n*U);
    expect(await f.blue.balanceOf(f.bob.address)).eq(39200000n);
    expect(await f.blue.balanceOf(f.vault.target)).eq(2800000n);
    expect(await f.red.totalSupply()).eq(42n*U);
    await balanced(f);
  });
  it('seis plazos en orden inverso, vencimientos por fecha y amortización FIFO',async()=>{
    const f=await loadFixture(fixture);
    const a=f.alice.address,b=f.bob.address;
    await f.engine.connect(f.carol).processPayment(a,20n*U);
    const orders=[];
    for(const extraDays of [180,150,120,90,60,30]){
      orders.push(await buy(f,{saleId:ethers.id('d'+extraDays),price:10n*U,extraDays}));
    }
    expect(await f.blue.strictLockedBalanceOf(b)).eq(60n*U);
    expect(await f.ledger.firstLotId(a)).eq(orders[5].id);
    await f.engine.connect(f.alice).amortizeWithBlue(10500000n);
    expect(await f.ledger.firstLotId(a)).eq(orders[4].id);
    expect(await f.sales.termUsed(a)).eq(63n*U);
    let remaining=60n*U;
    for (const {at} of orders.reverse()){
      await time.increaseTo(at-1);
      expect(await f.blue.strictLockedBalanceOf(b)).eq(remaining);
      await time.increaseTo(at);
      remaining-=10n*U;
      expect(await f.blue.strictLockedBalanceOf(b)).eq(remaining);
      expect(await f.sales.termUsed(a)).eq(52500000n);
    }
    await balanced(f);
  });
  it('la suspensión detiene nuevas ventas sin cambiar lotes ya firmados y liquidados',async()=>{
    const f=await loadFixture(fixture);
    const {at}=await buy(f,{price:10n*U});
    const second=await signed(f,{saleId:ethers.id('sale-2'),price:10n*U});
    await f.sales.suspend();
    await expect(second.settle()).to.be.revertedWithCustomError(f.sales,'Closed');
    expect(await f.blue.strictLockedBalanceOf(f.bob.address)).eq(10n*U);
    await time.increaseTo(at);
    expect(await f.blue.eligibleBalanceOf(f.bob.address)).eq(10n*U);
    await balanced(f);
  });
  it('verifica tamaño real del código de cada contrato modificado',async()=>{
    for(const name of ['SaleTermsV61','BlueTokenV6','PaymentEngine','ExtensionManager','CommitmentLedger','PairedSupplyController','ProtocolTreasuryV6']){
      const bytes=((await artifacts.readArtifact(name)).deployedBytecode.length-2)/2;
      console.log(name,bytes);
      expect(bytes,name).lte(18000);
    }
  });
});
