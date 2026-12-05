import React from 'react';
import { Link } from 'react-router-dom';

/**
 * ============================================================================
 * [WINTONCOIN] - LANDING: FomoSection (Viralidad y Comunidad Orgánica)
 * ============================================================================
 * Sección de conversión para creadores, marketing viral y amortización
 * colaborativa de compromisos en la red.
 * ============================================================================
 */
function FomoSection() {
  return (
    <section className="fomo-viral-section">
      <div className="container">
        <div className="viral-grid">
          <div className="viral-content">
            <div className="badge-hot">
              <span aria-hidden="true">🔥</span> ¡LA FIEBRE DEL ORO DIGITAL!
            </div>
            <h2>
              ¿Sueñas con ser <br />
              <span className="gradient-text-explosive">VIRAL?</span>
            </h2>
            <p className="viral-copy">
              Imagina miles de personas <strong>DESESPERADAS</strong> por ver tus videos, dar like a tus
              fotos y seguirte... ¡Solo para amortizar su compromiso en la red WintonCoin!
            </p>
            <ul className="viral-benefits">
              <li>
                <span className="icon" aria-hidden="true">🚀</span>
                <span>
                  <strong>Comunidad Orgánica:</strong> Usuarios activos y transparentes participando en la plataforma.
                </span>
              </li>
            </ul>
            <Link to="/register" className="btn-explosive">
              ¡Únete a la Fiebre AHORA!
            </Link>
          </div>
          <div className="viral-visual">
            <img
              src="assets/images/landing/stickman_viral_fomo.png"
              alt="Influencers WintonCoin Stickman"
              className="viral-hero-img"
            />
            <div className="float-icon icon-fb" aria-hidden="true">f</div>
            <div className="float-icon icon-ig" aria-hidden="true">📷</div>
            <div className="float-icon icon-yt" aria-hidden="true">▶</div>
            <div className="float-icon icon-tt" aria-hidden="true">🎵</div>
            <div className="float-icon icon-coin" aria-hidden="true">🪙</div>
          </div>
        </div>
      </div>
    </section>
  );
}

export default FomoSection;
