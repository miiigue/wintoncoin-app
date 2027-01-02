/**
 * ============================================================================
 * [WINTONCOIN] - DETALLE UNIFICADO DE COMPROMISOS RED (WalletRedDetail.jsx)
 * ============================================================================
 * Vista única unificada (estándar MercadoPago / NuBank / CODEX-389):
 *  - Tarjeta superior roja con Compromiso RED actual = En plazo + Vencido.
 *  - Una sola lista de movimientos con filtros `Todos` (por defecto, vencidos
 *    y pendientes primero) y `Pendientes`.
 *  - Estados claros: `Vencido`, `Pendiente`, `Resta XX.XXXX`, `Cumplido` y
 *    `Confirmado` (nunca infiere `Cumplido` por ausencia).
 *  - Sin repetir la palabra `RED` en cada monto de la lista y sin íconos `⏳`.
 *  - Títulos largos truncados con `...` hacia la mitad de la tarjeta para que
 *    el monto nunca salte de línea, con título completo accesible al expandir.
 * ============================================================================
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import styles from './Wallet.module.css';
import TokenIcon from '../components/common/TokenIcon.jsx';
import FormattedAmount from '../components/common/FormattedAmount.jsx';
import { getApiUrl } from '../modules/config.js';

const fmt = (value) => <FormattedAmount value={value} className={styles.amount} />;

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

function getRedStatusMeta(item) {
  if (item.status === 'overdue') {
    return {
      badgeClass: styles.statusOverdue,
      badgeContent: <>Vencido · Resta {fmt(item.remainingAmount)}</>,
      amountValue: item.remainingAmount,
      amountMuted: false
    };
  }
  if (item.status === 'partial') {
    return {
      badgeClass: styles.statusPartial,
      badgeContent: <>Resta {fmt(item.remainingAmount)}</>,
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'pending') {
    return {
      badgeClass: styles.statusPending,
      badgeContent: 'Pendiente',
      amountValue: item.remainingAmount,
      amountMuted: false
    };
  }
  if (item.status === 'fulfilled') {
    return {
      badgeClass: styles.statusFulfilled,
      badgeContent: 'Cumplido',
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  return {
    badgeClass: styles.statusNeutral,
    badgeContent: 'Confirmado',
    amountValue: item.originalAmount,
    amountMuted: true
  };
}

function buildClientSessionKey(token, username) {
  const safeUser = String(username || '').trim().toLowerCase();
  const safeTok = String(token || '');
  // Huella no secreta para aislar ETag por sesión/cuenta sin almacenar el JWT completo.
  let hash = 5381;
  for (let i = 0; i < safeTok.length; i += 1) {
    hash = ((hash << 5) + hash + safeTok.charCodeAt(i)) >>> 0;
  }
  return `${safeUser}:${hash.toString(16)}`;
}

const BACKFILL_POLL_DELAYS_MS = [3000, 4000, 5000, 6000, 6000, 6000, 6000, 6000, 6000, 6000];

function WalletRedDetail() {
  const [data, setData] = useState(null);
  const [extraItems, setExtraItems] = useState([]);
  const [filter, setFilter] = useState('all');
  const [expandedKey, setExpandedKey] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [backfillTimedOut, setBackfillTimedOut] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);
  const etagByKeyRef = useRef(new Map());
  const lastSessionKeyRef = useRef('');
  const dataRef = useRef(null);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const loadCommitments = useCallback(async ({ silent = false, targetFilter, forceFresh = false } = {}) => {
    const activeFilter = targetFilter || filter;
    const token = localStorage.getItem('token');
    const username = localStorage.getItem('username');
    if (!token && !username) {
      const returnTo = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login?returnTo=${returnTo}`);
      return null;
    }
    const sessionKey = buildClientSessionKey(token, username);
    if (lastSessionKeyRef.current !== sessionKey) {
      etagByKeyRef.current.clear();
      lastSessionKeyRef.current = sessionKey;
    }
    const etagKey = `${sessionKey}|red|${activeFilter}`;
    const seq = ++requestSeqRef.current;
    if (!silent) setLoading(true);
    setLoadMoreError(null);
    setLoadingMore(false);
    try {
      const params = new URLSearchParams({ filter: activeFilter });
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const knownEtag = !forceFresh && silent && dataRef.current && (dataRef.current.filter || 'all') === activeFilter
        ? etagByKeyRef.current.get(etagKey)
        : null;
      if (knownEtag) {
        headers['If-None-Match'] = knownEtag;
      }
      const res = await fetch(`${getApiUrl()}/api/me/operations/red-commitments?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store',
        headers
      });
      if (seq !== requestSeqRef.current) return null;
      if (res.status === 304) {
        setError(null);
        return dataRef.current;
      }
      if (res.status === 401) {
        etagByKeyRef.current.clear();
        setError('Tu sesión venció. Inicia sesión nuevamente para ver tus compromisos RED.');
        setData(null);
        setExtraItems([]);
        return null;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return null;
      if (!res.ok || !json?.success) {
        setError(json?.message || 'No pudimos verificar tus compromisos RED en este momento.');
        if (!silent) setData(null);
        return null;
      }
      const responseEtag = res.headers?.get?.('ETag');
      if (responseEtag && json.historyStatus !== 'unavailable') {
        etagByKeyRef.current.set(etagKey, responseEtag);
      } else {
        etagByKeyRef.current.delete(etagKey);
      }
      setData(json);
      setExtraItems([]);
      setError(null);
      if (!json.backfillInProgress) setBackfillTimedOut(false);
      return json;
    } catch {
      if (seq !== requestSeqRef.current) return null;
      setError('Sin conexión para consultar tus compromisos RED. Intenta nuevamente.');
      return null;
    } finally {
      if (!silent && seq === requestSeqRef.current) setLoading(false);
    }
  }, [filter]);

  const handleFilterChange = (nextFilter) => {
    if (nextFilter === filter) return;
    setExpandedKey(null);
    setFilter(nextFilter);
  };

  const loadMoreItems = useCallback(async () => {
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
        limit: String(limit),
        filter
      });
      if (baseBlock != null) params.set('atBlock', String(baseBlock));
      const res = await fetch(`${getApiUrl()}/api/me/operations/red-commitments?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (seq !== requestSeqRef.current) return;
      if (res.status === 401) {
        setLoadMoreError('Tu sesión venció. Inicia sesión nuevamente para cargar más movimientos.');
        return;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return;
      if (!res.ok || !json?.success || !Array.isArray(json.items)) {
        setLoadMoreError(json?.message || 'No pudimos cargar más movimientos en este momento.');
        return;
      }
      // Verificar identidad completa de la instantánea (blockHash, altura, cuenta, proyección, filtro y totales).
      const snapshotMatches =
        Boolean(data?.blockHash && json.blockHash && json.blockHash === data.blockHash) &&
        json.blockNumber === data?.blockNumber &&
        json.wallet === data?.wallet &&
        Number(json.projectionVersion ?? 1) === Number(data?.projectionVersion ?? 1) &&
        (json.filter || 'all') === (data?.filter || 'all') &&
        Boolean(json.reconciledExact) === Boolean(data?.reconciledExact) &&
        json.totalRed === data?.totalRed &&
        json.maturedRed === data?.maturedRed &&
        json.unenumeratedRed === data?.unenumeratedRed;
      if (!snapshotMatches) {
        setExtraItems([]);
        setData((prev) => (prev ? { ...prev, reconciledExact: false } : null));
        setLoadingMore(false);
        void loadCommitments({ silent: true, targetFilter: filter });
        return;
      }
      setExtraItems((prev) => {
        const seen = new Set([...(data?.items || []), ...prev].map((i) => i.itemKey));
        return [...prev, ...json.items.filter((i) => !seen.has(i.itemKey))];
      });
      setData((prev) => (prev ? { ...prev, pagination: json.pagination } : prev));
    } catch {
      if (seq !== requestSeqRef.current) return;
      setLoadMoreError('Sin conexión para cargar más movimientos. Intenta nuevamente.');
    } finally {
      if (seq === requestSeqRef.current) setLoadingMore(false);
    }
  }, [data, filter, loadingMore, loadCommitments]);

  useEffect(() => {
    void loadCommitments({ targetFilter: filter });
    const onRefresh = () => {
      if (document.visibilityState === 'visible') void loadCommitments({ silent: true, targetFilter: filter });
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
  }, [loadCommitments, filter]);

  useEffect(() => {
    const hasUrgent = Boolean(
      data?.items?.some((item) => {
        if (!item.isActive || !item.dueAt) return false;
        const ms = Date.parse(item.dueAt);
        return Number.isFinite(ms) && Math.abs(ms - Date.now()) < 3600 * 1000;
      })
    );
    const intervalMs = hasUrgent ? 1000 : 30000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [data?.items]);

  // Polling secuencial no solapable mientras el worker completa el desglose (CODEX-393).
  useEffect(() => {
    if (!data?.backfillInProgress) {
      setBackfillTimedOut(false);
      return undefined;
    }
    let cancelled = false;
    let timer = null;
    let attempt = 0;

    const scheduleNext = () => {
      if (cancelled) return;
      if (attempt >= BACKFILL_POLL_DELAYS_MS.length) {
        setBackfillTimedOut(true);
        return;
      }
      const delay = BACKFILL_POLL_DELAYS_MS[attempt];
      timer = window.setTimeout(async () => {
        if (cancelled) return;
        if (document.visibilityState !== 'visible') {
          scheduleNext();
          return;
        }
        attempt += 1;
        const latest = await loadCommitments({ silent: true, targetFilter: filter });
        if (cancelled) return;
        if (latest && !latest.backfillInProgress) {
          setBackfillTimedOut(false);
          return;
        }
        scheduleNext();
      }, delay);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [data?.backfillInProgress, filter, loadCommitments]);

  const items = [...(data?.items || []), ...extraItems];
  const activeCount = data?.activeCount ?? items.filter((i) => i.isActive).length;
  const totalItemsCount = data?.totalItemsCount ?? items.length;

  return (
    <div className={styles.walletContainer}>
      <div className={styles.walletWrapper}>
        <nav aria-label="Navegación de compromisos RED" className={styles.walletNav}>
          <Link to="/wallet" className={styles.backLink}>
            <span aria-hidden="true">←</span> Volver a mi billetera
          </Link>
          <span className={styles.navTitle}>Mis compromisos RED</span>
        </nav>

        {/* HERO CARD ROJA/RUBÍ: COMPROMISO RED ACTUAL */}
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
              onClick={() => void loadCommitments({ targetFilter: filter })}
              style={{ minHeight: '44px' }}
            >
              Reintentar
            </button>
          </div>
        )}

        {loading && !data && !error && (
          <div className={styles.emptyStateCard} role="status">
            Consultando tus movimientos y compromisos…
          </div>
        )}

        {data && !data.hasWallet && (
          <div className={styles.emptyStateCard}>
            Aún no tienes una billetera activa. Crea o reanuda tu billetera para ver tus compromisos RED.
          </div>
        )}

        {data?.hasWallet && (
          <section className={styles.creditCard} aria-label="Historial unificado de compromisos">
            <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
              <span>Movimientos</span>
              <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                Vencidos y pendientes primero
              </span>
            </div>

            <div className={styles.filterBar} role="tablist" aria-label="Filtrar compromisos">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={`${styles.filterPill} ${filter === 'all' ? styles.filterPillActiveRed : ''}`}
                onClick={() => handleFilterChange('all')}
              >
                Todos ({totalItemsCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'active'}
                className={`${styles.filterPill} ${filter === 'active' ? styles.filterPillActiveRed : ''}`}
                onClick={() => handleFilterChange('active')}
              >
                Pendientes ({activeCount})
              </button>
            </div>

            <p className={styles.listHelperNote}>
              Solo los movimientos pendientes o con saldo restante suman a tu compromiso actual. Los cumplidos o anteriores son solo de consulta.
            </p>

            {!data.reconciledExact && Number(data.unenumeratedRed || 0) > 0 && (
              <div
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
                <p style={{ margin: 0 }}>
                  {data.backfillInProgress && !backfillTimedOut
                    ? <>Estamos completando el detalle de {fmt(data.unenumeratedRed)} adicionales. Se actualizará automáticamente.</>
                    : <>Hay {fmt(data.unenumeratedRed)} adicionales pendientes de desglose dentro de tu compromiso actual.</>}
                </p>
                {backfillTimedOut && (
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    onClick={() => {
                      setBackfillTimedOut(false);
                      void loadCommitments({ silent: false, targetFilter: filter, forceFresh: true });
                    }}
                    style={{ minHeight: '44px', marginTop: '10px' }}
                  >
                    Actualizar desglose
                  </button>
                )}
              </div>
            )}

            {data.historyStatus === 'unavailable' && (
              <div className={styles.emptyStateCard} role="alert" style={{ marginBottom: '12px', borderColor: 'rgba(245, 158, 11, 0.4)' }}>
                <p style={{ margin: '0 0 10px', color: '#fde68a' }}>
                  {data.historyError || 'No pudimos cargar el historial completo. Tus compromisos vigentes siguen verificados.'}
                </p>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => void loadCommitments({ silent: true, targetFilter: filter })}
                  style={{ minHeight: '44px' }}
                >
                  Reintentar historial
                </button>
              </div>
            )}

            {items.length === 0 ? (
              <div className={styles.emptyStateCard}>
                {filter === 'active'
                  ? 'No tienes compromisos pendientes en este momento.'
                  : 'Todavía no tienes movimientos registrados.'}
              </div>
            ) : (
              <div className={styles.detailList}>
                {items.map((item) => {
                  const meta = getRedStatusMeta(item);
                  const isExpanded = expandedKey === item.itemKey;
                  const countdown = item.isActive && item.dueAt ? formatCountdown(item.dueAt, nowMs) : null;
                  const isOverdue = Boolean(item.isOverdue || countdown?.overdue);

                  return (
                    <article
                      key={item.itemKey}
                      data-active-balance={item.isActive ? 'true' : 'false'}
                      className={`${styles.detailCard} ${isOverdue ? styles.detailCardOverdue : (item.isActive ? styles.detailCardActiveRed : '')}`}
                    >
                      <button
                        type="button"
                        className={styles.unifiedCardButton}
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedKey(isExpanded ? null : item.itemKey)}
                      >
                        <div className={styles.unifiedItemRowTop}>
                          <span className={styles.unifiedItemTitle} title={item.concept}>
                            {item.concept}
                          </span>
                          {meta.amountValue != null && (
                            <span
                              className={`${styles.unifiedItemAmount} ${meta.amountMuted ? styles.unifiedItemAmountMuted : ''}`}
                              style={!meta.amountMuted ? { color: '#fca5a5' } : undefined}
                            >
                              {fmt(meta.amountValue)}
                            </span>
                          )}
                        </div>

                        <div className={styles.unifiedBadgesRow}>
                          <div className={styles.unifiedBadgesGroup}>
                            <span className={`${styles.statusBadge} ${meta.badgeClass}`}>
                              {meta.badgeContent}
                            </span>
                            {countdown && (
                              <span className={`${styles.timePill} ${isOverdue ? styles.timePillOverdue : ''}`}>
                                {countdown.label}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                            {isExpanded ? 'Ocultar' : 'Ver más'}
                          </span>
                        </div>

                        <div className={styles.detailRowBottom}>
                          <span>
                            {item.counterpartyUsername ? `Para @${item.counterpartyUsername}` : 'Compromiso'}
                            {item.reference ? (
                              <>
                                {' · '}
                                <span style={{ whiteSpace: 'nowrap' }}>Ref. {item.reference}</span>
                              </>
                            ) : null}
                          </span>
                          <span>{formatDateTime(item.settledAt || item.dueAt)}</span>
                        </div>
                      </button>

                      {isExpanded && (
                        <div className={styles.expandedDetailBox}>
                          <div className={styles.expandedFullTitle}>{item.concept}</div>
                          {item.originalAmount != null && (
                            <div className={styles.expandedMetaRow}>
                              <span>Monto original</span>
                              <strong>{fmt(item.originalAmount)}</strong>
                            </div>
                          )}
                          {item.hasExtension && (
                            <div className={styles.expandedMetaRow}>
                              <span>Recargo por prórroga</span>
                              <strong>+{fmt(item.addedFeeAmount)}</strong>
                            </div>
                          )}
                          {item.isActive && item.remainingAmount != null && (
                            <div className={styles.expandedMetaRow}>
                              <span>Saldo pendiente actual</span>
                              <strong style={{ color: '#fca5a5' }}>{fmt(item.remainingAmount)}</strong>
                            </div>
                          )}
                          {item.dueAt && (
                            <div className={styles.expandedMetaRow}>
                              <span>Fecha de vencimiento</span>
                              <span>{formatDateTime(item.dueAt)}</span>
                            </div>
                          )}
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
                        </div>
                      )}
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
                  onClick={() => void loadMoreItems()}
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
                  onClick={() => void loadMoreItems()}
                  style={{ minHeight: '44px' }}
                >
                  {loadingMore ? 'Cargando más…' : 'Ver más movimientos'}
                </button>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

export default WalletRedDetail;
