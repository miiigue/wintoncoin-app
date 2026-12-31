import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getApiUrl } from '../modules/config.js';
import './OperationAuthorization.css';

// Solo informativo. Nunca sumar estos importes al saldo disponible ni habilitar gastos anticipados.
const DISMISSED_PREFIX = 'winton-incoming-dismissed:';

// La liquidación interna puede preceder la autorización comercial de entrega.
function deliveryStage(item) {
  if (item.deliveryState === undefined) return item.settled ? 'confirmed' : 'verifying';
  if (item.deliveryState === 'review') return 'review';
  if (item.deliveryState === 'waiting') return 'verifying';
  if (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(String(item.amount)) || !/[1-9]/.test(String(item.amount))) return 'recheck';
  if (item.deliveryState === 'authorized') return 'authorized';
  if (item.deliveryState === 'confirmed' && item.settled) return 'confirmed';
  return 'recheck';
}

const notices = {
  verifying: {
    title: 'Pago en camino', icon: '⏳',
    message: 'Espera la confirmación antes de entregar tu producto o servicio.'
  },
  authorized: {
    title: 'Pago recibido', icon: '🟢',
    message: ''
  },
  confirmed: {
    title: '¡Cobro confirmado!', icon: '✅',
    message: 'El pago ya se registró en tu cuenta. Consulta tu billetera para ver cuánto puedes usar.'
  },
  review: {
    title: 'Reclamo abierto', icon: '⚠️',
    message: 'WintonCoin está revisando este cobro. Si aún no entregaste el producto o servicio, espera la resolución. Si ya lo entregaste, conserva la referencia.'
  },
  recheck: {
    title: 'Pago en verificación adicional', icon: '⚠️',
    message: 'No pudimos verificar el estado actual del pago. Si aún no entregaste el producto o servicio, espera la confirmación.'
  }
};

function safeStorageGet(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function safeStorageSet(key, value) {
  try { sessionStorage.setItem(key, value); } catch { /* noop */ }
}
function dismissedKey(id, stage) {
  return `${DISMISSED_PREFIX}${id}:${stage}`;
}
function bannerDismissedKey(id, stage) {
  return `${DISMISSED_PREFIX}${id}:${stage}:banner`;
}
function isSignatureModalActive() {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-priority="signature"]'));
}

export default function IncomingPayments({ onChange, testStreamUrl }) {
  const [items, setItems] = useState([]);
  // Cola de avisos por mostrar (un modal a la vez, nunca tapa firmas activas).
  const [queue, setQueue] = useState([]);
  const [activeModal, setActiveModal] = useState(null);
  const [deferForSignature, setDeferForSignature] = useState(false);
  const [dismissedBanners, setDismissedBanners] = useState({});
  const [bannerSlot, setBannerSlot] = useState(null);

  useEffect(() => {
    const syncSlot = () => {
      const slot = typeof document !== 'undefined' ? document.getElementById('incoming-payment-banner-slot') : null;
      setBannerSlot(prev => (prev === slot ? prev : slot));
    };
    syncSlot();
    const observer = typeof window !== 'undefined' && typeof window.MutationObserver === 'function'
      ? new window.MutationObserver(syncSlot)
      : null;
    if (observer && document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    return () => observer?.disconnect();
  }, []);

  const update = useRef(onChange);
  update.current = onChange;
  const activeModalRef = useRef(null);
  activeModalRef.current = activeModal;
  const closeButtonRef = useRef(null);
  const emittedConfirmedIdsRef = useRef(new Set());

  // Mover el foco al botón de cierre explícito al abrir el modal para accesibilidad por teclado.
  useEffect(() => {
    if (activeModal && !deferForSignature && closeButtonRef.current) {
      closeButtonRef.current.focus();
    }
  }, [activeModal?.id, activeModal?.stage, deferForSignature]);

  // Si hay una firma activa en curso, esperar a que termine antes de mostrar el modal del receptor.
  useEffect(() => {
    if (!activeModal && queue.length === 0) return;
    const syncSignatureGate = () => {
      const blocked = isSignatureModalActive();
      setDeferForSignature(blocked);
      if (!blocked && !activeModalRef.current && queue.length > 0) {
        setActiveModal(queue[0]);
        setQueue(prev => prev.slice(1));
      }
    };
    syncSignatureGate();
    const interval = setInterval(syncSignatureGate, 400);
    return () => clearInterval(interval);
  }, [activeModal, queue]);

  // Procesar actualizaciones de items del stream sin duplicar aperturas ni desaparecer automáticamente.
  const applyStreamItems = useRef(null);
  applyStreamItems.current = (incomingList) => {
    const byId = new Map(incomingList.map(item => [item.id, item]));

    // 1. Si el modal ya está abierto, actualizar su contenido en sitio (sin cerrarlo jamás automáticamente).
    const current = activeModalRef.current;
    if (current) {
      const match = byId.get(current.id);
      if (match && (current.stage !== 'confirmed' || match.stage === 'review')) {
        const nextStage = match.stage;
        if (current.stage !== nextStage || current.amount !== match.amount || current.payer !== match.payer || current.concept !== match.concept) {
          setActiveModal({ ...match, stage: nextStage });
        }
      } else if (current.stage === 'verifying' || current.stage === 'authorized') {
        // Si el recibo desapareció antes de liquidarse (ej. reorg), avisar claramente sin marcar como pagado.
        setActiveModal({ ...current, stage: 'recheck' });
      }
    }

    // 2. Encolar nuevos avisos que el usuario aún no haya cerrado explícitamente en esta etapa.
    setQueue(prevQueue => {
      const nextQueue = prevQueue.filter(q => q.stage === 'confirmed' || q.stage === 'review' || byId.has(q.id)).map(q => {
        const match = byId.get(q.id);
        return match || q;
      });
      const existingIds = new Set([
        ...(current ? [current.id] : []),
        ...nextQueue.map(q => q.id)
      ]);
      for (const item of incomingList) {
        const stage = item.stage;
        if (existingIds.has(item.id)) continue;
        if (stage !== 'review' && safeStorageGet(dismissedKey(item.id, 'confirmed')) === '1') continue;
        if (safeStorageGet(dismissedKey(item.id, stage)) === '1') continue;
        nextQueue.push({ ...item, stage });
        existingIds.add(item.id);
      }
      return nextQueue;
    });
  };

  useEffect(() => {
    let url;
    const token = localStorage.getItem('token');
    if (!token) return;
    if (testStreamUrl) {
      url = new URL(testStreamUrl, window.location.origin);
      if (url.origin !== window.location.origin || url.hostname !== '127.0.0.1') return;
    } else {
      if (!['demo.wintoncoin.com', 'www.demo.wintoncoin.com'].includes(window.location.hostname)) return;
      url = new URL('/api/me/operations/incoming-payments', getApiUrl());
      if (url.origin !== 'https://wintoncoin-backend-demo.onrender.com') return;
    }

    const confirmed = new Map();
    let timer, controller, expiry, previous = '', delay = 2000;
    function stop(reset = false) {
      clearTimeout(timer);
      clearTimeout(expiry);
      controller?.abort();
      setItems([]);
      if (reset || localStorage.getItem('token') !== token) {
        setQueue([]);
        setActiveModal(null);
      } else {
        applyStreamItems.current?.([]);
      }
    }
    async function connect() {
      if (document.hidden || localStorage.getItem('token') !== token) return;
      controller = new AbortController();
      const { signal } = controller;
      const started = Date.now();
      let renewed = false;
      const watchdog = () => {
        clearTimeout(expiry);
        expiry = setTimeout(() => { stop(); timer = setTimeout(connect, 3000); }, 25000);
      };
      watchdog();
      try {
        const res = await fetch(url, {
          headers: { Authorization: 'Bearer ' + token },
          signal,
          cache: 'no-store',
          redirect: 'error'
        });
        if (signal.aborted) return;
        if ([401, 403, 404].includes(res.status)) { stop(true); return; }
        if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) throw Error();
        const reader = res.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (done) {
            // Server renews the authenticated feed after 90s. Reopen a healthy
            // stream quickly, keeping backoff for short or broken connections.
            renewed = Date.now() - started >= 85000;
            break;
          }
          if (localStorage.getItem('token') !== token) { stop(); return; }
          watchdog();
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop();
          for (const frame of frames) {
            if (!frame.startsWith('data: ')) continue;
            let data = JSON.parse(frame.slice(6));
            if (!Array.isArray(data) || data.some(item => !item || typeof item.id !== 'string' || !item.id || typeof item.settled !== 'boolean')) throw Error();
            // Una instantánea retrasada no puede degradar un cobro ya liquidado.
            data = data.map(item => {
              const entry = { ...item, stage: deliveryStage(item) };
              if (entry.stage === 'review') confirmed.delete(item.id);
              if (entry.stage === 'confirmed') confirmed.set(item.id, entry);
              return confirmed.get(item.id) || entry;
            });
            while (confirmed.size > 512) confirmed.delete(confirmed.keys().next().value);
            delay = 2000;
            setItems(data);
            applyStreamItems.current?.(data);
            const confirmedIds = data.filter(item => item.stage === 'confirmed').map(item => item.id);
            const ids = confirmedIds.join(',');
            if (ids && previous !== ids) {
              update.current?.();
              const hasNewConfirmed = confirmedIds.some(id => !emittedConfirmedIdsRef.current.has(id));
              if (hasNewConfirmed) {
                for (const id of confirmedIds) emittedConfirmedIdsRef.current.add(id);
                while (emittedConfirmedIdsRef.current.size > 512) {
                  emittedConfirmedIdsRef.current.delete(emittedConfirmedIdsRef.current.keys().next().value);
                }
                window.dispatchEvent(new CustomEvent('winton:incoming-payment-confirmed'));
              }
            }
            previous = ids;
          }
        }
      } catch { /* Reconnect with backoff. A broken stream never confirms a payment. */ }
      if (!signal.aborted) {
        stop();
        timer = setTimeout(connect, renewed ? 150 + Math.random() * 350 : delay + Math.random() * 1000);
        delay = renewed ? 2000 : Math.min(30000, delay * 2);
      }
    }
    function visibility() { stop(); if (!document.hidden) void connect(); }
    function session(e) { if (!e.key || e.key === 'token') stop(true); }
    function offline() { stop(); }
    window.addEventListener('offline', offline);
    window.addEventListener('online', visibility);
    window.addEventListener('storage', session);
    document.addEventListener('visibilitychange', visibility);
    void connect();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', visibility);
      window.removeEventListener('storage', session);
      stop();
    };
  }, [testStreamUrl]);

  function handleExplicitClose() {
    if (!activeModal) return;
    const closedId = activeModal.id;
    const closedStage = activeModal.stage;
    if (closedStage !== 'recheck') {
      safeStorageSet(dismissedKey(closedId, closedStage), '1');
    }
    if (queue.length > 0 && !isSignatureModalActive()) {
      setActiveModal(queue[0]);
      setQueue(prev => prev.slice(1));
    } else {
      setActiveModal(null);
    }
    if (closedStage === 'confirmed' && !emittedConfirmedIdsRef.current.has(closedId)) {
      emittedConfirmedIdsRef.current.add(closedId);
      window.dispatchEvent(new CustomEvent('winton:incoming-payment-confirmed'));
    }
  }

  function handleDismissBanner(item) {
    if (!item) return;
    const key = bannerDismissedKey(item.id, item.stage);
    safeStorageSet(key, '1');
    setDismissedBanners(prev => ({ ...prev, [key]: true }));
  }

  const showModal = Boolean(activeModal && !deferForSignature);
  const notice = showModal ? notices[activeModal.stage] : null;
  // Evitar duplicar en el banner el mismo pago que ya se muestra en el modal abierto, y respetar cierre manual (×).
  const visibleAsideItems = items.filter(item => {
    if (showModal && item.id === activeModal.id) return false;
    const key = bannerDismissedKey(item.id, item.stage);
    return !dismissedBanners[key] && safeStorageGet(key) !== '1';
  });

  const bannerNode = visibleAsideItems.length > 0 ? (
    <aside
      role="status"
      aria-live="polite"
      style={{
        position: 'relative',
        zIndex: 5,
        boxSizing: 'border-box',
        width: bannerSlot ? '100%' : 'calc(100% - 24px)',
        maxWidth: bannerSlot ? '100%' : 520,
        margin: bannerSlot ? '10px auto 12px' : 'calc(68px + env(safe-area-inset-top, 0px)) auto 12px',
        background: 'linear-gradient(145deg, rgba(15, 35, 58, 0.88), rgba(10, 22, 38, 0.92))',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
        color: '#f1f5f9',
        border: '1px solid rgba(148, 163, 184, 0.22)',
        borderRadius: 14,
        padding: '8px 6px 9px 12px',
        boxShadow: '0 8px 22px rgba(2, 6, 23, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.06)',
        overflowWrap: 'break-word'
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {visibleAsideItems.map((item, idx) => {
          const isPositive = ['confirmed', 'authorized'].includes(item.stage);
          const accentColor = isPositive ? '#56efc0' : '#ffd17a';
          const pillBg = isPositive ? 'rgba(16, 185, 129, 0.14)' : 'rgba(245, 158, 11, 0.14)';
          const pillBorder = isPositive ? 'rgba(52, 211, 153, 0.30)' : 'rgba(251, 191, 36, 0.30)';
          const shortId = String(item.id).slice(0, 8);
          const showTitle = item.stage === 'authorized' ? 'Pago recibido' : notices[item.stage].title;

          return (
            <div
              key={item.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                paddingTop: idx > 0 ? 8 : 0,
                borderTop: idx > 0 ? '1px solid rgba(148, 163, 184, 0.14)' : 'none'
              }}
            >
              <div style={{ minWidth: 0, flex: '1 1 auto', textAlign: 'left' }}>
                {/* Línea 1: Pago recibido + importe + Ref. */}
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 6px' }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', whiteSpace: 'nowrap' }}>
                    {showTitle}
                  </span>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '1px 8px',
                      borderRadius: 999,
                      background: pillBg,
                      border: `1px solid ${pillBorder}`,
                      color: accentColor,
                      fontSize: '0.84rem',
                      fontWeight: 700,
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {item.stage === 'confirmed' ? '+' : ''}{item.amount} BLUE
                  </span>
                  <span style={{ fontSize: '0.76rem', whiteSpace: 'nowrap', color: '#94a3b8' }}>
                    Ref. {shortId}
                  </span>
                </div>

                {/* Línea 2: Remitente y concepto */}
                <div
                  style={{
                    marginTop: 3,
                    fontSize: '0.79rem',
                    lineHeight: 1.3,
                    color: '#cbd5e1',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                >
                  {item.payer && <span>De <strong style={{ color: '#f8fafc', fontWeight: 600 }}>@{item.payer}</strong></span>}
                  {item.payer && item.concept && <span aria-hidden="true" style={{ opacity: 0.45 }}> · </span>}
                  {item.concept && <span>{item.concept}</span>}
                </div>

                {['review', 'recheck'].includes(item.stage) && notices[item.stage].message && (
                  <small style={{ display: 'block', marginTop: 4, fontSize: '0.76rem', lineHeight: 1.35, color: '#e2e8f0' }}>
                    {notices[item.stage].message}
                  </small>
                )}
              </div>

              <button
                type="button"
                aria-label="Cerrar aviso"
                onClick={() => handleDismissBanner(item)}
                style={{
                  boxSizing: 'border-box',
                  width: 44,
                  height: 44,
                  minWidth: 44,
                  minHeight: 44,
                  maxWidth: 44,
                  padding: 0,
                  margin: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: '50%',
                  border: '1px solid transparent',
                  background: 'rgba(255, 255, 255, 0.05)',
                  color: '#cbd5e1',
                  fontSize: '1.35rem',
                  lineHeight: 1,
                  cursor: 'pointer',
                  flex: '0 0 44px',
                  touchAction: 'manipulation'
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
    </aside>
  ) : null;

  return (
    <>
      {bannerNode && (bannerSlot ? createPortal(bannerNode, bannerSlot) : bannerNode)}

      {showModal && (
        <div className="operation-backdrop" data-modal="incoming-payment" style={{paddingBottom: "max(16px, env(safe-area-inset-bottom))"}}>
          <section
            className="operation-dialog incoming-payment-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="incoming-payment-modal-title"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
              <span aria-hidden="true" style={{ fontSize: '1.75rem', lineHeight: 1 }}>
                {notice.icon}
              </span>
              <div style={{ minWidth: 0 }}>
                <h2 id="incoming-payment-modal-title" style={{ margin: 0, fontSize: '1.22rem', lineHeight: 1.3 }}>
                  {notice.title}
                </h2>
                {queue.length > 0 && (
                  <small style={{ color: '#94a3b8' }}>+{queue.length} aviso{queue.length > 1 ? 's' : ''} adicional{queue.length > 1 ? 'es' : ''} en cola</small>
                )}
              </div>
            </div>

            <div
              style={{
                background: ['confirmed','authorized'].includes(activeModal.stage) ? 'rgba(16, 185, 129, 0.12)' : 'rgba(56, 189, 248, 0.1)',
                border: ['confirmed','authorized'].includes(activeModal.stage) ? '1px solid rgba(16, 185, 129, 0.35)' : '1px solid rgba(56, 189, 248, 0.3)',
                borderRadius: 12,
                padding: '14px 16px',
                marginBottom: 14
              }}
            >
              <div style={{ fontSize: '1.4rem', fontWeight: 700, color: ['confirmed','authorized'].includes(activeModal.stage) ? '#56efc0' : '#ffd17a', marginBottom: 8 }}>
                {activeModal.stage === 'authorized' ? 'Importe neto · ' : ''}{activeModal.stage === 'confirmed' ? '+' : ''}{activeModal.amount} BLUE
              </div>
              {activeModal.payer && (
                <p style={{ margin: '4px 0', fontSize: '0.94rem' }}>
                  <strong>De:</strong> @{activeModal.payer}
                </p>
              )}
              {activeModal.concept && (
                <p style={{ margin: '4px 0', fontSize: '0.94rem' }}>
                  <strong>Concepto:</strong> {activeModal.concept}
                </p>
              )}
              <p style={{ margin: '4px 0', fontSize: '0.84rem', color: '#94a3b8' }}>
                <strong>Referencia:</strong> {String(activeModal.id).slice(0, 8)}
              </p>
            </div>

            {notice.message && (
              <p
                aria-live="polite"
                style={{
                  margin: '0 0 16px', fontSize: '0.94rem', lineHeight: 1.5,
                  color: ['confirmed', 'authorized'].includes(activeModal.stage) ? '#e2e8f0' : '#fde68a'
                }}
              >
                {notice.message}
              </p>
            )}

            <div className="operation-actions">
              <button
                ref={closeButtonRef}
                type="button"
                onClick={handleExplicitClose}
                style={{ minHeight: 44, fontWeight: 700, touchAction: 'manipulation' }}
              >
                {activeModal.stage === 'confirmed' ? 'Listo' : 'Cerrar'}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
