import React, { useState, useEffect } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import TokenIcon from '../common/TokenIcon.jsx';

/**
 * ============================================================================
 * [WINTONCOIN] - DASHBOARD: WalletTabs (React SPA 2026)
 * ============================================================================
 * Tarjeta interactiva de saldos y compromisos con paridad visual 100% legacy:
 * - Pestaña 1 (Impulsor): Saldo BLUE IOU acumulado por misiones y estado de caso SOS.
 * - Pestaña 2 (Billetera):
 *   * Tokens BLUE Líquidos (Activo disponible).
 *   * Tokens BLUE en Parking (Liberación programada con temporizador dinámico).
 *   * Compromiso RED asumido (Vigencia determinista a 30 días, amortización con BLUE).
 *   * Capacidad crediticia disponible.
 *   * Dirección de billetera Web3 con botón de copia rápida.
 * - Tooltips informativos regulatorios y de educación financiera (.info-tooltip)
 *   idénticos carácter por carácter a contract_interaction.html.
 * - Cumplimiento FinTech: Regla terminológica absoluta ("Compromiso RED").
 * ============================================================================
 */
// Helper de formateo numérico con paridad visual bancaria y decimales reducidos en superíndice
function renderBalanceWithDecimals(value) {
  const num = Number(value) || 0;
  const formattedString = num.toLocaleString('es-ES', {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
  const parts = formattedString.split(',');
  if (parts.length === 2) {
    return (
      <>
        {parts[0]},<span className="decimal-part">{parts[1]}</span>
      </>
    );
  }
  return formattedString;
}

export default function WalletTabs({
  activeTab = 'impulsor',
  onTabChange,
  isPreLaunch = false,
  boosterBalance = '0',
  totalBlue = null,
  liquidBlue = null,
  parkingBlue = null,
  redCommitment = '0.0000',
  availableRedCapacity = '0.0000',
  walletAddress = '',
  sosCase = null,
  nextUnlockAt = null,
  nextUnlockAmount = null,
  nextDueAt = null,
  nextDueAmount = null,
}) {
  const navigate = useNavigate();
  const [now, setNow] = useState(Date.now());
  const [activeTooltip, setActiveTooltip] = useState(null);

  // Actualizador de tiempo en vivo para las cuentas regresivas
  useEffect(() => {
    if (!nextUnlockAt && !nextDueAt) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [nextUnlockAt, nextDueAt]);

  const toggleTooltip = (tooltipId, e) => {
    e.stopPropagation();
    setActiveTooltip(prev => prev === tooltipId ? null : tooltipId);
  };

  // Si hay un tooltip abierto, el toque sobre la tarjeta lo cierra primero en lugar de navegar abruptamente.
  const handleCardClick = () => {
    if (activeTooltip) {
      setActiveTooltip(null);
      return;
    }
    navigate('/wallet');
  };

  const handleCardKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleCardClick();
    }
  };

  const handleTooltipKeyDown = (tooltipId, e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleTooltip(tooltipId, e);
    }
  };

  const formatCountdown = (targetDate) => {
    if (!targetDate) return null;
    const targetTime = new Date(targetDate).getTime();
    if (isNaN(targetTime)) return null;
    const diff = targetTime - now;
    if (diff <= 0) return '¡Tiempo cumplido!';

    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);

    if (days > 0) return `${days}d ${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
    return `${minutes}m ${seconds}s`;
  };

  const unlockCountdownStr = formatCountdown(nextUnlockAt);
  const dueCountdownStr = formatCountdown(nextDueAt);
  const hasAmount = (v) => v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v));
  const hasTotalBlue = hasAmount(totalBlue);
  const hasLiquidBlue = hasAmount(liquidBlue);
  const hasParkingBlue = hasAmount(parkingBlue);

  return (
    <div className="wallet-tabs-container">
      {/* Selector de Pestañas (Impulsor vs Billetera) - Clases legacy de style.css */}
      <div className="wallet-tabs-nav" style={{ display: isPreLaunch ? 'none' : 'flex' }}>
        <button
          type="button"
          className={`wallet-tab-btn ${activeTab === 'impulsor' ? 'active' : ''}`}
          data-tab="impulsor"
          id="tabImpulsor"
          onClick={() => onTabChange && onTabChange('impulsor')}
        >
          Impulsor
        </button>
        <button
          type="button"
          className={`wallet-tab-btn ${activeTab === 'billetera' ? 'active' : ''}`}
          data-tab="billetera"
          id="tabBilletera"
          onClick={() => onTabChange && onTabChange('billetera')}
        >
          Billetera
        </button>
      </div>

      {/* PANEL 1: IMPULSOR */}
      {activeTab === 'impulsor' && (
        <div className="wallet-tab-panel active" id="panelImpulsor" data-panel="impulsor">
          <a id="boosterSummary" className="booster-banner" href="booster-profile.html">
            <div className="booster-banner-header">
              <span className="booster-banner-title">SALDO DE IMPULSOR</span>
            </div>
            <div className="booster-banner-body">
              <div id="boosterTotalBlue" className="booster-amount">
                <span className="booster-total-value" style={{ display: 'block', textAlign: 'center' }}>
                  {renderBalanceWithDecimals(boosterBalance)}
                </span>
                <span
                  className="booster-total-unit"
                  style={{
                    display: 'block',
                    fontSize: '0.9rem',
                    fontWeight: 600,
                    fontStyle: 'normal',
                    color: '#10b981',
                    letterSpacing: '0.5px',
                    textTransform: 'uppercase',
                    textAlign: 'right',
                    marginTop: '0.2rem'
                  }}
                >
                  BLUE IOU
                </span>
              </div>
            </div>
          </a>

          <div style={{ marginTop: '10px', textAlign: 'center' }}>
            <Link
              to="/blue-iou"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.84rem',
                fontWeight: 600,
                color: '#38bdf8',
                textDecoration: 'none',
              }}
            >
              ¿Qué son los BLUE IOU?
            </Link>
          </div>

          {/* Expediente SOS Venezuela si existe */}
          {sosCase && (
            <div id="sos-my-case-dashboard" style={{ marginTop: '12px' }}>
              <div style={{ background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)', borderRadius: '16px', padding: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <span style={{ fontWeight: 700, color: '#ef4444', fontSize: '0.9rem' }}>🚨 Mi Expediente SOS Venezuela</span>
                  <span style={{ background: sosCase.status === 'approved' ? '#dcfce7' : '#fef3c7', color: sosCase.status === 'approved' ? '#166534' : '#92400e', padding: '3px 8px', borderRadius: '50px', fontSize: '0.75rem', fontWeight: 700 }}>
                    {sosCase.status === 'approved' ? 'Aprobado' : 'En Verificación'}
                  </span>
                </div>
                <div style={{ fontSize: '0.85rem', color: '#cbd5e1' }}>
                  {sosCase.state}, {sosCase.municipality} — {sosCase.beneficiaries || 1} persona(s) a cargo
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* PANEL 2: BILLETERA */}
      {activeTab === 'billetera' && (
        <div className="wallet-tab-panel active" id="panelBilletera" data-panel="billetera">
          {/* Tarjetas de Saldo Líquido y Compromiso RED con clases legacy .balances-container */}
          <div className="balances-container">
            {/* Sección BLUE — Redirige a la Billetera Web3 React (/wallet) */}
            <div
              className="balance-section blue-section"
              role="button"
              tabIndex={0}
              onClick={handleCardClick}
              onKeyDown={handleCardKeyDown}
              style={{ cursor: 'pointer', position: 'relative' }}
              title="Ir a Mi Billetera"
            >
              <div className="balance-items">
                <div className="balance-item-wrapper">
                  <span className="balance-label">
                    <span
                      className="info-text-clickable"
                      role="button"
                      tabIndex={0}
                      aria-label="Información sobre Saldo total BLUE"
                      data-tooltip-id="tooltip-disponibles"
                      onClick={(e) => toggleTooltip('tooltip-disponibles', e)}
                      onKeyDown={(e) => handleTooltipKeyDown('tooltip-disponibles', e)}
                    >
                      SALDO TOTAL BLUE
                    </span>
                  </span>

                  {/* Tooltip Explicativo Saldo Total BLUE (con restricciones reales de disponibilidad) */}
                  <div
                    id="tooltip-disponibles"
                    className={`info-tooltip ${activeTooltip === 'tooltip-disponibles' ? 'show' : ''}`}
                    role="tooltip"
                    aria-hidden={activeTooltip !== 'tooltip-disponibles'}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <p>
                      Suma de tus BLUE disponibles para vender en el Exchange y tus BLUE en espera. Los BLUE en espera solo sirven para cubrir compromisos RED y se habilitan para vender al cumplirse su plazo. No garantiza precio, liquidez ni redención en dinero.
                    </p>
                  </div>

                  <div
                    className="balance-item"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '36px minmax(0, 1fr) 36px',
                      alignItems: 'center',
                      width: '100%',
                      gap: '0.5rem'
                    }}
                  >
                    <TokenIcon token="BLUE" size={36} withGlow={true} />
                    <span
                      id="saldoBlue"
                      className="balance-amount blue-amount"
                      style={{ textAlign: 'center' }}
                      aria-label={hasTotalBlue ? `${totalBlue} BLUE` : 'Saldo total BLUE no disponible'}
                    >
                      {hasTotalBlue ? renderBalanceWithDecimals(totalBlue) : '—'}
                    </span>
                    <span aria-hidden="true" />
                  </div>

                  <div
                    id="blue-balance-breakdown"
                    style={{
                      marginTop: '6px',
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'center',
                      gap: '4px 10px',
                      fontSize: '0.78rem',
                      lineHeight: 1.35,
                      color: '#cbd5e1'
                    }}
                  >
                    <span>
                      Disponible para vender:{' '}
                      <strong style={{ color: '#34d399' }}>
                        {hasLiquidBlue ? renderBalanceWithDecimals(liquidBlue) : 'No disponible'}
                      </strong>
                    </span>
                    <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
                    <span>
                      En espera:{' '}
                      <strong style={{ color: '#38bdf8' }}>
                        {hasParkingBlue ? renderBalanceWithDecimals(parkingBlue) : 'No disponible'}
                      </strong>
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Sección RED — Redirige a la Billetera Web3 React (/wallet) */}
            <div
              className="balance-section red-section"
              role="button"
              tabIndex={0}
              onClick={handleCardClick}
              onKeyDown={handleCardKeyDown}
              style={{ cursor: 'pointer', position: 'relative' }}
              title="Ir a Mi Billetera"
            >
              <div className="balance-items red-balance-items">
                <div className="balance-item-wrapper red-balance-wrapper">
                  <span className="balance-label">
                    <span
                      className="info-text-clickable"
                      role="button"
                      tabIndex={0}
                      aria-label="Información sobre Compromiso"
                      data-tooltip-id="tooltip-saldo-red-label"
                      onClick={(e) => toggleTooltip('tooltip-saldo-red-label', e)}
                      onKeyDown={(e) => handleTooltipKeyDown('tooltip-saldo-red-label', e)}
                    >
                      TU COMPROMISO
                    </span>
                  </span>

                  {/* Tooltip Explicativo Compromiso RED */}
                  <div
                    id="tooltip-saldo-red-label"
                    className={`info-tooltip ${activeTooltip === 'tooltip-saldo-red-label' ? 'show' : ''}`}
                    role="tooltip"
                    aria-hidden={activeTooltip !== 'tooltip-saldo-red-label'}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <p>
                      Este es tu compromiso RED: se cubre automáticamente cuando recibes BLUE, y tienes hasta esta fecha para completarlo.
                    </p>
                  </div>

                  <div className="balance-item" style={{ width: '100%' }}>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '36px minmax(0, 1fr) 36px',
                        alignItems: 'center',
                        width: '100%',
                        gap: '0.5rem'
                      }}
                    >
                      <TokenIcon token="RED" size={36} withGlow={true} />
                      <span id="saldoRed" className="balance-amount red-amount" style={{ textAlign: 'center' }}>
                        {renderBalanceWithDecimals(redCommitment)}
                      </span>
                      <span aria-hidden="true" />
                    </div>
                  </div>

                  {nextDueAt && parseFloat(redCommitment) > 0 && dueCountdownStr && (
                    <div id="debt-countdown-container" className="countdown-container" style={{ display: 'block', position: 'relative' }}>
                      <p
                        id="debt-countdown-text"
                        className="countdown-text info-text-clickable"
                        role="button"
                        tabIndex={0}
                        aria-label="Información sobre próximo vencimiento"
                        data-tooltip-id="tooltip-proximo-vencimiento"
                        onClick={(e) => toggleTooltip('tooltip-proximo-vencimiento', e)}
                        onKeyDown={(e) => handleTooltipKeyDown('tooltip-proximo-vencimiento', e)}
                      >
                        ⏰ Vencimiento de compromiso en: {dueCountdownStr}
                      </p>

                      {/* Tooltip Explicativo Vencimiento Compromiso RED */}
                      <div
                        id="tooltip-proximo-vencimiento"
                        className={`info-tooltip ${activeTooltip === 'tooltip-proximo-vencimiento' ? 'show' : ''}`}
                        role="tooltip"
                        aria-hidden={activeTooltip !== 'tooltip-proximo-vencimiento'}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <p>
                          Este es tu compromiso RED: se cubre automáticamente cuando recibes BLUE, y tienes hasta esta fecha para completarlo.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
