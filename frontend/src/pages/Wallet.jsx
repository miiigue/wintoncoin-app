/**
 * ============================================================================
 * [WINTONCOIN] - BILLETERA FINTECH REACT (Wallet.jsx)
 * ============================================================================
 * Pantalla central de la Billetera WintonCoin con arquitectura 2026:
 * - Conexión On-Chain en Vivo: Lee contratos de Optimism Sepolia (Suite V4).
 * - Autorización mediante firma del dispositivo para Depósito de Garantías USDT y Amortización BLUE.
 * - Desglose visual en tiempo real de Saldo Líquido, Garantías y Compromisos RED.
 * - Compensación en 1 Toque con quema simétrica de lotes en CoreProtocol.sol.
 * - Desglose justo de garantías USDT (Pignorado vs Libre para Retiro en Bóveda).
 * ============================================================================
 */

import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { web3OnChainService, CONTRACT_ADDRESSES } from '../modules/web3OnChainService.js';
import styles from './Wallet.module.css';
import AccountSecurity from '../components/AccountSecurity.jsx';
import RedDuePreferences from '../components/RedDuePreferences.jsx';
import WalletNotice from '../components/WalletNotice.jsx';
import { displayAmount } from '../modules/financialUnits.js';
import { getApiUrl } from '../modules/config.js';
import TokenIcon from '../components/common/TokenIcon.jsx';

// A visual placeholder never becomes an available balance or enables actions.
const fmt = value => {
  const pending = value == null || !Number.isFinite(Number(value));
  if (pending) {
    return <span className={styles.amount} aria-label="Saldo pendiente de confirmar" title="Saldo pendiente de confirmar">—</span>;
  }
  const text = displayAmount(value);
  const [whole, fraction] = text.split('.');
  return <span className={styles.amount} aria-label={text}>
    <span aria-hidden="true">{whole}.</span><sup aria-hidden="true" className={styles.amountDecimals}>{fraction}</sup>
  </span>;
};

function Wallet() {
  const [username, setUsername] = useState(() => localStorage.getItem('username') || 'Usuario');
  const [onChainState, setOnChainState] = useState(null);
  const [syncError, setSyncError] = useState(false);
  const [connectedWallet, setConnectedWallet] = useState(null);
  const [modalType, setModalType] = useState(null); // 'routeA', 'withdrawUsdt', 'depositUsdt', 'infoLots'
  const [amountInput, setAmountInput] = useState('');
  const [withdrawDestination,setWithdrawDestination]=useState('');
  const [loading, setLoading] = useState(false);
  const [toastMessage, setToastMessage] = useState(null);
  const [lastTxHash, setLastTxHash] = useState(null);


  const [operationError, setOperationError] = useState(null);
  const [accountAvailability,setAccountAvailability]=useState('loading');
  const [activeOperationId, setActiveOperationId] = useState(() => (
    typeof window !== 'undefined' ? window.sessionStorage?.getItem('winton-operation-id') : null
  ));
  const [addressCopied, setAddressCopied] = useState(false);

  const handleCopyWalletAddress = async () => {
    const raw = connectedWallet || '';
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(raw);
      } else {
        const ta = document.createElement('textarea');
        ta.value = raw;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!copied) return;
      }
      setAddressCopied(true);
      window.setTimeout(() => setAddressCopied(false), 2000);
    } catch { /* noop */ }
  };

  useEffect(() => {
    const syncActiveOperation = (event) => {
      const nextId = event?.detail && 'operationId' in event.detail
        ? event.detail.operationId
        : window.sessionStorage?.getItem('winton-operation-id');
      setActiveOperationId(nextId || null);
      // Al transferir el control al autorizador, retirar el formulario de origen para no interceptar clics.
      if (nextId) {
        setModalType(null);
        setLoading(false);
      }
    };
    window.addEventListener('winton-operation-change', syncActiveOperation);
    window.addEventListener('storage', syncActiveOperation);
    window.addEventListener('focus', syncActiveOperation);
    return () => {
      window.removeEventListener('winton-operation-change', syncActiveOperation);
      window.removeEventListener('storage', syncActiveOperation);
      window.removeEventListener('focus', syncActiveOperation);
    };
  }, []);
  function showOperationError(error, fallback) {
    setModalType(null);
    setOperationError(error.message || fallback);
  }
  function openBackup() {
    setOperationError(null);
    requestAnimationFrame(() => {
      const section = document.getElementById('account-security');
      section?.scrollIntoView({behavior:'smooth', block:'center'});
      section?.querySelector('button')?.focus({preventScroll:true});
    });
  }

  // Sincronización continua de estado On-Chain desde Optimism Sepolia
  const syncOnChain = async () => {
    try {
      const account = await web3OnChainService.getAssociatedAccount({allowUnconfigured:true});
      const addr = account.web3_wallet_address;
      if (addr) {
        setConnectedWallet(addr);
        const state = await web3OnChainService.fetchUserOnChainState(addr);
        setOnChainState(state);
        setSyncError(false);
        setAccountAvailability('ready');
      } else {setConnectedWallet(null);setOnChainState(null);setSyncError(false);setAccountAvailability('pending');}
    } catch (error) { setOnChainState(null); setConnectedWallet(null); setSyncError(true);setAccountAvailability(error.status===401?'session':'error'); }
  };

  useEffect(() => {
    const token = localStorage.getItem('token');
    const storedUsername = localStorage.getItem('username');
    if (!token && !storedUsername) {
      const returnTo = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login?returnTo=${returnTo}`);
      return;
    }
    if (storedUsername) setUsername(storedUsername);

    if(!isSetupMode)syncOnChain();
    if (isSetupMode) return undefined;
    const onLiveUpdate = () => { void syncOnChain(); };
    window.addEventListener('winton:incoming-payment-confirmed', onLiveUpdate);
    window.addEventListener('winton:outgoing-payment-settled', onLiveUpdate);
    window.addEventListener('winton:rating-submitted', onLiveUpdate);
    window.addEventListener('focus', onLiveUpdate);
    return () => {
      window.removeEventListener('winton:incoming-payment-confirmed', onLiveUpdate);
      window.removeEventListener('winton:outgoing-payment-settled', onLiveUpdate);
      window.removeEventListener('winton:rating-submitted', onLiveUpdate);
      window.removeEventListener('focus', onLiveUpdate);
    };
  }, []);

  useEffect(()=>{
    if(!['ready','error'].includes(accountAvailability))return;
    let stopped=false, busy=false, timer;
    async function poll(){
      if(stopped||busy||document.hidden)return;
      busy=true;
      try{await syncOnChain();}
      finally{
        busy=false;
        if(!stopped&&!document.hidden)timer=setTimeout(poll,8000+Math.random()*2000);
      }
    }
    function visibility(){clearTimeout(timer);if(!document.hidden)void poll();}
    document.addEventListener('visibilitychange',visibility);
    timer=setTimeout(poll,4000);
    return ()=>{stopped=true;clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);};
  }, [accountAvailability]);

  // Utilidad para mostrar notificaciones toast
  const showToast = (msg, txHash = null) => {
    setToastMessage(msg);
    setLastTxHash(txHash);
    setTimeout(() => {
      setToastMessage(null);
      setLastTxHash(null);
    }, 6000);
  };

  // Manejo de la acción: Compensar compromiso RED usando BLUE (incluye BLUE en espera)
  const handleRepayRouteA = async () => {
    try {
      setLoading(true);

      const res = await web3OnChainService.amortizeWithBlue(amountInput);
      setModalType(null);
      setAmountInput('');
      showToast(`✅ ¡Listo! Tu compromiso RED bajó correctamente.`, res.txHash);
      await syncOnChain();
    } catch (err) {
      showOperationError(err, 'No se pudo completar la compensación.');
    } finally {
      setLoading(false);
    }
  };

  // Manejo del retiro o envío de USDT disponible
  const handleWithdrawUsdt = async () => {
    try {
      setLoading(true);

      const res = modalType==='transferUsdt' ? await web3OnChainService.transferUsdt(amountInput,withdrawDestination.trim()) : await web3OnChainService.withdrawCollateral(amountInput);
      if(modalType==='withdrawUsdt' && withdrawDestination.trim()) {
        try {const transfer=await web3OnChainService.transferUsdt(amountInput,withdrawDestination.trim());res.txHash=transfer.txHash;}
        catch(error){setModalType(null);showToast('La garantía ya está en tu billetera Winton. El envío externo no se completó: '+error.message,res.txHash);return;}
      }
      setModalType(null);
      setAmountInput('');
      showToast(modalType==='transferUsdt'||withdrawDestination.trim()?'Envío de USDT confirmado al destino indicado.':'Garantía retirada a tu billetera Winton.', res.txHash);
      await syncOnChain();
    } catch (err) {
      showOperationError(err, 'No se pudo completar el retiro.');
    } finally {
      setLoading(false);
    }
  };

  // Manejo del depósito de garantía en USDT
  const handleDepositUsdt = async () => {
    try {
      setLoading(true);

      const res = await web3OnChainService.depositCollateral(amountInput);
      setModalType(null);
      setAmountInput('');
      showToast(`✅ Garantía guardada correctamente.`, res.txHash);
      await syncOnChain();
    } catch (err) {
      showOperationError(err, 'No se pudo guardar la garantía.');
    } finally {
      setLoading(false);
    }
  };


  // Keep missing balances as null; only the visual placeholder displays zero.
  const displayTotalBlue = onChainState ? onChainState.blueTotal : null;
  const displayLiquidBlue = onChainState ? onChainState.blueUnlocked : null;
  const displayRedDebt = onChainState ? onChainState.redCommitment : null;
  const displayCreditLimit = onChainState ? onChainState.baseCreditLimit : null;
  const displayAvailableCapacity = onChainState ? onChainState.availableCapacity : null;
  const displayTasksReserved = onChainState ? (onChainState.tasksReserved ?? null) : null;
  const displayTotalCollateral = onChainState ? onChainState.collateralLocked : null;
  const displayFreeCollateral = onChainState ? onChainState.collateralFree : null;
  const displayReservedCollateral = onChainState ? onChainState.collateralReserved : null;
  const displayWalletUsdt = onChainState ? onChainState.usdtWalletBalance : null;
  const displayAddress = connectedWallet || 'No conectada';
  const isKycOk = onChainState ? onChainState.isKYCVerified : false;
  const debtLots = onChainState?.debtLots || [];

  // Modo enfocado para crear/activar la billetera sin distracciones (CODEX-322).
  const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const isSetupMode = urlParams?.get('mode') === 'setup';
  const rawPubId = urlParams?.get('pub') || '';
  const validPubId = /^[0-9]+$/.test(rawPubId) ? rawPubId : null;
  const returnHref = validPubId ? `/publication-detail.html?id=${encodeURIComponent(validPubId)}` : '/dashboard';
  const returnLabel = validPubId ? 'Volver a la publicación' : 'Volver al panel';

  if (isSetupMode) {
    return (
      <div className={styles.walletContainer}>
        <div className={styles.walletWrapper}>
          <nav aria-label="Navegación de la billetera" className={styles.walletNav}>
            <a href={returnHref} className={styles.backLink}><span aria-hidden="true">←</span> {returnLabel}</a>
            <span className={styles.navTitle}>Mi billetera</span>
          </nav>
          <AccountSecurity setupComplete={(
            <section
              role="status"
              style={{
                background: 'linear-gradient(160deg, rgba(16,185,129,0.14), rgba(15,23,42,0.92))',
                border: '1px solid rgba(52,211,153,0.4)',
                borderRadius: '18px',
                padding: '24px',
                textAlign: 'center',
                color: '#f8fafc',
                marginTop: '16px'
              }}
            >
              <h2 style={{ margin: '0 0 8px', fontSize: '1.25rem' }}>✅ Billetera lista</h2>
              <p style={{ margin: '0 0 18px', color: '#cbd5e1', fontSize: '0.94rem' }}>
                Tu billetera está activa. Puedes volver y revisar lo que quieras hacer.
              </p>
              <a
                href={returnHref}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minHeight: '46px',
                  padding: '0 22px',
                  borderRadius: '12px',
                  background: 'linear-gradient(135deg,#2563eb,#4f46e5)',
                  color: '#ffffff',
                  fontWeight: 600,
                  textDecoration: 'none'
                }}
              >
                {returnLabel}
              </a>
            </section>
          )} />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.walletContainer}>
      <div className={styles.walletWrapper}>
        <nav aria-label="Navegación de la billetera" className={styles.walletNav}>
          <Link to="/dashboard" className={styles.backLink}><span aria-hidden="true">←</span> Volver al panel</Link>
          <span className={styles.navTitle}>Mi billetera</span>
        </nav>
        {/* Destino del portal para el aviso compacto "Pago recibido" debajo de "Volver al panel". */}
        <div id="incoming-payment-banner-slot" style={{ display: 'contents' }} />
        {/* Identidad y estado de sincronización en una única tarjeta. */}
        <header className={styles.userHeader}>
          <div className={styles.userInfo} style={{ width: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px 12px', marginBottom: '8px' }}>
              <h2 className={styles.userName} style={{ margin: 0 }}>@{username}</h2>
              <div className={styles.userStatus} role="status" style={{ color: onChainState ? '#34d399' : '#fbbf24', margin: 0 }}>
                <span className={styles.statusDot} aria-hidden="true" />
                <span>{onChainState ? 'Saldos actualizados' : accountAvailability==='pending' ? 'Crea o reanuda tu billetera para continuar.' : accountAvailability==='session' ? 'Tu sesión venció. Inicia sesión para continuar.' : syncError ? 'No pudimos actualizar los saldos. Reintentaremos automáticamente.' : 'Consultando tus saldos…'}</span>
              </div>
            </div>
            {/* Estado de compromiso y Nivel reubicados de forma ordenada en la tarjeta de perfil */}
            {accountAvailability !== 'pending' && (
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' }}>
                <span
                  style={{
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    padding: '0.2rem 0.6rem',
                    borderRadius: '999px',
                    background: 'rgba(148, 163, 184, 0.14)',
                    color: '#e2e8f0',
                    border: '1px solid rgba(148, 163, 184, 0.28)'
                  }}
                >
                  {onChainState ? `Nivel ${onChainState.userLevel}` : 'Consultando...'}
                </span>
                <span
                  style={{
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    padding: '0.2rem 0.6rem',
                    borderRadius: '999px',
                    background: !onChainState
                      ? 'rgba(148, 163, 184, 0.14)'
                      : (onChainState.isDelinquent ? 'rgba(239, 68, 68, 0.16)' : 'rgba(16, 185, 129, 0.16)'),
                    color: !onChainState ? '#94a3b8' : (onChainState.isDelinquent ? '#fca5a5' : '#34d399'),
                    border: `1px solid ${!onChainState ? 'rgba(148, 163, 184, 0.28)' : (onChainState.isDelinquent ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.35)')}`
                  }}
                  title="Estado del compromiso"
                >
                  {!onChainState ? 'Estado pendiente' :
                    onChainState.settlementState==='covered_fifo' ? 'Cubierto · En proceso' :
                    onChainState.settlementState==='awaiting_burn' ? 'Cubierto · Aplicando saldo' :
                    onChainState.isDelinquent ? '⚠️ Vencido' : '● Al día'}
                </span>
              </div>
            )}
            {accountAvailability !== 'pending' && (
              <div
                className={styles.smartAccountTag}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  textAlign: 'left',
                  gap: '4px',
                  width: '100%'
                }}
              >
                <span style={{ fontSize: '0.78rem', color: '#94a3b8', textAlign: 'left', width: '100%' }}>Dirección de tu billetera:</span>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', width: '100%' }}>
                  <code
                    style={{
                      display: 'block',
                      flex: '1 1 auto',
                      minWidth: 0,
                      fontSize: 'clamp(0.49rem, 2.38vw, 0.78rem)',
                      letterSpacing: '-0.025em',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                      color: '#e2e8f0',
                      overflowWrap: 'anywhere'
                    }}
                  >
                    {displayAddress}
                  </code>
                  {/^0x[0-9a-fA-F]{40}$/.test(connectedWallet || '') && (
                    <button
                      type="button"
                      onClick={handleCopyWalletAddress}
                      aria-label={addressCopied ? 'Dirección copiada' : 'Copiar dirección de billetera'}
                      title={addressCopied ? 'Copiado' : 'Copiar dirección'}
                      style={{
                        width: '44px',
                        height: '44px',
                        minWidth: '44px',
                        minHeight: '44px',
                        padding: 0,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        borderRadius: '10px',
                        border: addressCopied ? '1px solid rgba(52, 211, 153, 0.45)' : '1px solid rgba(56, 189, 248, 0.35)',
                        background: addressCopied ? 'rgba(16, 185, 129, 0.18)' : 'rgba(56, 189, 248, 0.12)',
                        color: addressCopied ? '#6ee7b7' : '#bae6fd',
                        cursor: 'pointer',
                        flex: '0 0 44px',
                        touchAction: 'manipulation'
                      }}
                    >
                      {addressCopied ? (
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      )}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </header>

        {!onChainState && accountAvailability !== 'pending' && <p className={styles.balanceNotice} role="status">Los saldos marcados con — están pendientes de confirmación.</p>}

        {/* AVISO DE VERIFICACIÓN DE IDENTIDAD (KYC) */}
        {connectedWallet && onChainState && !isKycOk && (
          <div style={{
            background: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.38)',
            borderRadius: '14px',
            padding: '14px 16px',
            marginBottom: '1.25rem',
            color: '#fef3c7',
            fontSize: '0.9rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px'
          }}>
            <div style={{ flex: '1 1 200px', lineHeight: 1.45 }}>
              <strong>Verificación de seguridad pendiente.</strong> Necesitas verificar tu identidad para publicar y operar.
            </div>
            <Link
              to="/kyc"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: '44px',
                padding: '0 16px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                color: '#0f172a',
                fontWeight: 700,
                fontSize: '0.88rem',
                textDecoration: 'none',
                whiteSpace: 'nowrap',
                touchAction: 'manipulation'
              }}
            >
              Verificar mi identidad
            </Link>
          </div>
        )}

        {/* CONFIGURACIÓN DE ACCESO Y RESPALDO (SOLO SI NO ESTÁ ACTIVA) */}
        <AccountSecurity onActivated={syncOnChain} hideWhenActive={true} />

        {/* NOTIFICACIÓN TOAST */}
        {toastMessage && (
          <div className={styles.toast}>
            <span>{toastMessage}</span>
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

        {/* HERO CARD: BALANCE BLUE (clickeable a detalle /wallet/blue) */}
        <Link
          to="/wallet/blue"
          className={`${styles.heroCard} ${styles.heroCardInteractive}`}
          aria-label="Balance BLUE. Toca para ver el detalle de tus BLUE adquiridos y en espera"
        >
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel}>Balance BLUE</span>
            <span className={styles.heroDetailHint} aria-hidden="true">Ver detalle ›</span>
          </div>
          <div className={styles.mainBalance}>
            <TokenIcon
              token="BLUE"
              size={42}
              withGlow={true}
              style={{ marginRight: '0.65rem' }}
            />
            <span>
              {fmt(displayTotalBlue)} <span style={{ fontSize: '1.4rem', color: '#94a3b8' }}>BLUE</span>
            </span>
          </div>
          <div className={styles.balanceSubrow}>
            <div>
              <span className={styles.subItemLabel}>Disponible para vender</span>
              <span className={`${styles.subItemValue} ${styles.unlockedColor}`}>
                {fmt(displayLiquidBlue)} BLUE
              </span>
            </div>
            <div>
              <span className={styles.subItemLabel}>BLUE en espera</span>
              <span className={`${styles.subItemValue} ${styles.parkingColor}`}>
                {fmt(onChainState?.blueOrdinaryParking ?? onChainState?.blueLocked)} BLUE
              </span>
            </div>
          </div>
        </Link>

        <p className={styles.balanceNotice}>BLUE en espera: puedes usarlos para cubrir compromisos RED y venderlos cuando termine su plazo.</p>
        {/* ACCESOS DIRECTOS AL INTERCAMBIO */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.75rem', marginBottom: '1.25rem' }}>
          <Link
            to="/exchange.html?tab=sell"
            style={{
              background: 'linear-gradient(135deg, #0ea5e9 0%, #0284c7 100%)',
              color: '#ffffff',
              minHeight: '46px',
              padding: '0.85rem 0.5rem',
              borderRadius: '16px',
              textAlign: 'center',
              textDecoration: 'none',
              fontWeight: 700,
              fontSize: '0.92rem',
              boxShadow: '0 4px 15px rgba(14, 165, 233, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.4rem',
              touchAction: 'manipulation',
            }}
          >
            <span>💱</span> Vender BLUE
          </Link>
          <Link
            to="/exchange.html?tab=buy"
            style={{
              background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: '#ffffff',
              minHeight: '46px',
              padding: '0.85rem 0.5rem',
              borderRadius: '16px',
              textAlign: 'center',
              textDecoration: 'none',
              fontWeight: 700,
              fontSize: '0.92rem',
              boxShadow: '0 4px 15px rgba(59, 130, 246, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.4rem',
              touchAction: 'manipulation',
            }}
          >
            <span>🛒</span> Comprar BLUE
          </Link>
        </div>

        {/* ACCESO PERMANENTE A OPERACIÓN GUARDADA (reactivo incluso tras ocultar el aviso superior) */}
        {activeOperationId && (
          <div style={{ marginBottom: '1.25rem' }}>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('winton-open-operation'))}
              style={{
                width: '100%',
                minHeight: '44px',
                padding: '0.75rem 1rem',
                borderRadius: '14px',
                border: '1px solid rgba(56, 189, 248, 0.35)',
                background: 'rgba(15, 23, 42, 0.72)',
                color: '#e0f2fe',
                fontWeight: 600,
                fontSize: '0.9rem',
                cursor: 'pointer',
              }}
            >
              Ver operación en curso
            </button>
          </div>
        )}

        {/* ACCIÓN RÁPIDA: CUBRIR COMPROMISO RED CON BLUE */}
        {displayRedDebt > 0 && displayTotalBlue > 0 && (
          <div className={styles.routeABanner}>
            <div className={styles.routeATitleRow}>
              <span className={styles.routeATitle}>
                ⚡ Cubrir compromiso RED con tus BLUE
              </span>
            </div>
            <p className={styles.routeADesc}>
              Usarás <strong>{fmt(Math.min(displayRedDebt, displayTotalBlue))} BLUE</strong> (incluidos tus BLUE en espera) para reducir tu compromiso RED en la misma cantidad.
            </p>
            <button
              className={styles.btnRouteA}
              style={{ minHeight: '46px', touchAction: 'manipulation' }}
              onClick={() => {
                setAmountInput(Math.min(displayRedDebt, displayTotalBlue).toString());
                setModalType('routeA');
              }}
            >
              Cubrir compromiso con mis BLUE
            </button>
          </div>
        )}

        {/* USDT de billetera separado del BLUE y de la garantía reservada. */}
        <section className={styles.collateralCard} aria-label="USDT en tu billetera">
          <h3 className={styles.sectionTitle}>USDT en tu billetera</h3>
          <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`}>{fmt(displayWalletUsdt)} USDT</div>
          <p className={styles.routeADesc}>Puedes usarlos para comprar BLUE, guardar garantía o enviarlos a otra dirección de la misma red. No incluye los USDT reservados en garantía o en órdenes activas.</p>
          <div className={styles.collateralActions}><button className={styles.btnSuccess} disabled={!isKycOk||loading||!(displayWalletUsdt>0)} onClick={()=>{setAmountInput('');setWithdrawDestination('');setModalType('transferUsdt');}}>Enviar USDT</button><Link to="/exchange.html?tab=buy" className={styles.btnSecondary}>Comprar BLUE</Link></div>
        </section>

        {/* HERO CARD: COMPROMISO RED ACTUAL (mismo diseño Hero Card en paleta roja/rubí, clickeable a /wallet/red) */}
        <Link
          to="/wallet/red"
          className={`${styles.heroCard} ${styles.heroCardRed} ${styles.heroCardInteractive}`}
          aria-label="Compromiso RED actual. Toca para ver todos tus compromisos RED y sus vencimientos"
        >
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel} style={{ color: '#fecaca' }}>Compromiso RED actual</span>
            <span className={styles.heroDetailHint} aria-hidden="true">Ver detalle ›</span>
          </div>
          <div className={styles.mainBalance}>
            <TokenIcon
              token="RED"
              size={42}
              withGlow={true}
              style={{ marginRight: '0.65rem' }}
            />
            <span>
              {fmt(displayRedDebt)} <span style={{ fontSize: '1.4rem', color: '#fca5a5' }}>RED</span>
            </span>
          </div>
          <div className={styles.balanceSubrow}>
            <div>
              <span className={styles.subItemLabel}>Capacidad disponible</span>
              <span className={`${styles.subItemValue} ${styles.unlockedColor}`}>
                {fmt(displayAvailableCapacity)} RED
              </span>
            </div>
            <div>
              <span className={styles.subItemLabel}>Reservado en tareas</span>
              <span className={styles.subItemValue} style={{ color: '#fbbf24' }}>
                {fmt(displayTasksReserved)} RED
              </span>
            </div>
          </div>
        </Link>

        {/* AVISO DE COBERTURA Y VENCIMIENTO RED (conservado intacto fuera del enlace) */}
        {(() => {
            // Helpers puros para mostrar desglose real sin convertir datos ausentes en '0' falso (CODEX-356).
            const hasAmount = v => v != null && String(v).trim() !== '' && Number.isFinite(Number(v));
            const formatPart = (v, unit) => hasAmount(v) ? `${v} ${unit}` : 'No disponible';
            const state = onChainState?.settlementState;
            if (!state || state === 'current') return null;

            if (state === 'awaiting_burn') {
              return (
                <div className={styles.creditCard} role="status" style={{ fontSize: '0.9rem', lineHeight: 1.5, color: '#e2e8f0' }}>
                  <p style={{ margin: 0 }}>
                    ¡Tranquilo! Tu compromiso vencido de {formatPart(onChainState.maturedRed, 'RED')} está cubierto con {formatPart(onChainState.coveredByBlue, 'BLUE')} elegibles. No genera mora y se aplicará automáticamente sin necesidad de intercambio.
                  </p>
                </div>
              );
            }

            if (state === 'covered_fifo') {
              const hasBlueAmount = hasAmount(onChainState.coveredByBlue);
              const hasBlueCoverage = hasBlueAmount && Number(onChainState.coveredByBlue) > 0;
              const needsMarginNotice = Boolean(onChainState.blockedByOverdue || onChainState.canBuyBeforeFifoMatch === false);
              return (
                <div className={styles.creditCard} role="status" style={{ fontSize: '0.9rem', lineHeight: 1.5, color: '#e2e8f0' }}>
                  <p style={{ margin: '0 0 0.5rem' }}>
                    ¡Tranquilo! Tu compromiso vencido de {formatPart(onChainState.maturedRed, 'RED')} está cubierto
                    {!hasBlueAmount
                      ? ` (Desglose cubierto con BLUE: No disponible · Reservado en intercambio: ${formatPart(onChainState.coveredByFifo, 'RED')})`
                      : hasBlueCoverage
                        ? ` (Cubierto con BLUE: ${formatPart(onChainState.coveredByBlue, 'BLUE')} · Reservado en intercambio: ${formatPart(onChainState.coveredByFifo, 'RED')})`
                        : ` con reserva en intercambio (${formatPart(onChainState.coveredByFifo, 'RED')})`}
                    {' '}y no genera mora mientras mantengas la cobertura. Bajará automáticamente al completarse el intercambio.
                  </p>
                  {needsMarginNotice && (
                    <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1' }}>
                      Para volver a comprar antes de que se complete el intercambio se requiere un margen adicional para posibles cambios de tarifa.
                    </p>
                  )}
                </div>
              );
            }

            return (
              <div className={styles.creditCard} role="status" style={{ fontSize: '0.88rem', lineHeight: 1.5, color: '#e2e8f0' }}>
                <p style={{ margin: 0 }}>
                  Vencido {formatPart(onChainState.maturedRed, 'RED')} · Cubierto con BLUE {formatPart(onChainState.coveredByBlue, 'BLUE')} · Con reserva en intercambio {formatPart(onChainState.coveredByFifo, 'RED')} · Sin cubrir {formatPart(onChainState.uncoveredRed, 'RED')}. Ya tienes un saldo vencido sin cubrir. Para regularizarlo, usa BLUE elegibles o reserva USDT suficientes en el intercambio.
                </p>
              </div>
            );
          })()}

        {/* BLOQUES SECUNDARIOS Y DETALLADOS EN SECCIÓN PLEGABLE MOBILE-FIRST */}
        <details className={styles.moreDetails}>
          <summary className={styles.moreDetailsSummary}>
            Ver más detalles
          </summary>
          <div className={styles.moreDetailsContent}>
            {/* CAPACIDAD Y LÍMITES RED */}
            <div className={styles.creditCard}>
              <div className={styles.sectionTitle}>
                <span>Capacidad y límites RED</span>
              </div>
              {onChainState?.term && <p style={{ fontSize: '0.85rem', lineHeight: 1.5, color: '#cbd5e1', margin: '0 0 0.75rem' }}>
                Plazo de compromiso · Cupo usado {onChainState.term.used} de {onChainState.term.limit} RED
                {onChainState.term.capBps<10000 && ' ('+onChainState.term.capBps/100+' % del límite)'}.
                BLUE bloqueados por plazo {onChainState.blueStrictLocked} · BLUE en espera {onChainState.blueOrdinaryParking} BLUE.
              </p>}
              <div className={styles.creditGrid}>
                <div className={styles.creditBox}>
                  <div className={styles.creditBoxTitle}>Límite RED aprobado</div>
                  <div className={`${styles.creditBoxValue} ${styles.limitColor}`}>
                    {fmt(displayCreditLimit)} RED
                  </div>
                </div>
                <div className={styles.creditBox}>
                  <div className={styles.creditBoxTitle}>Capacidad disponible</div>
                  <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`}>
                    {fmt(displayAvailableCapacity)} RED
                  </div>
                </div>
                <div className={styles.creditBox}>
                  <div className={styles.creditBoxTitle}>Reservado en tareas</div>
                  <div className={styles.creditBoxValue} style={{ color: '#fbbf24' }}>
                    {fmt(displayTasksReserved)} RED
                  </div>
                </div>
              </div>
            </div>

            {/* SECCIÓN DE GARANTÍA EN USDT */}
            <div className={styles.collateralCard}>
              <div className={styles.sectionTitle}>
                <span>Tu garantía en USDT</span>
                <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Total: {fmt(displayTotalCollateral)} USDT</span>
              </div>
              <div className={styles.creditGrid}>
                <div className={styles.creditBox}>
                  <div className={styles.creditBoxTitle}>Reservado en órdenes</div>
                  <div className={styles.creditBoxValue} style={{ color: '#f87171' }}>
                    {fmt(displayReservedCollateral)} USDT
                  </div>
                </div>
                <div className={styles.creditBox}>
                  <div className={styles.creditBoxTitle}>Disponible para retirar</div>
                  <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`}>
                    {fmt(displayFreeCollateral)} USDT
                  </div>
                </div>
              </div>
              <div className={styles.collateralActions}>
                <button
                  className={styles.btnSecondary}
                  disabled={displayFreeCollateral <= 0}
                  onClick={() => {
                    setAmountInput(displayFreeCollateral.toString());
                    setModalType('withdrawUsdt');
                  }}
                >
                  Retirar garantía
                </button>
                <button
                  className={styles.btnSuccess}
                  onClick={() => {
                    setAmountInput('50');
                    setModalType('depositUsdt');
                  }}
                >
                  + Guardar garantía
                </button>
              </div>
            </div>

            {connectedWallet && typeof window !== 'undefined' && ['demo.wintoncoin.com','www.demo.wintoncoin.com'].includes(window.location?.hostname) &&
              <RedDuePreferences key={connectedWallet} />}

            {/* LOTES DE COMPROMISO */}
            {debtLots.length > 0 && (
              <div className={styles.parkingTrackerCard}>
                <div className={styles.sectionTitle}>
                  <span>{onChainState?.firstLotOnly?'Primer compromiso por vencimiento':'Lotes de compromiso ('+debtLots.length+')'}</span>
                </div>
                <div className={styles.lotsList}>
                  {debtLots.map((lot) => (
                    <div key={lot.id} className={styles.lotItem}>
                      <div className={styles.lotHeader}>
                        <span className={styles.lotTitle}>Lote #{lot.id} {lot.repaid ? '(Cubierto)' : ''}</span>
                        <span className={styles.lotAmount} style={{ color: lot.repaid ? '#10b981' : '#ef4444' }}>
                          {fmt(lot.remainingAmount)} RED restante
                        </span>
                      </div>
                      <div className={styles.lotFooter}>
                        <span>Vencimiento: {new Date(lot.dueAt).toLocaleDateString()}</span>
                        <span style={{ color: lot.isOverdue ? '#ef4444' : '#38bdf8', fontWeight: 600 }}>
                          {lot.repaid ? '✓ Cubierto' : lot.isOverdue ? '⚠️ Vencido' : 'En plazo'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </details>

        {/* AVISO VERSIÓN DE PRUEBA */}
        <div style={{
          marginTop: '1rem',
          padding: '14px',
          background: 'rgba(255, 255, 255, 0.03)',
          border: '1px dashed rgba(255, 255, 255, 0.15)',
          borderRadius: '12px',
          fontSize: '0.84rem',
          color: '#cbd5e1',
          textAlign: 'center'
        }}>
          Versión de prueba: aquí puedes practicar sin usar dinero real.
        </div>

      </div>

      {/* MODAL DE COMPENSACIÓN DE COMPROMISO CON BLUE */}
      {modalType === 'routeA' && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true" aria-labelledby="modal-route-a-title">
          <div className={styles.modalContent}>
            <h3 id="modal-route-a-title" className={styles.modalTitle}>Cubrir compromiso RED con BLUE</h3>
            <p className={styles.modalDesc}>
              Usarás {amountInput ? fmt(amountInput) : fmt(Math.min(displayRedDebt || 0, displayTotalBlue || 0))} BLUE para reducir tu compromiso RED en la misma cantidad. Esto incluye tus BLUE disponibles y tus BLUE en espera.
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>Monto a cubrir (BLUE / RED):</label>
              <input
                type="number"
                step="0.0001"
                className={styles.textInput}
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="0.0000"
                autoFocus
              />
            </div>
            <div className={styles.modalButtons}>
              <button className={styles.btnCancel} onClick={() => setModalType(null)} disabled={loading}>
                Cancelar
              </button>
              <button className={styles.btnRouteA} onClick={handleRepayRouteA} disabled={loading}>
                {loading ? 'Confirmando...' : 'Cubrir compromiso con mis BLUE'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE RETIRO / ENVÍO DE USDT */}
      {(modalType === 'withdrawUsdt' || modalType === 'transferUsdt') && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true" aria-labelledby="modal-usdt-title">
          <div className={styles.modalContent}>
            <h3 id="modal-usdt-title" className={styles.modalTitle}>{modalType==='transferUsdt'?'Enviar USDT de mi billetera':'Retirar garantía en USDT'}</h3>
            <label className={styles.inputLabel}>
              {modalType==='transferUsdt'?'Dirección de destino (misma red)':'Destino externo opcional (misma red)'}
              <input className={styles.textInput} value={withdrawDestination} onChange={e=>setWithdrawDestination(e.target.value)} placeholder="0x..." />
            </label>
            <p className={styles.modalDesc}>
              {modalType==='transferUsdt'
                ? 'Verifica la dirección y que acepte USDT en esta misma red: los envíos externos no se pueden revertir. Solo se usa el USDT disponible en tu billetera.'
                : 'La garantía disponible pasará primero a tu billetera Winton y nunca usa garantía reservada. Si agregas un destino externo, se pedirá una segunda confirmación y el envío no se podrá revertir.'}
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>{modalType==='transferUsdt'?'Monto a enviar en USDT:':'Monto a retirar en USDT:'}</label>
              <input
                type="number"
                step="0.0001"
                className={styles.textInput}
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="0.0000"
                autoFocus
              />
            </div>
            <div className={styles.modalButtons}>
              <button className={styles.btnCancel} onClick={() => setModalType(null)} disabled={loading}>
                Cancelar
              </button>
              <button className={styles.btnSuccess} onClick={handleWithdrawUsdt} disabled={loading}>
                {loading ? 'Confirmando...' : (modalType === 'transferUsdt' ? 'Confirmar envío' : 'Confirmar retiro')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE DEPÓSITO DE GARANTÍA USDT */}
      {modalType === 'depositUsdt' && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true" aria-labelledby="modal-deposit-title">
          <div className={styles.modalContent}>
            <h3 id="modal-deposit-title" className={styles.modalTitle}>Guardar garantía en USDT</h3>
            <p className={styles.modalDesc}>
              Aportarás USDT como garantía para respaldar tus compromisos u operar en la plataforma. Si es tu primera vez, te pediremos una autorización previa.
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>Monto a guardar en USDT:</label>
              <input
                type="number"
                step="0.0001"
                className={styles.textInput}
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="0.0000"
                autoFocus
              />
            </div>
            <div className={styles.modalButtons}>
              <button className={styles.btnCancel} onClick={() => setModalType(null)} disabled={loading}>
                Cancelar
              </button>
              <button className={styles.btnSuccess} onClick={handleDepositUsdt} disabled={loading}>
                {loading ? 'Confirmando...' : 'Guardar garantía'}
              </button>
            </div>
          </div>
        </div>
      )}

      {operationError && <WalletNotice message={operationError} onClose={() => setOperationError(null)} onBackup={openBackup} />}


    </div>
  );
}

export default Wallet;
