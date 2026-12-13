/**
 * src/services/web3BridgeService.js
 * Puente profesional para la sincronización entre DB y Blockchain (Optimism Sepolia / Local).
 * 
 * ARQUITECTURA SUITE V4 (Zero-Trust & 6 Decimales):
 * Este servicio actúa como el Relayer institucional del ecosistema. Firma y paga las transacciones
 * que los usuarios y la gobernanza ejecutan en la blockchain con patrocinio de gas.
 * 
 * INTEGRACIÓN V4:
 * - Soporte nativo para CoreProtocol, CollateralVault, FifoExchange, ProtocolTreasury, BlueToken y RedToken.
 * - Carga dinámica de direcciones desde deployment-manifest-v4.json o variables de entorno.
 * - Conversión uniforme a 6 decimales para paridad nativa con USDT.
 * - Auditoría bancaria SOC 2 con retornos de txHash para trazabilidad inmutable.
 */

const { ethers, NonceManager } = require('ethers');
const fs = require('fs');
const path = require('path');
const pool = require('../config/db');

// Carga automática del manifiesto de despliegue si existe
let manifest = null;
try {
    const manifestPath = path.resolve(__dirname, '../../../web3-contracts/deployment-manifest-v4.json');
    if (fs.existsSync(manifestPath)) {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    }
} catch (e) {
    // Si no se encuentra el manifiesto, se depende de las variables de entorno
}

// Variables de entorno con fallback al manifiesto V4
const RELAYER_PK = process.env.RELAYER_PRIVATE_KEY;

const verifiedAddresses = require('./chainDeployment').configuration().contracts;
const PROTOCOL_ADDRESS = verifiedAddresses.CoreProtocol;
const TREASURY_ADDRESS = verifiedAddresses.ProtocolTreasury;
const VAULT_ADDRESS = verifiedAddresses.CollateralVault;
const EXCHANGE_ADDRESS = verifiedAddresses.FifoExchange;
const BLUE_ADDRESS = verifiedAddresses.BlueToken;
const RED_ADDRESS = verifiedAddresses.RedToken;
const USDT_ADDRESS = verifiedAddresses.USDT;

const ECONOMIC_PAUSE_KEYS = ['CoreProtocol', 'CollateralVault', 'FifoExchange', 'ProtocolTreasury'];

function summarizeEconomicPauseState(values) {
    const contractPauses = {};
    for (const key of ECONOMIC_PAUSE_KEYS) {
        if (typeof values?.[key] !== 'boolean')
            throw new Error(`Estado de pausa no verificable para ${key}`);
        contractPauses[key] = values[key];
    }
    return {
        contractPauses,
        allEconomicContractsPaused: ECONOMIC_PAUSE_KEYS.every((key) => contractPauses[key] === true)
    };
}

async function readEconomicPauseState(contracts) {
    for (const key of ECONOMIC_PAUSE_KEYS) {
        if (!contracts?.[key] || typeof contracts[key].paused !== 'function')
            throw new Error(`Suite económica Web3 incompleta: falta ${key}`);
    }
    const states = await Promise.all(ECONOMIC_PAUSE_KEYS.map((key) => contracts[key].paused()));
    return summarizeEconomicPauseState(Object.fromEntries(ECONOMIC_PAUSE_KEYS.map((key, index) => [key, states[index]])));
}

class Web3BridgeService {
    constructor() {
        if (!RELAYER_PK || !PROTOCOL_ADDRESS) {
            console.warn('[WEB3 BRIDGE] ⚠️ RELAYER_PRIVATE_KEY o CORE_PROTOCOL_ADDRESS no configurados completamente. Las operaciones que requieran estas credenciales no están disponibles. No se simulan saldos.');
        }

        this.provider = require('./chainDeployment').provider();
        this.wallet = RELAYER_PK ? new NonceManager(new ethers.Wallet(RELAYER_PK, this.provider)) : null;

        // ABIs de la Suite V4
        this.protocolAbi = [
            "function processPayment(address payer, address payee, uint256 amount)",
            "function amortizeWithBlue(uint256 amount)",
            "function setCreditLimit(address account, uint256 limit)",
            "function setKYCStatus(address account, bool status)",
            "function setMaxTransactionAmount(uint256 _max)",
            "function setCommissionBps(uint256 _bps)",
            "function pause()",
            "function unpause()",
            "function paused() view returns (bool)",
            "function maxTransactionAmount() view returns (uint256)",
            "function commissionBps() view returns (uint256)",
            "function isKYCVerified(address) view returns (bool)",
            "function creditLimits(address) view returns (uint256)",
            "function getAvailableCreditCapacity(address user) view returns (uint256)",
            "function getRequiredCollateral(address user) view returns (uint256)",
            "function isDelinquent(address user) view returns (bool)",
            "function blueToken() view returns (address)",
            "function redToken() view returns (address)",
            "function vault() view returns (address)",
            "function treasury() view returns (address)",
            "function getUserDebtLotsCount(address user) view returns (uint256)",
            "function userDebtLots(address user, uint256 index) view returns (uint256 id, uint256 amount, uint256 remainingAmount, uint256 dueAt, bool repaid)",
            "function setExtensionOption(uint256 durationDays, uint16 feeBps, bool enabled)",
            "function setUserBenefits(address user, uint8 level, uint256 margin)",
            "function extensionOptions(uint256) view returns (uint16 feeBps, bool enabled)",
            "function getExtensionDurations() view returns (uint256[])",
            "function userLevels(address) view returns (uint8)",
            "function extensionMarginLimits(address) view returns (uint256)",
            "function extensionMarginUsed(address) view returns (uint256)",
            "function extensionFeeRecipient() view returns (address)",
            "function COMMITMENT_DURATION() view returns (uint256)",
            "function setCommitmentDuration(uint256 duration)",
            "function paymentNonces(address) view returns (uint256)",
            "function processAuthorizedMixedPayment((address payer,address payee,uint256 amount,uint256 feeBps,uint256 blueAmount,uint256 redAmount,uint256 duration,uint256 nonce,uint256 deadline,bytes32 agreementHash,bytes32 payerStateHash) auth,bytes signature)",
            "event PaymentProcessed(address indexed payer, address indexed payee, uint256 netAmount, uint256 fee, uint256 lotId, uint256 dueAt)",
            "event DebtAmortized(address indexed user, uint256 amountAmortized, uint256 remainingTotalDebt)"
        ];

        this.vaultAbi = [
            "function deposit(uint256 value)",
            "function depositAndRepayWithCollateral(uint256 value)",
            "function withdraw(uint256 value)",
            "function repayWithCollateral(address user, uint256 value)",
            "function liquidateDelinquent(address user, uint256 value)",
            "function userCollateral(address) view returns (uint256)",
            "function totalCollateralLocked() view returns (uint256)",
            "function getFreeCollateral(address user) view returns (uint256)",
            "function exchangeReserved(address) view returns (uint256)",
            "function pendingReserve(address) view returns (uint256)",
            "function automaticExchangeCollateral(address) view returns (bool)",
            "function collateralizeUsdtOrder(uint64 id, uint128 value)",
            "function setAutomaticExchangeCollateral(bool enabled)",
            "function paused() view returns (bool)",
            "function pause()",
            "function unpause()",
            "event CollateralDeposited(address indexed user, uint256 amount, uint256 newUserTotal, uint256 newVaultTotal)",
            "event CollateralWithdrawn(address indexed user, uint256 amount, uint256 newUserTotal, uint256 newVaultTotal)",
            "event AmortizationQueued(address indexed user, uint256 pendingAmount, bool maturedOnly)",
            "event AmortizationOrderCreated(address indexed user, uint64 indexed orderId, uint256 amount)",
            "event AmortizationPurchaseFilled(address indexed user, uint64 indexed orderId, uint256 usdtSpent, uint256 blueBurned)",
            "event AmortizationReserveReturned(address indexed user, uint64 indexed orderId, uint256 amount)"
        ];

        this.exchangeAbi = [
            "function createBlueOrder(uint128 amount) returns (uint64 newOrderId)",
            "function createUsdtOrder(uint128 amount) returns (uint64 newOrderId)",
            "function matchOrders(uint256 maxMatches, uint256 maxOrdersScanned) returns (uint256 matchesExecuted, uint256 ordersScanned)",
            "function cancelOrder(uint64 orderId)",
            "function resumeOrder(uint64 id)",
            "function claimPendingRefunds()",
            "function pendingRefundBlue(address) view returns (uint128)",
            "function pendingRefundUsdt(address) view returns (uint128)",
            "function totalPendingRefundBlue() view returns (uint128)",
            "function totalPendingRefundUsdt() view returns (uint128)",
            "event OrderSuspended(uint64 indexed orderId, uint8 reason)",
            "event OrderResumed(uint64 indexed orderId, uint64 oldSequence, uint64 newSequence)",
            "event RefundHeld(address indexed user, uint128 blue, uint128 usdt)",
            "event PendingRefundClaimed(address indexed user, uint128 blue, uint128 usdt)",
            "function totalReservedBlue() view returns (uint128)",
            "function totalReservedUsdt() view returns (uint128)",
            "function totalDepositedBlue() view returns (uint128)",
            "function totalDepositedUsdt() view returns (uint128)",
            "function blueHeadIndex() view returns (uint64)",
            "function usdtHeadIndex() view returns (uint64)",
            "function paused() view returns (bool)",
            "function getBlueOrderIdsLength() view returns (uint256)",
            "function getUsdtOrderIdsLength() view returns (uint256)",
            "function orders(uint64) view returns (uint64 id, uint64 sequenceId, uint128 remainingAmount, address user, uint8 status, uint8 side, uint48 createdAt, uint128 originalAmount, uint128 refundedAmount)"
        ];

        this.treasuryAbi = [
            "function rewardEpoch() view returns (uint256)",
            "function hasClaimed(address user) view returns (bool)",
            "function coreProtocol() view returns (address)",
            "event RewardEpochStarted(uint256 indexed epoch, bytes32 root)",
            "function paused() view returns (bool)",
            "function blueToken() view returns (address)"
        ];

        this.erc20Abi = [
            "function balanceOf(address) external view returns (uint256)",
            "function decimals() external view returns (uint8)",
            "function symbol() external view returns (string)",
            "function name() external view returns (string)",
            "function allowance(address owner, address spender) external view returns (uint256)",
            "function approve(address spender, uint256 amount) external returns (bool)",
            "function transfer(address to, uint256 amount) external returns (bool)",
            "function mint(address to, uint256 amount) external"
        ];
    }

    _isReady() {
        return Boolean(this.wallet && PROTOCOL_ADDRESS);
    }

    _getProtocol() {
        if (!PROTOCOL_ADDRESS) throw new Error("CORE_PROTOCOL_ADDRESS no configurado");
        return new ethers.Contract(PROTOCOL_ADDRESS, this.protocolAbi, this.wallet || this.provider);
    }

    _getVault() {
        if (!VAULT_ADDRESS) throw new Error("COLLATERAL_VAULT_ADDRESS no configurado");
        return new ethers.Contract(VAULT_ADDRESS, this.vaultAbi, this.wallet || this.provider);
    }

    _getExchange() {
        if (!EXCHANGE_ADDRESS) throw new Error("FIFO_EXCHANGE_ADDRESS no configurado");
        return new ethers.Contract(EXCHANGE_ADDRESS, this.exchangeAbi, this.wallet || this.provider);
    }

    _getTreasury() {
        if (!TREASURY_ADDRESS) throw new Error("PROTOCOL_TREASURY_ADDRESS no configurado");
        return new ethers.Contract(TREASURY_ADDRESS, this.treasuryAbi, this.wallet || this.provider);
    }

    _getERC20(address) {
        if (!address) throw new Error("Dirección de token requerida");
        return new ethers.Contract(address, this.erc20Abi, this.wallet || this.provider);
    }

    async _waitForConfirmation(tx, operationName) {
        console.log(`[WEB3 BRIDGE] Tx enviada (${operationName}): ${tx.hash}. Esperando confirmación...`);
        const receipt = await tx.wait(1);
        if (receipt.status === 1) {
            console.log(`[WEB3 BRIDGE] ✅ ${operationName} EXITOSO. Tx: ${tx.hash}`);
            return tx.hash;
        } else {
            throw new Error(`Transacción revertida en la blockchain para ${operationName}`);
        }
    }

    // ========================================================================
    // INFORMACIÓN Y ESTADO DEL PROTOCOLO (ADMIN & DASHBOARD)
    // ========================================================================

    async getProtocolStatus() {
        try {
            const v6Config = require('./v6ChainBridge').activeV6Config();
            if (v6Config) {
                return await require('./v6ChainBridge').getProtocolStatusV6({
                    provider: this.provider,
                    wallet: this.wallet,
                    config: v6Config
                });
            }
            const net = await this.provider.getNetwork();
            let relayerBalance = "0.0";
            let relayerAddress = null;

            if (this.wallet) {
                relayerAddress = await this.wallet.getAddress();
                const bal = await this.provider.getBalance(relayerAddress);
                relayerBalance = ethers.formatEther(bal);
            }

            if (!PROTOCOL_ADDRESS || !VAULT_ADDRESS || !EXCHANGE_ADDRESS || !TREASURY_ADDRESS)
                throw new Error('Suite económica Web3 incompleta');
            let maxTx, commissionRate, totalVaultLocked;
            const protocolConfig = this._getProtocol();
            const vaultConfig = this._getVault();
            const exchangeConfig = this._getExchange();
            const treasuryConfig = this._getTreasury();
            const pauseStatePromise = readEconomicPauseState({
                CoreProtocol: protocolConfig,
                CollateralVault: vaultConfig,
                FifoExchange: exchangeConfig,
                ProtocolTreasury: treasuryConfig
            });
            const [duration, recipient, extensionDays] = await Promise.all([
                protocolConfig.COMMITMENT_DURATION(), protocolConfig.extensionFeeRecipient(), protocolConfig.getExtensionDurations()
            ]);
            const extensionOptions = await Promise.all(extensionDays.map(async (days) => {
                const option = await protocolConfig.extensionOptions(days);
                return { days: Number(days), bps: Number(option.feeBps), enabled: option.enabled };
            }));

            if (PROTOCOL_ADDRESS) {
                const [m, c] = await Promise.all([
                    protocolConfig.maxTransactionAmount(),
                    protocolConfig.commissionBps()
                ]);
                maxTx = ethers.formatUnits(m, 6);
                commissionRate = c.toString();
            }

            if (VAULT_ADDRESS) {
                const locked = await vaultConfig.totalCollateralLocked();
                totalVaultLocked = ethers.formatUnits(locked, 6);
            }

            const { contractPauses, allEconomicContractsPaused } = await pauseStatePromise;
            const paused = contractPauses.CoreProtocol;
            const vaultPaused = contractPauses.CollateralVault;
            const exchangePaused = contractPauses.FifoExchange;
            const treasuryPaused = contractPauses.ProtocolTreasury;

            return {
                success: true,
                network: net.name || "optimismSepolia",
                chainId: net.chainId.toString(),
                relayer: {
                    address: relayerAddress,
                    balanceEth: relayerBalance,
                    isConfigured: Boolean(this.wallet)
                },
                contracts: {
                    CoreProtocol: PROTOCOL_ADDRESS || "No configurado",
                    CollateralVault: VAULT_ADDRESS || "No configurado",
                    FifoExchange: EXCHANGE_ADDRESS || "No configurado",
                    ProtocolTreasury: TREASURY_ADDRESS || "No configurado",
                    BlueToken: BLUE_ADDRESS || "No configurado",
                    RedToken: RED_ADDRESS || "No configurado",
                    USDT: USDT_ADDRESS || "No configurado"
                },
                parameters: {
                    paused,
                    maxTransactionAmount: maxTx,
                    commissionRateBps: commissionRate,
                    totalCollateralLocked: totalVaultLocked, vaultPaused, exchangePaused, treasuryPaused,
                    contractPauses, allEconomicContractsPaused,
                    commitmentDurationSeconds: Number(duration),
                    extensionFeeRecipient: recipient, extensionOptions, minExtensionLevel: 3, minExtensionMarginLevel: 5
                }
            };
        } catch (error) {
            console.error('[WEB3 BRIDGE] Error en getProtocolStatus:', error.message);
            return {
                success: false,
                error: error.message,
                network: "desconectado"
            };
        }
    }

    async isProtocolPaused() {
        if (!PROTOCOL_ADDRESS) return false;
        try {
            const protocol = this._getProtocol();
            return await protocol.paused();
        } catch (e) {
            return false;
        }
    }

    // ========================================================================
    // GOBERNANZA & PARÁMETROS ON-CHAIN (ADMIN)
    // ========================================================================

    async setCreditLimit(walletAddress, limitUnits, options) {
        return require('./durableAdministration').credit(this,walletAddress,limitUnits,options);
    }
    async setKYCStatus(walletAddress,status) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setKYCStatus',[walletAddress,Boolean(status)],{type:'kyc',value:Boolean(status),wallet:walletAddress});
    }
    async setMaxTransactionAmount(amountUnits) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setMaxTransactionAmount',[ethers.parseUnits(String(amountUnits),6)]);
    }
    async setCommissionRate(rateBps) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setCommissionBps',[rateBps],{type:'setting',key:'platform_commission_percentage',value:String(Number(rateBps)/100)});
    }
    async setCommitmentDuration(durationSeconds) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setCommitmentDuration',[durationSeconds],{type:'setting',key:'debt_cycle_days',value:String(Number(durationSeconds)/86400)});
    }
    async pauseProtocol() {return require('./durableAdministration').execute(this,this._getProtocol(),'pause',[]);}
    async unpauseProtocol() {return require('./durableAdministration').execute(this,this._getProtocol(),'unpause',[]);}
    async pauseVault() {return require('./durableAdministration').execute(this,this._getVault(),'pause',[]);}
    async unpauseVault() {return require('./durableAdministration').execute(this,this._getVault(),'unpause',[]);}

    // ========================================================================
    // OPERACIONES DE USUARIO Y AUDITORÍA 360°
    // ========================================================================

    async getUserAuditDetailed(walletAddress, offset = 0, limit = 50, finality = 'latest') {
        if (!ethers.isAddress(walletAddress)) return { success: false, error: 'Dirección inválida' };
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
            return { success: false, error: 'Paginación inválida' };
        try {
            const v6Config = require('./v6ChainBridge').activeV6Config?.();
            if (v6Config) {
                return await require('./v6ChainBridge').getUserAuditDetailedV6({
                    provider: this.provider,
                    config: v6Config,
                    walletAddress,
                    offset,
                    limit,
                    finality
                });
            }
            if (!['latest','safe','finalized'].includes(finality)) throw Error('Finalidad inválida');
            const config = require('./chainDeployment').configuration();
            if (String((await this.provider.getNetwork()).chainId) !== config.chainId) throw Error('Red incorrecta');
            const head = await this.provider.getBlock('latest');
            const age = Math.floor(Date.now()/1000) - head?.timestamp;
            if (!Number.isSafeInteger(head?.timestamp) || age < -60 || age > 300) throw Error('Proveedor desactualizado');
            const block = finality === 'latest' ? head : await this.provider.getBlock(finality);
            if (!block || block.number > head.number || head.timestamp - block.timestamp > 3600) throw Error('Bloque incoherente o confirmación atrasada');
            const runner = {provider:this.provider, call:tx=>this.provider.send('eth_call',[
                {to:tx.to,data:tx.data},{blockHash:block.hash,requireCanonical:true}])};
            const core = this._getProtocol().connect(runner), vault = this._getVault().connect(runner);
            const options = {};
            const token = address => this._getERC20(address).connect(runner);
            const [blue, red, collateral, free, capacity, required, delinquent, kyc, base, count, level, margin, used, reserved, pending, automatic, usdt, blueLocked] = await Promise.all([
                token(BLUE_ADDRESS).balanceOf(walletAddress, options), token(RED_ADDRESS).balanceOf(walletAddress, options),
                vault.userCollateral(walletAddress, options), vault.getFreeCollateral(walletAddress, options),
                core.getAvailableCreditCapacity(walletAddress, options), core.getRequiredCollateral(walletAddress, options),
                core.isDelinquent(walletAddress, options), core.isKYCVerified(walletAddress, options), core.creditLimits(walletAddress, options),
                core.getUserDebtLotsCount(walletAddress, options), core.userLevels(walletAddress, options),
                core.extensionMarginLimits(walletAddress, options), core.extensionMarginUsed(walletAddress, options),
                vault.exchangeReserved(walletAddress, options), vault.pendingReserve(walletAddress, options), vault.automaticExchangeCollateral(walletAddress, options), token(USDT_ADDRESS).balanceOf(walletAddress, options),
                new ethers.Contract(BLUE_ADDRESS,["function lockedBalanceOf(address) view returns(uint256)"],runner).lockedBalanceOf(walletAddress,options)
            ]);
            const length = Number(count), stop = Math.min(offset + limit, length);
            const lots = await Promise.all(Array.from({ length: Math.max(0, stop - offset) }, (_, i) => core.userDebtLots(walletAddress, offset + i, options)));
            if ((await this.provider.getBlock(block.number))?.hash !== block.hash) throw Error('El bloque cambió durante la consulta');
            return { success: true, wallet: walletAddress, blockNumber: block.number, blockHash:block.hash, chainId:config.chainId, finality,
                usdtWalletBalance: ethers.formatUnits(usdt,6), blueBalance: ethers.formatUnits(blue,6), blueLocked: ethers.formatUnits(blueLocked,6), blueAvailable: ethers.formatUnits(blue-blueLocked,6), redCommitment: ethers.formatUnits(red,6),
                collateralVault: { totalLocked: ethers.formatUnits(collateral,6), freeForWithdrawal: ethers.formatUnits(free,6),
                    reservedInExchange: ethers.formatUnits(reserved,6), pendingReserve: ethers.formatUnits(pending,6), automaticAtMaturity: automatic },
                credit: { baseLimit: ethers.formatUnits(base,6), availableCapacity: ethers.formatUnits(capacity,6),
                    requiredCollateral: ethers.formatUnits(required,6), isDelinquent: delinquent, isKYCVerified: kyc,
                    level: Number(level), extensionMarginLimit: ethers.formatUnits(margin,6), extensionMarginUsed: ethers.formatUnits(used,6) },
                debtLots: lots.map((lot, i) => ({ index: offset+i, id: lot.id.toString(), originalAmount: ethers.formatUnits(lot.amount,6),
                    remainingAmount: ethers.formatUnits(lot.remainingAmount,6), dueAt: new Date(Number(lot.dueAt)*1000).toISOString(),
                    repaid: lot.repaid, isOverdue: !lot.repaid && Number(lot.dueAt) <= block.timestamp })),
                pagination: { offset, limit, total: count.toString(), nextOffset: stop < length ? stop : null } };
        } catch (error) { return { success: false, error: error.message }; }
    }

    async setExtensionParams(days,bps,enabled) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setExtensionOption',[days,bps,enabled]);
    }
    async setUserBenefits(wallet,level,margin) {
        return require('./durableAdministration').execute(this,this._getProtocol(),'setUserBenefits',[wallet,level,ethers.parseUnits(String(margin),6)]);
    }

    async checkUserKYCStrict(walletAddress) {
        const v6Config = require('./v6ChainBridge').activeV6Config();
        if (v6Config) return require('./v6ChainBridge').checkUserKYCV6(this.provider, v6Config, walletAddress);
        if (!PROTOCOL_ADDRESS || !walletAddress) return false;
        return this._getProtocol().isKYCVerified(walletAddress);
    }

    async checkUserKYC(walletAddress) {
        const v6Config = require('./v6ChainBridge').activeV6Config();
        if (v6Config) {
            try { return await require('./v6ChainBridge').checkUserKYCV6(this.provider, v6Config, walletAddress); }
            catch { return false; }
        }
        if (!PROTOCOL_ADDRESS || !walletAddress) return false;
        try {
            const protocol = this._getProtocol();
            return await protocol.isKYCVerified(walletAddress);
        } catch (e) {
            return false;
        }
    }

    async checkUserKYCDetailed(walletAddress) {
        const isVerified = await this.checkUserKYC(walletAddress);
        return { isVerified, walletAddress };
    }

    // ========================================================================
    // PAGOS & SIMULACIONES (MARKETPLACE & TESTS)
    // ========================================================================

    // User authorizations must come from the device, never a server-held key.
    async generateSignedPaymentAuthorization() {
        throw Object.assign(new Error('Autoriza el pago desde tu dispositivo; no envíes claves al servidor.'), {status:410});
    }

    async syncPaymentToBlockchain({ payerWalletAddress, payeeWalletAddress, amountBlue, dbTransactionId, payerUsername, payeeUsername, authorization, signature }) {
        if (!this._isReady()) return null;

        try {
            console.log(`[WEB3 BRIDGE] Sincronizando pago V5: ${payerUsername} → ${payeeUsername} (${amountBlue} BLUE)`);
            const protocol = this._getProtocol();
            const grossUnits = ethers.parseUnits(amountBlue.toString(), 6);

            if (!authorization || !signature) throw new Error('Se requiere autorización firmada del pagador');
            if (authorization.payer.toLowerCase() !== payerWalletAddress.toLowerCase()
                || authorization.payee.toLowerCase() !== payeeWalletAddress.toLowerCase()
                || BigInt(authorization.amount) !== grossUnits) throw new Error('La firma no corresponde al pago solicitado');
            // Economic preconditions are decisions, not conditions to auto-grant.
            const [payerKyc, payeeKyc, treasuryKyc, capacity] = await Promise.all([
                protocol.isKYCVerified(payerWalletAddress), protocol.isKYCVerified(payeeWalletAddress),
                TREASURY_ADDRESS ? protocol.isKYCVerified(TREASURY_ADDRESS) : false,
                protocol.getAvailableCreditCapacity(payerWalletAddress)
            ]);
            if (!payerKyc || !payeeKyc || !treasuryKyc) throw new Error('KYC no aprobado para los participantes del pago');
            if (authorization.redAmount === undefined || !authorization.payerStateHash) throw new Error('Se requiere autorización de pago V5');
            const requiredCapacity = BigInt(authorization.redAmount);
            if (capacity < requiredCapacity) throw new Error('Límite RED insuficiente para importe y comisión');

            return require('./durableRelayer').execute(this,protocol,'processAuthorizedMixedPayment',[authorization,signature],{deduplicate:true});
        } catch (error) {
            console.error('[WEB3 BRIDGE] ❌ Error al sincronizar pago:', error.message);
            throw error;
        }
    }

    async executeMatching(maxMatches = 10, maxOrdersScanned = 20) {
        const v6Config = require('./v6ChainBridge').activeV6Config();
        if (v6Config) return require('./v6ChainBridge').executeMatchingV6(this, v6Config, maxMatches, maxOrdersScanned);
        if (!this._isReady() || !EXCHANGE_ADDRESS) return { success: false, error: 'Exchange no configurado' };
        try {
            const exchange = this._getExchange();
            return require('./durableRelayer').execute(this,exchange,'matchOrders',[maxMatches,maxOrdersScanned]);
        } catch (error) {
            console.error('[WEB3 BRIDGE] Error en matchOrders:', error.message);
            return { success: false, error: error.message };
        }
    }

    async mintMockUsdt(walletAddress, amountUnits, requestId, actor) {
        const v6Config = require('./v6ChainBridge').activeV6Config();
        if (v6Config) return require('./v6ChainBridge').mintMockUsdtV6(this, v6Config, walletAddress, amountUnits, requestId, actor);
        if (process.env.ENABLE_TEST_TOKEN_MINT !== 'true') return { success: false, error: 'Emisión de prueba deshabilitada' };
        if (!this._isReady() || !USDT_ADDRESS) return { success: false, error: 'Token USDT no configurado' };
        try {
            const { chainId } = await this.provider.getNetwork();
            if (![1337n, 31337n, 11155420n].includes(chainId)) throw new Error('Emisión de prueba prohibida en esta red');
            if (!await this._getProtocol().isKYCVerified(walletAddress)) throw new Error('Se requiere KYC aprobado');
            if (!/^\d+(\.\d{1,6})?$/.test(String(amountUnits)) || ethers.parseUnits(String(amountUnits),6) <= 0n
                || ethers.parseUnits(String(amountUnits),6) > 5_000_000_000n) throw new Error('Importe de prueba inválido');
            const usdt = this._getERC20(USDT_ADDRESS);
            return await require('./durableRelayer').execute(this,usdt,'mint',[walletAddress,ethers.parseUnits(amountUnits.toString(),6)],{requestId,actor});
        } catch (error) {
            if ([400,409,503].includes(error.status) || error.code === '23505') throw error;
            return { success: false, error: error.message };
        }
    }

    async resyncUserWallet(walletAddress, userId) {
        if (!PROTOCOL_ADDRESS || !walletAddress) return null;
        try {
            const snapshot = await this.getUserAuditDetailed(walletAddress,0,1,'safe');
            if (!snapshot.success) throw Error('No se pudo confirmar el saldo');
            const blueBalance = snapshot.blueBalance, redDebt = snapshot.redCommitment;

            await pool.query(`
                INSERT INTO web3_wallets_sync (user_id, onchain_blue_balance, onchain_red_debt, last_synced_at, sync_status)
                VALUES ($1, $2, $3, NOW(), 'synced')
                ON CONFLICT (user_id) DO UPDATE SET
                    onchain_blue_balance = $2,
                    onchain_red_debt = $3,
                    last_synced_at = NOW(),
                    sync_status = 'synced'
            `, [userId, blueBalance, redDebt]);

            return { blueBalance, redDebt };
        } catch (error) {
            console.error(`[WEB3 RESYNC] Error user #${userId}:`, error.message);
            return null;
        }
    }
}

module.exports = new Web3BridgeService();
module.exports.summarizeEconomicPauseState = summarizeEconomicPauseState;
module.exports.readEconomicPauseState = readEconomicPauseState;
