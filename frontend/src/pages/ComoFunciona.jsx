import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import EconomicDiagrams from '../components/admin/EconomicDiagrams.jsx';
import { getApiUrl } from '../modules/index.js';
import '../styles/admin-economic-rules.css';
import '../styles/how-it-works.css';

// ============================================================================
// [WINTONCOIN] - PÁGINA REACT: Cómo funciona (/como-funciona)
// ============================================================================
// Guía oficial del panel de usuario en lenguaje 100% cotidiano (sin tecnicismos,
// sin nombres de funciones ni variables internas, y sin las 4 tarjetas resumen).
//
// Estructura en 3 pestañas:
// 1. Economía visual (por defecto): 4 diagramas animados en español claro +
//    tarjeta compacta de seguridad.
// 2. Guías interactivas: 5 recorridos guiados + pasos "Si publicas" y "Si aceptas".
// 3. Videos: listado dinámico desde /api/academy/public con validación estricta
//    de ID de YouTube (Zero-Trust / Anti-XSS) y modal React accesible.
// ============================================================================

// Allowlist estricta para IDs de YouTube (previene inyección en URLs de iframe e imágenes)
const YOUTUBE_ID_PATTERN = /^[a-zA-Z0-9_-]{6,20}$/;

// Enlace oficial de reporte de seguridad preservado desde la vista anterior
const SECURITY_WHATSAPP_URL =
  'https://wa.me/5491133564109?text=REPORTE%20DE%20SEGURIDAD%0A%0A1.%20Nombre%20de%20usuario%20en%20WintonCoin%3A%0A%0A2.%20Detalla%20el%20problema%20que%20has%20visto%20aqui%3A%0A%0A';

// 5 recorridos interactivos del panel del usuario
const INTERACTIVE_TOURS = [
  {
    id: 'main',
    icon: '📱',
    title: 'Pantalla Principal',
    description: 'Mira qué hace cada botón de tu pantalla principal sin miedo a equivocarte.',
    href: '/contract_interaction.html?start_tour=true',
    tone: 'blue',
  },
  {
    id: 'wallet',
    icon: '👛',
    title: 'Billetera',
    description: 'Aprende a ver y usar tu saldo BLUE y tus compromisos RED.',
    href: '/contract_interaction.html?start_wallet_tour=true',
    tone: 'blue',
  },
  {
    id: 'amortize',
    icon: '✅',
    title: 'Cancelar Compromiso',
    description: 'Mira paso a paso cómo cancelar tu compromiso RED usando tus BLUE.',
    href: '/contract_interaction.html?start_burn_tour=true',
    tone: 'red',
  },
  {
    id: 'publish',
    icon: '📢',
    title: 'Crear Publicación',
    description: 'Conoce cómo publicar una tarea, compra, venta o solicitud de ayuda.',
    href: '/contract_interaction.html?start_publish_tour=true',
    tone: 'blue',
  },
  {
    id: 'task',
    icon: '📝',
    title: 'Detalle de Tarea',
    description: 'Descubre cómo revisar las condiciones y el avance de cada acuerdo.',
    href: '/contract_interaction.html?start_task_tour=true',
    tone: 'blue',
  },
];

// Pasos del camino "Si publicas"
const PUBLISH_STEPS = [
  {
    title: 'Crear publicación',
    description: 'Define título, descripción, pasos a seguir y la cantidad en BLUE que vas a pagar.',
  },
  {
    title: 'Revisar solicitudes',
    description: 'Acepta o descarta participantes revisando su reputación y experiencia.',
  },
  {
    title: 'Confirmar entrega',
    description: 'Cuando la tarea esté lista y estés conforme con el resultado, confirma el pago.',
  },
  {
    title: 'Compromiso RED',
    description: 'Se registra un compromiso RED por el valor pagado más el 5% de comisión. Tienes 30 días para cancelarlo.',
  },
];

// Pasos del camino "Si aceptas"
const ACCEPT_STEPS = [
  {
    title: 'Elegir publicación',
    description: 'Revisa los detalles del acuerdo y pide participar para hacerlo.',
  },
  {
    title: 'Esperar aprobación',
    description: 'Recibirás un aviso cuando te aprueben para comenzar siguiendo los pasos indicados.',
  },
  {
    title: 'Completar tarea',
    description: 'Marca la tarea como terminada cuando hayas cumplido todo lo acordado.',
  },
  {
    title: 'Confirmación final',
    description: 'Quien publicó verifica el trabajo, confirma el pago y te califica.',
  },
  {
    title: 'Saldo BLUE',
    description: 'Recibes tus BLUE acordados. Puedes usarlos desde el primer día dentro de la app (o para cancelar compromisos RED) y a los 30 días cambiarlos por dólares digitales (USDT) para retirar.',
  },
];

// Límites defensivos contra payloads anómalos o respuestas colgadas (Zero-Trust)
const MAX_ACADEMY_VIDEOS = 50;
const MAX_VIDEO_TITLE_LENGTH = 160;
const ACADEMY_FETCH_TIMEOUT_MS = 15000;

/**
 * Normaliza, deduplica y valida la lista de videos recibida del backend.
 * Rechaza cualquier registro sin un youtube_id válido por seguridad (Zero-Trust).
 */
function sanitizeAcademyVideos(payload) {
  const rawList = Array.isArray(payload) ? payload : (Array.isArray(payload?.videos) ? payload.videos : []);
  const cleanVideos = [];
  const seenIds = new Set();

  for (const item of rawList) {
    if (cleanVideos.length >= MAX_ACADEMY_VIDEOS) break;
    const candidateId = typeof item?.youtube_id === 'string' ? item.youtube_id.trim() : '';
    if (!YOUTUBE_ID_PATTERN.test(candidateId) || seenIds.has(candidateId)) continue;
    seenIds.add(candidateId);

    const rawTitle = typeof item?.title === 'string' ? item.title.trim() : '';
    const normalizedTitle = rawTitle
      .replace(/\bdeuda\s+RED\b/gi, 'compromiso RED')
      .slice(0, MAX_VIDEO_TITLE_LENGTH);
    cleanVideos.push({
      id: candidateId,
      title: normalizedTitle || 'Video tutorial de WintonCoin',
    });
  }

  return cleanVideos;
}

export default function ComoFunciona() {
  const [activeTab, setActiveTab] = useState('economy');
  const [videos, setVideos] = useState([]);
  const [videosStatus, setVideosStatus] = useState('idle'); // idle | loading | ready | error
  const [reloadCount, setReloadCount] = useState(0);
  const [selectedVideo, setSelectedVideo] = useState(null);
  const loadedReloadRef = useRef(-1);

  // Actualizar el título del documento al montar
  useEffect(() => {
    document.title = 'Cómo funciona — WintonCoin';
  }, []);

  // Carga diferida al abrir la pestaña Videos (sin poner videosStatus en deps para evitar auto-abort)
  useEffect(() => {
    if (activeTab !== 'videos') return;
    if (loadedReloadRef.current === reloadCount) return;

    const controller = new AbortController();
    let active = true;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ACADEMY_FETCH_TIMEOUT_MS);

    async function loadAcademyVideos() {
      setVideosStatus('loading');
      try {
        const apiBase = getApiUrl();
        const response = await fetch(`${apiBase}/api/academy/public`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();
        if (!active) return;
        setVideos(sanitizeAcademyVideos(data));
        loadedReloadRef.current = reloadCount;
        setVideosStatus('ready');
      } catch (err) {
        if (!active) return;
        if (err?.name === 'AbortError' && !timedOut) return;
        setVideosStatus('error');
      } finally {
        window.clearTimeout(timeoutId);
      }
    }

    loadAcademyVideos();

    return () => {
      active = false;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [activeTab, reloadCount]);

  // Cierre del modal con tecla Escape y bloqueo de scroll mientras está abierto
  useEffect(() => {
    if (!selectedVideo) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setSelectedVideo(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [selectedVideo]);

  const handleThumbError = (event, videoId) => {
    const img = event.currentTarget;
    if (img.dataset.fallbackApplied === '1') return;
    img.dataset.fallbackApplied = '1';
    img.src = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
  };

  return (
    <div className="admin-econ-page how-it-works-page">
      {/* Barra superior fija */}
      <header className="econ-topbar">
        <div className="econ-topbar-inner">
          <a href="/contract_interaction.html" className="econ-back-link">
            ← Volver al panel
          </a>
          <span className="econ-sync-pill">Guía oficial WintonCoin</span>
        </div>
      </header>

      <main className="econ-shell">
        {/* Encabezado principal */}
        <section className="econ-hero">
          <div>
            <h1>Cómo funciona WintonCoin</h1>
            <p>
              Aquí te explicamos sin apuros cómo ganar BLUE, cómo cancelar tus compromisos RED
              y cómo usar cada botón de la app desde tu teléfono.
            </p>
          </div>
        </section>

        {/* Resumen rápido en 15 segundos para cualquier edad */}
        <section className="hiw-quick-intro" aria-label="Resumen rápido en 15 segundos">
          <div className="hiw-quick-card hiw-quick-card--blue">
            <span className="hiw-quick-badge">🔵 BLUE</span>
            <p>
              Es el saldo a favor que ganas cuando trabajas o vendes. A los 30 días puedes cambiarlo
              por dólares digitales (USDT).
            </p>
          </div>
          <div className="hiw-quick-card hiw-quick-card--red">
            <span className="hiw-quick-badge">🔴 Compromiso RED</span>
            <p>
              Es el compromiso que asumes cuando alguien hace algo por ti. Tienes 30 días para
              cancelarlo: <strong>1 BLUE cancela 1 RED</strong>.
            </p>
          </div>
        </section>

        {/* Acceso directo SPA a la guía de BLUE IOU de pre-lanzamiento */}
        <Link to="/blue-iou" className="hiw-iou-banner">
          <span>
            🎁 ¿Participas en el pre-lanzamiento? <strong>¿Qué son los BLUE IOU?</strong>
          </span>
          <span aria-hidden="true">→</span>
        </Link>

        {/* Selector de 3 pestañas en 1 sola fila compacta */}
        <div className="hiw-tabs" role="tablist" aria-label="Secciones de Cómo funciona">
          <button
            type="button"
            role="tab"
            id="tab-economy"
            aria-selected={activeTab === 'economy'}
            aria-controls="panel-economy"
            className={`hiw-tab-btn${activeTab === 'economy' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('economy')}
          >
            <span aria-hidden="true">✨</span>
            <span>Reglas</span>
          </button>

          <button
            type="button"
            role="tab"
            id="tab-guides"
            aria-selected={activeTab === 'guides'}
            aria-controls="panel-guides"
            className={`hiw-tab-btn${activeTab === 'guides' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('guides')}
          >
            <span aria-hidden="true">🧭</span>
            <span>Guías</span>
          </button>

          <button
            type="button"
            role="tab"
            id="tab-videos"
            aria-selected={activeTab === 'videos'}
            aria-controls="panel-videos"
            className={`hiw-tab-btn${activeTab === 'videos' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('videos')}
          >
            <span aria-hidden="true">🎬</span>
            <span>Videos</span>
          </button>
        </div>

        {/* PESTAÑA 1: Reglas visuales (4 diagramas adaptativos móvil/escritorio) + Seguridad */}
        {activeTab === 'economy' && (
          <section id="panel-economy" role="tabpanel" aria-labelledby="tab-economy">
            <EconomicDiagrams audience="user" showSummaryCards={false} />

            <aside className="hiw-security-card" aria-label="Consejos de seguridad">
              <div className="hiw-security-header">
                <span aria-hidden="true">🛡️</span>
                <h2>Cuida tu cuenta</h2>
              </div>
              <ul className="hiw-security-list">
                <li>
                  Nunca compartas tus códigos de verificación, contraseñas ni tu clave secreta de
                  recuperación. El equipo de WintonCoin jamás te los pedirá.
                </li>
                <li>
                  Usa contraseñas fuertes y distintas para mantener tu cuenta protegida.
                </li>
                <li>
                  Si detectas algo sospechoso, avísanos de inmediato por nuestro canal oficial.
                </li>
              </ul>
              <a
                href={SECURITY_WHATSAPP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="hiw-whatsapp-link"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M20.52 3.48A11.84 11.84 0 0 0 12.06 0C5.55 0 .26 5.29.26 11.8c0 2.08.54 4.13 1.56 5.96L0 24l6.43-1.78a11.73 11.73 0 0 0 5.63 1.44h.01c6.5 0 11.79-5.29 11.79-11.8 0-3.15-1.23-6.11-3.34-8.38Zm-8.46 18.2h-.01a9.83 9.83 0 0 1-5-1.37l-.36-.21-3.81 1.05 1.02-3.72-.24-.38a9.78 9.78 0 0 1-1.5-5.25c0-5.4 4.39-9.8 9.8-9.8a9.74 9.74 0 0 1 6.93 2.87 9.74 9.74 0 0 1 2.86 6.93c0 5.4-4.39 9.8-9.79 9.8Zm5.39-7.34c-.3-.15-1.75-.86-2.03-.96-.28-.1-.48-.15-.69.15-.2.3-.79.96-.97 1.15-.18.2-.36.22-.66.07-.3-.15-1.27-.47-2.42-1.5-.89-.8-1.49-1.78-1.67-2.08-.18-.3-.02-.46.13-.61.13-.13.3-.36.45-.54.15-.18.2-.3.3-.5.1-.2.05-.38-.02-.53-.07-.15-.69-1.66-.95-2.27-.25-.6-.5-.52-.69-.53h-.59c-.2 0-.53.07-.8.38-.28.3-1.06 1.04-1.06 2.53s1.09 2.93 1.24 3.14c.15.2 2.15 3.28 5.2 4.6.73.31 1.3.5 1.75.64.73.23 1.39.2 1.91.12.58-.09 1.75-.71 2-1.4.25-.69.25-1.28.18-1.4-.07-.12-.28-.2-.58-.35Z"
                  />
                </svg>
                <span>Reportar por WhatsApp de seguridad</span>
              </a>
            </aside>
          </section>
        )}

        {/* PESTAÑA 2: Guías interactivas + Flujos Si publicas / Si aceptas */}
        {activeTab === 'guides' && (
          <section id="panel-guides" role="tabpanel" aria-labelledby="tab-guides">
            <div className="hiw-section-block">
              <h2 className="hiw-section-title">Recorridos interactivos</h2>
              <p className="hiw-section-subtitle">
                Toca cualquier guía para ver cartelitos de ayuda en tu panel. Solo te explica cada
                botón: no realiza pagos ni cambia tu saldo.
              </p>

              <div className="hiw-tour-grid">
                {INTERACTIVE_TOURS.map((tour) => (
                  <a
                    key={tour.id}
                    href={tour.href}
                    className={`hiw-tour-card${tour.tone === 'red' ? ' is-red' : ''}`}
                  >
                    <h3 className="hiw-tour-title">
                      <span aria-hidden="true">{tour.icon}</span>
                      <span>{tour.title}</span>
                    </h3>
                    <p className="hiw-tour-desc">{tour.description}</p>
                    <span className="hiw-tour-cta">Iniciar recorrido →</span>
                  </a>
                ))}
              </div>
            </div>

            <div className="hiw-section-block">
              <h2 className="hiw-section-title">Cómo funciona un acuerdo paso a paso</h2>
              <p className="hiw-section-subtitle">
                El recorrido más común tiene dos caminos: publicar lo que necesitas o aceptar una publicación.
              </p>

              <div className="hiw-flows-grid">
                <div className="hiw-flow-column">
                  <h3>Si publicas</h3>
                  <ol className="hiw-flow-list">
                    {PUBLISH_STEPS.map((step, index) => (
                      <li key={step.title} className="hiw-flow-step">
                        <span className="hiw-flow-badge" aria-hidden="true">
                          {index + 1}
                        </span>
                        <div>
                          <h4>{step.title}</h4>
                          <p>{step.description}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="hiw-flow-column">
                  <h3>Si aceptas</h3>
                  <ol className="hiw-flow-list">
                    {ACCEPT_STEPS.map((step, index) => (
                      <li key={step.title} className="hiw-flow-step">
                        <span className="hiw-flow-badge" aria-hidden="true">
                          {index + 1}
                        </span>
                        <div>
                          <h4>{step.title}</h4>
                          <p>{step.description}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* PESTAÑA 3: Videos */}
        {activeTab === 'videos' && (
          <section id="panel-videos" role="tabpanel" aria-labelledby="tab-videos">
            <div className="hiw-section-block">
              <h2 className="hiw-section-title">Videos</h2>
              <p className="hiw-section-subtitle">
                Videos breves para aprender paso a paso cómo aprovechar al máximo la plataforma.
              </p>

              {videosStatus === 'loading' && (
                <div className="hiw-status-box" role="status">
                  Cargando videos...
                </div>
              )}

              {videosStatus === 'error' && (
                <div className="hiw-status-box is-error" role="alert">
                  <p style={{ margin: '0 0 0.85rem' }}>
                    No se pudieron cargar los videos en este momento. Intenta nuevamente más tarde.
                  </p>
                  <button
                    type="button"
                    className="hiw-retry-btn"
                    onClick={() => setReloadCount((prev) => prev + 1)}
                  >
                    Reintentar
                  </button>
                </div>
              )}

              {videosStatus === 'ready' && videos.length === 0 && (
                <div className="hiw-status-box">
                  Actualmente los videos se están actualizando. Vuelve pronto.
                </div>
              )}

              {videosStatus === 'ready' && videos.length > 0 && (
                <div className="hiw-video-grid">
                  {videos.map((video) => (
                    <button
                      key={video.id}
                      type="button"
                      className="hiw-video-card"
                      onClick={() => setSelectedVideo(video)}
                    >
                      <div className="hiw-video-thumb">
                        <img
                          src={`https://img.youtube.com/vi/${video.id}/maxresdefault.jpg`}
                          alt={video.title}
                          loading="lazy"
                          onError={(event) => handleThumbError(event, video.id)}
                        />
                        <div className="hiw-video-play" aria-hidden="true">
                          <span className="hiw-video-play-circle">
                            <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor">
                              <path d="M8 5v14l11-7z" />
                            </svg>
                          </span>
                        </div>
                      </div>
                      <div className="hiw-video-info">
                        <h3 className="hiw-video-title">{video.title}</h3>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Modal accesible de YouTube (sin innerHTML, con URL validada) */}
      {selectedVideo && (
        <div
          className="hiw-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={selectedVideo.title}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setSelectedVideo(null);
            }
          }}
        >
          <div className="hiw-modal-content">
            <div className="hiw-modal-header">
              <h2 className="hiw-modal-title">{selectedVideo.title}</h2>
              <button
                type="button"
                className="hiw-modal-close"
                aria-label="Cerrar video"
                onClick={() => setSelectedVideo(null)}
              >
                ×
              </button>
            </div>
            <div className="hiw-modal-frame-wrap">
              <iframe
                src={`https://www.youtube-nocookie.com/embed/${selectedVideo.id}?autoplay=1&rel=0&modestbranding=1&hl=es`}
                title={selectedVideo.title}
                referrerPolicy="strict-origin-when-cross-origin"
                sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
