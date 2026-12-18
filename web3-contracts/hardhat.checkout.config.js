// Isolated EIP-712 domain, no remote networks, fork or external signer.
require('@nomicfoundation/hardhat-ethers');
require('@nomicfoundation/hardhat-chai-matchers');
module.exports={
  defaultNetwork:'hardhat',networks:{hardhat:{chainId:11155420,allowUnlimitedContractSize:false,
    initialDate:new Date(Date.now()-3*86400000).toISOString()}},
  solidity:{version:'0.8.24',settings:{optimizer:{enabled:true,runs:200}}},
  paths:{cache:'./cache-v6',artifacts:'./artifacts-v6'}
};
