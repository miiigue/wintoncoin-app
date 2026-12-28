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

import IncomingPayments from '../components/IncomingPayments.jsx';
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

  // Manejo de la acción: Compensar compromiso con BLUE en CoreProtocol.sol
  const handleRepayRouteA = async () => {
    try {
      setLoading(true);

      const res = await web3OnChainService.amortizeWithBlue(amountInput);
      setModalType(null);
      setAmountInput('');
      showToast(`✅ Compensación confirmada en Blockchain. BLUE y RED quemados 1:1.`, res.txHash);
      await syncOnChain();
    } catch (err) {
      showOperationError(err, 'No se pudo completar la compensación.');
    } finally {
      setLoading(false);
    }
  };

  // Manejo del Retiro de USDT Libre desde CollateralVault.sol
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

  // Manejo del Depósito de USDT de Garantía en CollateralVault.sol
  const handleDepositUsdt = async () => {
    try {
      setLoading(true);

      const res = await web3OnChainService.depositCollateral(amountInput);
      setModalType(null);
      setAmountInput('');
      showToast(`🚀 Garantía depositada exitosamente en la Bóveda On-Chain.`, res.txHash);
      await syncOnChain();
    } catch (err) {
      showOperationError(err, 'No se pudo completar el depósito.');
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
      <IncomingPayments onChange={syncOnChain} />
        <nav aria-label="Navegación de la billetera" className={styles.walletNav}>
          <Link to="/dashboard" className={styles.backLink}><span aria-hidden="true">←</span> Volver al panel</Link>
          <span className={styles.navTitle}>Mi billetera</span>
        </nav>
        {/* Identidad y estado de sincronización en una única tarjeta. */}
        <header className={styles.userHeader}>
          <div className={styles.userInfo}>
            <h2 className={styles.userName}>@{username}</h2>
            <div className={styles.userStatus} role="status" style={{color: onChainState ? '#34d399' : '#fbbf24'}}>
              <span className={styles.statusDot} aria-hidden="true" />
              <span>{onChainState ? `${String(CONTRACT_ADDRESSES.chainId)==='10'?'Optimism':'Optimism Sepolia'} · Datos confirmados` : accountAvailability==='pending' ? 'Crea o reanuda tu billetera para continuar.' : accountAvailability==='session' ? 'Tu sesión venció. Inicia sesión para continuar.' : syncError ? 'No pudimos actualizar los saldos. Reintentaremos automáticamente.' : 'Consultando tus saldos…'}</span>
            </div>
            {accountAvailability !== 'pending' && (
              <div className={styles.smartAccountTag}>
                <span>Dirección de tu billetera:</span>
                <code>{displayAddress}</code>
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
                minHeight: '42px',
                padding: '0 16px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                color: '#0f172a',
                fontWeight: 700,
                fontSize: '0.88rem',
                textDecoration: 'none',
                whiteSpace: 'nowrap'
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
                  rel="noreferrer"
                  style={{ color: '#38bdf8', textDecoration: 'underline' }}
                >
                  Ver en Optimism Sepolia Etherscan ↗
                </a>
              </div>
            )}
          </div>
        )}

        {/* HERO CARD: SALDO TOTAL BLUE */}
        <div className={styles.heroCard}>
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel}>Saldo total BLUE</span>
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
              <span className={styles.subItemLabel}>BLUE en parking</span>
              <span className={`${styles.subItemValue} ${styles.parkingColor}`}>
                {fmt(onChainState?.blueOrdinaryParking ?? onChainState?.blueLocked)} BLUE
              </span>
            </div>
          </div>
        </div>

        <p className={styles.balanceNotice}>El BLUE en parking puede amortizar compromisos; estará disponible para vender cuando termine su plazo.</p>
        {/* ACCESOS DIRECTOS AL EXCHANGE FIFO */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1.25rem' }}>
          <Link
            to="/exchange.html?tab=sell"
            style={{
              background: 'linear-gradient(135deg, #0ea5e9 0%, #0284c7 100%)',
              color: '#ffffff',
              padding: '0.85rem 0.5rem',
              borderRadius: '16px',
              textAlign: 'center',
              textDecoration: 'none',
              fontWeight: 700,
              fontSize: '0.9rem',
              boxShadow: '0 4px 15px rgba(14, 165, 233, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.4rem',
            }}
          >
            <span>💱</span> Vender en Exchange
          </Link>
          <Link
            to="/exchange.html?tab=buy"
            style={{
              background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: '#ffffff',
              padding: '0.85rem 0.5rem',
              borderRadius: '16px',
              textAlign: 'center',
              textDecoration: 'none',
              fontWeight: 700,
              fontSize: '0.9rem',
              boxShadow: '0 4px 15px rgba(59, 130, 246, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.4rem',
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

        {/* ACCIÓN RÁPIDA: COMPENSAR COMPROMISO CON SALDO GANADO (EN 1 TOQUE) */}
        {displayRedDebt > 0 && displayTotalBlue > 0 && (
          <div className={styles.routeABanner}>
            <div className={styles.routeATitleRow}>
              <span className={styles.routeATitle}>
                ⚡ Compensar Compromiso con tokens BLUE
              </span>
            </div>
            <p className={styles.routeADesc}>
              Tienes un compromiso de <strong>{fmt(displayRedDebt)} RED</strong>. Puedes amortizarlo quemando tus tokens BLUE, incluidos los que están en parking, 1:1 en CoreProtocol.sol.
            </p>
            <button
              className={styles.btnRouteA}
              onClick={() => {
                setAmountInput(Math.min(displayRedDebt, displayTotalBlue).toString());
                setModalType('routeA');
              }}
            >
              Compensar Compromiso en 1 Toque On-Chain
            </button>
          </div>
        )}

        {/* USDT de billetera separado del BLUE y de la garantía del Vault. */}
        <section className={styles.collateralCard} aria-label="USDT en tu billetera">
          <h3 className={styles.sectionTitle}>USDT en tu billetera</h3>
          <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`}>{fmt(displayWalletUsdt)} USDT</div>
          <p className={styles.routeADesc}>Puedes usarlos para comprar BLUE, aportar garantía o enviarlos a una dirección de la misma red. Este saldo no incluye los USDT reservados en garantía o en órdenes del Exchange.</p>
          <div className={styles.collateralActions}><button className={styles.btnSuccess} disabled={!isKycOk||loading||!(displayWalletUsdt>0)} onClick={()=>{setAmountInput('');setWithdrawDestination('');setModalType('transferUsdt');}}>Enviar USDT</button><Link to="/exchange.html?tab=buy" className={styles.btnSecondary}>Comprar BLUE</Link></div>
        </section>

        {/* SECCIÓN DE COMPROMISO Y LÍMITE RED */}
        <div className={styles.creditCard}>
          <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '8px' }}>
            <span>Compromiso RED</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span
                style={{
                  fontSize: '0.75rem',
                  fontWeight: 700,
                  padding: '0.2rem 0.55rem',
                  borderRadius: '999px',
                  background: !onChainState
                    ? 'rgba(148, 163, 184, 0.15)'
                    : (onChainState.isDelinquent ? 'rgba(239, 68, 68, 0.16)' : 'rgba(16, 185, 129, 0.16)'),
                  color: !onChainState ? '#94a3b8' : (onChainState.isDelinquent ? '#f87171' : '#34d399'),
                  border: `1px solid ${!onChainState ? 'rgba(148, 163, 184, 0.3)' : (onChainState.isDelinquent ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.35)')}`,
                }}
                title="Estatus de Mora"
              >
                {!onChainState ? 'Mora: Pendiente' :
                  onChainState.settlementState==='covered_fifo' ? 'Cubierto · Esperando BLUE en FIFO' :
                  onChainState.settlementState==='awaiting_burn' ? 'Cubierto · Quema pendiente' :
                  onChainState.isDelinquent ? '⚠️ Vencido (Mora)' : '● Al Día (Sin Mora)'}
              </span>
              <span style={{ fontSize: '0.8rem', color: '#38bdf8' }}>
                {onChainState ? `Nivel ${onChainState.userLevel}` : 'Consultando...'}
              </span>
            </div>
          </div>
          {onChainState?.settlementState==='covered_fifo' ? <div role="status">
            <strong>Gracias por respaldar tus compromisos. Estás al día.</strong>
            <p>Tu saldo vencido de {onChainState.maturedRed} RED está cubierto. Los USDT reservados
              en el Exchange cubren {onChainState.coveredByFifo} RED del total. Mientras se mantenga
              la cobertura completa, la espera no genera mora.</p>
            <p>El Exchange comprará BLUE por orden de llegada cuando haya oferta.
              Verás el compromiso pendiente hasta que se confirme la quema de BLUE y RED.
              Puedes consultar tu capacidad disponible aquí mismo.</p>
            {onChainState.blockedByOverdue && <p>La tarifa actual está cubierta. Para volver a comprar antes del cruce se necesita además un margen para posibles cambios de tarifa. Puedes esperar el cruce sin penalización mientras mantengas la cobertura.</p>}
          </div> : onChainState?.settlementState && onChainState.settlementState!=='current' && <p role="status">
            Vencido {onChainState.maturedRed} RED · Con reserva FIFO {onChainState.coveredByFifo} RED ·
            Sin cubrir {onChainState.uncoveredRed} RED. La reserva sigue inmovilizada hasta el cruce o la liberación autorizada.
            El compromiso disminuye cuando se confirma la quema.
          </p>}
          {onChainState?.term && <p>Plazo de compromiso · Cupo usado {onChainState.term.used} de {onChainState.term.limit} RED
            {onChainState.term.capBps<10000 && ' ('+onChainState.term.capBps/100+' % del límite)'}.
            BLUE bloqueados por plazo {onChainState.blueStrictLocked} · Parking ordinario {onChainState.blueOrdinaryParking} BLUE.
          </p>}
          <div className={styles.creditGrid}>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <TokenIcon token="RED" size={18} withGlow={true} />
                <span>Compromiso RED</span>
              </div>
              <div className={`${styles.creditBoxValue} ${styles.debtColor}`}>
                {fmt(displayRedDebt)} RED
              </div>
            </div>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle}>Límite RED Aprobado</div>
              <div className={`${styles.creditBoxValue} ${styles.limitColor}`}>
                {fmt(displayCreditLimit)} RED
              </div>
            </div>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle}>Capacidad Disponible</div>
              <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`}>
                {fmt(displayAvailableCapacity)} RED
              </div>
            </div>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle}>Reservado en Tareas</div>
              <div className={styles.creditBoxValue} style={{ color: '#fbbf24' }}>
                {fmt(displayTasksReserved)} RED
              </div>
            </div>
          </div>
        </div>

        {/* SECCIÓN DE GARANTÍAS USDT (BÓVEDA DE COLATERAL) */}
        <div className={styles.collateralCard}>
          <div className={styles.sectionTitle}>
            <span>Colateral de garantía (USDT)</span>
            <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Total: {fmt(displayTotalCollateral)} USDT</span>
          </div>
          <div className={styles.creditGrid}>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle}>Reservado en Exchange</div>
              <div className={styles.creditBoxValue} style={{ color: '#f87171' }}>
                {fmt(displayReservedCollateral)} USDT
              </div>
            </div>
            <div className={styles.creditBox}>
              <div className={styles.creditBoxTitle}>Disponible para Retiro</div>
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
              Retirar USDT Libre
            </button>
            <button
              className={styles.btnSuccess}
              onClick={() => {
                setAmountInput('50');
                setModalType('depositUsdt');
              }}
            >
              + Depositar Garantía USDT
            </button>
          </div>
        </div>

        {connectedWallet && typeof window !== 'undefined' && ['demo.wintoncoin.com','www.demo.wintoncoin.com'].includes(window.location?.hostname) &&
          <RedDuePreferences key={connectedWallet} />}
        {/* LOTES DE COMPROMISO REGISTRADOS EN COREPROTOCOL */}
        {debtLots.length > 0 && (
          <div className={styles.parkingTrackerCard}>
            <div className={styles.sectionTitle}>
              <span>{onChainState?.firstLotOnly?'Primer compromiso por vencimiento':'Lotes de compromiso ('+debtLots.length+')'}</span>
            </div>
            <div className={styles.lotsList}>
              {debtLots.map((lot) => (
                <div key={lot.id} className={styles.lotItem}>
                  <div className={styles.lotHeader}>
                    <span className={styles.lotTitle}>Lote #{lot.id} {lot.repaid ? '(Amortizado)' : ''}</span>
                    <span className={styles.lotAmount} style={{ color: lot.repaid ? '#10b981' : '#ef4444' }}>
                      {fmt(lot.remainingAmount)} RED restante
                    </span>
                  </div>
                  <div className={styles.lotFooter}>
                    <span>Vencimiento: {new Date(lot.dueAt).toLocaleDateString()}</span>
                    <span style={{ color: lot.isOverdue ? '#ef4444' : '#38bdf8', fontWeight: 600 }}>
                      {lot.repaid ? '✓ Amortizado' : lot.isOverdue ? '⚠️ Vencido' : 'En Plazo'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* AYUDA PARA TESTERS EN DEMO */}
        <div style={{
          marginTop: '1.5rem',
          padding: '14px',
          background: 'rgba(255, 255, 255, 0.03)',
          border: '1px dashed rgba(255, 255, 255, 0.15)',
          borderRadius: '12px',
          fontSize: '0.8rem',
          color: '#94a3b8',
          textAlign: 'center'
        }}>
          ¿Quieres probar el flujo completo con tokens de prueba en Demo?{' '}
          {' '}
          Solicita al equipo de pruebas la habilitación correspondiente.
        </div>

      </div>

      {/* MODAL DE COMPENSACIÓN DE COMPROMISO CON BLUE */}
      {modalType === 'routeA' && (
        <div className={styles.modalOverlay}>
          <div className={styles.modalContent}>
            <h3 className={styles.modalTitle}>Compensar Compromiso con tokens BLUE</h3>
            <p className={styles.modalDesc}>
              Vas a amortizar parte o la totalidad de tu compromiso RED quemando tokens BLUE líquidos 1:1 en CoreProtocol.sol.
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>Monto a amortizar (RED / BLUE):</label>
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
                {loading ? 'Autorizando operación...' : 'Confirmar en 1 Toque On-Chain'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE RETIRO DE USDT */}
      {(modalType === 'withdrawUsdt' || modalType === 'transferUsdt') && (
        <div className={styles.modalOverlay}>
          <div className={styles.modalContent}>
            <h3 className={styles.modalTitle}>{modalType==='transferUsdt'?'Enviar USDT de mi billetera':'Retirar garantía USDT'}</h3><label className={styles.inputLabel}>{modalType==='transferUsdt'?'Dirección de destino (misma red)':'Destino externo opcional (misma red)'}<input className={styles.textInput} value={withdrawDestination} onChange={e=>setWithdrawDestination(e.target.value)} placeholder="0x..." /></label><p>{modalType==='transferUsdt'?'Se envía únicamente el USDT disponible en tu billetera. Comprueba que el destino admita USDT en esta misma red.':'Primero se libera la garantía en tu billetera Winton. El envío externo requiere una segunda autorización y nunca usa garantía reservada.'}</p>
            <p className={styles.modalDesc}>
              {modalType==='transferUsdt'?'Este envío no retira ni utiliza garantías del Vault.':'La garantía libre se transferirá a tu billetera Winton.'}
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>Monto a retirar en USDT:</label>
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
                {loading ? 'Autorizando operación...' : 'Retirar USDT On-Chain'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE DEPÓSITO DE USDT */}
      {modalType === 'depositUsdt' && (
        <div className={styles.modalOverlay}>
          <div className={styles.modalContent}>
            <h3 className={styles.modalTitle}>Depositar Garantía USDT</h3>
            <p className={styles.modalDesc}>
              Aportarás USDT a la Bóveda CollateralVault.sol para respaldar tus compromisos u operar en el protocolo. Se solicitará la aprobación del token si es la primera vez.
            </p>
            <div className={styles.inputGroup}>
              <label className={styles.inputLabel}>Monto a depositar en USDT:</label>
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
                {loading ? 'Autorizando / Depositando...' : 'Depositar en Bóveda'}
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
