/**
 * ============================================================================
 * [WINTONCOIN] - DETALLE DE COMPROMISOS RED (WalletRedDetail.jsx)
 * ============================================================================
 * Muestra todos los compromisos RED activos del usuario leídos on-chain
 * (CommitmentLedger V6), ordenados por vencimiento más próximo, con fecha
 * exacta, cuenta regresiva en vivo, conciliación 1:1 verificada e historial
 * auditable de operaciones liquidadas.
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

function formatCountdown(targetIso, nowMs) {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return { label: 'Fecha por confirmar', overdue: false };
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  const overdue = diffSec <= 0;
  const abs = Math.abs(diffSec);

  const days = Math.floor(abs / 86400);
  const hours = Math.floor((abs % 86400) / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const seconds = abs % 60;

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

  return {
    label: overdue ? `Vencido hace ${span}` : `Vence en ${span}`,
    overdue
  };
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

function WalletRedDetail() {
  const [data, setData] = useState(null);
  const [extraLots, setExtraLots] = useState([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);

  const loadCommitments = useCallback(async ({ silent = false } = {}) => {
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
      const res = await fetch(`${getApiUrl()}/api/me/operations/red-commitments`, {
        credentials: 'include',
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (seq !== requestSeqRef.current) return;
      if (res.status === 401) {
        setError('Tu sesión venció. Inicia sesión nuevamente para ver tus compromisos RED.');
        setData(null);
        setExtraLots([]);
        return;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return;
      if (!res.ok || !json?.success) {
        setError(json?.message || 'No pudimos verificar tus compromisos RED en este momento.');
        if (!silent) setData(null);
        return;
      }
      setData(json);
      setExtraLots([]);
      setError(null);
    } catch {
      if (seq !== requestSeqRef.current) return;
      setError('Sin conexión para consultar tus compromisos RED. Intenta nuevamente.');
    } finally {
      if (!silent && seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  const loadMoreLots = useCallback(async () => {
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
      const res = await fetch(`${getApiUrl()}/api/me/operations/red-commitments?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (seq !== requestSeqRef.current) return;
      if (res.status === 401) {
        setLoadMoreError('Tu sesión venció. Inicia sesión nuevamente para cargar más compromisos.');
        return;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return;
      if (!res.ok || !json?.success || !Array.isArray(json.lots)) {
        setLoadMoreError(json?.message || 'No pudimos cargar más compromisos en este momento.');
        return;
      }
      // Verificar identidad completa de la instantánea (blockHash, altura, cuenta, totales y conciliación).
      const snapshotMatches =
        Boolean(data?.blockHash && json.blockHash && json.blockHash === data.blockHash) &&
        json.blockNumber === data?.blockNumber &&
        json.wallet === data?.wallet &&
        Boolean(json.reconciledExact) === Boolean(data?.reconciledExact) &&
        json.totalRed === data?.totalRed &&
        json.maturedRed === data?.maturedRed &&
        json.unenumeratedRed === data?.unenumeratedRed;
      if (!snapshotMatches) {
        setExtraLots([]);
        setData((prev) => (prev ? { ...prev, reconciledExact: false } : null));
        setLoadingMore(false);
        void loadCommitments({ silent: true });
        return;
      }
      setExtraLots((prev) => {
        const seen = new Set([...(data?.lots || []), ...prev].map((l) => l.id));
        return [...prev, ...json.lots.filter((l) => !seen.has(l.id))];
      });
      setData((prev) => (prev ? { ...prev, pagination: json.pagination } : prev));
    } catch {
      if (seq !== requestSeqRef.current) return;
      setLoadMoreError('Sin conexión para cargar más compromisos. Intenta nuevamente.');
    } finally {
      if (seq === requestSeqRef.current) setLoadingMore(false);
    }
  }, [data, loadingMore, loadCommitments]);

  useEffect(() => {
    void loadCommitments();
    const onRefresh = () => {
      if (document.visibilityState === 'visible') void loadCommitments({ silent: true });
    };
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onRefresh);
    window.addEventListener('winton:outgoing-payment-settled', onRefresh);
    window.addEventListener('winton:incoming-payment-confirmed', onRefresh);
    return () => {
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onRefresh);
      window.removeEventListener('winton:outgoing-payment-settled', onRefresh);
      window.removeEventListener('winton:incoming-payment-confirmed', onRefresh);
    };
  }, [loadCommitments]);

  // Reloj en vivo para la cuenta regresiva (1s si hay vencimientos < 1h, si no 30s).
  useEffect(() => {
    const hasUrgent = Boolean(
      data?.lots?.some((lot) => {
        const ms = Date.parse(lot.dueAt);
        return Number.isFinite(ms) && Math.abs(ms - Date.now()) < 3600 * 1000;
      })
    );
    const intervalMs = hasUrgent ? 1000 : 30000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [data?.lots]);

  const lots = [...(data?.lots || []), ...extraLots];
  const history = data?.history || [];
  const totalLotsCount = data?.pagination?.total ?? lots.length;

  return (
    <div className={styles.walletContainer}>
      <div className={styles.walletWrapper}>
        <nav aria-label="Navegación de compromisos RED" className={styles.walletNav}>
          <Link to="/wallet" className={styles.backLink}>
            <span aria-hidden="true">←</span> Volver a mi billetera
          </Link>
          <span className={styles.navTitle}>Mis compromisos RED</span>
        </nav>

        {/* HERO CARD ROJA/RUBÍ: COMPROMISO RED TOTAL */}
        <section className={`${styles.heroCard} ${styles.heroCardRed}`} aria-label="Resumen de compromiso RED">
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel} style={{ color: '#fecaca' }}>Compromiso RED actual</span>
            {data?.hasWallet && data?.reconciledExact && (
              <span className={styles.reconcilePill} title="Desglose individual verificado en la cadena">
                ✓ Desglose verificado
              </span>
            )}
          </div>
          <div className={styles.mainBalance}>
            <TokenIcon token="RED" size={42} withGlow={true} style={{ marginRight: '0.65rem' }} />
            <span>
              {fmt(data?.totalRed)} <span style={{ fontSize: '1.4rem', color: '#fca5a5' }}>RED</span>
            </span>
          </div>
          <div className={styles.balanceSubrow}>
            <div>
              <span className={styles.subItemLabel}>En plazo</span>
              <span className={styles.subItemValue} style={{ color: '#7dd3fc' }}>
                {fmt(data?.activeRed)} RED
              </span>
            </div>
            <div>
              <span className={styles.subItemLabel}>Vencido</span>
              <span
                className={styles.subItemValue}
                style={{ color: Number(data?.maturedRed || 0) > 0 ? '#fca5a5' : '#34d399' }}
              >
                {fmt(data?.maturedRed)} RED
              </span>
            </div>
          </div>
        </section>

        {error && (
          <div className={styles.creditCard} role="alert" style={{ borderColor: 'rgba(248, 113, 113, 0.45)' }}>
            <p style={{ margin: '0 0 12px', color: '#fecaca', fontSize: '0.9rem' }}>{error}</p>
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={() => void loadCommitments()}
              style={{ minHeight: '44px' }}
            >
              Reintentar
            </button>
          </div>
        )}

        {loading && !data && !error && (
          <div className={styles.emptyStateCard} role="status">
            Consultando tus compromisos RED verificados en la cadena…
          </div>
        )}

        {data && !data.hasWallet && (
          <div className={styles.emptyStateCard}>
            Aún no tienes una billetera activa. Crea o reanuda tu billetera para ver tus compromisos RED.
          </div>
        )}

        {data?.hasWallet && (
          <>
            {/* LISTA DE COMPROMISOS RED ACTIVOS ORDENADOS POR VENCIMIENTO */}
            <section className={styles.creditCard} aria-label="Compromisos RED activos por vencimiento">
              <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
                <span>Compromisos activos ({totalLotsCount})</span>
                <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                  Ordenados por próximo vencimiento
                </span>
              </div>

              {!data.reconciledExact && Number(data.unenumeratedRed || 0) > 0 && (
                <p
                  role="status"
                  style={{
                    margin: '0 0 12px',
                    padding: '10px 12px',
                    borderRadius: '10px',
                    background: 'rgba(245, 158, 11, 0.14)',
                    border: '1px solid rgba(245, 158, 11, 0.35)',
                    color: '#fde68a',
                    fontSize: '0.82rem',
                    lineHeight: 1.45
                  }}
                >
                  Mostrando los compromisos más próximos. Quedan {fmt(data.unenumeratedRed)} RED adicionales dentro de tu total verificado.
                </p>
              )}

              {lots.length === 0 ? (
                <div className={styles.emptyStateCard}>
                  No tienes compromisos RED pendientes en este momento.
                </div>
              ) : (
                <div className={styles.detailList}>
                  {lots.map((lot) => {
                    const countdown = formatCountdown(lot.dueAt, nowMs);
                    const isOverdue = Boolean(lot.isOverdue || countdown.overdue);
                    return (
                      <article
                        key={lot.id}
                        className={`${styles.detailCard} ${isOverdue ? styles.detailCardOverdue : ''}`}
                      >
                        <div className={styles.detailRowTop}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <TokenIcon token="RED" size={22} withGlow={false} />
                            <strong style={{ fontSize: '1.1rem', color: '#f8fafc' }}>
                              {fmt(lot.remainingAmount)} RED
                            </strong>
                          </div>
                          <span
                            className={`${styles.countdownBadge} ${isOverdue ? styles.countdownOverdue : ''}`}
                          >
                            {isOverdue ? '⚠️ ' : '⏳ '}
                            {countdown.label}
                          </span>
                        </div>
                        <div className={styles.detailRowBottom}>
                          <span>Compromiso #{lot.id}</span>
                          <span>Vence: {formatDateTime(lot.dueAt)}</span>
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
                    onClick={() => void loadMoreLots()}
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
                    onClick={() => void loadMoreLots()}
                    style={{ minHeight: '44px' }}
                  >
                    {loadingMore ? 'Cargando más…' : 'Ver más compromisos'}
                  </button>
                </div>
              )}
            </section>

            {/* HISTORIAL AUDITABLE DE OPERACIONES CON COMPROMISO RED */}
            <section className={styles.creditCard} aria-label="Historial auditable de compromisos RED">
              <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
                <span>Historial de pagos con RED</span>
                <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                  Registros confirmados
                </span>
              </div>

              {data.historyStatus === 'unavailable' ? (
                <div className={styles.emptyStateCard} role="alert" style={{ borderColor: 'rgba(245, 158, 11, 0.4)' }}>
                  <p style={{ margin: '0 0 12px', color: '#fde68a' }}>
                    {data.historyError || 'No pudimos cargar tu historial reciente. Tus compromisos en cadena siguen verificados.'}
                  </p>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => void loadCommitments({ silent: true })}
                    style={{ minHeight: '44px' }}
                  >
                    Reintentar historial
                  </button>
                </div>
              ) : history.length === 0 ? (
                <div className={styles.emptyStateCard}>
                  Todavía no hay pagos confirmados recientes en tu historial.
                </div>
              ) : (
                <div className={styles.detailList}>
                  {history.map((item) => (
                    <article key={item.operationId} className={styles.detailCard}>
                      <div className={styles.detailRowTop}>
                        <strong style={{ fontSize: '0.94rem', color: '#f8fafc' }}>{item.concept}</strong>
                        {item.amount != null && (
                          <span style={{ fontWeight: 700, color: '#fca5a5', fontSize: '0.94rem' }}>
                            {fmt(item.amount)} RED
                          </span>
                        )}
                      </div>
                      <div className={styles.detailRowBottom}>
                        <span>
                          {item.counterpartyUsername ? `Para @${item.counterpartyUsername}` : 'Operación confirmada'}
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

export default WalletRedDetail;
