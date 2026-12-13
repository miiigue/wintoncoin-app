/**
 * backend/src/controllers/admin/adminWeb3Controller.js
 * Controlador de Administración para la Suite Web3 V4 y Gobernanza de Smart Contracts
 * 
 * Estándares:
 * - SOC 2 Type II / ISO 27001 Bank-Grade Audit Logging
 * - Zero-Trust: Validación exhaustiva de entradas y direcciones Ethereum
 * - Monitoreo en tiempo real del estado de los contratos y relayer
 */

'use strict';

const pool = require('../../config/db');
const web3BridgeService = require('../../services/web3BridgeService');
const { logAuditEvent } = require('../../services/auditService');

/**
 * Registra formalmente la accion de gobernanza en la tabla inmutable web3_governance_actions (SOC 2)
 */
async function logGovernanceAction({ actionType, targetContract, affectedWallet, parameterName, oldValue, newValue, txHash, performedBy, metadata = {} }) {
    try {
        await pool.query(`
            INSERT INTO web3_governance_actions (
                action_type, target_contract_address, affected_wallet_address,
                parameter_name, old_value, new_value, tx_hash, performed_by, audit_metadata
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [
            actionType,
            targetContract || '0x0000000000000000000000000000000000000000',
            affectedWallet || null,
            parameterName,
            oldValue !== undefined && oldValue !== null ? String(oldValue) : null,
            String(newValue),
            txHash || null,
            performedBy,
            JSON.stringify(metadata)
        ]);
    } catch (err) {
        console.warn('[AdminWeb3Controller] Nota al registrar gobernanza en DB:', err.message);
    }
}

/**
 * Validador de formato de dirección Ethereum (Hexadecimal 40 caracteres con prefijo 0x)
 */
async function auditAction(req, { adminUser, action, details }) {
    return logAuditEvent(pool, req, { eventType: action, actorUsername: adminUser,
        actorId: req.user?.userId ?? null, category: 'web3_governance', metadata: { details, targetUserId: req.targetUser?.id ?? null, targetUsername: req.targetUser?.username ?? null } });
}

function isValidEthereumAddress(address) {
    return typeof address === 'string' && /^0x[a-fA-F0-9]{40}$/.test(address);
}


/**
 * GET /api/admin/web3/status
 * Retorna el estado global del protocolo, contratos enlazados y saldo del Relayer.
 */
async function getWeb3Status(req, res) {
    try {
        const status = await web3BridgeService.getProtocolStatus();
        return res.status(status.success ? 200 : 503).json(status);
    } catch (error) {
        console.error('[AdminWeb3Controller] Error al obtener estado Web3:', error);
        return res.status(500).json({ success: false, message: 'Error al consultar estado Web3.' });
    }
}

/**
 * POST /api/admin/web3/credit-limit
 * Configura el límite de crédito base on-chain para una billetera.
 */
async function setCreditLimit(req, res) {
    const { walletAddress, limit } = req.body;
    const adminUser = req.user?.username || 'admin';

    if (!isValidEthereumAddress(walletAddress)) {
        return res.status(400).json({ success: false, message: 'Dirección Ethereum inválida.' });
    }

    const parsedLimit = parseFloat(limit);
    if (!/^\d+(\.\d{1,6})?$/.test(String(limit)) || !Number.isFinite(parsedLimit) || parsedLimit < 0 || parsedLimit > 100000000) {
        return res.status(400).json({ success: false, message: 'Límite debe ser un número mayor o igual a 0.' });
    }

    let confirmedResult;
    res.set('Cache-Control', 'no-store');
    try {
        const result = await web3BridgeService.setCreditLimit(walletAddress, parsedLimit);
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al ejecutar transacción on-chain.' });
        }

        confirmedResult = result;
        // The durable operation projects the confirmed exception atomically.
        await auditAction(req, {
            adminUser,
            action: 'WEB3_SET_CREDIT_LIMIT',
            details: `Límite de crédito configurado para ${walletAddress}: ${parsedLimit} RED. Tx: ${result.txHash}`
        }).catch(() => {});

        await logGovernanceAction({
            actionType: 'SET_CREDIT_LIMIT',
            targetContract: process.env.CORE_PROTOCOL_ADDRESS,
            affectedWallet: walletAddress,
            parameterName: 'creditLimits',
            newValue: parsedLimit,
            txHash: result.txHash,
            performedBy: adminUser
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Límite de ${parsedLimit} RED asignado con éxito.`,
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en setCreditLimit:', error);
        res.set('Cache-Control', 'no-store');
        if (confirmedResult) return res.status(202).json({ success: true, pendingReconciliation: true,
            txHash: confirmedResult.txHash,
            message: 'El límite se confirmó en blockchain, pero falta registrar la excepción. No repitas la transacción; revisa su sincronización antes de recalcular el límite.' });
        const status = Number(error?.status);
        if ([400, 409, 503].includes(status)) {
            const payload = {
                success: false,
                message: typeof error.message === 'string' && error.message.length <= 300
                    ? error.message
                    : 'No se pudo completar la operación administrativa.'
            };
            if (error.code) payload.code = error.code;
            if (error.operationId) payload.operationId = error.operationId;
            if (error.state) payload.state = error.state;
            return res.status(status).json(payload);
        }
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/kyc
 * Asigna o revoca el estatus de KYC on-chain para una billetera.
 */
async function setKYCStatus(req, res) {
    const { walletAddress, status } = req.body;
    const adminUser = req.user?.username || 'admin';

    if (!isValidEthereumAddress(walletAddress)) {
        return res.status(400).json({ success: false, message: 'Dirección Ethereum inválida.' });
    }

    try {
        if (typeof status !== 'boolean') return res.status(400).json({ success: false, message: 'El estado KYC debe ser true o false.' });
        const result = await web3BridgeService.setKYCStatus(walletAddress, status);
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al modificar KYC on-chain.' });
        }

        await auditAction(req, {
            adminUser,
            action: 'WEB3_SET_KYC_STATUS',
            details: `KYC ${Boolean(status) ? 'Aprobado' : 'Revocado'} para ${walletAddress}. Tx: ${result.txHash}`
        }).catch(() => {});

        await logGovernanceAction({
            actionType: 'SET_KYC_STATUS',
            targetContract: process.env.CORE_PROTOCOL_ADDRESS,
            affectedWallet: walletAddress,
            parameterName: 'isKYCVerified',
            newValue: Boolean(status) ? 'true' : 'false',
            txHash: result.txHash,
            performedBy: adminUser
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Estatus KYC actualizado a ${Boolean(status) ? 'Activo' : 'Inactivo'}.`,
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en setKYCStatus:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/max-tx
 * Ajusta el Circuit Breaker de monto máximo por transacción.
 */
async function setMaxTransactionAmount(req, res) {
    const { maxAmount } = req.body;
    const adminUser = req.user?.username || 'admin';

    const parsedAmount = parseFloat(maxAmount);
    if (!/^\d+(\.\d{1,6})?$/.test(String(maxAmount)) || !Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100000000) {
        return res.status(400).json({ success: false, message: 'El monto máximo debe ser un número positivo.' });
    }

    try {
        const result = await web3BridgeService.setMaxTransactionAmount(parsedAmount);
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al ajustar monto máximo.' });
        }

        await auditAction(req, {
            adminUser,
            action: 'WEB3_SET_MAX_TX_AMOUNT',
            details: `Monto máximo por tx actualizado a ${parsedAmount} BLUE. Tx: ${result.txHash}`
        }).catch(() => {});

        await logGovernanceAction({
            actionType: 'SET_MAX_TX_AMOUNT',
            targetContract: process.env.CORE_PROTOCOL_ADDRESS,
            parameterName: 'maxTransactionAmount',
            newValue: parsedAmount,
            txHash: result.txHash,
            performedBy: adminUser
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Monto máximo actualizado a ${parsedAmount} BLUE.`,
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en setMaxTransactionAmount:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/commission-rate
 * Ajusta la tasa de comisión de plataforma (BPS).
 */
async function setCommissionRate(req, res) {
    const { commissionBps } = req.body;
    const adminUser = req.user?.username || 'admin';

    const parsedBps = Number(commissionBps);
    if (!/^\d+$/.test(String(commissionBps)) || !Number.isInteger(parsedBps) || parsedBps < 0 || parsedBps > 1000) {
        return res.status(400).json({ success: false, message: 'La tasa debe estar entre 0 y 1000 BPS (0% a 10%).' });
    }

    try {
        const result = await web3BridgeService.setCommissionRate(parsedBps);
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al ajustar comisión.' });
        }

        await auditAction(req, {
            adminUser,
            action: 'WEB3_SET_COMMISSION_RATE',
            details: `Comisión de plataforma ajustada a ${parsedBps} BPS (${parsedBps / 100}%). Tx: ${result.txHash}`
        }).catch(() => {});

        await logGovernanceAction({
            actionType: 'SET_COMMISSION_RATE',
            targetContract: process.env.CORE_PROTOCOL_ADDRESS,
            parameterName: 'commissionBps',
            newValue: parsedBps,
            txHash: result.txHash,
            performedBy: adminUser
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Comisión de plataforma actualizada a ${(parsedBps / 100).toFixed(2)}%.`,
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en setCommissionRate:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/pause
 * Activa o desactiva la pausa de emergencia en CoreProtocol o CollateralVault.
 */
async function setPause(req, res) {
    const { target, action } = req.body; // target: 'protocol' | 'vault'; action: 'pause' | 'unpause'
    const adminUser = req.user?.username || 'admin';

    // V5 uses the external-owner preparation flow. This legacy route signs with
    // the relayer and must never bypass the owner wallet or prepare a partial
    // containment of the four-contract economic suite.
    try {
        if (require('../../services/chainDeployment').configuration().epoch === 'V5_CODEX_163') {
            return res.status(409).json({ success: false, ownerPreparationRequired: true,
                message: 'La Suite V5 requiere preparar cada pausa desde la billetera propietaria. Este flujo directo está deshabilitado.' });
        }
    } catch {
        return res.status(503).json({ success: false, message: 'No se pudo verificar la época de contratos; no se enviará ninguna operación.' });
    }

    if (!['protocol', 'vault'].includes(target) || !['pause', 'unpause'].includes(action)) {
        return res.status(400).json({ success: false, message: "Parámetros inválidos. Use target: 'protocol'|'vault' y action: 'pause'|'unpause'." });
    }

    try {
        let result;
        if (target === 'protocol') {
            result = action === 'pause' ? await web3BridgeService.pauseProtocol() : await web3BridgeService.unpauseProtocol();
        } else {
            result = action === 'pause' ? await web3BridgeService.pauseVault() : await web3BridgeService.unpauseVault();
        }

        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Fallo en la operación de pausa.' });
        }

        await auditAction(req, {
            adminUser,
            action: `WEB3_${action.toUpperCase()}_${target.toUpperCase()}`,
            details: `Operación de emergencia: ${action} en ${target}. Tx: ${result.txHash}`
        }).catch(() => {});

        await logGovernanceAction({
            actionType: `${action.toUpperCase()}_${target.toUpperCase()}`,
            targetContract: target === 'protocol' ? process.env.CORE_PROTOCOL_ADDRESS : process.env.COLLATERAL_VAULT_ADDRESS,
            parameterName: 'paused',
            newValue: action === 'pause' ? 'true' : 'false',
            txHash: result.txHash,
            performedBy: adminUser
        }).catch(() => {});


        return res.status(200).json({
            success: true,
            message: `${target === 'protocol' ? 'CoreProtocol' : 'CollateralVault'} ha sido ${action === 'pause' ? 'PAUSADO' : 'REANUDADO'}.`,
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en setPause:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * GET /api/admin/web3/user-audit/:wallet
 * Auditoría 360° on-chain para cualquier billetera.
 */
async function getUserAudit(req, res) {
    const { wallet } = req.params;

    if (!isValidEthereumAddress(wallet)) {
        return res.status(400).json({ success: false, message: 'Dirección Ethereum inválida.' });
    }

    try {
        const audit = await web3BridgeService.getUserAuditDetailed(wallet, Number(req.query?.offset ?? 0), Number(req.query?.limit ?? 50));
        return res.status(audit.success ? 200 : 503).json(audit);
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en getUserAudit:', error);
        return res.status(500).json({ success: false, message: 'Error al consultar auditoría on-chain.' });
    }
}

/**
 * POST /api/admin/web3/test/process-payment
 * Laboratorio: Simula un pago en el Marketplace emitiendo BLUE al prestador y RED al pagador.
 */
async function simulatePayment(req, res) {
    const { payerWallet, payeeWallet, amount, authorization, signature } = req.body;
    if (!authorization || !signature) return res.status(400).json({ success: false, message: "El pagador debe firmar esta operación." });
    const adminUser = req.user?.username || 'admin';

    if (!isValidEthereumAddress(payerWallet) || !isValidEthereumAddress(payeeWallet)) {
        return res.status(400).json({ success: false, message: 'Direcciones Ethereum inválidas.' });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Monto debe ser mayor a 0.' });
    }

    try {
        const payment = await web3BridgeService.syncPaymentToBlockchain({
            payerWalletAddress: payerWallet,
            payeeWalletAddress: payeeWallet,
            amountBlue: parsedAmount,
            payerUsername: 'admin_test_payer',
            payeeUsername: 'admin_test_payee', authorization, signature
        });

        if(payment?.pending)return res.status(202).json({...payment,success:false,accepted:true});
        const txHash=payment?.success?payment.txHash:null;
        if (!txHash) {
            return res.status(500).json({ success: false, message: 'Error al procesar el pago on-chain (verifique límites y KYC).' });
        }

        await auditAction(req, {
            adminUser,
            action: 'WEB3_SIMULATE_PAYMENT',
            details: `Pago simulado: ${payerWallet} -> ${payeeWallet} (${parsedAmount} BLUE). Tx: ${txHash}`
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Pago de ${parsedAmount} BLUE ejecutado con emisión dual pareada.`,
            txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en simulatePayment:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/test/match-orders
 * Laboratorio: Dispara el cruce bilateral de órdenes en el FifoExchange.
 */
async function executeMatching(req, res) {
    const { maxMatches, maxOrdersScanned } = req.body;
    const adminUser = req.user?.username || 'admin';

    try {
        const result = await web3BridgeService.executeMatching(
            parseInt(maxMatches || 10, 10),
            parseInt(maxOrdersScanned || 20, 10)
        );

        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al ejecutar matching.' });
        }

        await auditAction(req, {
            adminUser,
            action: 'WEB3_EXECUTE_MATCHING',
            details: `Matching de órdenes ejecutado en FifoExchange. Tx: ${result.txHash}`
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: 'Motor de cruce FIFO ejecutado exitosamente.',
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[AdminWeb3Controller] Error en executeMatching:', error);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

/**
 * POST /api/admin/web3/test/mint-test-tokens
 * Laboratorio: Mintea USDT de prueba para una billetera en entornos locales/testnet.
 */
async function mintTestStatus(req,res) {
    res.set('Cache-Control','no-store');
    const id=req.params.requestId;
    const missing=()=>res.status(404).json({success:false,message:'No se encontró la solicitud. Si acabas de enviarla, espera antes de consultar otra vez.'});
    if(!['admin','superadmin'].includes(req.user?.role)||!req.user.userId) return res.status(403).json({success:false});
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))return missing();
    try {
        const config=require('../../services/v6ChainBridge').activeV6Config();
        if(config?.epoch!=='V6_DEMO'||String(config.chainId)!=='11155420') return missing();
        // A status request never runs authorize/reconcile or returns signed bytes.
        const {rows}=await pool.query(`SELECT id,state,steps->0->>'hash' AS hash,
            payload->'faucet'->>'units' AS units,payload->'faucet'->>'wallet' AS wallet
            FROM chain_operations WHERE request_key=$1 AND kind='mint' AND chain_id=$2
              AND payload->>'fingerprint'=$3 AND payload->'faucet'->'actor'->>'id'=$4`,
            ['faucet:'+id.toLowerCase(),config.chainId,config.fingerprint,String(req.user.userId)]);
        const row=rows[0];
        if(!row)return missing();
        const confirmed=row.state==='confirmed' && Boolean(row.hash);
        const pending=['pending','prepared'].includes(row.state);
        const message=confirmed?'Entrega confirmada en la red de prueba.'
            :row.state==='prepared'?'Preparando la entrega. Aún no se registró una firma.'
            :pending?'Transacción firmada. Esperando confirmación de la red. No repitas el envío.'
            :row.state==='failed'?'La red rechazó la entrega.':'La operación requiere revisión. Conserva la referencia.';
        return res.status(confirmed?200:pending?202:409).json({success:confirmed,pending,accepted:pending,
            state:row.state,operationId:row.id,txHash:row.hash||null,amount:require('ethers').formatUnits(row.units,6),
            walletAddress:row.wallet,message});
    } catch { return res.status(503).json({success:false,message:'No se pudo consultar la entrega. Conserva la referencia.'}); }
}

async function mintTestTokens(req, res) {
    const { walletAddress, amount, requestId } = req.body;
    const adminUser = req.user?.username || 'admin';
    if(typeof requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId))
        return res.status(400).json({success:false,message:'Actualiza el panel para generar una referencia válida.'});

    if (!isValidEthereumAddress(walletAddress)) {
        return res.status(400).json({ success: false, message: 'Dirección Ethereum inválida.' });
    }

    const parsedAmount = String(amount);
    if (!['string','number'].includes(typeof amount) || !/^\d{1,4}(?:\.\d{1,6})?$/.test(parsedAmount)
        || Number(parsedAmount) <= 0 || Number(parsedAmount) > 5000) {
        return res.status(400).json({ success: false, message: 'Indica un monto mayor que 0 y hasta 5000 USDT, con un máximo de seis decimales.' });
    }

    try {
        if (!req.user?.username || !req.user.userId) return res.status(403).json({success:false,message:'Sesión administrativa requerida.'});
        const work = web3BridgeService.mintMockUsdt(walletAddress, parsedAmount, requestId, {id:req.user.userId,username:adminUser});
        let timer;
        const waiting=Symbol('processing');
        let result;
        try {
            result=await Promise.race([work,new Promise(resolve=>{timer=setTimeout(()=>resolve(waiting),6000);})]);
        } finally { clearTimeout(timer); }
        if(result===waiting) {
            work.then(r=>{if(!r.success&&!r.pending)console.warn('[FAUCET] Revisión requerida',r.operationId||requestId);},
                ()=>console.warn('[FAUCET] No se pudo completar la solicitud',requestId));
            return res.status(202).json({success:false,pending:true,accepted:false,state:'processing',requestId,
                message:'Se está comprobando la solicitud. Conserva la referencia y consulta el estado.'});
        }
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (result.operationId && !result.success) return res.status(409).json(result);
        if (!result.success) {
            return res.status(500).json({ success: false, message: result.error || 'Error al mintear tokens de prueba.' });
        }

        // Confirmation is audited atomically by the journal, including asynchronous receipts.

        return res.status(200).json({
            success: true,
            message: `${parsedAmount} USDT de prueba transferidos a la billetera.`,
            state:'confirmed',requestId,
            operationId: result.operationId,
            txHash: result.txHash
        });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ success:false, message:'Solicitud en curso. Consulta de nuevo con la misma referencia.' });
        if ([400,409,503].includes(error.status)) {
            return res.status(error.status).json({ success:false, code:error.code, message:error.message });
        }
        console.error('[AdminWeb3Controller] Error en mintTestTokens:', error.code);
        return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
    }
}

function integer(value, min, max) {
    return /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= max;
}
async function setExtensionParams(req, res) {
    const { extensionDays, extensionBps, enabled } = req.body;
    if (!integer(extensionDays,1,365) || !integer(extensionBps,0,10000) || typeof enabled !== 'boolean')
        return res.status(400).json({ success: false, message: 'Plazo entero de 1–365 días, comisión entera de 0–10000 BPS y estado booleano requeridos.' });
    try {
        const result = await web3BridgeService.setExtensionParams(Number(extensionDays), Number(extensionBps), enabled);
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) return res.status(503).json(result);
        await auditAction(req, { adminUser: req.user?.username, action: 'WEB3_EXTENSION_OPTION',
            details: JSON.stringify({ extensionDays, extensionBps, enabled, txHash: result.txHash }) }).catch(() => {});
        return res.status(200).json(result);
    } catch (error) { return res.status(500).json({ success: false, message: 'No se pudo actualizar la opción de prórroga.' }); }
}
async function setUserBenefits(req, res) {
    const { walletAddress, level, margin } = req.body;
    if (!isValidEthereumAddress(walletAddress) || !integer(level,0,255) || !/^\d+(\.\d{1,6})?$/.test(String(margin)))
        return res.status(400).json({ success: false, message: 'Dirección, nivel entero y margen con hasta seis decimales requeridos.' });
    try {
        const result = await web3BridgeService.setUserBenefits(walletAddress, Number(level), String(margin));
        if (result.pending) return res.status(202).json({...result,success:false,accepted:true});
        if (!result.success) return res.status(503).json(result);
        await auditAction(req, { adminUser: req.user?.username, action: 'WEB3_USER_BENEFITS',
            details: JSON.stringify({ walletAddress, level, margin, txHash: result.txHash }) }).catch(() => {});
        return res.status(200).json(result);
    } catch (error) { return res.status(500).json({ success: false, message: 'No se pudieron actualizar los beneficios.' }); }
}

module.exports = {
    setExtensionParams, setUserBenefits,
    getWeb3Status,
    setCreditLimit,
    setKYCStatus,
    setMaxTransactionAmount,
    setCommissionRate,
    setPause,
    getUserAudit,
    simulatePayment,
    executeMatching,
    mintTestTokens, mintTestStatus
};
