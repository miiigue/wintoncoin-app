import React, {useEffect} from 'react';
import {installPublicationEntryGuards} from '../../modules/publicationAccess.js';
import { Link } from 'react-router-dom';

/**
 * ============================================================================
 * [WINTONCOIN] - DASHBOARD: QuickActions
 * ============================================================================
 * Botones de acción rápida en el dashboard con paridad visual y diseño responsivo:
 * - Publicar (Solicitar ayuda / Ofrecer servicio).
 * - Venta Rápida (Generador de enlace de pago express con QR).
 * - Exchange (Acceso directo al libro de órdenes BLUE/USDT).
 * ============================================================================
 */
export default function QuickActions({
  onOpenCreatePublication,
  onOpenQuickSale,
  isPreLaunch = false,
  allowQuickSale = true,
}) {
  useEffect(() => installPublicationEntryGuards(), []);

  // En Vanilla (contract-interaction.js línea 535):
  // quickSaleBtn.style.display = (settings.allow_quick_sale_publications === false || (settings.pre_launch_mode_enabled && !isPlatform)) ? 'none' : 'inline-flex';
  const showQuickSale = allowQuickSale && !isPreLaunch;

  const glassBase = {
    background: 'rgba(15, 23, 42, 0.58)',
    backdropFilter: 'blur(16px)',
    WebkitBackdropFilter: 'blur(16px)',
    border: '1px solid rgba(56, 189, 248, 0.42)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28), 0 0 14px rgba(56, 189, 248, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.2)',
    color: '#e0f2fe',
  };

  return (
    <div className="main-actions-container" role="navigation" aria-label="Acciones rápidas principales">
      <a
        href="#"
        id="openPublicationModalBtn"
        className="button-link primary-action"
        style={{
          ...glassBase,
          background: 'linear-gradient(180deg, rgba(56, 189, 248, 0.22) 0%, rgba(15, 23, 42, 0.65) 100%)',
          border: '1px solid rgba(56, 189, 248, 0.72)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3), 0 0 18px rgba(56, 189, 248, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.28)',
        }}
        onClick={(e) => {
          e.preventDefault();
          if (onOpenCreatePublication) onOpenCreatePublication();
        }}
      >
        <span className="action-btn-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </span>
        <span className="action-btn-label">Publicar</span>
      </a>
      {showQuickSale && (
        <a
          href="#"
          id="openQuickSaleModalBtn"
          className="button-link secondary-action"
          style={glassBase}
          onClick={(e) => {
            e.preventDefault();
            if (onOpenQuickSale) onOpenQuickSale();
          }}
        >
          <span className="action-btn-icon" aria-hidden="true">⚡</span>
          <span className="action-btn-label">Venta Rápida</span>
        </a>
      )}
      <Link
        to="/exchange"
        id="openExchangeActionBtn"
        className="button-link exchange-action"
        style={glassBase}
      >
        <span className="action-btn-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="17 1 21 5 17 9" />
            <path d="M3 11V9a4 4 0 0 1 4-4h14" />
            <polyline points="7 23 3 19 7 15" />
            <path d="M21 13v2a4 4 0 0 1-4 4H3" />
          </svg>
        </span>
        <span className="action-btn-label">Exchange</span>
      </Link>
    </div>
  );
}
