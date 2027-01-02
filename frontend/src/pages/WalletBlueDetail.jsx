/**
 * ============================================================================
 * [WINTONCOIN] - DETALLE UNIFICADO DE SALDOS BLUE (WalletBlueDetail.jsx)
 * ============================================================================
 * Vista única unificada (estándar MercadoPago / NuBank / CODEX-389):
 *  - Tarjeta superior azul con Balance BLUE = Disponible + En espera (+ Plazo).
 *  - Sin tarjeta duplicada de disponibles; acceso directo a Vender BLUE si hay
 *    saldo disponible.
 *  - Una sola lista de movimientos con filtros `Todos` (por defecto, vigentes
 *    en saldo primero) y `En saldo`.
 *  - Estados estrictos sin inferencias falsas: `En espera`, `Resta XX.XXXX`,
 *    `En plazo`, `Liberado`, `Usado` y `Confirmado`.
 *  - Sin repetir la palabra `BLUE` en cada monto de la lista y sin íconos `⏳`.
 *  - Títulos largos truncados con `...` hacia la mitad de la tarjeta, con
 *    título completo accesible al expandir.
 * ============================================================================
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import styles from './Wallet.module.css';
import TokenIcon from '../components/common/TokenIcon.jsx';
import FormattedAmount from '../components/common/FormattedAmount.jsx';
import { getApiUrl } from '../modules/config.js';

const fmt = (value) => <FormattedAmount value={value} className={styles.amount} />;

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

function getBlueStatusMeta(item) {
  if (item.status === 'partial') {
    return {
      badgeClass: styles.statusPartial,
      badgeContent: <>Resta {fmt(item.remainingAmount)}</>,
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'parking') {
    return {
      badgeClass: styles.statusWaiting,
      badgeContent: 'En espera',
      amountValue: item.remainingAmount,
      amountMuted: false
    };
  }
  if (item.status === 'term_locked') {
    return {
      badgeClass: styles.statusWaiting,
      badgeContent: 'En plazo',
      amountValue: item.remainingAmount,
      amountMuted: false
    };
  }
  if (item.status === 'term_parking') {
    return {
      badgeClass: styles.statusWaiting,
      badgeContent: 'En espera (plazo)',
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'term_partial') {
    return {
      badgeClass: styles.statusPartial,
      badgeContent: 'En plazo · Parcial',
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'pending_verification') {
    return {
      badgeClass: styles.statusNeutral,
      badgeContent: 'Pendiente de verificar',
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'released') {
    return {
      badgeClass: styles.statusFulfilled,
      badgeContent: 'Liberado',
      amountValue: item.originalAmount,
      amountMuted: true
    };
  }
  if (item.status === 'used') {
    return {
      badgeClass: styles.statusNeutral,
      badgeContent: 'Usado',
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
  let hash = 5381;
  for (let i = 0; i < safeTok.length; i += 1) {
    hash = ((hash << 5) + hash + safeTok.charCodeAt(i)) >>> 0;
  }
  return `${safeUser}:${hash.toString(16)}`;
}

function WalletBlueDetail() {
  const [data, setData] = useState(null);
  const [extraItems, setExtraItems] = useState([]);
  const [filter, setFilter] = useState('all');
  const [expandedKey, setExpandedKey] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const requestSeqRef = useRef(0);
  const etagByKeyRef = useRef(new Map());
  const lastSessionKeyRef = useRef('');
  const dataRef = useRef(null);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const loadPositions = useCallback(async ({ silent = false, targetFilter, forceFresh = false } = {}) => {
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
    const etagKey = `${sessionKey}|blue|${activeFilter}`;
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
      const res = await fetch(`${getApiUrl()}/api/me/operations/blue-positions?${params.toString()}`, {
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
        setError('Tu sesión venció. Inicia sesión nuevamente para ver tus BLUE.');
        setData(null);
        setExtraItems([]);
        return null;
      }
      const json = await res.json().catch(() => null);
      if (seq !== requestSeqRef.current) return null;
      if (!res.ok || !json?.success) {
        setError(json?.message || 'No pudimos verificar tu detalle de BLUE en este momento.');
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
      return json;
    } catch {
      if (seq !== requestSeqRef.current) return null;
      setError('Sin conexión para consultar tus BLUE. Intenta nuevamente.');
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
      const res = await fetch(`${getApiUrl()}/api/me/operations/blue-positions?${params.toString()}`, {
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
      const snapshotMatches =
        Boolean(data?.blockHash && json.blockHash && json.blockHash === data.blockHash) &&
        json.blockNumber === data?.blockNumber &&
        json.wallet === data?.wallet &&
        Number(json.projectionVersion ?? 1) === Number(data?.projectionVersion ?? 1) &&
        (json.filter || 'all') === (data?.filter || 'all') &&
        Boolean(json.reconciledExact) === Boolean(data?.reconciledExact) &&
        json.totalBlue === data?.totalBlue &&
        json.availableBlue === data?.availableBlue &&
        json.ordinaryParkingBlue === data?.ordinaryParkingBlue &&
        json.strictLockedBlue === data?.strictLockedBlue &&
        json.unenumeratedParkingBlue === data?.unenumeratedParkingBlue;
      if (!snapshotMatches) {
        setExtraItems([]);
        setData((prev) => (prev ? { ...prev, reconciledExact: false } : null));
        setLoadingMore(false);
        void loadPositions({ silent: true, targetFilter: filter });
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
  }, [data, filter, loadingMore, loadPositions]);

  useEffect(() => {
    void loadPositions({ targetFilter: filter });
    const onRefresh = () => {
      if (document.visibilityState === 'visible') void loadPositions({ silent: true, targetFilter: filter });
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
  }, [loadPositions, filter]);

  useEffect(() => {
    const hasUrgent = Boolean(
      data?.items?.some((item) => {
        if (!item.isActive || !item.releaseAt) return false;
        const ms = Date.parse(item.releaseAt);
        return Number.isFinite(ms) && Math.abs(ms - Date.now()) < 3600 * 1000;
      })
    );
    const intervalMs = hasUrgent ? 1000 : 30000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [data?.items]);

  const items = [...(data?.items || []), ...extraItems];
  const activeCount = data?.activeCount ?? items.filter((i) => i.isActive).length;
  const totalItemsCount = data?.totalItemsCount ?? items.length;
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

        {/* HERO CARD AZUL: BALANCE BLUE CON DESGLOSE COMPLETO */}
        <section className={styles.heroCard} aria-label="Resumen de Balance BLUE">
          <div className={styles.heroHeader}>
            <span className={styles.heroLabel}>Balance BLUE</span>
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
              <span className={styles.subItemLabel}>En espera</span>
              <span className={`${styles.subItemValue} ${styles.parkingColor}`}>
                {fmt(data?.ordinaryParkingBlue)} BLUE
              </span>
            </div>
          </div>
          {hasStrictLocked && (
            <div style={{ marginTop: '0.65rem', fontSize: '0.8rem', color: '#bae6fd', textAlign: 'center' }}>
              En plazo de venta: <strong>{fmt(data?.strictLockedBlue)} BLUE</strong>
            </div>
          )}
          {hasAvailable && (
            <div style={{ marginTop: '0.9rem', display: 'flex', justifyContent: 'center' }}>
              <Link
                to="/exchange.html?tab=sell"
                className={styles.btnSuccess}
                style={{ minHeight: '44px', textDecoration: 'none', padding: '0 18px' }}
              >
                Vender BLUE disponibles
              </Link>
            </div>
          )}
        </section>

        {error && (
          <div className={styles.creditCard} role="alert" style={{ borderColor: 'rgba(248, 113, 113, 0.45)' }}>
            <p style={{ margin: '0 0 12px', color: '#fecaca', fontSize: '0.9rem' }}>{error}</p>
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={() => void loadPositions({ targetFilter: filter })}
              style={{ minHeight: '44px' }}
            >
              Reintentar
            </button>
          </div>
        )}

        {loading && !data && !error && (
          <div className={styles.emptyStateCard} role="status">
            Consultando tus movimientos y saldos…
          </div>
        )}

        {data && !data.hasWallet && (
          <div className={styles.emptyStateCard}>
            Aún no tienes una billetera activa. Crea o reanuda tu billetera para ver el detalle de tus BLUE.
          </div>
        )}

        {data?.hasWallet && (
          <section className={styles.creditCard} aria-label="Historial unificado de movimientos BLUE">
            <div className={styles.sectionTitle} style={{ flexWrap: 'wrap', gap: '4px 8px' }}>
              <span>Movimientos</span>
              <span style={{ fontSize: '0.76rem', color: '#94a3b8', fontWeight: 500 }}>
                Vigentes en saldo primero
              </span>
            </div>

            <div className={styles.filterBar} role="tablist" aria-label="Filtrar movimientos">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={`${styles.filterPill} ${filter === 'all' ? styles.filterPillActive : ''}`}
                onClick={() => handleFilterChange('all')}
              >
                Todos ({totalItemsCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'active'}
                className={`${styles.filterPill} ${filter === 'active' ? styles.filterPillActive : ''}`}
                onClick={() => handleFilterChange('active')}
              >
                En saldo ({activeCount})
              </button>
            </div>

            <p className={styles.listHelperNote}>
              Solo los montos en espera, en plazo o restantes componen tu saldo en espera actual. Los movimientos liberados o usados son solo de consulta.
            </p>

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
                Hay {fmt(data.unenumeratedParkingBlue)} adicionales pendientes de desglose dentro de tu saldo en espera.
              </p>
            )}

            {data.historyStatus === 'unavailable' && (
              <div className={styles.emptyStateCard} role="alert" style={{ marginBottom: '12px', borderColor: 'rgba(245, 158, 11, 0.4)' }}>
                <p style={{ margin: '0 0 10px', color: '#fde68a' }}>
                  {data.historyError || 'No pudimos cargar el historial completo. Tus saldos vigentes siguen verificados.'}
                </p>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => void loadPositions({ silent: true, targetFilter: filter })}
                  style={{ minHeight: '44px' }}
                >
                  Reintentar historial
                </button>
              </div>
            )}

            {items.length === 0 ? (
              <div className={styles.emptyStateCard}>
                {filter === 'active'
                  ? 'No tienes montos en espera ni en plazo en este momento.'
                  : 'Todavía no tienes movimientos registrados.'}
              </div>
            ) : (
              <div className={styles.detailList}>
                {items.map((item) => {
                  const meta = getBlueStatusMeta(item);
                  const isExpanded = expandedKey === item.itemKey;
                  const countdown = item.isActive && item.releaseAt ? formatReleaseCountdown(item.releaseAt, nowMs) : null;

                  return (
                    <article
                      key={item.itemKey}
                      data-active-balance={item.isActive ? 'true' : 'false'}
                      className={`${styles.detailCard} ${item.isActive ? styles.detailCardActiveBlue : ''}`}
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
                              style={!meta.amountMuted ? { color: '#6ee7b7' } : undefined}
                            >
                              +{fmt(meta.amountValue)}
                            </span>
                          )}
                        </div>

                        <div className={styles.unifiedBadgesRow}>
                          <div className={styles.unifiedBadgesGroup}>
                            <span className={`${styles.statusBadge} ${meta.badgeClass}`}>
                              {meta.badgeContent}
                            </span>
                            {countdown && (
                              <span className={styles.timePill}>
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
                            {item.counterpartyUsername ? `De @${item.counterpartyUsername}` : 'Cobro confirmado'}
                            {item.reference ? (
                              <>
                                {' · '}
                                <span style={{ whiteSpace: 'nowrap' }}>Ref. {item.reference}</span>
                              </>
                            ) : null}
                          </span>
                          <span>{formatDateTime(item.settledAt || item.releaseAt)}</span>
                        </div>
                      </button>

                      {isExpanded && (
                        <div className={styles.expandedDetailBox}>
                          <div className={styles.expandedFullTitle}>{item.concept}</div>
                          {item.originalAmount != null && (
                            <div className={styles.expandedMetaRow}>
                              <span>Monto original</span>
                              <strong>+{fmt(item.originalAmount)}</strong>
                            </div>
                          )}
                          {item.isActive && item.remainingAmount != null && (
                            <div className={styles.expandedMetaRow}>
                              <span>Resta en saldo</span>
                              <strong style={{ color: '#7dd3fc' }}>{fmt(item.remainingAmount)}</strong>
                            </div>
                          )}
                          {item.releaseAt && (
                            <div className={styles.expandedMetaRow}>
                              <span>Fecha de liberación</span>
                              <span>{formatDateTime(item.releaseAt)}</span>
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

export default WalletBlueDetail;
