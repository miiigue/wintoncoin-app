const { expect } = require('chai');
const { ethers } = require('hardhat');

describe('V6: cambios independientes de perfil', function () {
  it('un cambio de límite preparado antes de revocar KYC conserva la revocación', async function () {
    const [owner, user, outsider] = await ethers.getSigners();
    const risk = await (await ethers.getContractFactory('RiskRegistry')).deploy(owner.address);
    await risk.setProfile(user.address, true, 0, 2);
    const prepared = risk.interface.encodeFunctionData('setCreditLimit', [user.address, 100000000n]);
    await risk.setKycStatus(user.address, false);
    await risk.setLevel(user.address, 3);
    await owner.sendTransaction({ to: risk.target, data: prepared });
    const profile = await risk.profile(user.address);
    expect(profile.kycVerified).eq(false);
    expect(profile.level).eq(3);
    expect(profile.creditLimit).eq(100000000n);
    await expect(risk.connect(outsider).setCreditLimit(user.address, 1)).to.be.revertedWithCustomError(risk, 'UnauthorizedRiskOperator');
    await expect(risk.connect(outsider).setKycStatus(user.address, true)).to.be.revertedWithCustomError(risk, 'UnauthorizedRiskOperator');
    await expect(risk.connect(outsider).setLevel(user.address, 1)).to.be.revertedWithCustomError(risk, 'UnauthorizedRiskOperator');
    await expect(risk.setLevel(user.address, 7)).to.be.revertedWithCustomError(risk, 'InvalidLevel');
    await expect(risk.setCreditLimit(ethers.ZeroAddress, 1)).to.be.revertedWithCustomError(risk, 'ZeroAddress');
  });
});
