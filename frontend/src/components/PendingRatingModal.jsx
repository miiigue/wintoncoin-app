import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../modules/config.js';
import styles from './PendingRatingModal.module.css';

const POLL_INTERVAL_MS = 15000;
const FAST_POLL_INTERVAL_MS = 4000;
const PENDING_WATCH_KEY = 'winton-pending-payment-watch';
const PENDING_WATCH_TTL_MS = 10 * 60 * 1000;
const GET_TIMEOUT_MS = 15000;
const POST_TIMEOUT_MS = 15000;
const RATE_LIMIT_FALLBACK_MS = 60000;
const RATE_LIMIT_MAX_MS = 300000;
const DOM_GATE_INTERVAL_MS = 400;
const COMMENT_MAX_LENGTH = 500;
const STAR_LABELS = {
  1: 'Muy mal',
  2: 'Regular',
  3: 'Bien',
  4: 'Muy bien',
  5: 'Excelente'
};

/**
 * Lectura segura de localStorage (compatible con SSR y navegadores restringidos).
 */
function safeLocalStorageGet(key) {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function isOutgoingPaymentWatchActive() {
  const raw = safeLocalStorageGet(PENDING_WATCH_KEY);
  if (!raw) return false;
  const ts = Number(raw);
  if (!Number.isFinite(ts) || ts <= 0 || Date.now() - ts > PENDING_WATCH_TTL_MS) {
    try { window.localStorage?.removeItem?.(PENDING_WATCH_KEY); } catch { /* noop */ }
    return false;
  }
  return true;
}

/**
 * Determina si existe una firma activa en curso para nunca interrumpirla.
 */
function isSignatureModalActive() {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-priority="signature"]'));
}

/**
 * Evita duplicar el flujo si el comprobante o el modal de calificación de
 * publication-detail.js ya están visibles en el DOM.
 */
function isLegacyRatingOrReceiptVisible() {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('[data-modal="payment-receipt"]')) return true;
  const legacyRating = document.getElementById('ratingModal');
  if (!legacyRating) return false;
  const inlineDisplay = legacyRating.style?.display;
  if (inlineDisplay === 'flex' || inlineDisplay === 'block') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    return window.getComputedStyle(legacyRating).display !== 'none';
  }
  return false;
}

/**
 * Clave canónica por par (publicationId, counterpartyUsername) alineada con
 * la restricción SQL (publication_id, rater, ratee). Permite deduplicar compras
 * repetidas en la misma publicación sin pedir una segunda calificación.
 */
function ratingPairKey(item) {
  const pubId = String(item?.publicationId ?? '').trim();
  const counterparty = String(item?.counterpartyUsername ?? '').trim().toLowerCase();
  return `${pubId}:${counterparty}`;
}

/**
 * Construye una ruta segura de regreso al inicio de sesión (solo misma origin/path).
 */
function buildLoginUrl() {
  if (typeof window === 'undefined' || !window.location) return '/login';
  const returnTo = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
  return `/login?returnTo=${returnTo}`;
}

/**
 * Normaliza un ítem recibido de GET /api/me/operations/pending-ratings
 * y descarta entradas incompletas que no podrían calificarse.
 */
function normalizePendingItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const publicationId = raw.publicationId ?? raw.publication_id ?? null;
  const counterpartyUsername = String(raw.counterpartyUsername ?? raw.counterparty_username ?? '').trim();
  const role = raw.role === 'payee' ? 'payee' : 'payer';
  const id = String(raw.id ?? raw.operationId ?? raw.operation_id ?? `${role}:${publicationId}:${counterpartyUsername}`);

  if (!publicationId || !counterpartyUsername) return null;

  const item = {
    id,
    publicationId,
    role,
    counterpartyUsername,
    concept: raw.concept ?? raw.title ?? null,
    amount: raw.amount ?? null,
    fee: raw.fee ?? null,
    total: raw.total ?? null,
    blueUsed: raw.blueUsed ?? raw.blue_used ?? null,
    redAssumed: raw.redAssumed ?? raw.red_assumed ?? null,
    durationDays: raw.durationDays ?? raw.duration_days ?? null,
    amortizedBlue: raw.amortizedBlue ?? raw.amortized_blue ?? null,
    reference: raw.reference ?? raw.operationId ?? raw.operation_id ?? null
  };
  return { ...item, pairKey: ratingPairKey(item) };
}

/**
 * Deduplica una lista normalizada por clave canónica de par, conservando el
 * primer elemento válido encontrado.
 */
function dedupeByPairKey(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item || seen.has(item.pairKey)) continue;
    seen.add(item.pairKey);
    result.push(item);
  }
  return result;
}

/**
 * Extrae una clave estable para deduplicar la cola local y evitar re-encolar
 * operaciones que el usuario ya calificó en esta sesión.
 */
function getPositiveNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Parsea la cabecera HTTP Retry-After (segundos numéricos o fecha HTTP) con
 * respaldo seguro (60 s) y tope máximo (300 s).
 */
function parseRetryAfterMs(headerValue, fallbackMs = RATE_LIMIT_FALLBACK_MS, maxMs = RATE_LIMIT_MAX_MS) {
  if (typeof headerValue !== 'string') return fallbackMs;
  const trimmed = headerValue.trim();
  if (!trimmed) return fallbackMs;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    if (!Number.isFinite(ms) || ms <= 0) return fallbackMs;
    return Math.min(Math.max(ms, 1000), maxMs);
  }
  const targetDate = Date.parse(trimmed);
  if (!Number.isFinite(targetDate)) return fallbackMs;
  const diff = targetDate - Date.now();
  if (diff <= 0) return fallbackMs;
  return Math.min(Math.max(Math.ceil(diff), 1000), maxMs);
}

/**
 * Modal global que recuerda al usuario (pagador o receptor) calificar un pago
 * confirmado antes de continuar. No incluye botón de cierre ni permite cerrar
 * con Escape o clic en el fondo.
 */
export default function PendingRatingModal({ onRated, requestTimeoutMs, initialItem = null, initialStep = 'receipt', standalone = false }) {
  const getTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : GET_TIMEOUT_MS;
  const postTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : POST_TIMEOUT_MS;

  const [queue, setQueue] = useState(() => {
    const seeded = initialItem ? normalizePendingItem(initialItem) : null;
    return seeded ? [seeded] : [];
  });
  const [step, setStep] = useState(initialStep === 'rate' ? 'rate' : 'receipt'); // 'receipt' | 'rate'
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [blockedByDom, setBlockedByDom] = useState(false);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);

  // Conjunto de pares (publicationId, counterpartyUsername) ya calificados en esta pestaña.
  const ratedPairsRef = useRef(new Set());
  const sessionExpiredRef = useRef(false);
  const nextPollAtRef = useRef(0);
  const postCooldownUntilRef = useRef(0);
  const onRatedRef = useRef(onRated);
  onRatedRef.current = onRated;
  const submittingRef = useRef(false);
  const primaryActionRef = useRef(null);
  const fetchInFlightRef = useRef(false);
  const queuedRefetchRef = useRef(false);
  const getAbortRef = useRef(null);
  const postAbortRef = useRef(null);
  const unmountedRef = useRef(false);

  // Abortar peticiones en curso al desmontar para evitar actualizaciones sobre componente desmontado.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      getAbortRef.current?.abort();
      postAbortRef.current?.abort();
    };
  }, []);

  // Contador regresivo visible mientras exista un bloqueo temporal por HTTP 429 Retry-After.
  useEffect(() => {
    if (cooldownSeconds <= 0) return undefined;
    const timer = window.setInterval(() => {
      const remaining = Math.ceil((postCooldownUntilRef.current - Date.now()) / 1000);
      if (remaining <= 0) {
        postCooldownUntilRef.current = 0;
        setCooldownSeconds(0);
      } else {
        setCooldownSeconds(remaining);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds > 0]);

  const activeItem = queue.length > 0 ? queue[0] : null;
  const shouldShow = Boolean(activeItem) && !blockedByDom;

  // Respetar firmas activas y evitar duplicar modales legados en publication-detail.js.
  useEffect(() => {
    if (!activeItem) {
      setBlockedByDom(false);
      return undefined;
    }
    const checkDomGates = () => {
      setBlockedByDom(isSignatureModalActive() || isLegacyRatingOrReceiptVisible());
    };
    checkDomGates();
    const timer = window.setInterval(checkDomGates, DOM_GATE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [activeItem]);

  // Al cambiar el par activo o volver visible, reiniciar el formulario respetando initialStep en modo standalone.
  useEffect(() => {
    if (!activeItem) return;
    setStep(standalone && initialStep === 'rate' ? 'rate' : 'receipt');
    setRating(0);
    setComment('');
    setErrorMsg('');
    setIsSubmitting(false);
    submittingRef.current = false;
  }, [activeItem?.pairKey, standalone, initialStep]);

  // Llevar el foco al botón principal al mostrar el diálogo o cambiar de paso (a11y).
  useEffect(() => {
    if (!shouldShow || !primaryActionRef.current) return;
    primaryActionRef.current.focus();
  }, [shouldShow, activeItem?.pairKey, step]);

  // Interceptar Escape para impedir cerrar el modal antes de enviar la calificación.
  useEffect(() => {
    if (!shouldShow) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [shouldShow]);

  // Consulta segura y fail-closed de pagos pendientes de calificar con timeout explícito.
  const fetchPendingRatings = useCallback(async ({ ignoreBackoff = false } = {}) => {
    if (standalone || sessionExpiredRef.current || unmountedRef.current) {
      return { status: 'skipped', ok: false, items: null };
    }
    if (!ignoreBackoff && Date.now() < nextPollAtRef.current) {
      return { status: 'skipped', ok: false, items: null };
    }
    if (fetchInFlightRef.current) {
      // Si un evento de pago confirmado llega mientras hay un GET en curso,
      // encolar una única re-consulta inmediata al finalizar (sin romper 429).
      queuedRefetchRef.current = true;
      return { status: 'skipped', ok: false, items: null };
    }

    const token = safeLocalStorageGet('token');
    if (!token) return { status: 'skipped', ok: false, items: null };

    const apiBase = getApiUrl();
    if (!apiBase) return { status: 'skipped', ok: false, items: null };

    fetchInFlightRef.current = true;
    const controller = new AbortController();
    getAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), getTimeoutMs);

    try {
      const response = await fetch(`${apiBase}/api/me/operations/pending-ratings`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`
        }
      });

      if (unmountedRef.current) return { status: 'aborted', ok: false, items: null };

      if (response.status === 401) {
        // Sesión vencida: nunca dejar atrapado al usuario en un modal bloqueante.
        sessionExpiredRef.current = true;
        setQueue([]);
        return { status: 'unauthorized', ok: false, items: null };
      }

      if (response.status === 429) {
        // Respetar Retry-After para no saturar el servidor.
        const retryMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        nextPollAtRef.current = Math.max(nextPollAtRef.current, Date.now() + retryMs);
        return { status: 'rate_limited', ok: false, items: null, retryMs };
      }

      if (!response.ok) return { status: 'error', ok: false, items: null };

      // Fail-closed: nunca tratar JSON truncado/inválido, success !== true o items no-array como [].
      let payload;
      try {
        payload = await response.json();
      } catch {
        return { status: 'error', ok: false, items: null };
      }

      if (!payload || typeof payload !== 'object' || payload.success !== true || !Array.isArray(payload.items)) {
        return { status: 'error', ok: false, items: null };
      }

      const rawNormalized = [];
      for (const raw of payload.items) {
        const item = normalizePendingItem(raw);
        if (!item) {
          // Fila corrupta/incompleta: ignorar toda la respuesta sin vaciar la cola ni asumir calificación.
          return { status: 'error', ok: false, items: null };
        }
        rawNormalized.push(item);
      }

      const normalized = dedupeByPairKey(
        rawNormalized.filter((item) => !ratedPairsRef.current.has(item.pairKey))
      );

      if (!unmountedRef.current) {
        if (normalized.length > 0) {
          try { window.localStorage?.removeItem?.(PENDING_WATCH_KEY); } catch { /* noop */ }
        }
        setQueue((prev) => {
          const normalizedPairs = new Set(normalized.map((item) => item.pairKey));
          // Conservar SIEMPRE el par activo y su borrador aunque no venga en la página devuelta
          // (ej. si salió de los primeros 20 o llegó items: []). Solo se cierra por contrato explícito
          // de POST /rate, por GET /rating-status { success: true, rated: true } o por 401.
          const active = prev[0] && !ratedPairsRef.current.has(prev[0].pairKey) ? prev[0] : null;
          const retainedRest = prev.slice(1).filter(
            (item) => normalizedPairs.has(item.pairKey) && !ratedPairsRef.current.has(item.pairKey)
          );
          const retained = active ? [active, ...retainedRest] : retainedRest;
          const retainedPairs = new Set(retained.map((item) => item.pairKey));
          const added = normalized.filter((item) => !retainedPairs.has(item.pairKey));
          if (retained.length === prev.length && added.length === 0) return prev;
          return [...retained, ...added];
        });
      }

      return { status: 'ok', ok: true, items: normalized };
    } catch {
      // Fallo de red o timeout transitorio: conservar la cola intacta (fail-closed).
      return { status: 'error', ok: false, items: null };
    } finally {
      window.clearTimeout(timeoutId);
      if (getAbortRef.current === controller) getAbortRef.current = null;
      fetchInFlightRef.current = false;
      if (queuedRefetchRef.current && !unmountedRef.current && !sessionExpiredRef.current && Date.now() >= nextPollAtRef.current) {
        queuedRefetchRef.current = false;
        void fetchPendingRatings();
      } else {
        queuedRefetchRef.current = false;
      }
    }
  }, [getTimeoutMs, standalone]);

  // Reconciliación explícita sin límite de página para un par puntual tras POST incierto.
  const fetchRatingStatus = useCallback(async (publicationId, counterpartyUsername) => {
    if (sessionExpiredRef.current || unmountedRef.current) {
      return { status: 'skipped' };
    }

    const token = safeLocalStorageGet('token');
    if (!token) return { status: 'unauthorized' };

    const apiBase = getApiUrl();
    if (!apiBase) return { status: 'error' };

    const query = `publicationId=${encodeURIComponent(String(publicationId))}&counterparty=${encodeURIComponent(String(counterpartyUsername))}`;
    const controller = new AbortController();
    getAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), getTimeoutMs);

    try {
      const response = await fetch(`${apiBase}/api/me/operations/rating-status?${query}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`
        }
      });

      if (unmountedRef.current) return { status: 'aborted' };

      if (response.status === 401) {
        sessionExpiredRef.current = true;
        return { status: 'unauthorized' };
      }

      if (response.status === 429) {
        const retryMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        return { status: 'rate_limited', retryMs };
      }

      if (!response.ok) return { status: 'error' };

      let data;
      try {
        data = await response.json();
      } catch {
        return { status: 'error' };
      }

      if (!data || typeof data !== 'object' || data.success !== true || typeof data.rated !== 'boolean') {
        return { status: 'error' };
      }

      return { status: 'ok', rated: data.rated };
    } catch {
      return { status: 'error' };
    } finally {
      window.clearTimeout(timeoutId);
      if (getAbortRef.current === controller) getAbortRef.current = null;
    }
  }, [getTimeoutMs]);

  // Polling reactivo: inmediato ante eventos de pago confirmado, cada 4 s con pago en vuelo y cada 15 s en reposo.
  useEffect(() => {
    if (standalone || typeof window === 'undefined' || !safeLocalStorageGet('token')) return undefined;

    fetchPendingRatings();

    let timerId = null;
    const scheduleNext = () => {
      if (timerId) window.clearTimeout(timerId);
      const delay = isOutgoingPaymentWatchActive() ? FAST_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
      timerId = window.setTimeout(() => {
        if (typeof document === 'undefined' || !document.hidden) {
          fetchPendingRatings();
        }
        scheduleNext();
      }, delay);
    };
    scheduleNext();

    const triggerRespectingBackoff = () => {
      // Respeta siempre Retry-After (429) ante eventos, foco o cambios de pestaña.
      fetchPendingRatings();
      scheduleNext();
    };
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        triggerRespectingBackoff();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', triggerRespectingBackoff);
    window.addEventListener('winton:incoming-payment-confirmed', triggerRespectingBackoff);
    window.addEventListener('winton:outgoing-payment-settled', triggerRespectingBackoff);
    window.addEventListener('winton:outgoing-payment-started', scheduleNext);

    return () => {
      if (timerId) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', triggerRespectingBackoff);
      window.removeEventListener('winton:incoming-payment-confirmed', triggerRespectingBackoff);
      window.removeEventListener('winton:outgoing-payment-settled', triggerRespectingBackoff);
      window.removeEventListener('winton:outgoing-payment-started', scheduleNext);
    };
  }, [fetchPendingRatings, standalone]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!activeItem || rating < 1 || rating > 5 || submittingRef.current) return;
    // Bloquear envíos repetidos mientras siga vigente la espera de Retry-After.
    if (Date.now() < postCooldownUntilRef.current) return;

    const token = safeLocalStorageGet('token');
    const raterUsername = safeLocalStorageGet('username');
    if (!token || !raterUsername) {
      sessionExpiredRef.current = true;
      setQueue([]);
      setSessionExpiredNotice(true);
      return;
    }

    const activePairKey = activeItem.pairKey;
    const apiBase = getApiUrl();
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMsg('');

    const controller = new AbortController();
    postAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), postTimeoutMs);

    try {
      const response = await fetch(`${apiBase}/rate`, {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          publication_id: activeItem.publicationId,
          rater_username: raterUsername,
          ratee_username: activeItem.counterpartyUsername,
          rating,
          comment: comment.trim() || null
        })
      });

      let data = null;
      let jsonParseFailed = false;
      try {
        data = await response.json();
      } catch {
        jsonParseFailed = true;
      }
      if (unmountedRef.current) return;

      if (response.status === 401) {
        // Sesión vencida: liberar el modal bloqueante y ofrecer volver a iniciar sesión.
        sessionExpiredRef.current = true;
        setQueue([]);
        setStep('receipt');
        setRating(0);
        setComment('');
        setErrorMsg('');
        setSessionExpiredNotice(true);
        return;
      }

      if (response.status === 409) {
        // Duplicado confirmado inmediato únicamente con el contrato explícito del servidor.
        if (!jsonParseFailed && data?.success === false && data?.code === 'RATING_ALREADY_SUBMITTED') {
          ratedPairsRef.current.add(activePairKey);
          setQueue((prev) => prev.filter((item) => item.pairKey !== activePairKey));
          setStep('receipt');
          setRating(0);
          setComment('');
          setErrorMsg('');
          void fetchPendingRatings({ ignoreBackoff: true });
          try { window.dispatchEvent(new CustomEvent('winton:rating-submitted')); } catch { /* noop */ }
          if (typeof onRatedRef.current === 'function') {
            onRatedRef.current();
          }
          return;
        }
        // Cualquier 409 ambiguo o sin código explícito debe conciliarse vía GET /rating-status.
        throw new Error('uncertain_post_response');
      }

      if (response.status === 429) {
        const retryMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        const seconds = Math.max(1, Math.ceil(retryMs / 1000));
        const until = Date.now() + retryMs;
        postCooldownUntilRef.current = until;
        nextPollAtRef.current = Math.max(nextPollAtRef.current, until);
        setCooldownSeconds(seconds);
        setErrorMsg('');
        return;
      }

      // Guardado confirmado inmediato únicamente con el contrato explícito:
      // 201 + { success: true, rated: true, code: 'RATING_SAVED' }.
      if (
        response.status === 201
        && !jsonParseFailed
        && data?.success === true
        && data?.rated === true
        && data?.code === 'RATING_SAVED'
      ) {
        ratedPairsRef.current.add(activePairKey);
        setQueue((prev) => prev.filter((item) => item.pairKey !== activePairKey));
        setStep('receipt');
        setRating(0);
        setComment('');
        setErrorMsg('');

        try { window.dispatchEvent(new CustomEvent('winton:rating-submitted')); } catch { /* noop */ }
        if (typeof onRatedRef.current === 'function') {
          onRatedRef.current();
        }
        return;
      }

      // Cualquier otra respuesta 2xx ambigua (200 {}, null, cuerpo inesperado, JSON truncado)
      // debe conciliarse explícitamente con GET /api/me/operations/rating-status.
      if (response.ok) {
        throw new Error('uncertain_post_response');
      }

      if (response.status === 400) {
        void fetchPendingRatings({ ignoreBackoff: true });
      }
      setErrorMsg('No pudimos guardar tu calificación ahora. Intenta de nuevo.');
      return;
    } catch {
      // Resultado incierto (timeout, red caída o respuesta truncada): conservar estrellas y comentario,
      // no reenviar POST automáticamente y reconciliar con GET /api/me/operations/rating-status.
      if (unmountedRef.current) return;
      window.clearTimeout(timeoutId);
      const check = await fetchRatingStatus(activeItem.publicationId, activeItem.counterpartyUsername);
      if (unmountedRef.current) return;

      if (check?.status === 'unauthorized') {
        sessionExpiredRef.current = true;
        setQueue([]);
        setSessionExpiredNotice(true);
        return;
      }

      if (check?.status === 'rate_limited') {
        const retryMs = check.retryMs || RATE_LIMIT_FALLBACK_MS;
        const seconds = Math.max(1, Math.ceil(retryMs / 1000));
        const until = Date.now() + retryMs;
        postCooldownUntilRef.current = until;
        nextPollAtRef.current = Math.max(nextPollAtRef.current, until);
        setCooldownSeconds(seconds);
        setErrorMsg('');
        return;
      }

      if (check?.status === 'ok' && check.rated === true) {
        // Confirmación explícita del servidor: la calificación sí se guardó.
        ratedPairsRef.current.add(activePairKey);
        setQueue((prev) => prev.filter((item) => item.pairKey !== activePairKey));
        setStep('receipt');
        setRating(0);
        setComment('');
        setErrorMsg('');
        try { window.dispatchEvent(new CustomEvent('winton:rating-submitted')); } catch { /* noop */ }
        if (typeof onRatedRef.current === 'function') {
          onRatedRef.current();
        }
        return;
      }

      if (check?.status === 'ok' && check.rated === false) {
        setErrorMsg('No pudimos confirmar que se guardara tu calificación. Puedes intentarlo de nuevo.');
        return;
      }

      // Fail-closed ante respuesta incompleta, JSON inválido, timeout o error de red en rating-status.
      setErrorMsg('No pudimos verificar si tu calificación se guardó. Intenta de nuevo en unos momentos.');
    } finally {
      window.clearTimeout(timeoutId);
      if (postAbortRef.current === controller) postAbortRef.current = null;
      submittingRef.current = false;
      if (!unmountedRef.current) setIsSubmitting(false);
    }
  };

  if (sessionExpiredNotice && !shouldShow) {
    return (
      <div className={styles.backdrop} data-modal="pending-rating-session-expired">
        <section
          className={styles.dialog}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="pending-rating-session-title"
        >
          <div className={styles.header}>
            <span className={styles.headerIcon} aria-hidden="true">🔒</span>
            <h2 id="pending-rating-session-title" className={styles.title}>
              Tu sesión venció
            </h2>
          </div>
          <p className={styles.subtitle}>
            Inicia sesión de nuevo para continuar. Tus datos están seguros.
          </p>
          <div className={styles.actions}>
            <a
              className={styles.primaryButton}
              href={buildLoginUrl()}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none' }}
            >
              Iniciar sesión
            </a>
          </div>
        </section>
      </div>
    );
  }

  if (!shouldShow || !activeItem) return null;

  const isPayee = activeItem.role === 'payee';
  const titleId = 'pending-rating-modal-title';
  const refShort = activeItem.reference ? String(activeItem.reference).slice(0, 8) : null;
  const feeValue = getPositiveNumber(activeItem.fee);
  const blueUsedValue = getPositiveNumber(activeItem.blueUsed);
  const redAssumedValue = getPositiveNumber(activeItem.redAssumed);
  const durationDaysValue = getPositiveNumber(activeItem.durationDays);
  const amortizedBlueValue = getPositiveNumber(activeItem.amortizedBlue);

  return (
    <div
      className={styles.backdrop}
      data-modal="pending-rating"
      onClick={(event) => {
        // Bloquear cierre al tocar el fondo.
        event.stopPropagation();
      }}
    >
      <section
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className={styles.header}>
          <span className={styles.headerIcon} aria-hidden="true">
            {step === 'receipt' ? '✅' : '⭐'}
          </span>
          <h2 id={titleId} className={styles.title}>
            {step === 'receipt'
              ? (isPayee ? '¡Cobro confirmado!' : '¡Pago confirmado!')
              : `Calificar a @${activeItem.counterpartyUsername}`}
          </h2>
        </div>

        {step === 'receipt' ? (
          <>
            <div className={styles.receiptCard}>
              {activeItem.concept && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>Concepto:</strong>
                  <span className={styles.receiptValue}>{String(activeItem.concept)}</span>
                </p>
              )}
              <p className={styles.receiptRow}>
                <strong className={styles.receiptLabel}>{isPayee ? 'Pagador:' : 'Destinatario:'}</strong>
                <span className={styles.receiptValue}>@{activeItem.counterpartyUsername}</span>
              </p>
              {activeItem.amount !== null && activeItem.amount !== undefined && activeItem.amount !== '' && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>{isPayee ? 'Importe recibido:' : 'Importe enviado:'}</strong>
                  <span className={`${styles.receiptValue} ${styles.receiptValueHighlight}`}>
                    {String(activeItem.amount)} BLUE
                  </span>
                </p>
              )}
              {feeValue !== null && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>Comisión de plataforma:</strong>
                  <span className={styles.receiptValue}>{String(activeItem.fee)} BLUE</span>
                </p>
              )}
              {!isPayee && activeItem.total !== null && activeItem.total !== undefined && activeItem.total !== '' && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>Total de la operación:</strong>
                  <span className={styles.receiptValue}>{String(activeItem.total)} BLUE</span>
                </p>
              )}
              {!isPayee && blueUsedValue !== null && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>BLUE utilizado:</strong>
                  <span className={styles.receiptValue}>{String(activeItem.blueUsed)} BLUE</span>
                </p>
              )}
              {!isPayee && redAssumedValue !== null && (
                <>
                  <p className={styles.receiptRow}>
                    <strong className={styles.receiptLabel}>Compromiso RED nuevo:</strong>
                    <span className={styles.receiptValue}>{String(activeItem.redAssumed)} RED</span>
                  </p>
                  {durationDaysValue !== null && (
                    <p className={styles.receiptRow}>
                      <strong className={styles.receiptLabel}>Plazo del compromiso:</strong>
                      <span className={styles.receiptValue}>{durationDaysValue} días desde confirmación</span>
                    </p>
                  )}
                </>
              )}
              {amortizedBlueValue !== null && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>Amortización aplicada:</strong>
                  <span className={styles.receiptValue}>{String(activeItem.amortizedBlue)} BLUE</span>
                </p>
              )}
              {refShort && (
                <p className={styles.receiptRow}>
                  <strong className={styles.receiptLabel}>Referencia:</strong>
                  <span className={styles.receiptValue}>{refShort}</span>
                </p>
              )}
            </div>

            <p className={styles.promptNote}>⭐ Cuéntanos cómo te fue para continuar.</p>

            <div className={styles.actions}>
              <button
                ref={primaryActionRef}
                type="button"
                className={styles.primaryButton}
                onClick={() => setStep('rate')}
              >
                ⭐ Calificar a @{activeItem.counterpartyUsername}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleSubmit} noValidate>
            <p className={styles.subtitle}>
              Elige de 1 a 5 estrellas para contar cómo fue tu experiencia.
            </p>

            <div className={styles.starsGroup} role="group" aria-label="Calificación en estrellas">
              {[1, 2, 3, 4, 5].map((star) => {
                const selected = star <= rating;
                const label = star === 1
                  ? '1 estrella: Muy mal'
                  : `${star} estrellas: ${STAR_LABELS[star]}`;
                return (
                  <button
                    key={star}
                    ref={star === 1 ? primaryActionRef : undefined}
                    type="button"
                    className={`${styles.starButton} ${selected ? styles.starButtonActive : ''}`}
                    aria-label={label}
                    aria-pressed={rating === star}
                    disabled={isSubmitting}
                    onClick={() => {
                      setRating(star);
                      if (errorMsg) setErrorMsg('');
                    }}
                  >
                    {selected ? '★' : '☆'}
                  </button>
                );
              })}
            </div>

            <p className={styles.selectedHint} aria-live="polite">
              {rating > 0 ? `${rating} de 5 · ${STAR_LABELS[rating]}` : 'Toca una estrella para continuar'}
            </p>

            <label className={styles.fieldLabel} htmlFor="pending-rating-comment">
              Comentario (opcional)
            </label>
            <textarea
              id="pending-rating-comment"
              className={styles.textarea}
              maxLength={COMMENT_MAX_LENGTH}
              value={comment}
              disabled={isSubmitting}
              placeholder="Escribe una nota breve si quieres…"
              onChange={(event) => setComment(event.target.value)}
            />
            <p className={styles.charCount}>
              {comment.length}/{COMMENT_MAX_LENGTH}
            </p>

            {(cooldownSeconds > 0 || errorMsg) && (
              <div className={styles.errorBox} role="alert">
                {cooldownSeconds > 0
                  ? `Demasiados intentos seguidos. Espera ${cooldownSeconds} s para volver a intentar.`
                  : errorMsg}
              </div>
            )}

            <div className={styles.actions}>
              <button
                type="submit"
                className={styles.primaryButton}
                disabled={rating < 1 || isSubmitting || cooldownSeconds > 0}
                aria-busy={isSubmitting}
              >
                {isSubmitting
                  ? 'Enviando calificación…'
                  : cooldownSeconds > 0
                    ? `Espera ${cooldownSeconds} s…`
                    : 'Enviar calificación'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
