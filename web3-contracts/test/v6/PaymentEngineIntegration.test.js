const { expect } = require('chai');
const { ethers, artifacts } = require('hardhat');
const { loadFixture, time } = require('@nomicfoundation/hardhat-network-helpers');

const U = 1_000_000n;
const paymentTypes = {
  Payment: [
    { name: 'payer', type: 'address' }, { name: 'payee', type: 'address' },
    { name: 'amount', type: 'uint256' }, { name: 'blueAmount', type: 'uint256' },
    { name: 'redAmount', type: 'uint256' }, { name: 'feeBps', type: 'uint16' },
    { name: 'duration', type: 'uint48' }, { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }, { name: 'agreementHash', type: 'bytes32' },
    { name: 'payerStateHash', type: 'bytes32' },
  ],
};

async function fixture(institutional = false) {
  const [owner, guardian, alice, bob, carol, treasury, relayer, outsider] = await ethers.getSigners();
  const modes = await (await ethers.getContractFactory('ProtocolModeController')).deploy(guardian.address);
  const risk = await (await ethers.getContractFactory('RiskRegistry')).deploy(owner.address);
  const config = await (await ethers.getContractFactory('ProtocolConfig')).deploy(1_000n * U, 30 * 86400, 500);
  const authorization = await (await ethers.getContractFactory('PaymentAuthorization')).deploy();
  const ledger = await (await ethers.getContractFactory('CommitmentLedger')).deploy();
  const blue = await (await ethers.getContractFactory('BlueTokenV6')).deploy(risk.target);
  const red = await (await ethers.getContractFactory('RedTokenV6')).deploy();
  const pairs = await (await ethers.getContractFactory('PairedSupplyController'))
    .deploy(blue.target, red.target, modes.target);
  const vault = institutional ? await (await ethers.getContractFactory('ProtocolTreasuryV6')).deploy(blue.target) : null;
  const engine = await (await ethers.getContractFactory('PaymentEngine')).deploy(
    modes.target, risk.target, config.target, authorization.target, ledger.target,
    pairs.target, blue.target, red.target, vault?.target || treasury.address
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
  return { owner, guardian, alice, bob, carol, treasury, relayer, outsider, modes, risk,
    config, authorization, ledger, blue, red, pairs, engine, vault };
}

describe('V6 modular: PaymentEngine y ExtensionManager', function () {
  // Characterize V6 before adding the per-sale term and treasury lock in V6.1.
  for (const [prior,total,contribution,remaining] of [[0,120,100,20],[0,200,100,100],[50,120,100,70],[0,100,100,0],[50,100,100,50]]) {
    it(`V6 liquidación inmediata: previo ${prior}, total ${total}, aporte ${contribution}`, async()=>{
      const {alice,bob,carol,engine,blue,red,ledger,config,risk}=await loadFixture(fixture);
      await config.proposeConfig(1000n*U,30*86400,0);
      await time.increase(48*3600+1);
      await config.executeConfig();
      await risk.setCreditLimit(alice.address,100n*U);
      if(prior)await engine.connect(alice).processPayment(carol.address,BigInt(prior)*U);
      await engine.connect(bob).processPayment(alice.address,BigInt(contribution)*U);
      expect(await blue.lockedBalanceOf(alice.address)).eq(BigInt(contribution)*U);
      const previousSupply=await blue.totalSupply();
      const receipt=await (await engine.connect(alice).processMixedPayment(carol.address,BigInt(total)*U,BigInt(contribution)*U)).wait();
      const evt=receipt.logs.map(l=>{try{return engine.interface.parseLog(l);}catch{return null;}}).find(l=>l?.name==='PaymentProcessed');
      const lot=await ledger.lot(alice.address,evt.args.lotId);
      expect(lot.amount).eq(BigInt(remaining)*U);
      expect(await ledger.outstanding(alice.address)).eq(BigInt(remaining)*U);
      expect(await red.balanceOf(alice.address)).eq(BigInt(remaining)*U);
      expect(await blue.balanceOf(alice.address)).eq(0n);
      expect(await blue.totalSupply()).eq(previousSupply+BigInt(total-contribution)*U);
      expect(await blue.totalSupply()).eq(await red.totalSupply());
      console.log('V6 immediate',prior,total,remaining,receipt.gasUsed.toString());
    });
  }
  it('tesorería vinculada sin KYC ni crédito recibe comisión y paga sin deuda', async () => {
    const {engine,vault,risk,blue,red,ledger,alice,bob,carol,outsider}=await fixture(true);
    await expect(engine.connect(alice).processPayment(bob.address,100n*U)).to.be.revertedWithCustomError(engine,'InvalidContract');
    await vault.setCoreProtocol(engine.target);
    expect(await engine.linkedTreasury()).eq(true);
    await expect(engine.connect(outsider).processPayment(bob.address,U)).to.be.revertedWithCustomError(engine,'KycNotVerified');
    await expect(engine.connect(alice).processPayment(outsider.address,U)).to.be.revertedWithCustomError(engine,'KycNotVerified');
    await engine.connect(alice).processPayment(bob.address,100n*U);
    expect(await blue.balanceOf(vault.target)).eq(5n*U);
    const claim=async (account,amount)=>{
      const leaf=ethers.keccak256(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint256','address','uint256','address','uint256'],
        [1337,vault.target,(await vault.rewardEpoch())+1n,account.address,amount])));
      await vault.setMerkleRoot(leaf);
      return vault.connect(account).claimBoosterReward(amount,[]);
    };
    await expect(claim(outsider,U)).to.be.revertedWithCustomError(engine,'KycNotVerified');
    await expect(claim(carol,5n*U)).to.be.revertedWithCustomError(engine,'InsufficientBlue');
    await claim(carol,U);
    expect(await blue.balanceOf(carol.address)).eq(U);
    expect(await blue.balanceOf(vault.target)).eq(4n*U);
    expect(await risk.isKYCVerified(vault.target)).eq(false);
    expect(await risk.creditLimit(vault.target)).eq(0);
    expect(await ledger.outstanding(vault.target)).eq(0);
    expect(await red.balanceOf(vault.target)).eq(0);
    expect(await blue.totalSupply()).eq(await red.totalSupply());
  });
  it('pago normal emite BLUE/RED 1:1, cobra comisión y registra un único lote', async () => {
    const f = await loadFixture(fixture);
    await f.engine.connect(f.alice).processPayment(f.bob.address, 100n * U);
    expect(await f.red.balanceOf(f.alice.address)).eq(105n * U);
    expect(await f.blue.balanceOf(f.bob.address)).eq(100n * U);
    expect(await f.blue.balanceOf(f.treasury.address)).eq(5n * U);
    expect(await f.ledger.outstanding(f.alice.address)).eq(105n * U);
    expect(await f.blue.totalSupply()).eq(await f.red.totalSupply());
  });

  it('pago mixto quema BLUE/RED y solo conserva el RED residual', async () => {
    const f = await loadFixture(fixture);
    await f.engine.connect(f.carol).processPayment(f.alice.address, 30n * U);
    await f.engine.connect(f.alice).processMixedPayment(f.bob.address, 100n * U, 30n * U);
    expect(await f.red.balanceOf(f.alice.address)).eq(75n * U);
    expect(await f.ledger.outstanding(f.alice.address)).eq(75n * U);
    expect(await f.blue.balanceOf(f.alice.address)).eq(0);
    expect(await f.blue.totalSupply()).eq(await f.red.totalSupply());
  });

  it('firma EIP-712 fija modalidad, estado y nonce antes de ejecutar', async () => {
    const f = await loadFixture(fixture);
    const payment = {
      payer: f.alice.address, payee: f.bob.address, amount: 20n * U,
      blueAmount: 0, redAmount: 21n * U, feeBps: 500, duration: 30 * 86400,
      nonce: 0, deadline: (await time.latest()) + 900,
      agreementHash: ethers.id('v6-terms'), payerStateHash: await f.engine.paymentStateHash(f.alice.address),
    };
    const network = await ethers.provider.getNetwork();
    const domain = { name: 'WintonPayment', version: '6', chainId: network.chainId,
      verifyingContract: f.authorization.target };
    const signature = await f.alice.signTypedData(domain, paymentTypes, payment);
    await f.engine.connect(f.relayer).processAuthorizedPayment(payment, signature);
    expect(await f.red.balanceOf(f.alice.address)).eq(21n * U);
    await expect(f.engine.connect(f.relayer).processAuthorizedPayment(payment, signature))
      .to.be.revertedWithCustomError(f.engine, 'AuthorizationStateChanged');
  });

  it('falla cerrado por KYC, capacidad y modo Prelanzamiento', async () => {
    const f = await loadFixture(fixture);
    await f.risk.setProfile(f.alice.address, true, 10n * U, 3);
    await expect(f.engine.connect(f.alice).processPayment(f.bob.address, 20n * U))
      .to.be.revertedWithCustomError(f.engine, 'InsufficientCapacity');
    await f.risk.setProfile(f.alice.address, true, 10_000n * U, 3);
    await f.risk.setProfile(f.bob.address, false, 10_000n * U, 3);
    await expect(f.engine.connect(f.alice).processPayment(f.bob.address, U))
      .to.be.revertedWithCustomError(f.engine, 'KycNotVerified');
    await f.modes.setMode(1);
    await expect(f.engine.connect(f.alice).processPayment(f.treasury.address, U))
      .to.be.revertedWithCustomError(f.engine, 'NotNormal');
    expect(await f.blue.totalSupply()).eq(0);
    expect(await f.red.totalSupply()).eq(0);
  });

  it('Emergencia solo permite reducción pareada y Prelanzamiento la bloquea', async () => {
    const f = await loadFixture(fixture);
    await f.engine.connect(f.alice).processPayment(f.bob.address, 50n * U);
    await f.engine.connect(f.carol).processPayment(f.alice.address, 20n * U);
    await f.modes.setMode(2);
    await expect(f.engine.connect(f.alice).processPayment(f.bob.address, U))
      .to.be.revertedWithCustomError(f.engine, 'NotNormal');
    await f.engine.connect(f.alice).amortizeWithBlue(20n * U);
    expect(await f.red.balanceOf(f.alice.address)).eq(32_500_000n);
    expect(await f.ledger.outstanding(f.alice.address)).eq(32_500_000n);
    expect(await f.blue.totalSupply()).eq(await f.red.totalSupply());
    await f.modes.setMode(1);
    await expect(f.engine.connect(f.alice).amortizeWithBlue(U))
      .to.be.revertedWithCustomError(f.engine, 'ExitsNotAllowed');
  });

  it('prórroga timelocked aumenta RED y BLUE pareados sin interés sobre recargos', async () => {
    const f = await loadFixture(fixture);
    const extensions = await (await ethers.getContractFactory('ExtensionManager'))
      .deploy(f.modes.target, f.risk.target, f.ledger.target, f.engine.target);
    await f.engine.setExtensionManager(extensions.target);
    await f.pairs.setOperator(extensions.target, false); // Manager never touches supply directly.
    await extensions.proposeOption(15 * 86400, 500, 3, true);
    await time.increase(48 * 3600);
    await extensions.executeOption(15 * 86400);
    await f.engine.connect(f.alice).processPayment(f.bob.address, 100n * U);
    const quote = await extensions.quoteExtension(f.alice.address, 1, 15 * 86400);
    await extensions.connect(f.alice).requestExtension(
      1, 15 * 86400, quote.fee, quote.newDueAt, (await time.latest()) + 900
    );
    expect(quote.fee).eq(5n * U);
    expect(await f.red.balanceOf(f.alice.address)).eq(110n * U);
    expect(await f.ledger.outstanding(f.alice.address)).eq(110n * U);
    expect(await f.blue.totalSupply()).eq(await f.red.totalSupply());
  });

  it('PaymentEngine y ExtensionManager quedan debajo de 18.000 bytes', async () => {
    for (const name of ['PaymentEngine', 'ExtensionManager']) {
      const artifact = await artifacts.readArtifact(name);
      const bytes = (artifact.deployedBytecode.length - 2) / 2;
      expect(bytes, `${name}: ${bytes}`).lessThan(18_000);
    }
  });
});
