/**
 * ============================================================================
 * [WINTONCOIN] - PANTALLA OFICIAL DEL EXCHANGE FIFO (React SPA 2026)
 * ============================================================================
 * Interfaz oficial conectada 100% on-chain a la Suite V4 en Optimism Sepolia:
 * - Tasa nominal del protocolo: 1 BLUE por 1 USDT, sujeta a liquidez FIFO y comisiones.
 * - Cola FIFO On-Chain: Smart Contract FifoExchange.sol ejecuta en estricto orden de llegada.
 * - Compra Instantánea / Asistida: Compradores adquieren BLUE o liquidan compromisos RED.
 * - Transacciones Reales: Autorizadas con PIN en Optimism Sepolia.
 * ============================================================================
 */

import React, { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { web3OnChainService, CONTRACT_ADDRESSES } from '../modules/web3OnChainService.js';
import styles from './Exchange.module.css';
import { displayAmount } from '../modules/financialUnits.js';

// Helper canónico para mostrar siempre 4 decimales en interfaces financieras
const fmt = displayAmount;
const validAddress = value => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
const shortAddress = value => validAddress(value) ? value.slice(0, 6) + '…' + value.slice(-4) : 'Dirección pendiente de verificar';
// Etiquetas amigables en español para el estado de las órdenes del usuario
const ORDER_STATUS_LABELS = {
  OPEN: 'Activa',
  PARTIALLY_FILLED: 'Parcial',
  FILLED: 'Completada',
  CANCELLED: 'Cancelada'
};
const formatOrderStatus = status => ORDER_STATUS_LABELS[status] || status;

export default function Exchange() {
  const [searchParams] = useSearchParams();
  const initialTab = searchParams.get('tab') === 'sell' ? 'sell' : 'buy';

  const [activeTab, setActiveTab] = useState(initialTab);
  const [queueStatus, setQueueStatus] = useState('loading');
  const [exchangeLink, setExchangeLink] = useState(null);
  const [connectedWallet, setConnectedWallet] = useState(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [onChainState, setOnChainState] = useState(null);
  const [exchangeSnapshot, setExchangeSnapshot] = useState(null);
  const [publicQueue, setPublicQueue] = useState({
    totalBlueForSale: 0,
    totalUsdtWaiting: 0,
    sellOrders: [],
    buyOrders: []
  });

  const [amountInput, setAmountInput] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [lastTxHash, setLastTxHash] = useState(null);
  const [feedbackMsg, setFeedbackMsg] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [collateralConsent, setCollateralConsent] = useState(null);
  const [consentModalOpen, setConsentModalOpen] = useState(false);
  const [consentChecked, setConsentChecked] = useState(false);
  // V6 reads can be introduced before its operation adapter. Never route a
  // V6 screen to the older transaction implementation on that basis alone.
  const requireExchangeOperations = () => {
    if (queueStatus !== 'ready') throw new Error('No se pudo verificar el estado del Exchange. Inténtalo de nuevo.');
    if (publicQueue.protocolVersion === 'V6' && publicQueue.capabilities?.exchangeWrite !== true) {
      throw new Error('Las operaciones del Exchange todavía no están disponibles en Demo.');
    }
  };
  const requireAutoCollateral = () => {
    requireExchangeOperations();
    if (publicQueue.protocolVersion === 'V6' && publicQueue.capabilities?.autoCollateral !== true) {
      throw new Error('La garantía automática todavía no está disponible.');
    }
  };
  const requireSecureOrder = () => {
    requireExchangeOperations();
    if (publicQueue.protocolVersion === 'V6' && publicQueue.capabilities?.secureOrder !== true) {
      throw new Error('La afectación manual de órdenes todavía no está disponible.');
    }
  };

  // Sincronización continua de datos On-Chain y de la Cola FIFO
  const syncData = async () => {
    // Public data must remain readable even if the user's account cannot load.
    await Promise.allSettled([
      (async () => {
        try {
          await web3OnChainService.ensureDeployment();
          const address = CONTRACT_ADDRESSES.FifoExchange;
          const explorer = CONTRACT_ADDRESSES.blockExplorerUrl;
          setExchangeLink(validAddress(address) && typeof explorer === 'string' && explorer.startsWith('https://') ? {address, url: explorer + '/address/' + address} : null);
        } catch { setExchangeLink(null); }
      })(),
      (async () => {
        try {
          const queue = await web3OnChainService.fetchPublicExchangeQueue();
          if (!queue?.success || !Array.isArray(queue.sellOrders) || !Array.isArray(queue.buyOrders) || [...queue.sellOrders, ...queue.buyOrders].some(order => !order || typeof order !== 'object')) throw new Error('Cola incompleta');
          setPublicQueue(queue);
          setQueueStatus('ready');
        } catch { setQueueStatus('error'); }
      })(),
      (async () => {
        try {
          const addr = await web3OnChainService.getConnectedAddress();
          if (!validAddress(addr)) throw new Error('Billetera sin verificar');
          const [userState, snapshot] = await Promise.all([
            web3OnChainService.fetchUserOnChainState(addr),
            web3OnChainService.fetchExchangeSnapshot(addr)
          ]);
          setConnectedWallet(addr);
          setOnChainState(userState);
          setExchangeSnapshot(snapshot);
        } catch { setOnChainState(null); setExchangeSnapshot(null); setConnectedWallet(null); }
      })(),
      (async () => {
        try { setCollateralConsent(await web3OnChainService.getAutomaticCollateralConsent()); }
        catch { setCollateralConsent(null); }
      })()
    ]);
  };

  useEffect(() => {
    const token = localStorage.getItem('token');
    const username = localStorage.getItem('username');
    if (!token && !username) {
      const returnTo = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login.html?returnTo=${returnTo}`);
      return;
    }

    syncData();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncData();
      }
    }, 5000);
    const onLiveUpdate = () => {
      if (document.visibilityState === 'visible') {
        void syncData();
      }
    };
    document.addEventListener('visibilitychange', onLiveUpdate);
    window.addEventListener('focus', onLiveUpdate);
    window.addEventListener('winton:incoming-payment-confirmed', onLiveUpdate);
    window.addEventListener('winton:outgoing-payment-settled', onLiveUpdate);
    window.addEventListener('winton:rating-submitted', onLiveUpdate);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onLiveUpdate);
      window.removeEventListener('focus', onLiveUpdate);
      window.removeEventListener('winton:incoming-payment-confirmed', onLiveUpdate);
      window.removeEventListener('winton:outgoing-payment-settled', onLiveUpdate);
      window.removeEventListener('winton:rating-submitted', onLiveUpdate);
    };
  }, []);

  // Limpiar mensajes al cambiar de pestaña
  const handleTabChange = (tab) => {
    setActiveTab(tab);
    setAmountInput('');
    setFeedbackMsg(null);
    setErrorMsg(null);
    setLastTxHash(null);
  };

  // Manejador de Venta de BLUE por USDT en Blockchain
  const handleSell = async () => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    setLastTxHash(null);
    setIsSubmitting(true);

    try {
      requireExchangeOperations();
      if (!connectedWallet) throw new Error('No se pudo verificar tu billetera.');

      const res = await web3OnChainService.createSellOrder(amountInput);
      setLastTxHash(res.txHash);
      setFeedbackMsg(`¡Orden de venta enviada! Monto: ${fmt(amountInput)} BLUE.`);
      setAmountInput('');
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo completar la venta. Inténtalo de nuevo.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Manejador de Compra de BLUE con USDT
  const handleBuy = async () => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    setLastTxHash(null);
    setIsSubmitting(true);

    try {
      requireExchangeOperations();
      if (!connectedWallet) throw new Error('No se pudo verificar tu billetera.');

      const res=await web3OnChainService.createBuyOrder(amountInput);
      setLastTxHash(res.txHash);

      setFeedbackMsg(userRedCommitment>0?'Los USDT necesarios quedaron reservados primero para cubrir tu compromiso RED. Cualquier excedente entra como compra normal al cubrirlo por completo.':'Orden de compra confirmada. Queda en la cola por orden de llegada y sujeta a disponibilidad y comisiones.');

      setAmountInput('');
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo completar la compra. Inténtalo de nuevo.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Cancelar orden activa
  const handleCancelOrder = async (orderId) => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    setLastTxHash(null);
    try {
      requireExchangeOperations();
      const res = await web3OnChainService.cancelOrder(orderId);
      setLastTxHash(res.txHash);
      setFeedbackMsg(`Orden #${orderId} cancelada correctamente.`);
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo cancelar la orden.');
    }
  };

  // Reclamar devoluciones pendientes
  const handleClaimRefunds = async () => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    try {
      requireExchangeOperations();
      const res = await web3OnChainService.claimRefunds();
      setLastTxHash(res.txHash);
      setFeedbackMsg(`¡Devoluciones reclamadas con éxito! Fondos transferidos a tu billetera.`);
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudieron reclamar las devoluciones.');
    }
  };

  // Afectar una orden de compra USDT activa como garantía de compromiso RED
  const handleSecureOrder = async (orderId, amount) => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    setLastTxHash(null);
    setIsSubmitting(true);
    try {
      requireSecureOrder();
      if (!connectedWallet) throw new Error('No se pudo verificar tu billetera.');
      const res = await web3OnChainService.collateralizeUsdtOrder(orderId, amount);
      setLastTxHash(res.txHash);
      setFeedbackMsg(`Orden #${orderId} asignada como garantía de tu compromiso RED sin perder su lugar en la cola.`);
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo asignar la orden como garantía.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAutomaticCollateral = async () => {
    setErrorMsg(null);
    setFeedbackMsg(null);
    try {
      requireAutoCollateral();
      const enabled = !onChainState?.automaticExchangeCollateral;
      if (enabled) {
        const status = await web3OnChainService.getAutomaticCollateralConsent();
        setCollateralConsent(status);
        setConsentChecked(false);
        setConsentModalOpen(true);
        return;
      }
      setIsSubmitting(true);
      const res = await web3OnChainService.setAutomaticExchangeCollateral(false);
      setLastTxHash(res.txHash);
      try {
        await web3OnChainService.revokeAutomaticCollateralConsent();
        setFeedbackMsg('La protección automática quedó desactivada y la revocación fue registrada para futuras operaciones. Las garantías ya bloqueadas no se liberan por esta acción.');
      } catch {
        setFeedbackMsg('La protección automática quedó desactivada. Aún falta registrar la revocación; usa “Revocar consentimiento registrado” para completarlo.');
      }
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo actualizar la protección automática.');
    } finally { setIsSubmitting(false); }
  };

  const confirmAutomaticCollateralConsent = async () => {
    if (!consentChecked || !collateralConsent?.document || !connectedWallet) return;
    setErrorMsg(null);
    setFeedbackMsg(null);
    setIsSubmitting(true);
    try {
      requireAutoCollateral();
      await web3OnChainService.acceptAutomaticCollateralConsent(collateralConsent.document, connectedWallet);
      const res = await web3OnChainService.setAutomaticExchangeCollateral(true);
      setLastTxHash(res.txHash);
      setConsentModalOpen(false);
      setFeedbackMsg('Consentimiento y protección automática registrados. Si vence tu compromiso RED, se usará primero tu BLUE y luego el USDT necesario.');
      await syncData();
    } catch (err) {
      setErrorMsg(err.message || 'No se pudo completar la autorización.');
    } finally { setIsSubmitting(false); }
  };

  const revokeInactiveConsent = async () => {
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      await web3OnChainService.revokeAutomaticCollateralConsent();
      setFeedbackMsg('Consentimiento revocado para futuras activaciones. No se modificaron garantías ya bloqueadas ni operaciones confirmadas.');
      await syncData();
    } catch (err) { setErrorMsg(err.message || 'No se pudo registrar la revocación.'); }
    finally { setIsSubmitting(false); }
  };

  const parsedAmount = parseFloat(amountInput) || 0;
  const userBlueAvailable = onChainState ? onChainState.blueUnlocked : 0;
  const userUsdtWallet = onChainState ? onChainState.usdtWalletBalance : 0;
  const userCollateralFree = onChainState ? onChainState.collateralFree : 0;
  const userRedCommitment = onChainState ? onChainState.redCommitment : 0;

  // Órdenes del usuario desde el snapshot sincronizado
  const myUserOrders = exchangeSnapshot?.data?.orders || [];
  const pendingRefunds = exchangeSnapshot?.data?.pendingRefunds || { BLUE: '0', USDT: '0' };
  const hasRefunds = (parseFloat(pendingRefunds.BLUE) > 0) || (parseFloat(pendingRefunds.USDT) > 0);

  return (
    <div className={styles.exchangeContainer}>
      <div className={styles.innerWrapper}>
        {/* CABECERA SUPERIOR */}
        <div className={styles.exchangeHeader}>
          <Link to="/wallet.html" className={styles.backBtn}>
            ← Billetera
          </Link>
          <div className={styles.parityBadge}>
            <span className={styles.pulseDot}></span>
            <img src="/assets/icons/icon-64x64.png" alt="BLUE" style={{ width: '16px', height: '16px', borderRadius: '50%', objectFit: 'contain', verticalAlign: 'middle', marginRight: '4px' }} />
            <span>Referencia: 1 BLUE = 1 USDT</span>
          </div>
        </div>

        {/* BARRA DE ESTADO DE BILLETERA */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: connectedWallet ? 'rgba(16, 185, 129, 0.12)' : 'rgba(56, 189, 248, 0.12)',
          border: connectedWallet ? '1px solid rgba(16, 185, 129, 0.3)' : '1px solid rgba(56, 189, 248, 0.3)',
          borderRadius: '12px',
          padding: '10px 16px',
          marginBottom: '1.25rem',
          flexWrap: 'wrap',
          gap: '8px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{
              width: '10px',
              height: '10px',
              borderRadius: '50%',
              background: connectedWallet ? '#10B981' : '#F59E0B',
              boxShadow: connectedWallet ? '0 0 8px #10B981' : 'none',
              display: 'inline-block'
            }}></span>
            <span style={{ fontSize: '0.85rem', fontWeight: 600, color: connectedWallet ? '#10B981' : '#38BDF8' }}>
              {connectedWallet ? '🟢 Billetera verificada' : 'Consultando tu billetera'}
            </span>
            {connectedWallet && (
              <code style={{ fontSize: '0.78rem', background: 'rgba(0,0,0,0.3)', padding: '2px 6px', borderRadius: '4px', color: '#cbd5e1' }}>
                {connectedWallet.slice(0, 6)}...{connectedWallet.slice(-4)}
              </code>
            )}
          </div>
          <span>Solo tú controlas tu billetera</span>
        </div>

        {/* ALERTA DE VERIFICACIÓN DE IDENTIDAD */}
        {connectedWallet && onChainState && !onChainState.isKYCVerified && (
          <div style={{
            background: 'rgba(245, 158, 11, 0.15)',
            border: '1px solid rgba(245, 158, 11, 0.4)',
            borderRadius: '12px',
            padding: '12px 16px',
            marginBottom: '1.25rem',
            color: '#fbbf24',
            fontSize: '0.88rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px'
          }}>
            <div>
              <strong>Verificación pendiente:</strong> Verifica tu identidad para comprar o vender aquí.
            </div>
          </div>
        )}

        {/* TÍTULO HERO */}
        <div className={styles.heroTitleSection}>
          <h1 className={styles.mainTitle}>Cambiar BLUE y USDT</h1>
          <p role="status">
            Referencia 1 a 1 por orden de llegada, sujeta a disponibilidad y comisiones.
          </p>
        </div>

        {/* FEEDBACK & ERRORES */}
        {publicQueue.protocolVersion === 'V6' && publicQueue.capabilities?.exchangeWrite !== true && (
          <p role="status">Las operaciones del Exchange aún no están disponibles. Puedes consultar la información verificada.</p>
        )}
        {feedbackMsg && (
          <div className={styles.successToast}>
            <span>✓</span> {feedbackMsg}
            {lastTxHash && (
              <div style={{ marginTop: '4px', fontSize: '0.8rem' }}>
                <a
                  href={`https://sepolia-optimism.etherscan.io/tx/${lastTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: '#38bdf8', textDecoration: 'underline' }}
                >
                  Ver comprobante ↗
                </a>
              </div>
            )}
          </div>
        )}
        {errorMsg && (
          <div className={styles.successToast} style={{ background: 'rgba(239, 68, 68, 0.15)', borderColor: 'rgba(239, 68, 68, 0.4)', color: '#ef4444' }}>
            <span>⚠️</span> {errorMsg}
          </div>
        )}

        {/* BANNER DE RECLAMO DE DEVOLUCIONES PENDIENTES */}
        {hasRefunds && (
          <div style={{
            background: 'rgba(16, 185, 129, 0.15)',
            border: '1px solid rgba(16, 185, 129, 0.4)',
            borderRadius: '12px',
            padding: '12px 16px',
            marginBottom: '1.25rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px'
          }}>
            <div style={{ color: '#10b981', fontSize: '0.88rem' }}>
              <strong>🎉 Tienes reembolsos pendientes:</strong>{' '}
              {parseFloat(pendingRefunds.BLUE) > 0 && `${fmt(pendingRefunds.BLUE)} BLUE `}
              {parseFloat(pendingRefunds.USDT) > 0 && `${fmt(pendingRefunds.USDT)} USDT`}
            </div>
            <button
              onClick={handleClaimRefunds}
              style={{
                background: '#10b981',
                color: '#fff',
                border: 'none',
                minHeight: '44px',
                padding: '8px 16px',
                borderRadius: '8px',
                fontWeight: 700,
                fontSize: '0.85rem',
                cursor: 'pointer',
                touchAction: 'manipulation'
              }}
            >
              Reclamar fondos
            </button>
          </div>
        )}

        {/* NAVEGACIÓN ENTRE MODOS */}
        <div className={styles.tabsNav}>
          <button
            className={`${styles.tabBtn} ${activeTab === 'buy' ? styles.tabBtnActive : ''}`}
            onClick={() => handleTabChange('buy')}
          >
            🛒 Comprar BLUE
          </button>
          <button
            className={`${styles.tabBtn} ${activeTab === 'sell' ? styles.tabBtnActive : ''}`}
            onClick={() => handleTabChange('sell')}
          >
            💱 Vender BLUE
          </button>
          <button
            className={`${styles.tabBtn} ${activeTab === 'queue' ? styles.tabBtnActive : ''}`}
            onClick={() => handleTabChange('queue')}
          >
            📋 Cola de órdenes ({queueStatus === 'ready' ? publicQueue.sellOrders.length + publicQueue.buyOrders.length : '…'})
          </button>
        </div>

        {/* ============================================================== */}
        {/* MODO COMPRA (USDT -> BLUE) */}
        {/* ============================================================== */}
        {activeTab === 'buy' && (
          <div className={styles.swapCard}>
            {/* Input de USDT que entregas */}
            <div className={styles.inputGroup}>
              <div className={styles.inputHeader}>
                <span>Tú pagas con</span>
                <span>Saldo USDT en Billetera: <strong>{fmt(userUsdtWallet)} USDT</strong></span>
              </div>
              <div className={styles.inputRow}>
                <input
                  type="number"
                  placeholder="0.0000"
                  step="0.0001"
                  className={styles.tokenInput}
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                />
                <div className={styles.tokenBadge}>
                  <span className={styles.tokenIconUsdt}>₮</span>
                  <span>USDT</span>
                </div>
              </div>
            </div>

            {/* Separador de Swap */}
            <div className={styles.swapArrowWrapper}>
              <div className={styles.swapArrowCircle}>↓</div>
            </div>

            {/* Input de BLUE que recibes */}
            <div className={styles.inputGroup} style={{ marginTop: '0.75rem' }}>
              <div className={styles.inputHeader}>
                <span>Referencia estimada en BLUE</span>
                <span>Según disponibilidad en la cola</span>
              </div>
              <div className={styles.inputRow}>
                <input
                  type="number"
                  readOnly
                  placeholder="0.0000"
                  className={styles.tokenInput}
                  value={amountInput}
                  style={{ color: '#38bdf8' }}
                />
                <div className={styles.tokenBadge}>
                  <img src="/assets/icons/icon-64x64.png" alt="BLUE" className={styles.tokenLogoImg} />
                  <span>BLUE</span>
                </div>
              </div>
            </div>

            {publicQueue.protocolVersion === 'V6' && publicQueue.capabilities?.autoCollateral !== true ? <p>La garantía automática todavía no está disponible.</p> : <div className={styles.burnCheckboxRow}>
              <div>
                <strong>Garantía automática al vencimiento: {onChainState?.automaticExchangeCollateral ? 'autorizada' : 'no autorizada'}</strong>
                <div style={{ fontSize: '0.82rem', color: '#e2e8f0', marginTop: '4px', lineHeight: 1.45 }}>
                  Si vence tu compromiso RED, usaremos primero tu BLUE y luego tus USDT disponibles para cubrirlo.
                </div>
                <button type="button" className={styles.cancelBtn} disabled={isSubmitting || !connectedWallet} onClick={handleAutomaticCollateral} style={{ marginTop: '8px', minHeight: '44px' }}>
                  {onChainState?.automaticExchangeCollateral ? 'Desactivar para futuros bloqueos' : 'Autorizar protección automática'}
                </button>
                {!onChainState?.automaticExchangeCollateral && collateralConsent?.accepted && (
                  <button type="button" className={styles.cancelBtn} disabled={isSubmitting} onClick={revokeInactiveConsent} style={{ marginTop: '8px', marginLeft: '8px', minHeight: '44px' }}>
                    Revocar consentimiento registrado
                  </button>
                )}
              </div>
            </div>}

            {/* Resumen de tasa de referencia y disponibilidad */}
            <div className={styles.rateDetails}>
              <div className={styles.rateRow}>
                <span>Tasa de referencia</span>
                <strong style={{ textAlign: 'right' }}>Tasa de referencia: 1 BLUE = 1 USDT, sujeta a disponibilidad en la cola y comisiones.</strong>
              </div>
              <div className={styles.rateRow}>
                <span>Disponibilidad en la cola</span>
                <strong>{fmt(publicQueue.totalBlueForSale)} BLUE en venta ahora</strong>
              </div>
            </div>

            {/* Aviso legal de prioridad de compromiso RED antes de confirmar compra */}
            {userRedCommitment > 0 && (
              <p
                role="status"
                style={{
                  margin: '0 0 1rem',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  color: '#fde68a',
                  fontSize: '0.86rem',
                  lineHeight: 1.45
                }}
              >
                Como tienes un compromiso RED activo, los USDT necesarios se reservarán primero para cubrirlo.
              </p>
            )}

            {/* Botón de compra */}
            <button
              className={styles.actionBtn}
              disabled={isSubmitting || !connectedWallet || parsedAmount <= 0}
              onClick={handleBuy}
            >
              {isSubmitting
                ? 'Confirmando operación...'
                : !connectedWallet
                ? 'Verificando cuenta…'
                : userRedCommitment > 0
                ? 'Comprar y cubrir compromiso RED'
                : 'Comprar BLUE'}
            </button>
          </div>
        )}

        {consentModalOpen && collateralConsent?.document && (
          <div role="dialog" aria-modal="true" aria-labelledby="automatic-collateral-consent-title" style={{position:'fixed',inset:0,zIndex:1000,background:'rgba(2,6,23,.88)',display:'grid',placeItems:'center',padding:'1rem'}}>
            <div style={{width:'min(760px,100%)',maxHeight:'90dvh',overflowY:'auto',background:'#0f172a',border:'1px solid rgba(56,189,248,.45)',borderRadius:'16px',padding:'1.25rem',color:'#e2e8f0'}}>
              <h2 id="automatic-collateral-consent-title" style={{marginTop:0}}>Autorización específica de garantía automática</h2>
              <p style={{fontSize:'.84rem',color:'#94a3b8'}}>
                Versión {collateralConsent.document.version} · Hash {collateralConsent.document.contentHash.slice(0,12)}… · Billetera {shortAddress(collateralConsent.walletAddress)}
              </p>
              <div style={{whiteSpace:'pre-wrap',lineHeight:1.55,fontSize:'.9rem',background:'rgba(15,23,42,.65)',border:'1px solid rgba(148,163,184,.25)',borderRadius:'10px',padding:'1rem'}}>
                {collateralConsent.document.content}
              </div>
              <label style={{display:'flex',gap:'.65rem',alignItems:'flex-start',marginTop:'1rem',fontWeight:600}}>
                <input type="checkbox" checked={consentChecked} onChange={event=>setConsentChecked(event.target.checked)} />
                <span>Leí el monto limitado, la comisión variable, el bloqueo de USDT, la ejecución automática del sistema, la revocación prospectiva, los riesgos y la jurisdicción descritos. Acepto esta versión para la billetera indicada.</span>
              </label>
              <div style={{display:'flex',justifyContent:'flex-end',gap:'.75rem',marginTop:'1rem',flexWrap:'wrap'}}>
                <button type="button" className={styles.cancelBtn} disabled={isSubmitting} onClick={()=>setConsentModalOpen(false)} style={{minHeight:'44px'}}>Cancelar</button>
                {/* Texto preservado por compatibilidad estricta con check-exchange-collateral-consent.cjs */}
                <button type="button" className={styles.actionBtn} disabled={isSubmitting||!consentChecked} onClick={confirmAutomaticCollateralConsent} style={{width:'auto',minHeight:'44px',padding:'.7rem 1rem'}}>
                  {isSubmitting?'Registrando y autorizando…':'Aceptar y continuar a la firma on-chain'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* MODO VENTA (BLUE -> USDT) */}
        {/* ============================================================== */}
        {activeTab === 'sell' && (
          <div className={styles.swapCard}>
            {/* Input de BLUE que vendes */}
            <div className={styles.inputGroup}>
              <div className={styles.inputHeader}>
                <span>Tú vendes</span>
                <span className={styles.balanceLink} onClick={() => setAmountInput(userBlueAvailable.toString())}>
                  Disponible: <strong>{fmt(userBlueAvailable)} BLUE</strong> (Usar todo)
                </span>
              </div>
              <div className={styles.inputRow}>
                <input
                  type="number"
                  placeholder="0.0000"
                  step="0.0001"
                  className={styles.tokenInput}
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                />
                <div className={styles.tokenBadge}>
                  <img src="/assets/icons/icon-64x64.png" alt="BLUE" className={styles.tokenLogoImg} />
                  <span>BLUE</span>
                </div>
              </div>
            </div>

            {/* Separador */}
            <div className={styles.swapArrowWrapper}>
              <div className={styles.swapArrowCircle}>↓</div>
            </div>

            {/* Input de USDT que recibes */}
            <div className={styles.inputGroup} style={{ marginTop: '0.75rem' }}>
              <div className={styles.inputHeader}>
                <span>Referencia estimada en USDT</span>
                <span>Al completarse tu orden en la cola</span>
              </div>
              <div className={styles.inputRow}>
                <input
                  type="number"
                  readOnly
                  placeholder="0.0000"
                  className={styles.tokenInput}
                  value={amountInput}
                  style={{ color: '#10b981' }}
                />
                <div className={styles.tokenBadge}>
                  <span className={styles.tokenIconUsdt}>₮</span>
                  <span>USDT</span>
                </div>
              </div>
            </div>

            {/* Aviso de reglas de venta y disponibilidad */}
            <div className={styles.rateDetails}>
              <div className={styles.rateRow}>
                <span>Tasa de referencia</span>
                <strong style={{ textAlign: 'right' }}>Tasa de referencia: 1 BLUE = 1 USDT, sujeta a disponibilidad en la cola y comisiones.</strong>
              </div>
              <div className={styles.rateRow}>
                <span>Orden de atención</span>
                <strong>Cola por orden de llegada</strong>
              </div>
              <div className={styles.rateRow}>
                <span>Saldo disponible para vender</span>
                <strong>Solo BLUE liberado en tu billetera</strong>
              </div>
              <div className={styles.rateRow}>
                <span>Compradores en la cola</span>
                <strong>{fmt(publicQueue.totalUsdtWaiting)} USDT en espera</strong>
              </div>
            </div>

            {/* Botón de venta */}
            <button
              className={`${styles.actionBtn} ${styles.btnSellColor}`}
              disabled={isSubmitting || parsedAmount <= 0 || (connectedWallet && parsedAmount > userBlueAvailable)}
              onClick={handleSell}
            >
              {isSubmitting
                ? 'Confirmando operación...'
                : !connectedWallet
                ? 'Verificando cuenta…'
                : parsedAmount > userBlueAvailable
                ? 'Saldo disponible insuficiente'
                : 'Vender BLUE'}
            </button>
          </div>
        )}

        {/* ============================================================== */}
        {/* MODO COLA Y MIS ÓRDENES */}
        {/* ============================================================== */}
        {activeTab === 'queue' && (
          <div>
            {queueStatus !== 'ready' && <p role="status">{queueStatus === 'loading' ? 'Consultando la cola…' : 'No pudimos actualizar la cola. Los datos anteriores, si aparecen, pueden haber cambiado. Reintentaremos automáticamente.'}</p>}
            {/* Mis Órdenes Activas */}
            {connectedWallet && myUserOrders.length > 0 && (
              <div className={styles.queueCard} style={{ borderColor: 'rgba(56, 189, 248, 0.4)' }}>
                <div className={styles.queueCardHeader}>
                  <span className={styles.queueCardTitle} style={{ color: '#38bdf8' }}>
                    <span>⭐ Mis órdenes</span>
                  </span>
                  <span style={{ fontSize: '0.8rem', color: '#cbd5e1' }}>
                    {myUserOrders.filter(o => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED').length} activas
                  </span>
                </div>
                <div className={styles.queueList}>
                  {myUserOrders.map((ord) => (
                    <div key={ord.order_id} className={`${styles.queueItem} ${styles.queueItemMine}`}>
                      <div className={styles.queueItemLeft}>
                        <div className={`${styles.queuePos} ${styles.queuePosMine}`}>
                          #{ord.order_id}
                        </div>
                        <div className={styles.queueItemInfo}>
                          <span className={styles.queueItemName}>
                            {ord.side === 'SELL_BLUE' ? '💱 Venta BLUE' : '🛒 Compra BLUE'} ({formatOrderStatus(ord.status)})
                          </span>
                          <span className={styles.queueItemTime}>Orden #{ord.order_id}</span>
                        </div>
                      </div>
                      <div className={styles.queueItemRight}>
                        <div className={styles.queueItemAmount}>
                          {fmt(ord.remaining_amount)} {ord.side === 'SELL_BLUE' ? 'BLUE' : 'USDT'}
                        </div>
                        {ord.side === 'BUY_BLUE' &&
                          (ord.status === 'OPEN' || ord.status === 'PARTIALLY_FILLED') &&
                          userRedCommitment > 0 &&
                          parseFloat(ord.remaining_amount) > 0 &&
                          (publicQueue.protocolVersion !== 'V6' || publicQueue.capabilities?.secureOrder === true) && (
                            <button
                              type="button"
                              className={styles.cancelBtn}
                              disabled={isSubmitting || !connectedWallet}
                              onClick={() => handleSecureOrder(ord.order_id, ord.remaining_amount)}
                              style={{ marginRight: '8px' }}
                            >
                              Usar como garantía RED
                            </button>
                          )}
                        {(ord.status === 'OPEN' || ord.status === 'PARTIALLY_FILLED') && (
                          <button
                            className={styles.cancelBtn}
                            onClick={() => handleCancelOrder(ord.order_id)}
                          >
                            Cancelar Orden
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Órdenes de Venta en Espera */}
            <div className={styles.queueCard}>
              <div className={styles.queueCardHeader}>
                <span className={styles.queueCardTitle}>
                  <span>📥 Vendedores en la Fila (Ofrecen BLUE)</span>
                </span>
                <span style={{ fontSize: '0.8rem', color: '#38bdf8' }}>
                  Total: {fmt(publicQueue.totalBlueForSale)} BLUE
                </span>
              </div>

              {publicQueue.sellOrders.length === 0 ? (
                <div className={styles.emptyQueue}>{queueStatus === 'ready' ? 'No hay órdenes de venta esperando en la cola.' : 'Órdenes de venta pendientes de confirmar.'}</div>
              ) : (
                <div className={styles.queueList}>
                  {publicQueue.sellOrders.map((ord, idx) => {
                    const isMine = queueStatus === 'ready' && connectedWallet && validAddress(ord.wallet_address) && ord.wallet_address.toLowerCase() === connectedWallet.toLowerCase();
                    return (
                      <div
                        key={ord.order_id}
                        className={`${styles.queueItem} ${isMine ? styles.queueItemMine : ''}`}
                      >
                        <div className={styles.queueItemLeft}>
                          <div className={`${styles.queuePos} ${isMine ? styles.queuePosMine : ''}`}>
                            #{idx + 1}
                          </div>
                          <div className={styles.queueItemInfo}>
                            <span className={styles.queueItemName}>
                              {isMine ? 'Tú (Tu Orden)' : shortAddress(ord.wallet_address)}
                            </span>
                            <span className={styles.queueItemTime}>Orden #{ord.order_id}</span>
                          </div>
                        </div>
                        <div className={styles.queueItemRight}>
                          <div className={styles.queueItemAmount}>
                            {fmt(ord.remaining_amount)} BLUE
                          </div>
                          {isMine && (
                            <button
                              className={styles.cancelBtn}
                              onClick={() => handleCancelOrder(ord.order_id)}
                            >
                              Cancelar
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Órdenes de Compra en Espera */}
            <div className={styles.queueCard}>
              <div className={styles.queueCardHeader}>
                <span className={styles.queueCardTitle}>
                  <span>📤 Compradores en la Fila (Ofrecen USDT)</span>
                </span>
                <span style={{ fontSize: '0.8rem', color: '#10b981' }}>
                  Total: {fmt(publicQueue.totalUsdtWaiting)} USDT
                </span>
              </div>

              {publicQueue.buyOrders.length === 0 ? (
                <div className={styles.emptyQueue}>{queueStatus === 'ready' ? 'No hay órdenes de compra esperando en este momento.' : 'Órdenes de compra pendientes de confirmar.'}</div>
              ) : (
                <div className={styles.queueList}>
                  {publicQueue.buyOrders.map((ord, idx) => {
                    const isMine = queueStatus === 'ready' && connectedWallet && validAddress(ord.wallet_address) && ord.wallet_address.toLowerCase() === connectedWallet.toLowerCase();
                    return (
                      <div
                        key={ord.order_id}
                        className={`${styles.queueItem} ${isMine ? styles.queueItemMine : ''}`}
                      >
                        <div className={styles.queueItemLeft}>
                          <div className={`${styles.queuePos} ${isMine ? styles.queuePosMine : ''}`}>
                            #{idx + 1}
                          </div>
                          <div className={styles.queueItemInfo}>
                            <span className={styles.queueItemName}>
                              {isMine ? 'Tú (Tu Orden)' : shortAddress(ord.wallet_address)}
                            </span>
                            <span className={styles.queueItemTime}>Orden #{ord.order_id}</span>
                          </div>
                        </div>
                        <div className={styles.queueItemRight}>
                          <div className={styles.queueItemAmount} style={{ color: '#10b981' }}>
                            {fmt(ord.remaining_amount)} USDT
                          </div>
                          {isMine && (
                            <button
                              className={styles.cancelBtn}
                              onClick={() => handleCancelOrder(ord.order_id)}
                            >
                              Cancelar
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* ENLACE DE VERIFICACIÓN PÚBLICA */}
            <div style={{ textAlign: 'center', marginTop: '1.5rem', fontSize: '0.82rem', color: '#94a3b8' }}>
              <span>Referencia pública del intercambio: </span>
              {exchangeLink ? <a
                href={exchangeLink.url}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: '#38bdf8', textDecoration: 'underline' }}
              >
                {shortAddress(exchangeLink.address)} ↗
              </a> : <span>Dirección pendiente de verificar</span>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
