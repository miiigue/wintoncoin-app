import React from 'react';
import { Link } from 'react-router-dom';
import styles from './Wallet.module.css';

/**
 * Pantalla de verificación de identidad en React.
 * Muestra un aviso claro mientras el proceso automático se habilita,
 * sin botones deshabilitados que generen confusión al usuario.
 */
export default function KycVerification() {
  return (
    <div className={styles.walletContainer}>
      <div className={styles.walletWrapper}>
        <nav aria-label="Navegación de verificación" className={styles.walletNav}>
          <Link to="/wallet.html" className={styles.backLink}>
            <span aria-hidden="true">←</span> Volver a mi billetera
          </Link>
          <span className={styles.navTitle}>Verificación de identidad</span>
        </nav>

        <section
          aria-labelledby="kyc-title"
          style={{
            background: 'linear-gradient(160deg, rgba(20, 33, 61, 0.94), rgba(13, 20, 38, 0.98))',
            border: '1px solid rgba(148, 163, 184, 0.25)',
            borderRadius: '18px',
            padding: '24px',
            color: '#f1f5f9',
            marginTop: '16px',
            boxShadow: '0 16px 40px rgba(0, 0, 0, 0.35)'
          }}
        >
          <h1 id="kyc-title" style={{ margin: '0 0 12px', fontSize: 'clamp(1.25rem, 4.2vw, 1.45rem)', fontWeight: 700, color: '#ffffff' }}>
            Verificación de identidad
          </h1>
          <p style={{ margin: '0 0 16px', fontSize: '0.98rem', lineHeight: 1.55, color: '#e2e8f0' }}>
            La verificación de identidad estará disponible muy pronto. Por ahora no necesitas hacer nada aquí.
          </p>
          <p style={{
            margin: '0 0 22px',
            padding: '12px 14px',
            borderRadius: '12px',
            background: 'rgba(56, 189, 248, 0.12)',
            border: '1px solid rgba(56, 189, 248, 0.3)',
            color: '#e0f2fe',
            fontSize: '0.92rem',
            lineHeight: 1.5
          }}>
            Te avisaremos en tu cuenta en cuanto puedas completarla desde esta pantalla.
          </p>

          <Link
            to="/wallet.html"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '100%',
              minHeight: '46px',
              padding: '0 16px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, #2563eb, #3b82f6)',
              color: '#ffffff',
              fontSize: '0.98rem',
              fontWeight: 700,
              textDecoration: 'none',
              boxSizing: 'border-box',
              touchAction: 'manipulation'
            }}
          >
            Volver a mi billetera
          </Link>
        </section>
      </div>
    </div>
  );
}
