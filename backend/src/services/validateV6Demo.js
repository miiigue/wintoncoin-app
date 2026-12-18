'use strict';

// Read-only verification. Caller supplies ethers.Contract and an already
// authenticated, explicitly selected Demo provider. No transaction is sent.
const LINKS = {
  PaymentEngine: { modes:'ProtocolModeController', risk:'RiskRegistry', config:'ProtocolConfig', authorization:'PaymentAuthorization', ledger:'CommitmentLedger', pairs:'PairedSupplyController', blue:'BlueTokenV6', red:'RedTokenV6', collateralVault:'CollateralVaultV6', extensionManager:'ExtensionManager', treasury:'ProtocolTreasuryV6' },
  ProtocolTreasuryV6: { blueToken:'BlueTokenV6', coreProtocol:'PaymentEngine' },
  ExchangeConfig: { treasury:'ProtocolTreasuryV6' },
  PairedSupplyController: { blueToken:'BlueTokenV6', redToken:'RedTokenV6', modeController:'ProtocolModeController' },
  BlueTokenV6: { supplyController:'PairedSupplyController', exchange:'ExchangeCustody', riskRegistry:'RiskRegistry' },
  RedTokenV6: { supplyController:'PairedSupplyController' },
  PaymentAuthorization: { paymentEngine:'PaymentEngine' },
  CommitmentLedger: { paymentEngine:'PaymentEngine' },
  ExtensionManager: { modes:'ProtocolModeController', risk:'RiskRegistry', ledger:'CommitmentLedger', engine:'PaymentEngine' },
  ExchangeRouter: { modes:'ProtocolModeController', risk:'RiskRegistry', book:'FifoOrderBook', custody:'ExchangeCustody', config:'ExchangeConfig', amortization:'AmortizationAdapter' },
  FifoOrderBook: { router:'ExchangeRouter' },
  ExchangeCustody: { blue:'BlueTokenV6', usdt:'USDT', router:'ExchangeRouter', config:'ExchangeConfig' },
  AmortizationAdapter: { modes:'ProtocolModeController', book:'FifoOrderBook', custody:'ExchangeCustody', router:'ExchangeRouter', vault:'CollateralVaultV6' },
  CollateralVaultV6: { usdt:'USDT', modes:'ProtocolModeController', risk:'RiskRegistry', engine:'PaymentEngine', router:'ExchangeRouter', adapter:'AmortizationAdapter', exchangeCustody:'ExchangeCustody' },
};

// Bound concurrent read calls and drain in-flight requests before destroying the provider.
async function verifyGroup(size, items, verify) {
  const list = Array.from(items);
  for (let i = 0; i < list.length; i += size) {
    const results = await Promise.allSettled(list.slice(i, i + size).map(verify));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

// Join only simultaneous reads of the same pinned Demo manifest at the same
// block and endpoints. No result survives its in-flight verification.
const inFlight=new Map();
async function validateV6Demo({provider, contracts, Contract, getAddress, keccak256, manifest, localRehearsal = false, requireFrozen = true}) {
  // Batch only the read-only verifier. Never enable batching on the signing transport.
  if (!localRehearsal && provider?.verificationOnly === false && provider.expectedChain === 11155420n) {
    const {ChainRpcProvider}=require('./chainRpcProvider');
    if(provider instanceof ChainRpcProvider){
      const reader=new ChainRpcProvider(provider.urls,11155420,provider.requestTimeout,true);
      try {
        return await validateV6Demo({provider:reader,contracts,Contract,getAddress,keccak256,manifest,requireFrozen});
      } finally { reader.destroy(); }
    }
  }
  const chainId = String((await provider.getNetwork()).chainId);
  if (chainId !== (localRehearsal ? '1337' : '11155420')) throw new Error('Red distinta de Demo.');
  // Pin all reads to one block: a mixed-block view can falsely report parity
  // or links during a concurrent configuration change.
  const share=!localRehearsal && manifest && provider.verificationOnly && provider instanceof require('./chainRpcProvider').ChainRpcProvider;
  const anchor=share ? await provider.getBlock('latest') : null;
  if(share && (!anchor?.hash || !Number.isSafeInteger(anchor.number)))throw new Error('Bloque de verificación incompleto.');
  const blockTag = share ? anchor.number : await provider.getBlockNumber();
  const verify=()=>verifyAtBlock({provider, contracts, Contract, getAddress, keccak256, manifest, localRehearsal, requireFrozen, blockTag, chainId});
  if(!share)return verify();
  const key=require('crypto').createHash('sha256').update(JSON.stringify([chainId,blockTag,anchor.hash,requireFrozen,provider.urls,contracts,manifest])).digest('hex');
  let pending=inFlight.get(key);
  if(!pending){
    pending=verify().then(async result=>{
      if((await provider.getBlock(blockTag))?.hash!==anchor.hash)throw new Error('El bloque de verificación cambió.');
      return result;
    }).finally(()=>inFlight.delete(key));
    inFlight.set(key,pending);
  }
  const result=await pending;
  return {...result,contracts:{...result.contracts}};
}

async function verifyAtBlock({provider, contracts, Contract, getAddress, keccak256, manifest, localRehearsal, requireFrozen,blockTag,chainId}){
  const names = new Set(['ProtocolModeController', 'RiskRegistry', 'ProtocolConfig', ...Object.keys(LINKS), ...Object.values(LINKS).flatMap(Object.values)]);
  const sales=Boolean(contracts.SaleTermsV61 || manifest?.contracts?.SaleTermsV61 || manifest?.saleCheckoutEnabled);
  if(sales)names.add('SaleTermsV61');
  if(contracts.LiquidityReserve || manifest?.contracts?.LiquidityReserve)names.add('LiquidityReserve');
  if (!localRehearsal && !manifest) throw new Error('Manifiesto V6 Demo incompleto.');
  if (manifest && (manifest.epoch !== 'V6_DEMO' || String(manifest.chainId) !== chainId || !manifest.codeHashes || !manifest.owners || !manifest.roles || !keccak256)) throw new Error('Manifiesto V6 Demo incompleto.');
  const addresses = {};
  // Keep one bounded batch per group, leaving room for the RPC chain check.
  const verifyReads = verifyGroup.bind(null, provider.verificationOnly === true ? 9 : 3);
  await verifyReads(names, async name => {
    addresses[name] = getAddress(contracts[name]);
    const code = await provider.getCode(addresses[name], blockTag);
    if (/^0x0{40}$/i.test(addresses[name]) || code === '0x') throw new Error('Contrato ausente: ' + name);
    if (manifest && (!manifest.contracts || getAddress(manifest.contracts[name]) !== addresses[name] || !manifest.codeHashes[name] || keccak256(code).toLowerCase() !== manifest.codeHashes[name].toLowerCase())) throw new Error('Identidad incorrecta: ' + name);
  });
  if (new Set(Object.values(addresses).map(a => a.toLowerCase())).size !== names.size) throw new Error('Direcciones de contratos repetidas.');
  if (manifest) {
    await verifyReads(names, async name => {
      if (name === 'USDT' || name === 'ExchangeRouter') return;
      if (!manifest.owners[name]) throw new Error('Propietario no definido: ' + name);
      const instance = new Contract(addresses[name], ['function owner() view returns(address)'], provider);
      if (getAddress(await instance.owner({blockTag})) !== getAddress(manifest.owners[name])) throw new Error('Propietario incorrecto: ' + name);
    });
    await verifyReads([['ProtocolModeController','guardian','guardian'], ['RiskRegistry','riskOperator','riskOperator']],async ([name,method,role])=>{
      const expected = getAddress(manifest.roles[role]);
      if (/^0x0{40}$/i.test(expected)) throw new Error('Rol no configurado: ' + role);
      const instance = new Contract(addresses[name], [`function ${method}() view returns(address)`], provider);
      if (getAddress(await instance[method]({blockTag})) !== expected) throw new Error('Rol incorrecto: ' + role);
    });
  }
  const checks = [];
  if(sales){
    const engine=new Contract(addresses.PaymentEngine,['function termSales() view returns(address)'],provider);
    const module=new Contract(addresses.SaleTermsV61,[
      'function engine() view returns(address)','function ledger() view returns(address)',
      'function settler() view returns(address)','function routeToReserve() view returns(bool)',
      'function reserve() view returns(address)'
    ],provider);
    checks.push(
      async()=>{if(getAddress(await engine.termSales({blockTag}))!==addresses.SaleTermsV61)throw Error('Módulo de ventas sin enlazar');},
      async()=>{if(getAddress(await module.engine({blockTag}))!==addresses.PaymentEngine)throw Error('Motor de ventas incorrecto');},
      async()=>{if(getAddress(await module.ledger({blockTag}))!==addresses.CommitmentLedger)throw Error('Registro de compromisos incorrecto');},
      async()=>{
        const current=getAddress(await module.settler({blockTag}));
        if(manifest && (manifest.saleCheckoutEnabled||!/^0x0{40}$/i.test(current)) &&
          (/^0x0{40}$/i.test(current)||current!==getAddress(manifest.saleOperator)))throw Error('Operador de ventas no verificado');
      },
      async()=>{
        const routing=await module.routeToReserve({blockTag});
        if(routing && getAddress(await module.reserve({blockTag}))!==addresses.LiquidityReserve)
          throw Error('Reserva de liquidez no verificada');
        if(addresses.LiquidityReserve)await require('./reserveCouncil').verifyCouncil(provider,
            addresses.LiquidityReserve,manifest,{blockTag,allowDormant:!routing});
      }
    );
  }
  const expectedLinks=addresses.LiquidityReserve ? {...LINKS,
    ExchangeRouter:{...LINKS.ExchangeRouter,reserve:'LiquidityReserve'},
    BlueTokenV6:{...LINKS.BlueTokenV6,exchangeReserve:'LiquidityReserve'},
    LiquidityReserve:{
    router:'ExchangeRouter',custody:'ExchangeCustody',blueToken:'BlueTokenV6',usdt:'USDT'
  }} : LINKS;
  for (const [source, links] of Object.entries(expectedLinks)) {
    const methods = Object.keys(links);
    const instance = new Contract(addresses[source], methods.map(name => `function ${name}() view returns(address)`), provider);
    for (const [method, target] of Object.entries(links)) {
      checks.push(async () => {
        if (getAddress(await instance[method]({blockTag})) !== addresses[target]) throw new Error(`Enlace incorrecto: ${source}.${method}`);
      });
    }
  }
  await verifyReads(checks, run => run());
  const mode = new Contract(addresses.ProtocolModeController, ['function mode() view returns(uint8)'], provider);
  const currentMode = await mode.mode({blockTag});
  const modes = ['NORMAL', 'PRELAUNCH_FROZEN', 'EMERGENCY_EXIT_ONLY'];
  if (currentMode < 0n || currentMode > 2n) throw new Error('Modo desconocido.');
  if (requireFrozen && currentMode !== 1n) throw new Error('V6 no está en Prelanzamiento congelado.');
  const tokenAbi = ['function decimals() view returns(uint8)', 'function totalSupply() view returns(uint256)'];
  const blue = new Contract(addresses.BlueTokenV6, tokenAbi, provider);
  const red = new Contract(addresses.RedTokenV6, tokenAbi, provider);
  const usdt = new Contract(addresses.USDT, tokenAbi, provider);
  const pairs = new Contract(addresses.PairedSupplyController, ['function operators(address) view returns(bool)'], provider);
  const supplies = {};
  await verifyReads([
    ...[blue, red, usdt].map(token => async () => {
      if (await token.decimals({blockTag}) !== 6n) throw new Error('Decimales incorrectos.');
    }),
    async () => { supplies.blue = await blue.totalSupply({blockTag}); },
    async () => { supplies.red = await red.totalSupply({blockTag}); },
    async () => {
      if (!await pairs.operators(addresses.PaymentEngine, {blockTag})) throw new Error('Motor no autorizado para suministro pareado.');
    }
  ], run => run());
  if (supplies.blue !== supplies.red) throw new Error('BLUE y RED no coinciden.');
  return {chainId, blockNumber:blockTag, mode:modes[Number(currentMode)], contracts:addresses};
}
module.exports = {validateV6Demo, LINKS};
