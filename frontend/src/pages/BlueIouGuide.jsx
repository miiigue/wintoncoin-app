import React, { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import '../styles/blue-iou-guide.css';

/**
 * ============================================================================
 * [WINTONCOIN] - PÁGINA: BlueIouGuide (/blue-iou)
 * ============================================================================
 * Guía visual y animada que explica a los usuarios registrados qué son los
 * BLUE IOU dentro del Programa de Recompensas de Pre-lanzamiento (Impulsores),
 * cómo se obtienen, para qué sirven hoy y cómo se canjean tras el lanzamiento.
 *
 * Cumplimiento FinTech / Legal:
 * - Lenguaje estrictamente utilitario: programa de recompensas gratuito por
 *   participación, sin valor fiat garantizado ni promesas de rentabilidad.
 * - Terminología canónica: cero menciones a la palabra prohibida; uso de
 *   "compromiso" / "recompensa".
 * ============================================================================
 */
/**
 * Comprueba de forma resiliente si existe sesión local sin romper en Safari privado
 * o WebViews donde el acceso a `localStorage` puede lanzar `SecurityError`.
 */
function hasLocalSession() {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean(
      window.localStorage.getItem('token') || window.localStorage.getItem('username')
    );
  } catch {
    return false;
  }
}

/**
 * Verifica de forma estricta (Zero-Trust anti Open-Redirect) si el usuario
 * llegó desde otra página del mismo origen (MPA) para poder usar `history.back()`.
 */
function hasSameOriginReferrer() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  try {
    if (!document.referrer || window.history.length <= 1) return false;
    return new URL(document.referrer).origin === window.location.origin;
  } catch {
    return false;
  }
}

function BlueIouGuide() {
  const navigate = useNavigate();

  useEffect(() => {
    document.title = '¿Qué son los BLUE IOU? - WintonCoin';
    window.scrollTo(0, 0);
  }, []);

  // Destino de respaldo seguro según estado de sesión local (en Producción el panel es /contract_interaction.html)
  const hasActiveSession = hasLocalSession();
  const fallbackHref = hasActiveSession ? '/contract_interaction.html' : '/';
  const hasSpaHistory =
    typeof window !== 'undefined' &&
    typeof window.history.state?.idx === 'number' &&
    window.history.state.idx > 0;
  const hasMpaHistory = hasSameOriginReferrer();
  const canGoBack = hasSpaHistory || hasMpaHistory;
  const backLabel = canGoBack ? 'Volver' : hasActiveSession ? 'Ir al panel' : 'Ir al inicio';

  // Prioriza historial interno SPA (siempre mismo origen) y cae a referrer mismo origen (MPA)
  const handleBack = (event) => {
    try {
      if (hasSpaHistory) {
        event.preventDefault();
        navigate(-1);
        return;
      }
      if (hasMpaHistory) {
        event.preventDefault();
        window.history.back();
      }
    } catch {
      // Fallback seguro al enlace declarado en `to={fallbackHref}`
    }
  };

  return (
    <div className="blue-iou-guide-page">
      {/* Barra superior de navegación */}
      <header className="iou-topbar">
        <div className="iou-topbar-inner">
          <a href={fallbackHref} className="iou-back-btn" onClick={handleBack}>
            <span aria-hidden="true">←</span> {backLabel}
          </a>
        </div>
      </header>

      <main className="iou-container">
        {/* 1. HERO ANIMADO */}
        <section className="iou-hero" aria-labelledby="iou-hero-title">
          <div className="iou-coin-stage" aria-hidden="true">
            <div className="iou-coin-ring" />
            <div className="iou-coin-ring iou-coin-ring--delayed" />
            <div className="iou-coin-core">
              <span className="iou-coin-label">BLUE</span>
              <span className="iou-coin-sub">IOU</span>
            </div>
          </div>

          <h1 id="iou-hero-title">
            ¿Qué son los <span className="iou-accent">BLUE IOU</span>?
          </h1>

          <p className="iou-hero-lead">
            Son recompensas que acumulas hoy y durante la fase de pre-lanzamiento de WintonCoin
            por registrarte y realizar tareas publicadas. Funcionan como un programa de recompensas:
            acumulas los que puedas y luego se canjean por tokens <strong>BLUE</strong> utilitarios
            tras el lanzamiento oficial.
          </p>

          <div className="iou-pill-row">
            <span className="iou-chip">🎁 Gratis por participar</span>
            <span className="iou-chip">🔒 Registro auditable en tu cuenta</span>
            <span className="iou-chip">🚫 No transferibles ni comprables</span>
          </div>
        </section>

        {/* 2. ¿PARA QUÉ SIRVEN HOY Y DESPUÉS? */}
        <section className="iou-section" aria-labelledby="iou-use-title">
          <div className="iou-section-head">
            <h2 id="iou-use-title">¿Para qué sirven hoy y después?</h2>
          </div>

          <div className="iou-compare-grid">
            <article className="iou-compare-card">
              <span className="iou-compare-badge">Hoy · Pre-lanzamiento</span>
              <h3>Construyes tu historial</h3>
              <ul className="iou-compare-list">
                <li>Acreditan tu participación temprana dentro del Programa de Impulsores (Boosters).</li>
                <li>Las tareas de la plataforma aplican el multiplicador vigente de la etapa de pre-lanzamiento.</li>
                <li>Puedes donarlos gratis para apoyar causas verificadas de Winton Solidario.</li>
              </ul>
            </article>

            <article className="iou-compare-card iou-compare-card--future">
              <span className="iou-compare-badge">Después del lanzamiento</span>
              <h3>Canje por tokens BLUE utilitarios</h3>
              <ul className="iou-compare-list">
                <li>
                  Se canjean mensualmente y de forma progresiva con las comisiones en BLUE que
                  genera la plataforma, siguiendo un orden de prioridad (primero causas solidarias
                  verificadas y luego impulsores por nivel) según la disponibilidad de tesorería y
                  los T&amp;C vigentes.
                </li>
                <li>Requiere verificación de identidad (KYC) y actividad mínima anti-fraude.</li>
              </ul>
            </article>
          </div>
        </section>

        {/* 3. EQUIVALENCIA VISUAL ANIMADA (OPCIÓN 2 CON DESCARGO VISIBLE) */}
        <section className="iou-equiv-card" aria-labelledby="iou-equiv-title">
          <div className="iou-equiv-header">
            <span className="iou-equiv-pill" id="iou-equiv-title">Referencia de Equivalencia</span>
          </div>

          <div className="iou-equiv-track">
            {/* Nodo 1: 1 BLUE IOU (misma moneda BLUE / IOU del encabezado) */}
            <div className="iou-equiv-node">
              <div className="iou-equiv-badge iou-equiv-badge--iou" aria-hidden="true">
                <span className="iou-equiv-coin-label">BLUE</span>
                <span className="iou-equiv-coin-sub">IOU</span>
              </div>
              <strong className="iou-equiv-value">1 BLUE IOU</strong>
              <span className="iou-equiv-caption">Pre-lanzamiento</span>
            </div>

            <div className="iou-equiv-connector" aria-hidden="true">
              <span className="iou-equiv-symbol">=</span>
            </div>

            {/* Nodo 2: 1 BLUE */}
            <div className="iou-equiv-node">
              <div className="iou-equiv-badge iou-equiv-badge--blue" aria-hidden="true">
                <img
                  src="/assets/icons/icon-192x192.png"
                  alt=""
                  className="iou-equiv-logo"
                />
              </div>
              <strong className="iou-equiv-value">1 BLUE</strong>
              <span className="iou-equiv-caption">Token utilitario</span>
            </div>

            <div className="iou-equiv-connector" aria-hidden="true">
              <span className="iou-equiv-symbol">≈</span>
            </div>

            {/* Nodo 3: 1 USDT */}
            <div className="iou-equiv-node">
              <div className="iou-equiv-badge iou-equiv-badge--usdt" aria-hidden="true">
                <svg viewBox="0 0 64 64" className="iou-equiv-usdt-svg">
                  <circle cx="32" cy="32" r="30" fill="#26A17B" />
                  <path
                    fill="#FFFFFF"
                    d="M35.7 34.4v-.02c-.21.02-1.29.08-3.68.08-1.91 0-3.26-.06-3.73-.08v.02c-7.37-.33-12.87-1.61-12.87-3.15 0-1.54 5.5-2.82 12.87-3.15v5.02c.48.03 1.85.11 3.76.11 2.29 0 3.44-.09 3.65-.11v-5.02c7.36.33 12.84 1.61 12.84 3.15 0 1.54-5.48 2.82-12.84 3.15zm0-6.82v-4.49h10.22V16.2H18.08v6.89h10.21v4.49c-8.3.38-14.54 2.02-14.54 3.98 0 1.96 6.24 3.6 14.54 3.98v14.26h7.41V35.54c8.29-.38 14.51-2.02 14.51-3.98 0-1.96-6.22-3.6-14.51-3.98z"
                  />
                </svg>
              </div>
              <strong className="iou-equiv-value">1 USDT</strong>
              <span className="iou-equiv-caption">Referencia ilustrativa</span>
            </div>
          </div>

          <p className="iou-equiv-disclaimer">
            Referencia ilustrativa de unidad de cuenta; no garantiza paridad fija ni cotización fiat. Sujeto a T&amp;C.
          </p>
        </section>

        {/* 4. RESUMEN PROGRAMA BOOSTERS */}
        <section className="iou-boosters-card" aria-labelledby="iou-boosters-title">
          <div className="iou-boosters-text">
            <h2 id="iou-boosters-title">Programa Boosters (Impulsores)</h2>
            <p>
              La comunidad de primeros colaboradores que ayudan a validar y hacer crecer la
              plataforma antes del lanzamiento oficial.
            </p>
          </div>
          <div className="iou-boosters-actions">
            {hasActiveSession ? (
              <a href="/booster-profile.html" className="iou-btn-primary">
                Ver mi Perfil de Impulsor
              </a>
            ) : (
              <Link to="/register" className="iou-btn-primary">
                Crear mi cuenta gratis
              </Link>
            )}
            <a
              href="https://boosters.wintoncoin.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="iou-btn-secondary"
            >
              Sitio Boosters ↗
            </a>
          </div>
        </section>

        {/* 5. TRANSPARENCIA LEGAL */}
        <aside className="iou-legal-box" aria-label="Aviso de transparencia">
          <strong>Aviso de transparencia:</strong> El Programa de Impulsores (BLUE IOU) es un
          programa promocional de recompensas de pre-lanzamiento sin costo de adquisición. Los
          BLUE IOU son unidades utilitarias contables no transferibles, no representan dinero,
          depósitos bancarios ni instrumentos de inversión, y no garantizan cotización fiat. Su
          canje por tokens BLUE está sujeto a los{' '}
          <a href="/terms.html">Términos y Condiciones</a> vigentes, requisitos de verificación de
          identidad y reglas operativas de la plataforma.
        </aside>
      </main>
    </div>
  );
}

export default BlueIouGuide;
