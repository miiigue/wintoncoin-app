import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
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
function BlueIouGuide() {
  useEffect(() => {
    document.title = '¿Qué son los BLUE IOU? - WintonCoin';
    window.scrollTo(0, 0);
  }, []);

  return (
    <div className="blue-iou-guide-page">
      {/* Barra superior de navegación */}
      <header className="iou-topbar">
        <div className="iou-topbar-inner">
          <Link to="/dashboard" className="iou-back-btn">
            <span aria-hidden="true">←</span> Volver al Panel
          </Link>
          <span className="iou-brand-pill">Programa de Recompensas</span>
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
            Son el registro de recompensas que acumulas gratis durante el pre-lanzamiento
            de WintonCoin por registrarte y colaborar con la comunidad. Funcionan como un
            programa de recompensas: primero sumas unidades en tu Perfil de Impulsor y luego
            se canjean por tokens <strong>BLUE</strong> utilitarios tras el lanzamiento oficial.
          </p>

          <div className="iou-pill-row">
            <span className="iou-chip">🎁 Gratis por participar</span>
            <span className="iou-chip">🔒 Registro auditable en tu cuenta</span>
            <span className="iou-chip">🚫 No transferibles ni comprables</span>
          </div>
        </section>

        {/* 2. FLUJO VISUAL ANIMADO EN 3 PASOS */}
        <section className="iou-section" aria-labelledby="iou-flow-title">
          <div className="iou-section-head">
            <h2 id="iou-flow-title">Cómo funcionan en 3 pasos</h2>
            <p>
              Un ciclo transparente desde que participas hasta el canje oficial por tokens BLUE.
            </p>
          </div>

          <div className="iou-flow-grid">
            <article className="iou-step-card">
              <div className="iou-step-top">
                <span className="iou-step-num">PASO 01</span>
                <div className="iou-step-icon" aria-hidden="true">✨</div>
              </div>
              <h3>Participas en el pre-lanzamiento</h3>
              <p>
                Recibes tu recompensa de bienvenida al registrarte y sumas más completando
                tareas de la plataforma, invitando amigos verificados o participando en actividades
                de la comunidad.
              </p>
            </article>

            <article className="iou-step-card">
              <div className="iou-step-top">
                <span className="iou-step-num">PASO 02</span>
                <div className="iou-step-icon" aria-hidden="true">📊</div>
              </div>
              <h3>Se registran en tu Perfil de Impulsor</h3>
              <p>
                Cada recompensa queda asentada automáticamente en tu historial de Impulsor.
                Puedes consultar tu saldo acumulado y cada movimiento en cualquier momento desde
                tu panel.
              </p>
            </article>

            <article className="iou-step-card">
              <div className="iou-step-top">
                <span className="iou-step-num">PASO 03</span>
                <div className="iou-step-icon" aria-hidden="true">🔄</div>
              </div>
              <h3>Canje progresivo tras el lanzamiento</h3>
              <p>
                Después del lanzamiento oficial, tus BLUE IOU acumulados pasan a canjearse
                progresivamente por tokens <strong>BLUE</strong> utilitarios según los Términos y
                Condiciones vigentes y la disponibilidad de tesorería.
              </p>
              <div className="iou-transform-demo" aria-label="Transformación de BLUE IOU a token BLUE">
                <span className="iou-tag-iou">BLUE IOU</span>
                <span className="iou-arrow-pulse" aria-hidden="true">➔</span>
                <span className="iou-tag-blue">Token BLUE</span>
              </div>
            </article>
          </div>
        </section>

        {/* 3. CÓMO SE OBTIENEN */}
        <section className="iou-section" aria-labelledby="iou-ways-title">
          <div className="iou-section-head">
            <h2 id="iou-ways-title">¿Cómo puedes acumular BLUE IOU?</h2>
            <p>
              Todas las formas de obtener BLUE IOU son gratuitas y premian tu contribución real al ecosistema.
            </p>
          </div>

          <div className="iou-ways-grid">
            <div className="iou-way-card">
              <div className="iou-way-emoji" aria-hidden="true">🎉</div>
              <div>
                <h3>Bono de bienvenida</h3>
                <p>
                  Al crear tu cuenta durante la etapa de pre-lanzamiento recibes una recompensa
                  inicial según la configuración vigente del programa.
                </p>
              </div>
            </div>

            <div className="iou-way-card">
              <div className="iou-way-emoji" aria-hidden="true">✅</div>
              <div>
                <h3>Tareas de la plataforma</h3>
                <p>
                  Completa publicaciones y misiones oficiales publicadas en el panel para acumular
                  BLUE IOU adicionales en tu Perfil de Impulsor.
                </p>
              </div>
            </div>

            <div className="iou-way-card">
              <div className="iou-way-emoji" aria-hidden="true">👥</div>
              <div>
                <h3>Invitar amigos (Referidos)</h3>
                <p>
                  Comparte tu código de referido. Cuando tus invitados se registran y completan su
                  verificación, ambos suman recompensas en BLUE IOU.
                </p>
              </div>
            </div>

            <div className="iou-way-card">
              <div className="iou-way-emoji" aria-hidden="true">⚡</div>
              <div>
                <h3>Gobernanza y Creadores</h3>
                <p>
                  Participa en votaciones comunitarias habilitadas o en el programa para creadores
                  de contenido para seguir acumulando recompensas.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 4. ¿PARA QUÉ SIRVEN HOY Y DESPUÉS? */}
        <section className="iou-section" aria-labelledby="iou-use-title">
          <div className="iou-section-head">
            <h2 id="iou-use-title">¿Para qué sirven hoy y después?</h2>
          </div>

          <div className="iou-compare-grid">
            <article className="iou-compare-card">
              <span className="iou-compare-badge">Hoy · Pre-lanzamiento</span>
              <h3>Construyes tu historial y puedes ayudar</h3>
              <ul className="iou-compare-list">
                <li>Acreditan tu participación temprana dentro del Programa de Impulsores (Boosters).</li>
                <li>Puedes donarlos gratis para apoyar causas verificadas de Winton Solidario.</li>
                <li>Permanecen resguardados en tu cuenta con trazabilidad completa.</li>
              </ul>
            </article>

            <article className="iou-compare-card iou-compare-card--future">
              <span className="iou-compare-badge">Después del lanzamiento</span>
              <h3>Canje por tokens BLUE utilitarios</h3>
              <ul className="iou-compare-list">
                <li>Se habilita el canje progresivo por tokens BLUE oficiales sujetos a T&amp;C.</li>
                <li>Requiere verificación de identidad (KYC) y actividad mínima anti-fraude.</li>
                <li>Los tokens BLUE se usan dentro de WintonCoin para intercambiar productos y servicios.</li>
              </ul>
            </article>
          </div>
        </section>

        {/* 5. RESUMEN PROGRAMA BOOSTERS */}
        <section className="iou-boosters-card" aria-labelledby="iou-boosters-title">
          <div className="iou-boosters-text">
            <h2 id="iou-boosters-title">Programa Boosters (Impulsores)</h2>
            <p>
              Tu saldo de BLUE IOU forma parte del Programa de Impulsores de WintonCoin: la
              comunidad de primeros colaboradores que ayudan a validar y hacer crecer la plataforma
              antes del lanzamiento oficial.
            </p>
          </div>
          <div className="iou-boosters-actions">
            <a href="booster-profile.html" className="iou-btn-primary">
              Ver mi Perfil de Impulsor
            </a>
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

        {/* 6. TRANSPARENCIA LEGAL */}
        <aside className="iou-legal-box" aria-label="Aviso de transparencia">
          <strong>Aviso de transparencia:</strong> El Programa de Impulsores (BLUE IOU) es un
          programa promocional de recompensas de pre-lanzamiento sin costo de adquisición. Los
          BLUE IOU son unidades utilitarias contables no transferibles, no representan dinero,
          depósitos bancarios ni instrumentos de inversión, y no garantizan cotización fiat. Su
          canje por tokens BLUE está sujeto a los{' '}
          <a href="terms.html">Términos y Condiciones</a> vigentes, requisitos de verificación de
          identidad y reglas operativas de la plataforma.
        </aside>
      </main>
    </div>
  );
}

export default BlueIouGuide;
