import {LAST_FAUCET, prepareFaucet, submitFaucet} from '../modules/demoFaucet.js';
/**
 * ============================================================================
 * [WINTONCOIN] - PANEL ADMINISTRATIVO WEB3 Y SMART CONTRACTS (AdminWeb3Panel.jsx)
 * ============================================================================
 * Panel de control para la gobernanza, auditoría y calibración de la suite económica activa:
 * - Monitoreo en tiempo real de los 5 contratos + Bóveda en Optimism Sepolia / Local.
 * - Calibración on-chain: Límites de crédito, estados KYC, tasas y circuit breakers.
 * - Auditor 360° On-Chain: Diagnóstico financiero de cualquier billetera y lotes de deuda.
 * - Laboratorio de Pruebas: Faucet de USDT, simulación de pagos con emisión dual y matching FIFO.
 * ============================================================================
 */

import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { getApiUrl } from '../modules/config.js';
import ContractConfiguration from '../components/ContractConfiguration.jsx';
import IdentityDocumentReview from '../components/IdentityDocumentReview.jsx';
import Web3Readiness from '../components/Web3Readiness.jsx';
import DemoInventoryPanel from '../components/admin/DemoInventoryPanel.jsx';
import DemoLiquidityPanel from '../components/admin/DemoLiquidityPanel.jsx';
import RapidDeliveryPanel from '../components/admin/RapidDeliveryPanel.jsx';
import SalePolicy from '../components/admin/SalePolicy.jsx';
import V6ModeActivation from '../components/V6ModeActivation.jsx';
import V6EmergencyControl from '../components/V6EmergencyControl.jsx';
import { adminRequest, lookupAdminIdentity } from '../modules/adminRequest.js';
import { administerContract, clearResolvedKyc } from '../modules/ownerWalletAdministration.js';
import { confirmOwnerTransaction } from '../modules/ownerConfirmation.js';
import styles from './AdminWeb3Panel.module.css';

const faucetPath = 'test/mint-test-tokens';
const faucetTitles = {
  retry:'Confirmar reintento', identity:'Verificando destinatario…', confirm:'Confirmar entrega', sending:'Enviando solicitud…',
  checking:'Consultando la entrega…', pending:'Entrega pendiente de confirmar',
  confirmed:'Entrega confirmada', failed:'Solicitud rechazada', conflict:'Solicitud en revisión',
  error:'No se pudo completar la consulta'
};

function FaucetDialog({view, onClose, onContinue, onReview}) {
  const dialog = useRef(null);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  const {phase, body, requestId, operationId, txHash, message} = view;
  const closable = !['identity','sending'].includes(phase);
  const busy = ['identity','sending','checking'].includes(phase);
  return (
    <dialog className={styles.faucetDialog} ref={dialog} aria-labelledby="faucet-title"
      aria-describedby="faucet-details" onCancel={event => {event.preventDefault(); if (closable) onClose();}}>
      <small>USDT DE PRUEBA · DEMO</small>
      <div aria-live="polite" aria-atomic="true">
        <h2 id="faucet-title">{faucetTitles[phase]}</h2>
        {phase === 'checking' && <p>Consulta {view.attempt} de {view.total}. Se está verificando el estado sin repetir el envío.</p>}
      </div>
      {busy && <progress aria-label={faucetTitles[phase]} />}
      <div id="faucet-details">
        {body && <p><strong>{body.amount} USDT {body.username && 'para @' + body.username}</strong>
          <code>{body.walletAddress}</code></p>}
        {phase === 'confirm' && <p>Comprueba el destinatario y el importe. Los USDT de prueba carecen de valor real.</p>}
        {phase === 'retry' && <p>Se volverá a consultar el estado antes de enviar la misma solicitud con la referencia original. Revisa el importe y la billetera.</p>}
        {phase === 'checking' && <p>Puedes cerrar y consultar más tarde con esta referencia.</p>}
        {message && <p>{message}</p>}
        {['pending','conflict'].includes(phase) && <p>Conserva la referencia. Evita crear otra entrega mientras se verifica esta solicitud.</p>}
        {requestId && <p>Referencia de solicitud<code>{requestId}</code></p>}
        {operationId && <p>Operación<code>{operationId}</code></p>}
        {txHash && <p>Transacción<code>{txHash}</code></p>}
      </div>
      {closable && <div className={styles.faucetButtons}>
        <button type="button" onClick={onClose}>{['confirm','retry'].includes(phase) ? 'Cancelar' : 'Cerrar'}</button>
        {phase === 'pending' && view.canRetry && <button type="button" onClick={onReview}>Revisar reintento</button>}
        {phase === 'retry' && <button type="button" onClick={onContinue}>Confirmar reintento</button>}
        {phase === 'confirm' && <button type="button" onClick={onContinue}>Confirmar entrega</button>}
        {['pending','conflict'].includes(phase) && <button type="button" onClick={onContinue}>Consultar estado</button>}
      </div>}
    </dialog>
  );
}

export default function AdminWeb3Panel() {
  const [activeTab, setActiveTab] = useState('directory'); // 'directory', 'governance', 'auditor', 'sandbox'
  const [statusData, setStatusData] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState('');
  const [v6Candidate, setV6Candidate] = useState(null);
  const [v6CandidateError, setV6CandidateError] = useState('');
  const [toastMessage, setToastMessage] = useState(null);
  const [activeAction, setActiveAction] = useState('');
  const actionLoading = Boolean(activeAction);
  const [kycFeedback, setKycFeedback] = useState('');
  const [recoveryId,setRecoveryId]=useState('');
  const [recoveryHash,setRecoveryHash]=useState('');
  const [lastOwnerOperation,setLastOwnerOperation]=useState(null);
  const [pauseConfirmation,setPauseConfirmation]=useState('');
  const [pauseProgress,setPauseProgress]=useState('');

  // Form states - Gobernanza
  const [policyInitUser, setPolicyInitUser] = useState('');
  const [creditLimitWallet, setCreditLimitWallet] = useState('');
  const [creditLimitAmount, setCreditLimitAmount] = useState('');

  const [kycWallet, setKycWallet] = useState('');
  const [kycStatus, setKycStatus] = useState(true);

  const [maxTxAmount, setMaxTxAmount] = useState('');
  const [commissionBps, setCommissionBps] = useState('');

  // Form states - Auditoría 360
  const [auditWallet, setAuditWallet] = useState('');
  const [auditResult, setAuditResult] = useState(null);
  const [auditing, setAuditing] = useState(false);

  // Form states - Sandbox / Laboratorio
  const [faucetWallet, setFaucetWallet] = useState('');
  const [faucetAmount, setFaucetAmount] = useState('500');

  const [faucetView, setFaucetView] = useState(null);
  const [reference, setReference] = useState(() => {
    try { return localStorage.getItem(LAST_FAUCET) || ''; } catch { return ''; }
  });

  const [simPayer, setSimPayer] = useState('');
  const [simPayee, setSimPayee] = useState('');
  const [simAmount, setSimAmount] = useState('100');
  const [simAuthorization, setSimAuthorization] = useState('');
  const [simSignature, setSimSignature] = useState('');

  // Form states - Configuración de Prórroga desde nivel 3
  const [extensionDaysAdmin, setExtensionDaysAdmin] = useState('30');
  const [extensionBpsAdmin, setExtensionBpsAdmin] = useState('500');
  const [extensionEnabled, setExtensionEnabled] = useState(true);
  const [benefitWallet, setBenefitWallet] = useState('');
  const [benefitLevel, setBenefitLevel] = useState('3');
  const [benefitMargin, setBenefitMargin] = useState('0');

  const showToast = (msg) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 4000);
  };

  const copyToClipboard = (text, label) => {
    navigator.clipboard.writeText(text);
    showToast(`📋 ${label} copiado al portapapeles`);
  };

  // Carga inicial del estado del protocolo
  const fetchStatus = async () => {
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),30000);
    setLoadingStatus(true);
    setStatusError('');
    try {
      const res=await fetch(`${getApiUrl()}/api/admin/web3/status`,{
        credentials:'include',cache:'no-store',signal:controller.signal,
        headers:{'Content-Type':'application/json'}
      });
      if(res.status===401||res.status===403)throw new Error('Tu sesión administrativa no está autorizada. Vuelve a iniciar sesión como administrador.');
      if(!res.ok)throw new Error(`El servidor no pudo consultar los contratos (HTTP ${res.status}). Reintenta la conexión; si continúa, revisa el acceso del servidor a blockchain.`);
      const data=await res.json();
      if(data.success!==true)throw new Error('No se pudo comprobar el estado de los contratos. Reintenta la conexión.');
      setStatusData(data);
    }catch(err){
      setStatusData(null);
      setStatusError(err.name==='AbortError'?'La consulta tardó más de 30 segundos. Puedes reintentar la conexión.':err.message);
    }finally{
      clearTimeout(timer);
      setLoadingStatus(false);
    }
  };

  const fetchV6Candidate = async (signal) => {
    if (!['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname)) return;
    try {
      setV6CandidateError('');
      const response = await fetch(`${getApiUrl()}/api/admin/web3/v6-candidate`, { credentials: 'include', cache: 'no-store', signal });
      if (!response.ok) throw new Error('No se pudo verificar el conjunto de contratos propuesto.');
      const data = await response.json();
      if (data.success !== true || typeof data.configured !== 'boolean') throw new Error('No se pudo verificar la respuesta del protocolo.');
      // Si el candidato no está configurado, se almacena el estado base directamente
      if (!data.configured) { setV6Candidate(data); return; }
      // Se consulta la preparación operativa (readiness) para habilitar la activación desde PRELAUNCH_FROZEN
      const readiness = await fetch(`${getApiUrl()}/api/admin/web3/v6-mode/readiness`, {
        credentials:'include', cache:'no-store', signal
      });
      const state = readiness.ok ? await readiness.json() : {};
      // Se combinan los datos del candidato (incluyendo mode: 'NORMAL') con el estado de readiness
      setV6Candidate({...data, activationReady:state.success === true && state.activationReady === true,
        activationMessage:state.message});
    } catch (error) {
      if (error.name !== 'AbortError') setV6CandidateError(error.message);
    }
  };

  const refreshProtocolState = async () => {
    await Promise.all([fetchStatus(), fetchV6Candidate()]);
  };

  useEffect(() => {
    fetchStatus();
    const controller = new AbortController();
    fetchV6Candidate(controller.signal);
    return () => controller.abort();
  }, []);

  const verifyOwnerTransaction=async(event)=>{
    event.preventDefault();setActiveAction('verify');
    try{
      const result = await confirmOwnerTransaction(recoveryId.trim(), recoveryHash.trim());
      clearResolvedKyc(result);
      if (result.operationId === lastOwnerOperation?.operationId) setKycFeedback('');
      setLastOwnerOperation(result);
      if (result.state === 'conflict' || result.state === 'failed') showToast(`❌ ${result.message || 'La operación requiere revisión.'}`);
      else showToast(result.success?'✅ Cambio confirmado en blockchain.':`⏳ ${result.message||'La operación sigue pendiente.'}`);
      if(result.success)fetchStatus();
    }catch(error){showToast(`❌ ${error.message}`);}
    finally{setActiveAction('');}
  };

  // Helper genérico para peticiones administrativas
  const executeAdminPost = async (endpoint, body, successMsg) => {
    if (!statusData || loadingStatus) { showToast('Espera una lectura confirmada del contrato.'); return; }
    if (actionLoading) return;
    const isKyc = endpoint === '/api/admin/web3/kyc';
    const API_URL = getApiUrl();


    try {
      setActiveAction(endpoint);
      if (isKyc) setKycFeedback('Consultando la identidad y la billetera del usuario…');
      if (body.username) {
        const identity = await lookupAdminIdentity(body.username);
        if (endpoint === '/api/admin/web3/policy-credit-init' && !/^[1-9]\d*$/.test(String(identity.userId ?? ''))) {
          throw new Error('No se pudo verificar el identificador interno del usuario en el servidor.');
        }
        const confirmHeader = endpoint === '/api/admin/web3/policy-credit-init'
          ? `Inicializar límite de compromiso RED por política oficial para @${identity.username} (ID #${identity.userId})\n(Sin crear excepción manual)`
          : isKyc ? `Preparar ${body.status ? 'aprobación' : 'revocación'} de KYC de @${identity.username}`
          : `Confirmar cambio para @${identity.username}`;
        if (!window.confirm(`${confirmHeader}\nBilletera asociada: ${identity.walletAddress}`)) {
          if (isKyc) setKycFeedback('Cambio cancelado antes de solicitar firma.');
          return;
        }
        body = {...body, userId:identity.userId, walletAddress:identity.walletAddress};
      }
      const ownerActions={
        '/api/admin/web3/policy-credit-init':['policy_credit_init',{userId:body.userId,walletAddress:body.walletAddress}],
        '/api/admin/web3/credit-limit':['credit_limit',body],
        '/api/admin/web3/kyc':['kyc',body],
        '/api/admin/web3/max-tx':['max_transaction',{amount:body.maxAmount}],
        '/api/admin/web3/commission-rate':['commission',{value:String(Number(body.commissionBps)/100)}],
        '/api/admin/web3/extension-params':['extension_option',body],
        '/api/admin/web3/user-benefits':['user_benefits',body]
      };
      if (ownerActions[endpoint]) {
        const [action,input]=ownerActions[endpoint];
        const report = (message, operation) => {
          setKycFeedback(message);
          if (operation) {
            setLastOwnerOperation(operation);
            setRecoveryId(operation.operationId);
            setRecoveryHash(operation.txHash || '');
          }
        };
        const result=await administerContract(action, input, isKyc ? report : undefined);
        const confirmedMsg = isKyc && result.confirmedInitialLimit != null
          ? `KYC y límite inicial de ${result.confirmedInitialLimit} RED confirmados para ${input.username}.`
          : successMsg;
        if (isKyc) report(result.success ? confirmedMsg : result.message, result);
        setLastOwnerOperation(result);
        if(result.success){showToast(`✅ ${confirmedMsg} · ${result.txHash||''}`);setAuditResult(null);fetchStatus();}
        else if(result.pending){showToast(`⏳ ${result.message} Referencia: ${result.operationId||''} · ${result.txHash||''}`);}
        else throw new Error(result.message||'El contrato no confirmó el cambio.');
        return result;
      }
      const send = async payload => {
        const response = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload)
        });
        return {res:response, data:await response.json()};
      };
      const {res,data} = await send(body);
      if (res.status===202 && data.accepted) {showToast('Operación registrada. Referencia: '+data.operationId+'. Se confirmará automáticamente.');return data;}
      if (!res.ok || data.success !== true) {
        if (res.status === 401) { window.location.assign('/admin.html'); return; }
        throw new Error(data.message || data.error || 'No se pudo confirmar la operación.');
      }

      showToast(data.pendingReconciliation ? data.message : `✅ ${successMsg}`);
      fetchStatus(); // Refrescar parámetros
      return data;
    } catch (err) {
      if (isKyc) {
        setKycFeedback(err.message);
        if (err.code === 'REVIEW_CANCELLED') return;
        if (err.code === 'ACTION_REJECTED') {
          setLastOwnerOperation(null);
          setRecoveryId('');
          setRecoveryHash('');
        }
      }
      showToast('❌ ' + err.message);
    } finally {
      setActiveAction('');
    }
  };

  // 0. Inicializar Límite de Compromiso RED según Política Vigente (sin excepción manual)
  const handleInitPolicyCreditLimit = async (e) => {
    e.preventDefault();
    const cleaned = policyInitUser.trim();
    if (!cleaned) return;
    const result = await executeAdminPost(
      '/api/admin/web3/policy-credit-init',
      { username: cleaned },
      `Límite de compromiso RED inicializado por política vigente para ${cleaned}`
    );
    if (result?.success) {
      setPolicyInitUser('');
    }
  };

  // 1. Asignar Límite de Crédito (Excepción individual)
  const handleSetCreditLimit = (e) => {
    e.preventDefault();
    if (!creditLimitWallet || !creditLimitAmount) return;
    executeAdminPost(
      '/api/admin/web3/credit-limit',
      { username: creditLimitWallet, limit: creditLimitAmount },
      `Límite de ${creditLimitAmount} RED asignado a ${creditLimitWallet.slice(0, 8)}...`
    );
  };

  // 2. Modificar KYC
  const handleSetKYC = (e) => {
    e.preventDefault();
    if (!kycWallet) return;
    executeAdminPost(
      '/api/admin/web3/kyc',
      { username: kycWallet, status: kycStatus },
      `KYC ${kycStatus ? 'aprobado' : 'revocado'} para ${kycWallet}.`
    );
  };

  // 3. Modificar Circuit Breaker
  const handleSetMaxTx = (e) => {
    e.preventDefault();
    if (!maxTxAmount) return;
    executeAdminPost(
      '/api/admin/web3/max-tx',
      { maxAmount: maxTxAmount },
      `Monto máximo por transacción fijado en ${maxTxAmount} BLUE`
    );
  };

  // 4. Modificar Comisión
  const handleSetCommission = (e) => {
    e.preventDefault();
    if (!commissionBps) return;
    executeAdminPost(
      '/api/admin/web3/commission-rate',
      { commissionBps },
      `Comisión de plataforma fijada en ${commissionBps} BPS`
    );
  };

  // 5. Configurar Parámetros de Prórroga desde nivel 3
  const handleSetExtensionParams = (e) => {
    e.preventDefault();
    executeAdminPost(
      '/api/admin/web3/extension-params',
      { extensionDays: extensionDaysAdmin, extensionBps: extensionBpsAdmin, enabled: extensionEnabled },
      `Parámetros de prórroga configurados (${extensionDaysAdmin} días, ${extensionBpsAdmin} BPS)`
    );
  };

  // 6. Auditoría 360° On-Chain
  const handleAuditWallet = async (e) => {
    e.preventDefault();
    if (!auditWallet) return;

    try {
      setAuditing(true);
      setAuditResult(null);
      const API_URL = getApiUrl();


      const identity = await lookupAdminIdentity(auditWallet);
      const res = await fetch(`${API_URL}/api/admin/web3/user-audit/${identity.walletAddress}`, {
        credentials: 'include',
        headers: {

          'Content-Type': 'application/json'
        }
      });

      const data = await res.json();
      if (!res.ok || data.success === false) {
        throw new Error(data.message || 'Error al auditar billetera');
      }
      setAuditResult({...data, auditedUsername:identity.username});
      showToast('🔍 Auditoría on-chain actualizada');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    } finally {
      setAuditing(false);
    }
  };

  // 7. Sandbox: Faucet USDT
  const faucetController = useRef(null);
  useEffect(() => () => faucetController.current?.abort(), []);
  const closeFaucet = () => {
    faucetController.current?.abort();
    setFaucetView(null);
  };
  const runFaucet = async intent => {
    const controller = new AbortController();
    faucetController.current = controller;
    setActiveAction(faucetPath);
    const update = result => {
      if (controller.signal.aborted) return;
      if (result.requestId) setReference(result.requestId);
      setFaucetView({...intent, ...result});
    };
    try {
      const result = await submitFaucet(intent, {
        send: payload => adminRequest(faucetPath, {
          method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)
        }, 'El envío'),
        lookup: id => adminRequest(faucetPath + '/' + encodeURIComponent(id), {method:'GET'}, 'La consulta', 6),
        signal: controller.signal, progress: update
      });
      update(result);
      if (result.phase === 'confirmed') {
        setAuditResult(null);
        fetchStatus();
      }
    } catch (error) {
      update({phase:'error', message:error.message});
    } finally {
      setActiveAction('');
    }
  };

  const handleMintFaucet = async e => {
    e.preventDefault();
    if (actionLoading || !statusData || loadingStatus) return;
    setActiveAction(faucetPath);
    setFaucetView({phase:'identity'});
    try {
      const {username, userId, walletAddress} = await lookupAdminIdentity(faucetWallet.trim());
      const intent = prepareFaucet({username, userId, walletAddress, amount:faucetAmount});
      if (intent.requestId) return await runFaucet(intent);
      setFaucetView({...intent, phase:'confirm'});
    } catch (error) {
      setFaucetView({phase:'error', message:error.message});
    } finally {
      setActiveAction('');
    }
  };

  // 8. Sandbox: Simular Pago Marketplace
  const handleSimulatePayment = (e) => {
    e.preventDefault();
    if (!simPayer || !simPayee || !simAmount) return;
    let authorization;
    try { authorization = JSON.parse(simAuthorization); }
    catch { showToast('La autorización firmada debe ser un objeto JSON válido.'); return; }
    executeAdminPost(
      '/api/admin/web3/test/process-payment',
      { payerUsername: simPayer, payeeUsername: simPayee, amount: simAmount, authorization, signature: simSignature },
      `Pago de ${simAmount} BLUE procesado con emisión pareada 1:1`
    );
  };

  // 9. Sandbox: Cruce Manual Fifo
  const handleMatchOrders = () => {
    executeAdminPost(
      '/api/admin/web3/test/match-orders',
      { maxMatches: 10, maxOrdersScanned: 20 },
      'Cruce de órdenes ejecutado en FifoExchange'
    );
  };

  const contractPauses = statusData?.parameters?.contractPauses || {};
  const hasVerifiedPauseSuite = ['CoreProtocol', 'CollateralVault', 'FifoExchange', 'ProtocolTreasury']
    .every((key) => typeof contractPauses[key] === 'boolean');
  const pauseTargets = [
    ['protocol', 'CoreProtocol', contractPauses.CoreProtocol],
    ['exchange', 'Exchange FIFO', contractPauses.FifoExchange],
    ['treasury', 'Tesorería ProtocolTreasury', contractPauses.ProtocolTreasury],
    ['vault', 'Bóveda CollateralVault', contractPauses.CollateralVault]
  ];
  const allEconomicContractsPaused = hasVerifiedPauseSuite
    && statusData?.parameters?.allEconomicContractsPaused === true
    && pauseTargets.every(([, , paused]) => paused === true);

  const handlePauseEconomicSuite = async () => {
    if (!hasVerifiedPauseSuite) {
      showToast('❌ Primero debe confirmarse el estado on-chain de los cuatro contratos.');
      return;
    }
    const pendingTargets = pauseTargets.filter(([, , paused]) => paused === false);
    if (pendingTargets.length === 0) {
      showToast('✅ Los cuatro contratos económicos ya están pausados.');
      return;
    }
    if (pauseConfirmation !== 'PAUSAR SUITE ECONOMICA') {
      showToast('❌ Escribe la frase de confirmación exactamente como se muestra.');
      return;
    }
    const accepted = window.confirm(
      `Se solicitarán ${pendingTargets.length} firmas independientes de la billetera propietaria. `+
      'La pausa puede quedar parcial si cancelas una firma. ¿Continuar?'
    );
    if (!accepted) return;

    setActiveAction('pause');
    try {
      for (let index = 0; index < pendingTargets.length; index += 1) {
        const [target, label] = pendingTargets[index];
        setPauseProgress(`Pausando ${label} (${index + 1}/${pendingTargets.length})…`);
        const result = await administerContract(`pause_${target}`, {});
        setLastOwnerOperation(result);
        if (!result.success) {
          if (result.pending) {
            throw new Error(`${label} quedó pendiente. Conserva la referencia ${result.operationId || 'mostrada arriba'} y no repitas la firma.`);
          }
          throw new Error(result.message || `No se confirmó la pausa de ${label}.`);
        }
      }
      setPauseConfirmation('');
      setPauseProgress('Verificando la contención completa en blockchain…');
      await fetchStatus();
      showToast('✅ Pausas confirmadas. Comprueba que los cuatro contratos indiquen “Pausado en blockchain”.');
    } catch (error) {
      showToast(`❌ ${error.message}`);
      await fetchStatus();
    } finally {
      setPauseProgress('');
      setActiveAction('');
    }
  };

  return (
    <div className={styles.panelContainer}>
      {faucetView && <FaucetDialog view={faucetView} onClose={closeFaucet}
        onReview={() => setFaucetView({...faucetView, phase:'retry'})}
        onContinue={() => runFaucet(faucetView)} />}
      {/* Header Principal */}
      <div className={styles.headerSection}>
        <div className={styles.headerTitleGroup}>
          <h1>
            <span>⚙️</span> Panel de Control Smart Contracts
          </h1>
          <p className={styles.headerSubtitle}>
            Configuración de contratos, permisos e historial de operaciones
          </p>
        </div>

        <div className={styles.networkBadgeContainer}>
          <a
            href="/admin-panel.html"
            className={styles.copyBtn}
            style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '6px', color: '#38bdf8' }}
            title="Volver al Panel Administrativo General"
          >
            ⬅ Volver al Panel General
          </a>
          <div className={styles.networkBadge}>
            <span className={statusData?.parameters?.paused ? styles.pulseDotPaused : styles.pulseDot}></span>
            <span>{statusData?.network || 'Conectando red...'}</span>
          </div>
          <button onClick={fetchStatus} className={styles.copyBtn} title="Recargar Estado">
            🔄 Refrescar
          </button>
        </div>
      </div>

      {['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname) && <section aria-label="Contratos propuestos en Demo" style={{ padding: '1rem', margin: '1rem 0', border: '1px solid #475569', borderRadius: '0.75rem' }}>
        <h2>Contratos propuestos en Demo</h2>
        <p>Esta información es independiente de la suite activa y sus controles de pausa.</p>
        {v6CandidateError ? <p role="alert">{v6CandidateError} No se puede confirmar su estado.</p>
          : !v6Candidate ? <p>Consultando contratos…</p>
          : !v6Candidate.configured ? <p>No hay contratos propuestos.</p>
          : <><p>Modo verificado: <strong>{
              v6Candidate.mode === 'NORMAL' ? 'NORMAL (Activo)' :
              v6Candidate.mode === 'PRELAUNCH_FROZEN' ? 'Prelanzamiento congelado (PRELAUNCH_FROZEN)' :
              v6Candidate.mode === 'EMERGENCY_EXIT_ONLY' ? 'Parada Operativa (EMERGENCY_EXIT_ONLY)' :
              'No confirmado'
            }</strong></p>
            <p>Red: {v6Candidate.chainId} · Bloque: {v6Candidate.blockNumber}</p></>}
        <V6ModeActivation candidate={v6Candidate} onVerified={refreshProtocolState} />
      </section>}

      <Web3Readiness />
      {['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname) && (
        <><DemoInventoryPanel /><DemoLiquidityPanel /></>
      )}
      {lastOwnerOperation?.operationId&&<p role="status">
        Última operación: <strong>{lastOwnerOperation.state|| (lastOwnerOperation.pending?'Pendiente':'Confirmada')}</strong>.
        Referencia: <code>{lastOwnerOperation.operationId}</code>
        {lastOwnerOperation.txHash&&<> · Transacción: <code>{lastOwnerOperation.txHash}</code></>}
      </p>}
      {lastOwnerOperation?.operationId && !statusData && (
        <div role='status' style={{margin:'0.5rem 0 0.75rem',padding:'0.75rem 1rem',borderRadius:'0.5rem',border:'1px solid #f59e0b',backgroundColor:'rgba(245,158,11,0.12)',color:'#fef3c7',fontSize:'0.875rem',display:'flex',flexWrap:'wrap',alignItems:'center',gap:'0.75rem'}}>
          <span>No vuelvas a firmar. No se pudo actualizar el estado del panel automáticamente.</span>
          <button type='button' onClick={fetchStatus} disabled={loadingStatus} style={{minHeight:36,padding:'0.35rem 0.75rem',cursor:'pointer'}}>{loadingStatus?'Consultando...':'Reintentar lectura'}</button>
        </div>
      )}
      <details>
        <summary>Verificar una firma administrativa ya enviada</summary>
        <p>Si la billetera envió una transacción y se perdió la respuesta, introduce la referencia y el identificador de la transacción. No vuelvas a firmar.</p>
        <form onSubmit={verifyOwnerTransaction}>
          <label>Referencia de operación<input value={recoveryId} onChange={event=>setRecoveryId(event.target.value)} required /></label>
          <label>Identificador de transacción<input value={recoveryHash} onChange={event=>setRecoveryHash(event.target.value)} required /></label>
          <button type="submit" disabled={actionLoading}>Comprobar en blockchain</button>
        </form>
      </details>

      {/* Barra de Estado del Relayer */}
      {statusData?.relayer && (
        <div className={styles.relayerCard}>
          <div className={styles.relayerInfo}>
            <span className={styles.relayerLabel}>Procesador de pagos:</span>
            <span className={styles.relayerAddress}>{statusData.relayer.address}</span>
            <button
              onClick={() => copyToClipboard(statusData.relayer.address, 'Dirección del Relayer')}
              className={styles.copyBtn}
            >
              Copiar
            </button>
          </div>
          <div className={styles.relayerInfo}>
            <span className={styles.relayerLabel}>Saldo Disponible:</span>
            <span className={styles.relayerBalance}>{statusData.relayer.balanceEth} ETH</span>
          </div>
        </div>
      )}

      {/* Navegación por Pestañas */}
      <div className={styles.tabsNav}>
        <button
          className={`${styles.tabBtn} ${activeTab === 'directory' ? styles.activeTabBtn : ''}`}
          onClick={() => setActiveTab('directory')}
        >
          📂 Directorio de Contratos
        </button>
        <button
          className={`${styles.tabBtn} ${activeTab === 'governance' ? styles.activeTabBtn : ''}`}
          onClick={() => setActiveTab('governance')}
        >
          ⚖️ Gobernanza & Parámetros
        </button>
        <button
          className={`${styles.tabBtn} ${activeTab === 'auditor' ? styles.activeTabBtn : ''}`}
          onClick={() => setActiveTab('auditor')}
        >
          🔍 Auditoría 360° On-Chain
        </button>
        <button
          className={`${styles.tabBtn} ${activeTab === 'sandbox' ? styles.activeTabBtn : ''}`}
          onClick={() => setActiveTab('sandbox')}
        >
          🧪 Laboratorio de Pruebas
        </button>
      </div>

      {/* Alerta de Desconexión / Error de Carga */}
      {!statusData && !loadingStatus && (
        <div style={{
          background: 'rgba(239, 68, 68, 0.12)',
          border: '1px solid rgba(239, 68, 68, 0.35)',
          borderRadius: '16px',
          padding: '1.25rem',
          marginBottom: '1.5rem',
          color: '#f87171',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          backdropFilter: 'blur(10px)',
        }}>
          <div style={{ fontWeight: 800, fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span>⚠️</span> No pudimos consultar los contratos
          </div>
          <div style={{ fontSize: '0.84rem', color: '#cbd5e1', lineHeight: '1.45' }}>
            {statusError || 'Reintenta la conexión para comprobar el estado de los contratos.'}
          </div>
          <button
            onClick={fetchStatus}
            style={{
              alignSelf: 'flex-start',
              marginTop: '4px',
              background: 'rgba(255, 255, 255, 0.1)',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              color: '#ffffff',
              padding: '6px 14px',
              borderRadius: '8px',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            🔄 Reintentar Conexión
          </button>
        </div>
      )}

      {/* TAB 1: DIRECTORIO DE CONTRATOS */}
      {activeTab === 'directory' && (
        <div className={styles.contractsGrid}>
          {statusData?.contracts &&
            Object.entries(statusData.contracts).map(([name, address]) => (
              <div key={name} className={styles.contractCard}>
                <div className={styles.cardHeader}>
                  <span className={styles.contractName}>{name}</span>
                  <span className={styles.contractBadge}>V4 Inmutable</span>
                </div>
                <div className={styles.addressBox}>
                  <span className={styles.addressText} title={address}>
                    {address}
                  </span>
                  <button
                    onClick={() => copyToClipboard(address, `Dirección de ${name}`)}
                    className={styles.copyBtn}
                  >
                    Copiar
                  </button>
                </div>
              </div>
            ))}
        </div>
      )}

      {/* TAB 2: GOBERNANZA Y PARÁMETROS */}
      {activeTab === 'governance' && (
        <div className={styles.actionsGrid}>
<ContractConfiguration onUpdated={fetchStatus} />
{['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname) && <RapidDeliveryPanel />}
{statusData?.parameters?.salePolicy && <SalePolicy parameters={statusData.parameters}
  key={JSON.stringify([statusData.parameters.commissionRateBps,statusData.parameters.salePolicy])}
  refresh={fetchStatus} onOperation={setLastOwnerOperation} />}
<IdentityDocumentReview />

          {/* Inicializar Límite de Compromiso RED por Política Oficial (sin excepción manual) */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>⚖️ Inicializar Límite de Compromiso RED por Política</h3>
            <p className={styles.actionPanelDesc}>
              Para cuentas con KYC verificado y límite pendiente. Aplica la política vigente sin crear una excepción individual. Comprueba primero si hay una firma en curso.
            </p>
            <form onSubmit={handleInitPolicyCreditLimit}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel} htmlFor="policy-init-user">Nombre de usuario</label>
                <input
                  id="policy-init-user"
                  type="text"
                  placeholder="Nombre de usuario"
                  value={policyInitUser}
                  onChange={(e) => setPolicyInitUser(e.target.value)}
                  disabled={actionLoading}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                {activeAction === '/api/admin/web3/policy-credit-init' ? 'Procesando...' : 'Preparar y Firmar por Política'}
              </button>
            </form>
          </div>

          {/* Asignar Límite de Crédito */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>💳 Excepción individual del límite RED</h3>
            <p className={styles.actionPanelDesc}>
              Aplica un límite aprobado a una persona concreta. Esta excepción se conserva cuando se recalculan las reglas generales; la garantía se suma por separado.
            </p>
            <form onSubmit={handleSetCreditLimit}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Nombre de usuario</label>
                <input
                  type="text"
                  placeholder="Nombre de usuario"
                  value={creditLimitWallet}
                  onChange={(e) => setCreditLimitWallet(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Nuevo Límite Base (RED)</label>
                <input
                  type="number"
                  step="0.01"
                  placeholder="Ej: 500"
                  value={creditLimitAmount}
                  onChange={(e) => setCreditLimitAmount(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                {activeAction === '/api/admin/web3/credit-limit' ? 'Procesando...' : 'Asignar Límite On-Chain'}
              </button>
            </form>
          </div>

          {/* Gestión de KYC On-Chain */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>🛡️ Estado KYC On-Chain</h3>
            <p className={styles.actionPanelDesc}>
              En un alta elegible, una sola transacción aprueba el KYC y asigna el límite inicial de compromiso RED. Revisa el importe antes de firmar. Si recargaste, consulta el mismo usuario y estado para recuperar la operación sin repetir la firma.
            </p>
            <form onSubmit={handleSetKYC}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Nombre de usuario</label>
                <input
                  type="text"
                  placeholder="Nombre de usuario"
                  disabled={actionLoading}
                  value={kycWallet}
                  onChange={(e) => { setKycWallet(e.target.value); setKycFeedback(''); }}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Estatus de Verificación</label>
                <select
                  disabled={actionLoading}
                  value={kycStatus ? 'true' : 'false'}
                  onChange={(e) => { setKycStatus(e.target.value === 'true'); setKycFeedback(''); }}
                  className={styles.formInput}
                >
                  <option value="true">Aprobado / Verificado (Permitido)</option>
                  <option value="false">Revocado / Suspendido (Bloqueado)</option>
                </select>
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                {activeAction === '/api/admin/web3/kyc' ? 'KYC en curso…' : 'Actualizar Estado KYC'}
              </button>
              {kycFeedback && <p role="status" className={styles.actionPanelDesc}>{kycFeedback}</p>}
            </form>
          </div>

          {/* Circuit Breaker & Parámetros */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>⚡ Límite por pago</h3>
            <p className={styles.actionPanelDesc}>
              Ajusta el importe máximo permitido por operación. La comisión se configura en Reglas generales.
            </p>
            <form onSubmit={handleSetMaxTx} style={{ marginBottom: '1.25rem' }}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>
                  Monto Máximo por Transacción (Actual: {statusData?.parameters?.maxTransactionAmount} BLUE)
                </label>
                <input
                  type="number"
                  placeholder="Ej: 5000"
                  value={maxTxAmount}
                  onChange={(e) => setMaxTxAmount(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                Actualizar Techo por Tx
              </button>
            </form>


          </div>

          {/* Configuración de Prórroga de Compromiso (Nivel 4+) */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>⏳ Parámetros de Prórroga (desde nivel 3)</h3>
            <p className={styles.actionPanelDesc}>
              Configura los plazos y recargos habilitados. Prórrogas desde nivel 3; margen exclusivo para recargos desde nivel 5. Los valores se confirman en blockchain.
            </p>
            <p>Opciones confirmadas: {statusData?.parameters?.extensionOptions?.map((option) =>
              (option.days + ' días / ' + option.bps / 100 + '% / ' + (option.enabled ? 'habilitada' : 'deshabilitada'))).join(' · ') || 'No disponibles'}</p>
            <label><input type="checkbox" checked={extensionEnabled} onChange={(event) => setExtensionEnabled(event.target.checked)} /> Habilitar esta opción</label>
            <form onSubmit={handleSetExtensionParams} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Plazo de esta opción (días)</label>
                <input
                  type="number"
                  placeholder="Ej: 30"
                  value={extensionDaysAdmin}
                  onChange={(e) => setExtensionDaysAdmin(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Tarifa de Prórroga BPS (Ej: 500 = 5.00%)</label>
                <input
                  type="number"
                  placeholder="Ej: 500"
                  value={extensionBpsAdmin}
                  onChange={(e) => setExtensionBpsAdmin(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                Guardar opción de prórroga
              </button>
            </form>
          </div>

          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>Nivel y margen para recargos</h3>
            <p>El margen empieza en cero, solo se utiliza desde el nivel 5 y no permite pagar nuevos servicios.
              Cambiar el nivel no elimina compromisos ni márgenes ya utilizados.</p>
            <form onSubmit={(event) => { event.preventDefault(); executeAdminPost('/api/admin/web3/user-benefits',
              { username: benefitWallet, level: benefitLevel, margin: benefitMargin }, 'Beneficios confirmados en blockchain'); }}>
              <label className={styles.formGroup}>Nombre de usuario<input className={styles.formInput} value={benefitWallet} onChange={(event) => setBenefitWallet(event.target.value)} required /></label>
              <label className={styles.formGroup}>Nivel<input className={styles.formInput} type="number" min="0" max="255" step="1" value={benefitLevel} onChange={(event) => setBenefitLevel(event.target.value)} required /></label>
              <label className={styles.formGroup}>Margen máximo para recargos (RED)<input className={styles.formInput} inputMode="decimal" value={benefitMargin} onChange={(event) => setBenefitMargin(event.target.value)} required /></label>
              <button className={styles.submitBtn} disabled={actionLoading || loadingStatus || !statusData}>Guardar beneficios</button>
            </form>
          </div>

          {/* Paradas de Emergencia: En suites V6 se utiliza exclusivamente ProtocolModeController (Circuit Breaker atómico) */}
          {(/^V6(?:_|$)/.test(String(statusData?.epoch || v6Candidate?.epoch || '')) || statusData?.epoch === 'V6_DEMO') ? (
            <V6EmergencyControl
              currentMode={statusData?.mode || v6Candidate?.mode || null}
              loadingStatus={loadingStatus}
              actionLoading={actionLoading}
              setActionLoading={busy => setActiveAction(busy ? 'emergency' : '')}
              setLastOwnerOperation={setLastOwnerOperation}
              showToast={showToast}
              onModeChanged={refreshProtocolState}
            />
          ) : (
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>🚨 Paradas de Emergencia (Pausa)</h3>
            <p className={styles.actionPanelDesc}>
              La contención solo se considera completa cuando Core, Bóveda, Exchange y Tesorería están pausados.
              Cada contrato requiere una confirmación independiente de la billetera propietaria.
            </p>
            <p role="status" aria-live="polite" style={{ color: allEconomicContractsPaused ? '#4ade80' : '#f87171', fontWeight: 700 }}>
              {!hasVerifiedPauseSuite
                ? 'Estado no verificado: falta al menos una lectura on-chain. La preparación queda bloqueada.'
                : allEconomicContractsPaused
                ? 'Contención on-chain completa: los cuatro contratos económicos están pausados.'
                : 'Contención incompleta: no se debe afirmar que Prelanzamiento bloquea universalmente la blockchain.'}
            </p>
            <p className={styles.actionPanelDesc}>
              El panel prepara cada operación y la billetera propietaria debe confirmarla de forma independiente. El servidor nunca recibe ni conserva la clave privada.
              Si una firma se cancela, el proceso se detiene y puedes continuarlo después únicamente con los contratos que sigan activos.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {pauseTargets.map(([target, label, paused]) => (
                <div key={target} className={styles.formGroup} aria-label={`Estado de pausa de ${label}`}>
                  <strong>{label}</strong>
                  <span style={{ color: paused === true ? '#4ade80' : paused === false ? '#f87171' : '#facc15' }}>
                    {paused === true ? 'Pausado en blockchain' : paused === false ? 'Sin pausa on-chain' : 'No verificado'}
                  </span>
                </div>
              ))}
            </div>
            {!allEconomicContractsPaused && (
              <div className={styles.formGroup} style={{ marginTop: '1rem' }}>
                <label className={styles.formLabel} htmlFor="pause-suite-confirmation">
                  Para habilitar la pausa escribe: <strong>PAUSAR SUITE ECONOMICA</strong>
                </label>
                <input
                  id="pause-suite-confirmation"
                  className={styles.formInput}
                  value={pauseConfirmation}
                  onChange={(event) => setPauseConfirmation(event.target.value)}
                  autoComplete="off"
                  spellCheck="false"
                />
                <button
                  type="button"
                  className={`${styles.submitBtn} ${styles.dangerBtn}`}
                  disabled={actionLoading || loadingStatus || !hasVerifiedPauseSuite || pauseConfirmation !== 'PAUSAR SUITE ECONOMICA'}
                  onClick={handlePauseEconomicSuite}
                >
                  {activeAction === 'pause' ? 'Procesando pausa…' : 'Pausar contratos económicos pendientes'}
                </button>
                {pauseProgress && <p role="status" aria-live="assertive">{pauseProgress}</p>}
              </div>
            )}
            <p className={styles.actionPanelDesc}>
              La reactivación no está disponible en este botón de emergencia. Requiere una decisión de gobierno separada y que Prelanzamiento esté desactivado.
            </p>
          </div>
          )}
        </div>
      )}

      {/* TAB 3: AUDITORÍA 360° ON-CHAIN */}
      {activeTab === 'auditor' && (
        <div>
          <div className={styles.actionPanel} style={{ marginBottom: '2rem' }}>
            <h3 className={styles.actionPanelTitle}>🔍 Diagnóstico Financiero On-Chain</h3>
            <p className={styles.actionPanelDesc}>
              Consulta directamente en la blockchain el balance de activos líquidos, compromisos RED, garantías pignoradas, lotes de deuda y estado de solvencia.
            </p>
            <form onSubmit={handleAuditWallet} style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
              <input
                type="text"
                placeholder="Nombre de usuario"
                value={auditWallet}
                onChange={(e) => setAuditWallet(e.target.value)}
                className={styles.formInput}
                style={{ flex: 1, minWidth: '280px' }}
                required
              />
              <button type="submit" disabled={auditing} className={styles.submitBtn} style={{ width: 'auto' }}>
                {auditing ? 'Consultando Blockchain...' : 'Auditar Usuario'}
              </button>
            </form>
          </div>

          {auditResult && (
            <div className={styles.actionPanel}>
              <h3 className={styles.actionPanelTitle}>
                📊 Reporte de Solvencia para: {auditResult.wallet}
              </h3>

              <div className={styles.auditSummaryGrid}>
                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Saldo BLUE Líquido</span>
                  <span className={`${styles.metricValue} ${styles.metricPositive}`}>
                    {auditResult.blueBalance} BLUE
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Compromiso RED Total</span>
                  <span className={`${styles.metricValue} ${styles.metricDanger}`}>
                    {auditResult.redCommitment} RED
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>USDT en Bóveda (Total)</span>
                  <span className={styles.metricValue}>
                    {auditResult.collateralVault?.totalLocked} USDT
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Colateral Libre de Retiro</span>
                  <span className={`${styles.metricValue} ${styles.metricPositive}`}>
                    {auditResult.collateralVault?.freeForWithdrawal} USDT
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Límite base de compromiso RED</span>
                  <span className={styles.metricValue}>
                    {auditResult.credit?.baseLimit == null ? 'Sin datos' : `${auditResult.credit.baseLimit} RED`}
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Capacidad RED disponible</span>
                  <span className={`${styles.metricValue} ${styles.metricPositive}`}>
                    {auditResult.credit?.availableCapacity} RED
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Garantía Exigible</span>
                  <span className={`${styles.metricValue} ${styles.metricWarning}`}>
                    {auditResult.credit?.requiredCollateral} USDT
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Estado Crediticio</span>
                  <span className={styles.metricValue}>
                    {auditResult.credit?.isDelinquent ? (
                      <span className={styles.badgeDelinquent}>Vencido sin cubrir {auditResult.credit?.uncoveredRed} RED</span>
                    ) : (
                      <span className={styles.badgeGoodStanding}>{auditResult.credit?.settlementState==='covered_fifo' ?
                        'Cubierto · Espera FIFO' : auditResult.credit?.settlementState==='awaiting_burn' ? 'Cubierto · Quema pendiente' : 'Al Día'}</span>
                    )}
                  </span>
                </div>

                <div className={styles.metricTile}>
                  <span className={styles.metricTitle}>Estatus KYC</span>
                  <span className={styles.metricValue}>
                    {auditResult.credit?.isKYCVerified ? (
                      <span className={styles.badgeGoodStanding}>Verificado</span>
                    ) : (
                      <span className={styles.badgeDelinquent}>No Verificado</span>
                    )}
                  </span>
                </div>
              </div>

              {auditResult.credit?.isKYCVerified === true && /^0(?:\.0+)?$/.test(String(auditResult.credit.baseLimit)) && (
                <div role="status" style={{ marginTop: '1rem' }}>
                  <p className={styles.actionPanelDesc}>
                    KYC verificado con límite base de 0 RED. Revisa la política, las excepciones y las operaciones pendientes. Si falta aplicar el límite inicial, utiliza «Inicializar Límite de Compromiso RED por Política» sin repetir el KYC.
                  </p>
                  <button type="button" className={styles.submitBtn} disabled={actionLoading || auditing}
                    onClick={() => {
                      setPolicyInitUser(auditResult.auditedUsername);
                      setActiveTab('governance');
                      requestAnimationFrame(() => document.getElementById('policy-init-user')?.focus());
                    }}>
                    Revisar límite por política
                  </button>
                </div>
              )}

              {/* Lotes de Deuda */}
              <h4 style={{ margin: '1.5rem 0 0.5rem 0', color: '#f8fafc' }}>
                Lotes de Compromiso Registrados ({auditResult.debtLots?.length || 0})
              </h4>
              <div className={styles.tableContainer}>
                <table className={styles.debtTable}>
                  <thead>
                    <tr>
                      <th>Lote ID</th>
                      <th>Monto Original</th>
                      <th>Remanente Vivo</th>
                      <th>Vencimiento</th>
                      <th>Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditResult.debtLots && auditResult.debtLots.length > 0 ? (
                      auditResult.debtLots.map((lot) => (
                        <tr key={lot.id}>
                          <td>#{lot.id}</td>
                          <td>{lot.originalAmount} RED</td>
                          <td>{lot.remainingAmount} RED</td>
                          <td>{new Date(lot.dueAt).toLocaleDateString()}</td>
                          <td>
                            {lot.repaid ? (
                              <span className={styles.badgeGoodStanding}>Amortizado</span>
                            ) : lot.isOverdue ? (
                              <span className={styles.badgeDelinquent}>Vencido</span>
                            ) : (
                              <span className={styles.badgeGoodStanding}>Vigente</span>
                            )}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan="5" style={{ textAlign: 'center', padding: '1.5rem', color: '#64748b' }}>
                          No hay lotes de compromiso activos registrados para esta cuenta.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: LABORATORIO DE PRUEBAS (SANDBOX) */}
      {activeTab === 'sandbox' && (
        <div className={styles.actionsGrid}>
          {/* Faucet USDT */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>💧 Faucet de USDT de Prueba</h3>
            <p className={styles.actionPanelDesc}>
              Mintea stablecoins USDT simuladas directamente en la billetera de cualquier usuario para que pruebe depósitos en la Bóveda o compras en el Exchange.
            </p>
            <form onSubmit={handleMintFaucet}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Nombre del usuario que recibe USDT de prueba</label>
                <input
                  type="text"
                  placeholder="Nombre de usuario"
                  value={faucetWallet}
                  onChange={(e) => setFaucetWallet(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Cantidad de USDT a Mintear</label>
                <input
                  type="number"
                  placeholder="Ej: 500"
                  min="0.000001" max="5000" step="0.000001"
                  value={faucetAmount}
                  onChange={(e) => setFaucetAmount(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                {activeAction === faucetPath ? 'Verificando…' : 'Revisar entrega de USDT'}
              </button>
            </form>
            <form className={styles.faucetLookup} onSubmit={e => {
              e.preventDefault();
              if (!actionLoading) runFaucet({requestId:reference.trim()});
            }}>
              <label className={styles.formLabel} htmlFor="faucet-reference">Consultar una entrega sin volver a enviar</label>
              <input id="faucet-reference" className={styles.formInput} required value={reference}
                placeholder="Referencia de solicitud (UUID)" onChange={e => setReference(e.target.value)} />
              <button className={styles.submitBtn} disabled={actionLoading || !reference.trim()}>Consultar estado</button>
            </form>
          </div>

          {/* Simular Pago Marketplace con Emisión Pareada */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>🤝 Simular Pago de Tarea (Emisión Dual)</h3>
            <p className={styles.actionPanelDesc}>
              Ejecuta una transacción real en la red configurada, con autorización del pagador.
              El prestador recibe el importe completo; el pagador asume además la comisión.
            </p>
            <form onSubmit={handleSimulatePayment}>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Usuario pagador (adquiere compromiso RED)</label>
                <input
                  type="text"
                  placeholder="Nombre de usuario"
                  value={simPayer}
                  onChange={(e) => setSimPayer(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Usuario prestador (recibe BLUE)</label>
                <input
                  type="text"
                  placeholder="Nombre de usuario"
                  value={simPayee}
                  onChange={(e) => setSimPayee(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <div className={styles.formGroup}>
                <label className={styles.formLabel}>Importe para el prestador (BLUE, comisión adicional)</label>
                <input
                  type="number"
                  placeholder="Ej: 100"
                  value={simAmount}
                  onChange={(e) => setSimAmount(e.target.value)}
                  className={styles.formInput}
                  required
                />
              </div>
              <button type="submit" disabled={actionLoading || loadingStatus || !statusData} className={styles.submitBtn}>
                {activeAction === '/api/admin/web3/test/process-payment' ? 'Procesando...' : 'Enviar pago autorizado a blockchain'}
              </button>
              <label className={styles.formLabel}>Autorización del pagador (JSON con importes en unidades base)</label>
              <textarea required value={simAuthorization} onChange={e=>setSimAuthorization(e.target.value)} className={styles.formInput} />
              <label className={styles.formLabel}>Firma del pagador</label>
              <input required value={simSignature} onChange={e=>setSimSignature(e.target.value)} className={styles.formInput} />
            </form>
          </div>

          {/* Cruce Manual FifoExchange */}
          <div className={styles.actionPanel}>
            <h3 className={styles.actionPanelTitle}>💱 Barrido y Cruce FIFO Manual</h3>
            <p className={styles.actionPanelDesc}>
              Dispara una llamada de matching al contrato FifoExchange para cruzar órdenes de BLUE contra órdenes de USDT que estén en cola activa.
            </p>
            <div style={{ marginTop: '1.5rem' }}>
              <button
                onClick={handleMatchOrders}
                disabled={actionLoading || loadingStatus || !statusData}
                className={styles.submitBtn}
              >
                {activeAction === '/api/admin/web3/test/match-orders' ? 'Cruzando...' : '⚡ Forzar Cruce de Órdenes FIFO'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Notificación Toast Flotante */}
      {toastMessage && (
        <div className={styles.toastNotification}>
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  );
}
