import React from 'react';
import { Link } from 'react-router-dom';

/**
 * ============================================================================
 * [WINTONCOIN] - LANDING: HeroSection (Propuesta de Valor Principal)
 * ============================================================================
 * Sección de entrada con monedas 3D giratorias (BLUE y RED),
 * información resumida sobre el modelo utilitario y sus compromisos pareados
 * y llamada a la acción hacia el login.
 * ============================================================================
 */
function HeroSection() {
  return (
    <header className="hero-section">
      <div className="container">
        <div className="hero-content">
          <div className="badge-new">
            <span className="pulse"></span> Ecosistema Colaborativo
          </div>
          {/* Propuesta de valor principal actualizada: pago instantáneo en BLUE respaldado por compromiso en RED */}
          <h1 className="hero-title">
            ¿Necesitas pagar pero <span className="gradient-text">no tienes dinero?</span>
          </h1>
          <p className="hero-subtitle">
            En WintonCoin pagas con tokens <span className="text-blue">BLUE</span> al instante y
            quedas con un compromiso en tokens <span className="text-red">RED</span> que después
            cancelas trabajando o ayudando a otros miembros de la comunidad en un lapso de 30 días.
          </p>
          {/* Pilares clave de accesibilidad inmediata (sin liquidez fiduciaria ni saldo previo requerido) */}
          <ul className="hero-key-points">
            <li>
              <span className="hero-key-check" aria-hidden="true">✓</span>
              <span>No necesitas dinero</span>
            </li>
            <li>
              <span className="hero-key-check" aria-hidden="true">✓</span>
              <span>
                Tampoco necesitas tokens <span className="text-blue">BLUE</span> al momento de pagar
              </span>
            </li>
          </ul>
          <div className="cta-group">
            <Link to="/login" className="btn-primary">
              Iniciar Sesión <span className="arrow">→</span>
            </Link>
          </div>

          <div className="stats-ticker">
            <div className="stat-item">
              <span className="stat-value">BLUE utilitario</span>
              <span className="stat-label">Sin precio ni redención garantizados</span>
            </div>
            <div className="divider"></div>
            <div className="stat-item">
              <span className="stat-value">0%</span>
              <span className="stat-label">Interés Bancario</span>
            </div>
            <div className="divider"></div>
            <div className="stat-item">
              <span className="stat-value">Instantáneo</span>
              <span className="stat-label">Sin historial financiero</span>
            </div>
          </div>
        </div>

        <div className="hero-visual">
          <div className="coin-orbit-container">
            <div className="coin coin-blue coin-flip" style={{ '--orbit-delay': '0s' }}>
              <div className="coin-flipper">
                <div className="coin-front-logo">
                  <img src="assets/icons/logo-high-res.png" alt="BLUE Token" className="coin-logo-img" />
                </div>
                <div className="coin-back-logo">
                  <div className="coin-back-text">
                    Pagos<br />Inmediatos
                  </div>
                </div>
              </div>
            </div>
            <div className="coin coin-red coin-flip" style={{ '--orbit-delay': '-2s' }}>
              <div className="coin-flipper">
                <div className="coin-front-logo">
                  <img src="assets/images/landing/red_token_logo.png" alt="RED Token" className="coin-logo-img" />
                </div>
                <div className="coin-back-logo">
                  <div className="coin-back-text">
                    Tu<br />Compromiso
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}

export default HeroSection;
