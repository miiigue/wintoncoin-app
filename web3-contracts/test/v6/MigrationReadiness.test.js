const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

// These tests document the deployed design's migration boundary. They do not
// implement restoration and must never be used as evidence of a completed cutover.
describe('V6: límites verificables de transición de estado', function () {
  it('un registro nuevo no cambia el KYC consultado por el token existente', async function () {
    const [owner, alice] = await ethers.getSigners();
    const Risk = await ethers.getContractFactory('RiskRegistry');
    const oldRisk = await Risk.deploy(owner.address);
    const newRisk = await Risk.deploy(owner.address);
    const blue = await (await ethers.getContractFactory('BlueTokenV6')).deploy(oldRisk.target);
    await oldRisk.setProfile(alice.address, false, 0, 0);
    await newRisk.setProfile(alice.address, true, 100_000_000, 1);
    expect(await blue.riskRegistry()).eq(oldRisk.target);
    expect(await oldRisk.isKYCVerified(alice.address)).eq(false);
    expect(await newRisk.isKYCVerified(alice.address)).eq(true);
  });

  it('el ledger no admite sustituir su engine ni reconstruir vencimientos pasados', async function () {
    const [, alice] = await ethers.getSigners();
    const Harness = await ethers.getContractFactory('CoreEngineHarness');
    const oldEngine = await Harness.deploy();
    const newEngine = await Harness.deploy();
    const ledger = await (await ethers.getContractFactory('CommitmentLedger')).deploy();
    const auth = await (await ethers.getContractFactory('PaymentAuthorization')).deploy();
    await ledger.setPaymentEngine(oldEngine.target);
    await auth.setPaymentEngine(oldEngine.target);
    await expect(ledger.setPaymentEngine(newEngine.target)).revertedWithCustomError(ledger, 'EngineAlreadyLinked');
    await expect(auth.setPaymentEngine(newEngine.target)).revertedWithCustomError(auth, 'EngineAlreadyLinked');
    const dueAt = (await time.latest()) + 20;
    await oldEngine.create(ledger.target, alice.address, 1_000_000, dueAt, 0, 0);
    await time.increaseTo(dueAt + 1);
    const target = await (await ethers.getContractFactory('CommitmentLedger')).deploy();
    await target.setPaymentEngine(newEngine.target);
    await expect(newEngine.create(target.target, alice.address, 1_000_000, dueAt, 0, 0))
      .revertedWithCustomError(target, 'InvalidDueAt');
    expect(await ledger.outstanding(alice.address)).eq(1_000_000);
    expect(await target.outstanding(alice.address)).eq(0);
  });

  it('congelar impide acuñar o quemar incluso a un operador autorizado; no importa un snapshot', async function () {
    const [owner, alice, bob] = await ethers.getSigners();
    const risk = await (await ethers.getContractFactory('RiskRegistry')).deploy(owner.address);
    const modes = await (await ethers.getContractFactory('ProtocolModeController')).deploy(owner.address);
    const blue = await (await ethers.getContractFactory('BlueTokenV6')).deploy(risk.target);
    const red = await (await ethers.getContractFactory('RedTokenV6')).deploy();
    const pairs = await (await ethers.getContractFactory('PairedSupplyController')).deploy(blue.target, red.target, modes.target);
    const operator = await (await ethers.getContractFactory('PairedOperatorMock')).deploy();
    await blue.setSupplyController(pairs.target);
    await red.setSupplyController(pairs.target);
    await pairs.setOperator(operator.target, true);
    const releaseAt = (await time.latest()) + 86400;
    await expect(operator.mint(pairs.target, alice.address, bob.address, 1_000_000, releaseAt))
      .revertedWithCustomError(pairs, 'MintingNotAllowed');
    await modes.setMode(0);
    // Ordinary mint cannot reconstruct an already released historical parking
    // lot; the failed mint must also leave both supplies unchanged.
    await expect(operator.mint(pairs.target, alice.address, bob.address, 1_000_000, (await time.latest()) - 1))
      .revertedWithCustomError(blue, 'InvalidParking');
    expect(await blue.totalSupply()).eq(0);
    expect(await red.totalSupply()).eq(0);
    await operator.mint(pairs.target, alice.address, bob.address, 1_000_000, releaseAt);
    const replacement = await (await ethers.getContractFactory('PairedSupplyController')).deploy(blue.target, red.target, modes.target);
    await expect(blue.setSupplyController(replacement.target)).revertedWithCustomError(blue, 'SupplyControllerAlreadySet');
    await expect(red.setSupplyController(replacement.target)).revertedWithCustomError(red, 'SupplyControllerAlreadySet');
    await modes.setMode(1);
    await expect(operator.burn(pairs.target, alice.address, bob.address, 1_000_000))
      .revertedWithCustomError(pairs, 'BurningNotAllowed');
    expect(await blue.totalSupply()).eq(1_000_000);
    expect(await red.totalSupply()).eq(1_000_000);
    expect(await blue.balanceOf(bob.address)).eq(1_000_000);
    expect(await red.balanceOf(alice.address)).eq(1_000_000);
    // The frozen mode protects economic calls, not administrative profile setters.
    await risk.setCreditLimit(alice.address, 100_000_000);
    expect(await risk.creditLimit(alice.address)).eq(100_000_000);
  });
});
