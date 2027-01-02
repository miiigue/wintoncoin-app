import React from 'react';
import { displayAmount } from '../../modules/financialUnits.js';

/**
 * ============================================================================
 * [WINTONCOIN] - DESIGN SYSTEM: FormattedAmount (Molde Numérico Canónico DRY)
 * ============================================================================
 * Fuente única de verdad visual para cifras financieras en toda la app
 * (Dashboard, Billetera, /wallet/red y /wallet/blue):
 * - Entero + punto decimal en línea base.
 * - 4 decimales en superíndice estilizado (0.58em, tabular-nums).
 * - Tipografía moderna del sistema y fail-closed (`—`) ante datos ausentes.
 * ============================================================================
 */

export const SYSTEM_NUMERIC_FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export const HERO_AMOUNT_STYLE = {
  fontFamily: SYSTEM_NUMERIC_FONT,
  fontSize: 'clamp(1.85rem, 8.5vw, 2.75rem)',
  fontWeight: 800,
  letterSpacing: '-0.02em',
  fontVariantNumeric: 'tabular-nums',
  textShadow: '0 2px 0 rgba(2, 6, 23, 0.58), 0 4px 10px rgba(2, 6, 23, 0.38)',
  lineHeight: 1.15
};

const WRAPPER_STYLE = {
  display: 'inline-flex',
  alignItems: 'flex-start',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  fontFamily: SYSTEM_NUMERIC_FONT,
  lineHeight: 1.15
};

const DECIMALS_STYLE = {
  position: 'static',
  verticalAlign: 'baseline',
  fontSize: '0.58em',
  lineHeight: 1,
  marginTop: '0.12em',
  letterSpacing: 0
};

export default function FormattedAmount({
  value,
  pendingLabel = 'Saldo pendiente de confirmar',
  className = '',
  style = {}
}) {
  const isPending =
    value == null ||
    typeof value === 'boolean' ||
    Array.isArray(value) ||
    String(value).trim() === '' ||
    !Number.isFinite(Number(value));

  if (isPending) {
    return (
      <span
        className={className}
        style={{ ...WRAPPER_STYLE, ...style }}
        aria-label={pendingLabel}
        title={pendingLabel}
      >
        —
      </span>
    );
  }

  const text = displayAmount(value);
  const [whole, fraction] = text.split('.');

  return (
    <span
      className={className}
      style={{ ...WRAPPER_STYLE, ...style }}
      aria-label={text}
    >
      <span aria-hidden="true">{whole}.</span>
      <sup aria-hidden="true" style={DECIMALS_STYLE}>
        {fraction}
      </sup>
    </span>
  );
}
