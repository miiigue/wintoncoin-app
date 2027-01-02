/**
 * ============================================================================
 * [WINTONCOIN] - DETALLE DE SALDOS Y LOTES BLUE (WalletBlueDetail.jsx)
 * ============================================================================
 * Muestra todos los BLUE del usuario que componen su Saldo total BLUE:
 *  - Conciliación 1:1 exacta (Disponible para vender + BLUE en espera + Plazo).
 *  - Cada lote en espera leído on-chain (BlueTokenV6) con fecha de liberación
 *    y cuenta regresiva en vivo.
 *  - Historial auditable de BLUE recibidos en pagos y ventas liquidadas.
 * ============================================================================
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import styles from './Wallet.module.css';
import TokenIcon from '../components/common/TokenIcon.jsx';
import { displayAmount } from '../modules/financialUnits.js';
import { getApiUrl } from '../modules/config.js';

const fmt = (value) => {
  const pending = value == null || !Number.isFinite(Number(value));
  if (pending) {
    return (
      <span className={styles.amount} aria-label="Saldo pendiente de confirmar" title="Saldo pendiente de confirmar">
        —
      </span>
    );
  }
  const text = displayAmount(value);
  const [whole, fraction] = text.split('.');
  return (
    <span className={styles.amount} aria-label={text}>
      <span aria-hidden="true">{whole}.</span>
      <sup aria-hidden="true" className={styles.amountDecimals}>{fraction}</sup>
    </span>
  );
};

function formatReleaseCountdown(targetIso, nowMs) {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return { label: 'Fecha por confirmar', ready: false };
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return { label: 'Listo para vender', ready: true };

  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;

  let span;
  if (days > 0) {
    span = `${days} ${days === 1 ? 'día' : 'días'}${hours > 0 ? `, ${hours} h` : ''}`;
  } else if (hours > 0) {
    span = `${hours} h ${minutes} min`;
  } else if (minutes > 0) {
    span = `${minutes} min ${seconds} s`;
  } else {
    span = `${seconds} s`;
  }

  return { label: `Se libera en ${span}`, ready: false };
}

function formatDateTime(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function WalletBlueDetail() {
  const [data, setData] = useState(null);
  const [extraParkingLots, setExtraParkingLots] = useState([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);

  const loadPositions = useCallback(async ({ silent = false } = {}) => {
    const token = localStorage.getItem('token');
    if (!token && !localStorage.getItem('username')) {
      const returnTo = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login?returnTo=${returnTo}`);
      return;
    }
    const seq = ++requestSeqRef.current;
    if (!silent) setLoading(true);
    setLoadMoreError(null);
    setLoadingMore(false);
    try {
      const res = await fetch(`${getApiUrl()}/api/me/operations/blue-positions`, {
        credentials: 'include',
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (seq !== requestSeqRef.current) return;
      if (res.status === 401) {
        setError('Tu sesión venció. Inicia sesión nuevamente para ver tus BLUE.');
        setData(null);
        setExtraParkingLots([]);
        return;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return;
      if (!res.ok || !json?.success) {
        setError(json?.message || 'No pudimos verificar tu detalle de BLUE en este momento.');
        if (!silent) setData(null);
        return;
      }
      setData(json);
      setExtraParkingLots([]);
      setError(null);
    } catch {
      if (seq !== requestSeqRef.current) return;
      setError('Sin conexión para consultar tus BLUE. Intenta nuevamente.');
    } finally {
      if (!silent && seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  const loadMoreParkingLots = useCallback(async () => {
    const nextOffset = data?.pagination?.nextOffset;
    if (nextOffset == null || loadingMore) return;
    const token = localStorage.getItem('token');
    const seq = ++requestSeqRef.current;
    const baseBlock = data?.blockNumber;
    const limit = data?.pagination?.limit || 50;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const params = new URLSearchParams({
        offset: String(nextOffset),
        limit: String(limit)
      });
      if (baseBlock != null) params.set('atBlock', String(baseBlock));
      const res = await fetch(`${getApiUrl()}/api/me/operations/blue-positions?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (seq !== requestSeqRef.current) return;
      if (res.status === 401) {
        setLoadMoreError('Tu sesión venció. Inicia sesión nuevamente para cargar más lotes.');
        return;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return;
      if (!res.ok || !json?.success || !Array.isArray(json.parkingLots)) {
        setLoadMoreError(json?.message || 'No pudimos cargar más lotes BLUE en este momento.');
        return;
      }
      // Verificar identidad completa de la instantánea (blockHash, altura, cuenta, totales y conciliación).
      const snapshotMatches =
        Boolean(data?.blockHash && json.blockHash && json.blockHash === data.blockHash) &&
        json.blockNumber === data?.blockNumber &&
        json.wallet === data?.wallet &&
        Boolean(json.reconciledExact) === Boolean(data?.reconciledExact) &&
        json.totalBlue === data?.totalBlue &&
        json.availableBlue === data?.availableBlue &&
        json.ordinaryParkingBlue === data?.ordinaryParkingBlue &&
        json.strictLockedBlue === data?.strictLockedBlue &&
        json.unenumeratedParkingBlue === data?.unenumeratedParkingBlue;
      if (!snapshotMatches) {
        setExtraParkingLots([]);
        setData((prev) => (prev ? { ...prev, reconciledExact: false } : null));
        setLoadingMore(false);
        void loadPositions({ silent: true });
        return;
      }
      setExtraParkingLots((prev) => {
        const seen = new Set([...(data?.parkingLots || []), ...prev].map((l) => l.index));
        return [...prev, ...json.parkingLots.filter((l) => !seen.has(l.index))];
      });
      setData((prev) => (prev ? { ...prev, pagination: json.pagination } : prev));
    } catch {
      if (seq !== requestSeqRef.current) return;
      setLoadMoreError('Sin conexión para cargar más lotes BLUE. Intenta nuevamente.');
    } finally {
      if (seq === requestSeqRef.current) setLoadingMore(false);
    }
  }, [data, loadingMore, loadPositions]);

  useEffect(() => {
    void loadPositions();
    const onRefresh = () => {
      if (document.visibilityState === 'visible') void loadPositions({ silent: true });
    };
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onRefresh);
    window.addEventListener('winton:incoming-payment-confirmed', onRefresh);
    window.addEventListener('winton:outgoing-payment-settled', onRefresh);
    return () => {
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onRefresh);
      window.removeEventListener('winton:incoming-payment-confirmed', onRefresh);
      window.removeEventListener('winton:outgoing-payment-settled', onRefresh);
    };
  }, [loadPositions]);

  useEffect(() => {
    const hasUrgent = Boolean(
      data?.parkingLots?.some((lot) => {
        const ms = Date.parse(lot.releaseAt);
        return Number.isFinite(ms) && Math.abs(ms - Date.now()) < 3600 * 1000;
      })
    );
    const intervalMs = hasUrgent ? 1000 : 30000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [data?.parkingLots]);

  const parkingLots = [...(data?.parkingLots || []), ...extraParkingLots];
  const totalParkingCount = data?.pagination?.total ?? parkingLots.length;
  const history = data?.history || [];
  const hasStrictLocked = Number(data?.strictLockedBlue || 0) > 0;
  const hasAvailable = Number(data?.availableBlue || 0) > 0;

  return (
    <div className={styles.walletContainer}>
      <div className={styles.walletWrapper}>
        <nav aria-label="Navegación de saldo BLUE" className={styles.walletNav}>
          <Link to="/wallet" className={styles.backLink}>
            <span aria-hidden="true">←</span> Volver a mi billetera
          </Link>
          <span className={styles.navTitle}>Mis tokens BLUE</span>
        </nav>

        {/* HERO CARD AZUL: SALDO TOTAL BLUE CON CONCILIACIÓN 1:1 */}
        <section className={styles.heroCard} aria-label="Resumen de saldo total BLUE">
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel}>Saldo total BLUE</span>
            {data?.hasWallet && data?.reconciledExact && (
              <span className={styles.reconcilePill} title="Desglose individual verificado en la cadena">
                ✓ Desglose verificado
              </span>
            )}
          </div>
          <div className={styles.mainBalance}>
            <TokenIcon token="BLUE" size={42} withGlow={true} style={{ marginRight: '0.65rem' }} />
            <span>
              {fmt(data?.totalBlue)} <span style={{ fontSize: '1.4rem', color: '#94a3b8' }}>BLUE</span>
            </span>
          </div>
          <div className={styles.balanceSubrow}>
            <div>
              <span className={styles.subItemLabel}>Disponible para vender</span>
              <span className={`${styles.subItemValue} ${styles.unlockedColor}`}>
                {fmt(data?.availableBlue)} BLUE
              </span>
            </div>
            <div>
              <span className={styles.subItemLabel}>BLUE en espera</span>
              <span className={`${styles.subItemValue} ${styles.parkingColor}`}>
                {fmt(data?.ordinaryParkingBlue)} BLUE
              </span>
            </div>
          </div>
          {hasStrictLocked && (
            <div style={{ marginTop: '0.65rem', fontSize: '0.8rem', color: '#bae6fd', textAlign: 'center' }}>
              Bloqueado por plazo de venta: <strong>{fmt(data?.strictLockedBlue)} BLUE</strong>
            </div>
          )}
        </section>

        {error && (
          <div className={styles.creditCard} role="alert" style={{ borderColor: 'rgba(248, 113, 113, 0.45)' }}>
            <p style={{ margin: '0 0 12px', color: '#fecaca', fontSize: '0.9rem' }}>{error}</p>
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={() => void loadPositions()}
              style={{ minHeight: '44px' }}
            >
              Reintentar
            </button>
          </div>
        )}

        {loading && !data && !error && (
          <div className={styles.emptyStateCard} role="status">
            Consultando tus saldos y lotes BLUE verificados en la cadena…
          </div>
        )}

        {data && !data.hasWallet && (
          <div className={styles.emptyStateCard}>
            Aún no tienes una billetera activa. Crea o reanuda tu billetera para ver el detalle de tus BLUE.
          </div>
        )}

        {data?.hasWallet && (
          <>
            {/* BLOQUE DE BLUE DISPONIBLES PARA VENDER */}
            {hasAvailable && (
              <section className={styles.creditCard} aria-label="BLUE disponibles para vender">
                <div className={styles.detailRowTop}>
                  <div>
                    <span className={styles.subItemLabel}>Listos para usar o vender hoy</span>
                    <div className={`${styles.creditBoxValue} ${styles.unlockedColor}`} style={{ marginTop: '2px' }}>
                      {fmt(data.availableBlue)} BLUE
                    </div>
                  </div>
                  <Link
                    to="/exchange.html?tab=sell"
                    className={styles.btnSuccess}
                    style={{ minHeight: '44px', textDecoration: 'none', padding: '0 16px', flex: '0 0 auto' }}
                  >
                    Vender BLUE
                  </Link>
                </div>
              </section>
            )}

            {/* LOTES BLUE EN ESPERA (PARKING ON-CHAIN) */}
            <section className={styles.creditCard} aria-label="Lotes BLUE en espera">
              <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
                <span>BLUE en espera ({totalParkingCount})</span>
                <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                  Ordenados por próxima liberación
                </span>
              </div>

              {!data.reconciledExact && Number(data.unenumeratedParkingBlue || 0) > 0 && (
                <p
                  role="status"
                  style={{
                    margin: '0 0 12px',
                    padding: '10px 12px',
                    borderRadius: '10px',
                    background: 'rgba(56, 189, 248, 0.12)',
                    border: '1px solid rgba(56, 189, 248, 0.3)',
                    color: '#bae6fd',
                    fontSize: '0.82rem',
                    lineHeight: 1.45
                  }}
                >
                  Mostrando los lotes más próximos a liberarse. Quedan {fmt(data.unenumeratedParkingBlue)} BLUE adicionales dentro de tu saldo en espera.
                </p>
              )}

              {parkingLots.length === 0 ? (
                <div className={styles.emptyStateCard}>
                  No tienes lotes BLUE en espera en este momento.
                </div>
              ) : (
                <div className={styles.detailList}>
                  {parkingLots.map((lot) => {
                    const countdown = formatReleaseCountdown(lot.releaseAt, nowMs);
                    return (
                      <article key={lot.index} className={styles.detailCard}>
                        <div className={styles.detailRowTop}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <TokenIcon token="BLUE" size={22} withGlow={false} />
                            <strong style={{ fontSize: '1.1rem', color: '#f8fafc' }}>
                              {fmt(lot.amount)} BLUE
                            </strong>
                          </div>
                          <span
                            className={`${styles.countdownBadge} ${countdown.ready ? styles.countdownReady : ''}`}
                          >
                            {countdown.ready ? '✓ ' : '⏳ '}
                            {countdown.label}
                          </span>
                        </div>
                        <div className={styles.detailRowBottom}>
                          <span>Lote #{Number(lot.index) + 1} · Úsalos ya para cubrir compromisos RED</span>
                          <span>Se libera: {formatDateTime(lot.releaseAt)}</span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
              {loadMoreError && (
                <div className={styles.emptyStateCard} role="alert" style={{ marginTop: '0.75rem', borderColor: 'rgba(248, 113, 113, 0.45)' }}>
                  <p style={{ margin: '0 0 10px', color: '#fecaca' }}>{loadMoreError}</p>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => void loadMoreParkingLots()}
                    style={{ minHeight: '44px' }}
                  >
                    Reintentar carga
                  </button>
                </div>
              )}
              {data?.pagination?.hasMore && (
                <div style={{ marginTop: '0.85rem', textAlign: 'center' }}>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    disabled={loadingMore}
                    onClick={() => void loadMoreParkingLots()}
                    style={{ minHeight: '44px' }}
                  >
                    {loadingMore ? 'Cargando más…' : 'Ver más lotes'}
                  </button>
                </div>
              )}
            </section>

            {/* HISTORIAL AUDITABLE DE BLUE RECIBIDOS */}
            <section className={styles.creditCard} aria-label="Historial auditable de BLUE recibidos">
              <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
                <span>BLUE recibidos recientemente</span>
                <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                  Registros confirmados
                </span>
              </div>

              {data.historyStatus === 'unavailable' ? (
                <div className={styles.emptyStateCard} role="alert" style={{ borderColor: 'rgba(245, 158, 11, 0.4)' }}>
                  <p style={{ margin: '0 0 12px', color: '#fde68a' }}>
                    {data.historyError || 'No pudimos cargar tu historial reciente. Tus saldos en cadena siguen verificados.'}
                  </p>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => void loadPositions({ silent: true })}
                    style={{ minHeight: '44px' }}
                  >
                    Reintentar historial
                  </button>
                </div>
              ) : history.length === 0 ? (
                <div className={styles.emptyStateCard}>
                  Todavía no hay cobros BLUE confirmados recientes en tu historial.
                </div>
              ) : (
                <div className={styles.detailList}>
                  {history.map((item) => (
                    <article key={item.operationId} className={styles.detailCard}>
                      <div className={styles.detailRowTop}>
                        <strong style={{ fontSize: '0.94rem', color: '#f8fafc' }}>{item.concept}</strong>
                        {item.amount != null && (
                          <span style={{ fontWeight: 700, color: '#6ee7b7', fontSize: '0.94rem' }}>
                            +{fmt(item.amount)} BLUE
                          </span>
                        )}
                      </div>
                      <div className={styles.detailRowBottom}>
                        <span>
                          {item.counterpartyUsername ? `De @${item.counterpartyUsername}` : 'Cobro confirmado'}
                          {item.reference ? (
                            <>
                              {' · '}
                              <span style={{ whiteSpace: 'nowrap' }}>Ref. {item.reference}</span>
                            </>
                          ) : null}
                        </span>
                        <span>{formatDateTime(item.settledAt)}</span>
                      </div>
                      {/^0x[0-9a-fA-F]{64}$/.test(item.txHash || '') && (
                        <div>
                          <a
                            href={`https://sepolia-optimism.etherscan.io/tx/${item.txHash}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              minHeight: '44px',
                              color: '#7dd3fc',
                              fontSize: '0.82rem',
                              textDecoration: 'underline',
                              touchAction: 'manipulation'
                            }}
                          >
                            Ver comprobante ↗
                          </a>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

export default WalletBlueDetail;
