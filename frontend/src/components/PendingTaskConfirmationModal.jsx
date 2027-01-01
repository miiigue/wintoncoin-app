import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../modules/config.js';
import styles from './PendingRatingModal.module.css';

const POLL_INTERVAL_MS = 20000;
const GET_TIMEOUT_MS = 15000;
const RATE_LIMIT_FALLBACK_MS = 60000;
const RATE_LIMIT_MAX_MS = 300000;
const DOM_GATE_INTERVAL_MS = 400;
const DISMISSED_KEY_PREFIX = 'winton-task-confirm-dismissed:';

function safeStorageGet(storage, key) {
  if (typeof window === 'undefined') return null;
  try {
    return window[storage]?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function safeSessionSet(key, value) {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem?.(key, value);
  } catch { /* noop */ }
}

function dismissedKey(acceptanceId) {
  return `${DISMISSED_KEY_PREFIX}${acceptanceId}`;
}

function parseRetryAfterMs(headerValue) {
  if (typeof headerValue !== 'string') return RATE_LIMIT_FALLBACK_MS;
  const trimmed = headerValue.trim();
  if (!trimmed) return RATE_LIMIT_FALLBACK_MS;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    if (!Number.isFinite(ms) || ms <= 0) return RATE_LIMIT_FALLBACK_MS;
    return Math.min(Math.max(ms, 1000), RATE_LIMIT_MAX_MS);
  }
  const target = Date.parse(trimmed);
  if (!Number.isFinite(target)) return RATE_LIMIT_FALLBACK_MS;
  const diff = target - Date.now();
  return diff > 0 ? Math.min(Math.max(Math.ceil(diff), 1000), RATE_LIMIT_MAX_MS) : RATE_LIMIT_FALLBACK_MS;
}

function normalizeTaskItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const acceptanceId = Number(raw.acceptanceId ?? raw.acceptance_id);
  const publicationId = Number(raw.publicationId ?? raw.publication_id);
  const workerUsername = String(raw.workerUsername ?? raw.worker_username ?? '').trim();
  const title = String(raw.title ?? '').trim();
  if (
    !Number.isSafeInteger(acceptanceId) || acceptanceId <= 0 ||
    !Number.isSafeInteger(publicationId) || publicationId <= 0 ||
    !workerUsername || !title
  ) {
    return null;
  }
  const rawEvidenceCount = Number(raw.evidenceCount ?? raw.evidence_count ?? 0);
  const evidenceCount = Number.isSafeInteger(rawEvidenceCount) && rawEvidenceCount > 0 ? rawEvidenceCount : 0;
  const amount = raw.amount !== null && raw.amount !== undefined && String(raw.amount).trim() !== ''
    ? String(raw.amount).trim()
    : null;
  return {
    acceptanceId,
    publicationId,
    workerUsername,
    title,
    requiresEvidence: Boolean(raw.requiresEvidence ?? raw.requires_evidence),
    evidenceCount,
    amount
  };
}

/**
 * Determina si otra ventana de mayor prioridad está abierta o si el usuario
 * ya se encuentra revisando esa misma publicación en publication-detail.html.
 */
function shouldDeferForDomOrRoute(publicationId) {
  if (typeof document !== 'undefined') {
    if (document.querySelector('[data-priority="signature"]')) return true;
    if (document.querySelector('[data-modal="pending-rating"]')) return true;
    if (document.querySelector('[data-modal="incoming-payment"]')) return true;
  }
  if (typeof window !== 'undefined' && window.location) {
    const pathname = String(window.location.pathname || '');
    if (pathname.includes('publication-detail')) {
      const params = new URLSearchParams(window.location.search || '');
      if (String(params.get('id') || '') === String(publicationId)) return true;
    }
  }
  return false;
}

/**
 * Modal global que avisa al solicitante cuando un usuario terminó su tarea.
 * Incluye botón "Confirmar" que lleva directo a publication-detail.html?id=...
 * y permite salir sin confirmar ("Más tarde", "×" o Escape).
 */
export default function PendingTaskConfirmationModal({ requestTimeoutMs } = {}) {
  const getTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : GET_TIMEOUT_MS;

  const [queue, setQueue] = useState([]);
  const [deferred, setDeferred] = useState(false);

  const dismissedIdsRef = useRef(new Set());
  const sessionExpiredRef = useRef(false);
  const nextPollAtRef = useRef(0);
  const fetchInFlightRef = useRef(false);
  const abortRef = useRef(null);
  const unmountedRef = useRef(false);
  const primaryBtnRef = useRef(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      abortRef.current?.abort();
    };
  }, []);

  const activeItem = queue.length > 0 ? queue[0] : null;
  const shouldShow = Boolean(activeItem) && !deferred;

  useEffect(() => {
    if (!activeItem) {
      setDeferred(false);
      return undefined;
    }
    const syncGate = () => setDeferred(shouldDeferForDomOrRoute(activeItem.publicationId));
    syncGate();
    const timer = window.setInterval(syncGate, DOM_GATE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [activeItem?.publicationId]);

  const handleDismiss = useCallback(() => {
    if (!activeItem) return;
    const id = activeItem.acceptanceId;
    dismissedIdsRef.current.add(id);
    safeSessionSet(dismissedKey(id), '1');
    setQueue((prev) => prev.filter((item) => item.acceptanceId !== id));
  }, [activeItem]);

  useEffect(() => {
    if (!shouldShow) return undefined;
    if (primaryBtnRef.current) primaryBtnRef.current.focus();
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleDismiss();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [shouldShow, activeItem?.acceptanceId, handleDismiss]);

  const fetchPendingConfirmations = useCallback(async () => {
    if (sessionExpiredRef.current || fetchInFlightRef.current || unmountedRef.current) return;
    if (Date.now() < nextPollAtRef.current) return;

    const token = safeStorageGet('localStorage', 'token');
    if (!token) return;
    const apiBase = getApiUrl();
    if (!apiBase) return;

    fetchInFlightRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), getTimeoutMs);

    try {
      const response = await fetch(`${apiBase}/api/me/operations/pending-task-confirmations`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        signal: controller.signal,
        headers: { Authorization: `Bearer ${token}` }
      });

      if (unmountedRef.current) return;
      if (response.status === 401) {
        sessionExpiredRef.current = true;
        setQueue([]);
        return;
      }
      if (response.status === 429) {
        const retryMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        nextPollAtRef.current = Math.max(nextPollAtRef.current, Date.now() + retryMs);
        return;
      }
      if (!response.ok) return;

      let payload;
      try {
        payload = await response.json();
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object' || payload.success !== true || !Array.isArray(payload.items)) {
        return;
      }

      const normalized = [];
      for (const raw of payload.items) {
        const item = normalizeTaskItem(raw);
        if (!item) return;
        if (dismissedIdsRef.current.has(item.acceptanceId)) continue;
        if (safeStorageGet('sessionStorage', dismissedKey(item.acceptanceId)) === '1') continue;
        normalized.push(item);
      }

      if (!unmountedRef.current) {
        setQueue(normalized);
      }
    } catch {
      // Fallo transitorio de red: mantener estado actual sin interrumpir al usuario.
    } finally {
      window.clearTimeout(timeoutId);
      if (abortRef.current === controller) abortRef.current = null;
      fetchInFlightRef.current = false;
    }
  }, [getTimeoutMs]);

  useEffect(() => {
    if (typeof window === 'undefined' || !safeStorageGet('localStorage', 'token')) return undefined;
    void fetchPendingConfirmations();

    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        void fetchPendingConfirmations();
      }
    }, POLL_INTERVAL_MS);

    const onRefresh = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        void fetchPendingConfirmations();
      }
    };
    document.addEventListener('visibilitychange', onRefresh);
    window.addEventListener('focus', onRefresh);
    window.addEventListener('winton:incoming-payment-confirmed', onRefresh);
    window.addEventListener('winton:rating-submitted', onRefresh);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onRefresh);
      window.removeEventListener('focus', onRefresh);
      window.removeEventListener('winton:incoming-payment-confirmed', onRefresh);
      window.removeEventListener('winton:rating-submitted', onRefresh);
    };
  }, [fetchPendingConfirmations]);

  if (!shouldShow || !activeItem) return null;

  const taskUrl = `/publication-detail.html?id=${encodeURIComponent(String(activeItem.publicationId))}`;

  return (
    <div
      className={styles.backdrop}
      data-modal="pending-task-confirmation"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleDismiss();
      }}
    >
      <section
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pending-task-confirmation-title"
      >
        <div className={styles.header} style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
            <span className={styles.headerIcon} aria-hidden="true">📋</span>
            <h2 id="pending-task-confirmation-title" className={styles.title}>
              ¡Tarea terminada!
            </h2>
          </div>
          <button
            type="button"
            aria-label="Cerrar aviso"
            onClick={handleDismiss}
            style={{
              width: '44px',
              height: '44px',
              minWidth: '44px',
              minHeight: '44px',
              borderRadius: '50%',
              border: '1px solid rgba(148, 163, 184, 0.3)',
              background: 'rgba(255, 255, 255, 0.05)',
              color: '#e2e8f0',
              fontSize: '1.35rem',
              lineHeight: 1,
              cursor: 'pointer',
              flex: '0 0 44px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              touchAction: 'manipulation'
            }}
          >
            ×
          </button>
        </div>

        <p className={styles.subtitle}>
          <strong>@{activeItem.workerUsername}</strong> terminó tu tarea{' '}
          <strong>«{activeItem.title}»</strong>. Revisa el resultado y confirma el pago cuando estés listo.
        </p>

        <div className={styles.receiptCard}>
          <p className={styles.receiptRow}>
            <strong className={styles.receiptLabel}>Tarea:</strong>
            <span className={styles.receiptValue}>{activeItem.title}</span>
          </p>
          <p className={styles.receiptRow}>
            <strong className={styles.receiptLabel}>Realizada por:</strong>
            <span className={styles.receiptValue}>@{activeItem.workerUsername}</span>
          </p>
          {activeItem.amount && (
            <p className={styles.receiptRow}>
              <strong className={styles.receiptLabel}>Importe acordado:</strong>
              <span className={`${styles.receiptValue} ${styles.receiptValueHighlight}`}>
                {activeItem.amount} BLUE
              </span>
            </p>
          )}
          {(activeItem.requiresEvidence || activeItem.evidenceCount > 0) && (
            <p className={styles.receiptRow}>
              <strong className={styles.receiptLabel}>Evidencias:</strong>
              <span className={styles.receiptValue}>
                {activeItem.evidenceCount > 0
                  ? `${activeItem.evidenceCount} foto${activeItem.evidenceCount > 1 ? 's' : ''} para revisar`
                  : 'Solicitadas para revisión'}
              </span>
            </p>
          )}
        </div>

        <div className={styles.actions}>
          <a
            ref={primaryBtnRef}
            href={taskUrl}
            className={styles.primaryButton}
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none' }}
          >
            Confirmar
          </a>
          <button
            type="button"
            onClick={handleDismiss}
            style={{
              width: '100%',
              minHeight: '44px',
              padding: '10px 16px',
              borderRadius: '10px',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              background: 'transparent',
              color: '#cbd5e1',
              fontSize: '0.94rem',
              fontWeight: 600,
              cursor: 'pointer',
              touchAction: 'manipulation'
            }}
          >
            Más tarde
          </button>
        </div>
      </section>
    </div>
  );
}
