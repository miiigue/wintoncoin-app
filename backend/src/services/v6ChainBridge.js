'use strict';

/**
 * backend/src/services/v6ChainBridge.js
 * Adaptador modular de lectura y operaciones de soporte para la Suite V6 en Demo.
 *
 * Principios de Ingeniería y Seguridad (Zero-Trust / SOC 2):
 * - Todas las lecturas de auditoría de usuario (`getUserAuditDetailedV6`) se anclan a un único
 *   bloque canónico (`blockHash` con `requireCanonical: true`) y verifican que la cadena no haya
 *   reorganizado dicho bloque durante la consulta.
 * - Comprueba la invariante contable individual `RedTokenV6.balanceOf(user) == CommitmentLedger.outstanding(user)`
 *   en cada lectura de estado.
 * - Mantiene compatibilidad estructural exacta con el contrato de respuesta consumido por
 *   `Wallet.jsx`, `Exchange.jsx`, `userController.getMyBalance` y `AdminWeb3Panel.jsx`.
 */

const { Contract, Interface, ethers, formatUnits, getAddress, parseUnits } = require('ethers');
const marketplaceDeployment = require('./marketplaceDeployment');
const {classifyCoverage} = require('./redCoverageV6');

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function mint(address,uint256)'
];

const BLUE_V6_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function lockedBalanceOf(address) view returns (uint256)'
];

const LEDGER_V6_ABI = [
  'function outstanding(address) view returns (uint256)',
  'function matured(address) view returns (uint256)',
  'function dueThrough(address,uint256) view returns(uint256)',
  'function firstLotId(address) view returns (uint256)',
  'function lot(address,uint256) view returns (uint256 dueAt, uint256 amount, uint256 fee, uint256 margin, bool active)'
];

const VAULT_V6_ABI = [
  'function collateralBalance(address) view returns (uint256)',
  'function freeCollateral(address) view returns (uint256)',
  'function exchangeReserved(address) view returns (uint256)',
  'function automaticExchangeCollateral(address) view returns (bool)',
  'function totalCollateral() view returns (uint256)'
];

const RISK_V6_ABI = [
  'function isKYCVerified(address) view returns (bool)',
  'function profile(address) view returns (tuple(uint128 creditLimit, uint8 level, bool kycVerified))',
  'function setProfile(address account, bool verified, uint128 newCreditLimit, uint8 level)',
  'function profileUpdateVersion() view returns (uint256)',
  'function setCreditLimit(address account, uint128 newCreditLimit)',
  'function setKycStatus(address account, bool verified)',
  'function setLevel(address account, uint8 level)'
];

const ENGINE_V6_ABI = [
  'function requiredCollateral(address) view returns (uint256)'
];

const MODE_V6_ABI = [
  'function mode() view returns (uint8)',
  'function owner() view returns (address)',
  'function setMode(uint8 newMode)'
];

const CONFIG_V6_ABI = [
  'function activeConfig() view returns (tuple(uint128 maxPayment, uint48 commitmentDuration, uint16 commissionBps))'
];

const ROUTER_V6_ABI = [
  'function matchNext(uint256 maximumScanned) returns (uint128)'
];

const MODE_NAMES = ['NORMAL', 'PRELAUNCH_FROZEN', 'EMERGENCY_EXIT_ONLY'];

/**
 * Devuelve la configuración activa de V6 si y solo si el proceso corre en Demo V6.
 */
function activeV6Config(env = process.env) {
  if (env.IS_DEMO_ENV !== 'true' || env.WINTON_ENVIRONMENT_ID !== 'demo') return null;
  const config = marketplaceDeployment.configuration(env);
  return marketplaceDeployment.isV6Epoch(config?.epoch) ? config : null;
}

/**
 * Mapea los nombres modulares de V6 incluyendo alias compatibles con lectores de interfaz.
 */
function withCompatibilityAliases(contracts) {
  if (!contracts) return contracts;
  return {
    ...contracts,
    CoreProtocol: contracts.PaymentEngine || contracts.CoreProtocol,
    CollateralVault: contracts.CollateralVaultV6 || contracts.CollateralVault,
    FifoExchange: contracts.ExchangeRouter || contracts.FifoExchange,
    ProtocolTreasury: contracts.ProtocolTreasuryV6 || contracts.ProtocolTreasury,
    BlueToken: contracts.BlueTokenV6 || contracts.BlueToken,
    RedToken: contracts.RedTokenV6 || contracts.RedToken
  };
}

/**
 * Consulta atómica y anclada a bloque del estado on-chain de una billetera en V6.
 */
async function getUserAuditDetailedV6({
  provider,
  config,
  walletAddress,
  offset = 0,
  limit = 50,
  finality = 'latest'
}) {
  if (!ethers.isAddress(walletAddress)) return { success: false, error: 'Dirección inválida' };
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return { success: false, error: 'Paginación inválida' };
  }
  try {
    if (!['latest', 'safe', 'finalized'].includes(finality)) throw new Error('Finalidad inválida');
    const wallet = getAddress(walletAddress);
    if (String((await provider.getNetwork()).chainId) !== String(config.chainId)) throw new Error('Red incorrecta');

    const head = await provider.getBlock('latest');
    const age = Math.floor(Date.now() / 1000) - head?.timestamp;
    if (!Number.isSafeInteger(head?.timestamp) || age < -60 || age > 300) throw new Error('Proveedor desactualizado');

    const block = finality === 'latest' ? head : await provider.getBlock(finality);
    if (!block || block.number > head.number || head.timestamp - block.timestamp > 3600) {
      throw new Error('Bloque incoherente o confirmación atrasada');
    }

    // Fija todas las lecturas a un único bloque canónico verificado por hash
    const runner = {
      provider,
      call: tx => provider.send('eth_call', [{ to: tx.to, data: tx.data }, { blockHash: block.hash, requireCanonical: true }])
    };

    const c = config.contracts;
    const usdtContract = new Contract(c.USDT, ERC20_ABI, runner);
    const blueContract = new Contract(c.BlueTokenV6, BLUE_V6_ABI, runner);
    const redContract = new Contract(c.RedTokenV6, ERC20_ABI, runner);
    const ledgerContract = new Contract(c.CommitmentLedger, LEDGER_V6_ABI, runner);
    const vaultContract = new Contract(c.CollateralVaultV6, VAULT_V6_ABI, runner);
    const riskContract = new Contract(c.RiskRegistry, RISK_V6_ABI, runner);
    const engineContract = new Contract(c.PaymentEngine, ENGINE_V6_ABI, runner);
    const protocolConfig = new Contract(c.ProtocolConfig, CONFIG_V6_ABI, runner);

    const [
      usdt,
      blue,
      blueLocked,
      red,
      outstanding,
      matured,
      firstLotId,
      collateral,
      free,
      reserved,
      automatic,
      profile,
      required,
      paymentConfig
    ] = await Promise.all([
      usdtContract.balanceOf(wallet),
      blueContract.balanceOf(wallet),
      blueContract.lockedBalanceOf(wallet),
      redContract.balanceOf(wallet),
      ledgerContract.outstanding(wallet),
      ledgerContract.matured(wallet),
      ledgerContract.firstLotId(wallet),
      vaultContract.collateralBalance(wallet),
      vaultContract.freeCollateral(wallet),
      vaultContract.exchangeReserved(wallet),
      vaultContract.automaticExchangeCollateral(wallet),
      riskContract.profile(wallet),
      engineContract.requiredCollateral(wallet),
      protocolConfig.activeConfig()
    ]);

    if (BigInt(red) !== BigInt(outstanding)) {
      throw new Error('Inconsistencia contable V6 entre token RED y libro de compromisos');
    }

    const horizons=[7,30,60,90];
    const [strict, feeBps, termUsed, capBps, totals, [covered,lockedBudget]] = await Promise.all([
      c.SaleTermsV61 ? new Contract(c.BlueTokenV6, ['function strictLockedBalanceOf(address) view returns(uint256)'],runner).strictLockedBalanceOf(wallet) : 0n,
      matured && reserved ? new Contract(c.ExchangeConfig, ['function feeBps() view returns(uint16)'],runner).feeBps() : 0n,
      c.SaleTermsV61 ? new Contract(c.SaleTermsV61,['function termUsed(address) view returns(uint256)'],runner).termUsed(wallet) : 0n,
      c.SaleTermsV61 ? new Contract(c.SaleTermsV61,['function capBps() view returns(uint16)'],runner).capBps() : 0n,
      c.SaleTermsV61 && finality==='safe' && outstanding>matured ?
        Promise.all(horizons.map(d=>ledgerContract.dueThrough(wallet,block.timestamp+d*86400))) : null,
      matured && c.SaleTermsV61 ? new Contract(c.PaymentEngine,
        ['function maturedCoverage(address) view returns(uint256,uint256)'],runner).maturedCoverage(wallet) : [0n,0n]
    ]);
    if (strict > blueLocked || blueLocked > blue || reserved > collateral || matured > outstanding || capBps>10000n)
      throw Error('Balances incompatibles en el bloque de consulta');
    const eligible = blue - strict;
    const settlement = classifyCoverage({matured,eligible,reserved,feeBps});
    if (totals?.some((v,i)=>v>outstanding || v<(i?totals[i-1]:matured))) throw Error('Calendario RED inconsistente');
    const debtLots = [];
    let totalLots = 0;
    if (BigInt(firstLotId) > 0n) {
      const firstLot = await ledgerContract.lot(wallet, firstLotId);
      if (firstLot.active) {
        if (firstLot.amount>outstanding || !firstLot.amount) throw Error('Compromiso fuera del saldo pendiente');
        totalLots = 1;
        if (offset === 0 && limit >= 1) {
          debtLots.push({
            index: 0,
            id: firstLotId.toString(),
            originalAmount: formatUnits(firstLot.amount, 6),
            remainingAmount: formatUnits(firstLot.amount, 6),
            dueAt: new Date(Number(firstLot.dueAt) * 1000).toISOString(),
            repaid: false,
            isOverdue: Number(firstLot.dueAt) <= block.timestamp
          });
        }
      }
    }

    if ((await provider.getBlock(block.number))?.hash !== block.hash) {
      throw new Error('El bloque cambió durante la consulta');
    }

    const baseLimit = BigInt(profile.creditLimit);
    if (covered>matured || lockedBudget>reserved || lockedBudget<covered) throw Error('Respaldo inconsistente');
    // Discount only the fee cushion. The principal is already included in collateral.
    const coverage = baseLimit + BigInt(collateral) - (lockedBudget-covered);
    const blockedByOverdue = matured > eligible+covered;
    const availableCapacity = blockedByOverdue
      ? 0n
      : (coverage > BigInt(outstanding) ? coverage - BigInt(outstanding) : 0n);

    return {
      success: true,
      epoch: config.epoch || 'V6_DEMO',
      wallet,
      blockNumber: block.number,
      blockTimestamp: block.timestamp,
      upcomingRed: totals || outstanding===matured ? Object.fromEntries(horizons.map((d,i)=>
        [d,formatUnits(totals ? totals[i]-matured : 0n,6)])) : null,
      blockHash: block.hash,
      chainId: String(config.chainId),
      finality,
      paymentTerms: {
        commissionBps: paymentConfig.commissionBps.toString(),
        maxPayment: formatUnits(paymentConfig.maxPayment, 6)
      },
      usdtWalletBalance: formatUnits(usdt, 6),
      blueBalance: formatUnits(blue, 6),
      blueLocked: formatUnits(blueLocked, 6),
      blueStrictLocked: formatUnits(strict,6),
      blueOrdinaryParking: formatUnits(blueLocked-strict,6),
      blueEligible: formatUnits(eligible,6),
      term: c.SaleTermsV61 ? {capBps:Number(capBps),used:formatUnits(termUsed,6),
        limit:formatUnits(baseLimit*capBps/10000n,6)} : null,
      blueAvailable: formatUnits(BigInt(blue) - BigInt(blueLocked), 6),
      redCommitment: formatUnits(red, 6),
      collateralVault: {
        totalLocked: formatUnits(collateral, 6),
        freeForWithdrawal: formatUnits(free, 6),
        reservedInExchange: formatUnits(reserved, 6),
        pendingReserve: '0.0',
        automaticAtMaturity: Boolean(automatic)
      },
      credit: {
        paymentCapacity: formatUnits(blockedByOverdue ? 0n : (
          coverage + eligible > BigInt(outstanding)
            ? coverage + eligible - BigInt(outstanding) : 0n
        ), 6),
        baseLimit: formatUnits(baseLimit, 6),
        availableCapacity: formatUnits(availableCapacity, 6),
        requiredCollateral: formatUnits(required, 6),
        ...settlement,
        blockedByOverdue,
        isKYCVerified: Boolean(profile.kycVerified),
        level: Number(profile.level),
        extensionMarginLimit: '0.0',
        extensionMarginUsed: '0.0'
      },
      debtLots,
      pagination: {
        offset,
        limit,
        total: String(totalLots),
        firstLotOnly: true,
        nextOffset: null
      }
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Estado global de la suite V6 para el panel administrativo (`/api/admin/web3/status` y `/api/web3/status`).
 */
async function getProtocolStatusV6({ provider, wallet, config }) {
  try {
    const net = await provider.getNetwork();
    let relayerBalance = '0.0';
    let relayerAddress = null;

    if (wallet) {
      relayerAddress = await wallet.getAddress();
      const bal = await provider.getBalance(relayerAddress);
      relayerBalance = ethers.formatEther(bal);
    }

    const c = config.contracts;
    const modeContract = new Contract(c.ProtocolModeController, MODE_V6_ABI, provider);
    const protocolConfig = new Contract(c.ProtocolConfig, CONFIG_V6_ABI, provider);
    const vaultContract = new Contract(c.CollateralVaultV6, VAULT_V6_ABI, provider);

    const [modeNum, activeCfg, totalLocked, salePolicy] = await Promise.all([
      modeContract.mode(),
      protocolConfig.activeConfig(),
      vaultContract.totalCollateral(),
      require('./salePolicy').readPolicy(provider,config)
    ]);

    const paused = Number(modeNum) !== 0;
    const contractPauses = {
      CoreProtocol: paused,
      CollateralVault: paused,
      FifoExchange: paused,
      ProtocolTreasury: paused
    };

    return {
      success: true,
      epoch: config.epoch || 'V6_DEMO',
      mode: MODE_NAMES[Number(modeNum)] || 'UNKNOWN',
      network: net.name || 'optimismSepolia',
      chainId: net.chainId.toString(),
      relayer: {
        address: relayerAddress,
        balanceEth: relayerBalance,
        isConfigured: Boolean(wallet)
      },
      contracts: withCompatibilityAliases(c),
      parameters: {
        paused,
        maxTransactionAmount: formatUnits(activeCfg.maxPayment, 6),
        commissionRateBps: activeCfg.commissionBps.toString(),
        salePolicy,
        totalCollateralLocked: formatUnits(totalLocked, 6),
        vaultPaused: paused,
        exchangePaused: paused,
        treasuryPaused: paused,
        contractPauses,
        allEconomicContractsPaused: paused,
        commitmentDurationSeconds: Number(activeCfg.commitmentDuration),
        extensionFeeRecipient: c.ProtocolTreasuryV6,
        extensionOptions: [],
        minExtensionLevel: 3,
        minExtensionMarginLevel: 5
      }
    };
  } catch (error) {
    return {
      success: false,
      error: error.message,
      network: 'desconectado'
    };
  }
}

async function checkUserKYCV6(provider, config, walletAddress) {
  if (!walletAddress || !ethers.isAddress(walletAddress)) return false;
  const risk = new Contract(config.contracts.RiskRegistry, RISK_V6_ABI, provider);
  return Boolean(await risk.isKYCVerified(walletAddress));
}

async function executeMatchingV6(bridge, config, _maxMatches = 10, maxOrdersScanned = 20) {
  if (!bridge._isReady() || !config?.contracts?.ExchangeRouter) {
    return { success: false, error: 'Exchange V6 no configurado' };
  }
  try {
    const router = new Contract(config.contracts.ExchangeRouter, ROUTER_V6_ABI, bridge.wallet || bridge.provider);
    return await require('./durableRelayer').execute(bridge, router, 'matchNext', [maxOrdersScanned]);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function mintMockUsdtV6(bridge, config, walletAddress, amountUnits, requestId, actor) {
  if (process.env.ENABLE_TEST_TOKEN_MINT !== 'true') {
    return { success: false, error: 'Emisión de prueba deshabilitada' };
  }
  if (!bridge._isReady() || !config?.contracts?.USDT) {
    return { success: false, error: 'Token USDT V6 no configurado' };
  }
  try {
    const { chainId } = await bridge.provider.getNetwork();
    if (![1337n, 31337n, 11155420n].includes(chainId)) {
      throw new Error('Emisión de prueba prohibida en esta red');
    }
    if (!await checkUserKYCV6(bridge.provider, config, walletAddress)) {
      throw Object.assign(new Error('Se requiere KYC aprobado en RiskRegistry V6'),{status:400,code:'KYC_REQUIRED'});
    }
    if (!/^\d+(\.\d{1,6})?$/.test(String(amountUnits)) || parseUnits(String(amountUnits), 6) <= 0n || parseUnits(String(amountUnits), 6) > 5_000_000_000n) {
      throw new Error('Importe de prueba inválido');
    }
    const usdt = new Contract(config.contracts.USDT, ERC20_ABI, bridge.wallet || bridge.provider);
    return await require('./durableRelayer').execute(bridge, usdt, 'mint', [walletAddress, parseUnits(String(amountUnits), 6)], {requestId,actor});
  } catch (error) {
    if ([400,409,503].includes(error.status) || error.code === '23505') throw error;
    throw Object.assign(new Error('No se pudo verificar la entrega en la red de prueba. Consulta la misma referencia.'),{status:503,code:'FAUCET_UNAVAILABLE'});
  }
}

/**
 * Mapa estricto de acciones de contención y recuperación de modo en ProtocolModeController V6.
 * - 0 (NORMAL): Operación regular activa.
 * - 1 (PRELAUNCH_FROZEN): Congelamiento total absoluto (bloquea operaciones Y retiros de USDT).
 * - 2 (EMERGENCY_EXIT_ONLY): Parada económica operativa (permite retiros de emergencia ordenados).
 */
const V6_MODE_ACTIONS = {
  v6_mode_normal: { targetMode: 0, label: 'NORMAL' },
  v6_mode_freeze_all: { targetMode: 1, label: 'PRELAUNCH_FROZEN' },
  v6_mode_emergency_exit: { targetMode: 2, label: 'EMERGENCY_EXIT_ONLY' }
};

/**
 * Construye el plan de administración del propietario para V6:
 * 1) Control de emergencia y modos en ProtocolModeController (`setMode`).
 * 2) Perfiles de cumplimiento/riesgo en RiskRegistry (`setKycStatus`, `setCreditLimit`, `setLevel`)
 *    y sincronización inicial por política RED (`policy_credit_init` sin escribir override manual).
 */
async function buildV6OwnerActionPlan(provider, config, action, input, {
  pool = null, creditScoringService = null, targetId, allowInitialCredit = false, existingKyc = false
} = {}) {
  const { error } = require('./chainOperationStore');

  if (config.contracts.SaleTermsV61 && ['commission','activateCommission','cancelCommission','proposeSalePolicy','activateSalePolicy'].includes(action))
    return require('./salePolicy').policyPlan(provider,config,action,input);

  // --- Rama 1: Control de Modos y Parada de Emergencia en ProtocolModeController V6 ---
  if (Object.prototype.hasOwnProperty.call(V6_MODE_ACTIONS, action)) {
    const { targetMode, label } = V6_MODE_ACTIONS[action];
    const modeIface = new Interface(MODE_V6_ABI);
    const modeAddress = getAddress(config.contracts.ProtocolModeController);
    const modeContract = new Contract(modeAddress, MODE_V6_ABI, provider);

    // Lectura on-chain del modo actual y propietario real (Zero-Trust: nunca confiar en caché)
    const [currentModeRaw, ownerRaw] = await Promise.all([
      modeContract.mode(),
      modeContract.owner()
    ]);
    const currentMode = Number(currentModeRaw);
    const owner = getAddress(ownerRaw);

    // Evita preparar transacciones redundantes si el contrato ya opera en el modo solicitado
    if (currentMode === targetMode) {
      throw error(`El protocolo V6 ya se encuentra en modo ${label}; no se preparó una transacción redundante.`, 409);
    }

    const data = modeIface.encodeFunctionData('setMode', [targetMode]);

    // Simulación estricta (eth_call) desde la billetera propietaria antes de registrar en BD
    try {
      await provider.call({ from: owner, to: modeAddress, data, value: 0n });
    } catch {
      throw error('La simulación on-chain del cambio de modo V6 desde la billetera propietaria revertiría; operación cancelada.', 409);
    }

    return {
      target: modeAddress,
      method: 'setMode',
      data,
      projection: {},
      // Recurso aislado por acción para que cancelar una firma en Nivel 1 nunca bloquee
      // escalar de inmediato a Nivel 2 (Congelamiento Total), manteniendo idempotencia por acción.
      resource: `external-owner:${action}`
    };
  }

  // --- Rama 2: Gestión de Perfiles en RiskRegistry V6 ---
  const riskIface = new Interface(RISK_V6_ABI);
  const riskAddress = getAddress(config.contracts.RiskRegistry);
  const riskContract = new Contract(riskAddress, RISK_V6_ABI, provider);

  if (!['kyc', 'credit_limit', 'policy_credit_init', 'user_benefits'].includes(action)) {
    throw error('En V6 los parámetros globales usan timelock en ProtocolConfig/ExtensionManager; usa el control de modos V6 o perfiles de RiskRegistry.', 409);
  }

  // Only a server-authorized first approval on operational Demo may write all
  // three profile fields. Revocation and existing intents remain field-specific.
  const initialKyc = action === 'kyc' && input.status === true && allowInitialCredit === true
    && !existingKyc && config.epoch === 'V6_DEMO' && String(config.chainId) === '11155420';
  if (action === 'policy_credit_init' || initialKyc) {
    // Inicialización autoritativa de límite de compromiso RED por política (CODEX-227):
    // calcula el límite exclusivamente en servidor y NO escribe red_credit_limit_override.
    if (!pool || typeof pool.query !== 'function') {
      throw error('Conexión de base de datos requerida para inicializar límite por política RED.', 503);
    }
    const rawUserId = initialKyc ? targetId : input?.userId;
    if (!/^\d+$/.test(String(rawUserId ?? '')) || !Number.isSafeInteger(Number(rawUserId)) || Number(rawUserId) <= 0) {
      throw error('Identificador de usuario inválido para inicialización por política RED.', 400);
    }
    const userId = Number(rawUserId);

    const userRes = await pool.query(
      initialKyc ? `SELECT u.id, u.web3_wallet_address, u.red_credit_limit_override, u.mora_penalty_base_limit,
          u.mora_target_limit, u.mora_episode_started_at, u.account_status, u.kyc_verified,
          EXISTS (SELECT 1 FROM account_identities ai JOIN smart_accounts sa ON sa.identity_id=ai.id
            WHERE ai.user_id=u.id AND sa.chain_id='11155420' AND sa.address=LOWER(u.web3_wallet_address)
              AND sa.state='active') AS active_wallet,
          EXISTS (SELECT 1 FROM chain_operations o WHERE o.chain_id='11155420'
            AND o.state='confirmed' AND o.projection->>'type'='kyc'
            AND LOWER(o.projection->>'wallet')=LOWER(u.web3_wallet_address)) AS prior_kyc
        FROM users u WHERE u.id=$1`
        : 'SELECT id, username, web3_wallet_address, red_credit_limit_override, mora_penalty_base_limit, mora_target_limit FROM users WHERE id = $1',
      [userId]
    );
    const userRow = userRes.rows?.[0];
    if (!userRow) {
      throw error('Usuario no encontrado.', 404);
    }
    if (!userRow.web3_wallet_address || !ethers.isAddress(userRow.web3_wallet_address)) {
      throw error('El usuario no tiene una billetera Web3 válida vinculada.', 409);
    }
    const wallet = getAddress(userRow.web3_wallet_address);
    if (initialKyc && (!input.walletAddress || userRow.account_status !== 'active')) {
      throw error('La aprobación requiere una cuenta activa y una billetera vinculada.', 409);
    }
    // Unicidad estricta de billetera (paridad con contractAdmin.resolveUser)
    const walletOwnersRes = await pool.query(
      'SELECT id FROM users WHERE LOWER(web3_wallet_address) = LOWER($1)',
      [wallet]
    );
    if (walletOwnersRes.rows.length !== 1 || Number(walletOwnersRes.rows[0].id) !== userId) {
      throw error('La billetera requiere conciliación de identidad antes de modificarla.', 409);
    }
    if (input?.walletAddress != null && String(input.walletAddress).trim() !== '') {
      let providedWallet;
      try {
        providedWallet = getAddress(input.walletAddress);
      } catch {
        throw error('Dirección de billetera inválida.', 400);
      }
      if (providedWallet.toLowerCase() !== wallet.toLowerCase()) {
        throw error('La billetera proporcionada no coincide con la billetera vinculada al usuario.', 409);
      }
    }
    // Reuse the ordinary KYC path only for known, ineligible profiles. Never
    // silently downgrade a failed policy/RPC check to a partial approval.
    const kycOnly = () => buildV6OwnerActionPlan(provider, config, 'kyc', {walletAddress:wallet, status:true});
    if (initialKyc && (userRow.active_wallet !== true || userRow.kyc_verified !== false ||
        userRow.prior_kyc !== false || userRow.red_credit_limit_override != null ||
        userRow.mora_penalty_base_limit != null || userRow.mora_target_limit != null ||
        userRow.mora_episode_started_at != null)) return kycOnly();
    if (userRow.red_credit_limit_override != null) {
      throw error('El usuario ya tiene una excepción manual de compromiso RED; usa credit_limit manual para preservar o modificar excepciones.', 409);
    }
    if (userRow.mora_penalty_base_limit != null) {
      throw error('No se puede inicializar límite por política mientras exista mora o penalización activa de compromiso RED.', 409);
    }

    // Verificación on-chain fail-closed de perfil actual (trinquete) y mora vencida en CommitmentLedger
    const ledgerAddress = config?.contracts?.CommitmentLedger;
    if (!ledgerAddress) {
      throw error('Dirección de CommitmentLedger no disponible para verificar mora on-chain.', 503);
    }
    let onChainProfile;
    let maturedUnits;
    try {
      const ledgerContract = new Contract(getAddress(ledgerAddress), LEDGER_V6_ABI, provider);
      [onChainProfile, maturedUnits] = await Promise.all([
        riskContract.profile(wallet),
        ledgerContract.matured(wallet)
      ]);
    } catch (rpcErr) {
      throw error(`No se pudo verificar estado on-chain en RiskRegistry/CommitmentLedger: ${rpcErr?.message || 'RPC_ERROR'}`, 503);
    }
    if (initialKyc && (onChainProfile.kycVerified || BigInt(onChainProfile.creditLimit) !== 0n ||
        BigInt(maturedUnits) !== 0n)) return kycOnly();
    if (BigInt(maturedUnits) > 0n) {
      throw error('No se puede inicializar límite por política mientras exista mora o penalización activa de compromiso RED.', 409);
    }
    const previousOnChainLimitUnits = BigInt(onChainProfile.creditLimit);

    const versionRes = await pool.query('SELECT id FROM credit_policy_versions ORDER BY id DESC LIMIT 1');
    const activeVersion = versionRes.rows?.[0];
    if (!activeVersion) {
      throw error('No existe una versión vigente de política RED.', 409);
    }
    const policyVersionId = Number(activeVersion.id);
    if (!Number.isSafeInteger(policyVersionId) || policyVersionId <= 0) throw error('Versión de política RED inválida.', 409);
    if (!initialKyc && input?.policyVersionId != null && String(input.policyVersionId) !== String(policyVersionId)) {
      throw error('La versión de política RED solicitada no coincide con la versión vigente.', 409);
    }

    if (await riskContract.profileUpdateVersion() !== 1n) {
      throw error('RiskRegistry requiere la versión con cambios independientes de perfil.', 409);
    }

    const scoring = creditScoringService || require('./creditScoringService');
    const computedScore = await scoring.calculateUserScore(userId, pool);
    if (!/^\d+(?:\.\d{1,6})?$/.test(String(computedScore)) || !Number.isFinite(Number(computedScore))) {
      throw error('El límite calculado por política RED es inválido.', 409);
    }
    const expectedLimit = Number(computedScore).toFixed(6);
    const amountUnits = parseUnits(expectedLimit, 6);
    if (amountUnits > 100_000_000n * 1_000_000n) {
      throw error('El límite calculado por política RED supera el máximo permitido.', 409);
    }

    // Trinquete económico (High-Water Mark, CODEX-228 P1): preservar derecho adquirido sin mora
    if (previousOnChainLimitUnits > amountUnits) {
      throw error('No se puede reducir un límite de compromiso RED ya adquirido sin mora (trinquete activo).', 409);
    }
    if (initialKyc && amountUnits === 0n) return kycOnly();
    if (previousOnChainLimitUnits === amountUnits) {
      throw error('El límite de compromiso RED on-chain ya coincide con la política vigente.', 409);
    }

    const policy = {
      type: 'credit_policy_sync', userId, wallet, policyVersionId, expectedLimit,
      expectedLimitUnits: amountUnits.toString(),
      previousOnChainLimitUnits: previousOnChainLimitUnits.toString(),
      requireKycVerified: true
    };
    if (initialKyc) {
      const level = Number(onChainProfile.level);
      if (!Number.isInteger(level) || level < 0 || level > 6) throw error('Nivel de perfil inválido.', 409);
      return {
        target: riskAddress, method: 'setProfile',
        data: riskIface.encodeFunctionData('setProfile', [wallet, true, amountUnits, level]),
        projection: {type:'kyc', wallet, value:true, initialCredit:{...policy, level}},
        resource: `external-owner:kyc:${wallet.toLowerCase()}`
      };
    }
    return {
      target: riskAddress,
      method: 'setCreditLimit',
      data: riskIface.encodeFunctionData('setCreditLimit', [wallet, amountUnits]),
      projection: policy,
      resource: `external-owner:policy_credit_init:${userId}:${wallet.toLowerCase()}`
    };
  }

  const wallet = getAddress(input.walletAddress);
  if (await riskContract.profileUpdateVersion() !== 1n) {
    throw error('RiskRegistry requiere la versión con cambios independientes de perfil.', 409);
  }
  let method;
  let args;
  let projection = {};

  if (action === 'kyc') {
    if (typeof input.status !== 'boolean') throw error('Estado KYC inválido.', 400);
    method = 'setKycStatus';
    args = [wallet, input.status];
    projection = { type: 'kyc', wallet, value: input.status };
  } else if (action === 'credit_limit') {
    const raw = String(input.limit ?? '');
    if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) throw error('Importe inválido.', 400);
    const amount = parseUnits(raw, 6);
    if (amount > 100_000_000n * 1_000_000n) throw error('Importe fuera de límite.', 400);
    method = 'setCreditLimit';
    args = [wallet, amount];
    projection = { type: 'credit_manual', wallet, value: raw };
  } else if (action === 'user_benefits') {
    const nextLevel = Number(input.level);
    if (!/^\d+$/.test(String(input.level)) || !Number.isSafeInteger(nextLevel) || nextLevel < 0 || nextLevel > 6) {
      throw error('Nivel fuera de límite para V6 (0 a 6).', 400);
    }
    method = 'setLevel';
    args = [wallet, nextLevel];
  }

  return {
    target: riskAddress,
    method,
    data: riskIface.encodeFunctionData(method, args),
    projection,
    resource: `external-owner:${action}:${wallet.toLowerCase()}`
  };
}

module.exports = {
  activeV6Config,
  withCompatibilityAliases,
  getUserAuditDetailedV6,
  getProtocolStatusV6,
  checkUserKYCV6,
  executeMatchingV6,
  mintMockUsdtV6,
  buildV6OwnerActionPlan
};
