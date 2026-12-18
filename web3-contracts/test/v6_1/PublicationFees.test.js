'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {expect} = require('chai');
const {ethers} = require('hardhat');
const solc = require('solc');

describe('Demo V6.1 publication fees', function () {
  let calculator;
  const rates = [500,200,100,300];
  before(async function () {
    expect((await ethers.provider.getNetwork()).chainId).to.equal(1337n);
    const content = fs.readFileSync(path.join(__dirname, '../../contracts/v6_1/PublicationFees.sol'), 'utf8') + `
      contract FeeHarness {
        function quote(PublicationFees.Category c, uint256 amount, PublicationFees.Rates calldata rates)
          external pure returns (PublicationFees.Quote memory) {
          return PublicationFees.quote(c, amount, rates);
        }
        function initial() external pure returns (PublicationFees.Rates memory) {
          return PublicationFees.initial(500, 100, 300);
        }
      }`;
    const built = JSON.parse(solc.compile(JSON.stringify({
      language:'Solidity', sources:{'Fees.sol':{content}},
      settings:{optimizer:{enabled:true,runs:200},evmVersion:'paris',outputSelection:{'*':{'*':['abi','evm.bytecode.object']}}}
    })));
    expect((built.errors||[]).filter(x=>x.severity==='error')).to.deep.equal([]);
    const harness=built.contracts['Fees.sol'].FeeHarness;
    const [actor]=await ethers.getSigners();
    calculator=await new ethers.ContractFactory(harness.abi,harness.evm.bytecode.object,actor).deploy();
    await calculator.waitForDeployment();
  });
  it('defaults the seller fee to four percent and preserves explicit zero', async function () {
    expect(Array.from(await calculator.initial())).to.deep.equal([500n,400n,100n,300n]);
    expect((await calculator.quote(1,100,[500,0,100,300])).publisherFee).eq(0);
  });
  it('preserves the worker amount, splits sale fees and prices donations separately', async function () {
    const u=1000000n;
    for (const [category, expected] of [[0,[5,0,105,100,5]],[1,[5,2,105,98,7]],[2,[1,3,101,97,4]]]) {
      expect(Array.from(await calculator.quote(category,100n*u,rates))).to.deep.equal(expected.map(x=>BigInt(x)*u));
    }
  });
  it('conserves the split at rounding boundaries and the largest principal', async function () {
    for(const amount of [1n,19n,20n,49n,50n,2599999n,(1n<<128n)-1n]) {
      for(const category of [0,1,2]) {
        const q=await calculator.quote(category,amount,rates);
        expect(q.net+q.treasury).to.equal(q.total);
        expect(q.total-amount).to.equal(q.payerFee);
        expect(q.net).to.be.greaterThan(0n);
        if(category===0) expect(q.net).to.equal(amount);
      }
    }
    expect(Array.from(await calculator.quote(1,49n,rates))).to.deep.equal([2n,0n,51n,49n,2n]);
    expect(Array.from(await calculator.quote(2,100n,[500,200,0,0]))).to.deep.equal([0n,0n,100n,100n,0n]);
    expect(Array.from(await calculator.quote(1,100n,[1000,1000,0,0]))).to.deep.equal([10n,10n,110n,90n,20n]);
  });
  it('rejects unknown categories, invalid principals and out-of-range policy fields', async function () {
    await expect(calculator.quote(3,100n,rates)).to.be.reverted;
    for(const n of [0n,1n<<128n]) await expect(calculator.quote(1,n,rates)).to.be.revertedWithCustomError(calculator,'InvalidAmount');
    for(let i=0;i<4;i++) {
      const bad=rates.slice();
      bad[i]=1001;
      await expect(calculator.quote(1,100n,bad)).to.be.revertedWithCustomError(calculator,'InvalidRate');
    }
  });
});
