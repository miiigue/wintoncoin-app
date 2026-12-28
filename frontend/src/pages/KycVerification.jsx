import React from 'react';
import { Link } from 'react-router-dom';
import styles from './Wallet.module.css';

/**
 * Pantalla de verificación de identidad (KYC) en React.
 * Por ahora el proceso automatizado no está habilitado: el botón
 * "Enviar solicitud" permanece visible sin ejecutar envíos ni cambios.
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
          <h1 id="kyc-title" style={{ margin: '0 0 10px', fontSize: '1.25rem', fontWeight: 700, color: '#ffffff' }}>
            Verificación de seguridad (KYC)
          </h1>
          <p style={{ margin: '0 0 16px', fontSize: '0.95rem', lineHeight: 1.55, color: '#cbd5e1' }}>
            Para proteger tu cuenta y habilitar publicaciones y operaciones, es necesario completar la verificación de identidad.
          </p>
          <p style={{
            margin: '0 0 20px',
            padding: '12px 14px',
            borderRadius: '12px',
            background: 'rgba(245, 158, 11, 0.12)',
            border: '1px solid rgba(245, 158, 11, 0.3)',
            color: '#fde68a',
            fontSize: '0.88rem',
            lineHeight: 1.45
          }}>
            El envío automático de solicitudes todavía no está habilitado. Pronto podrás completarlo desde aquí.
          </p>

          <button
            type="button"
            disabled
            aria-disabled="true"
            style={{
              width: '100%',
              minHeight: '46px',
              borderRadius: '12px',
              border: '1px solid rgba(148, 163, 184, 0.3)',
              background: 'rgba(59, 130, 246, 0.45)',
              color: '#e2e8f0',
              fontSize: '0.96rem',
              fontWeight: 600,
              cursor: 'not-allowed'
            }}
          >
            Enviar solicitud
          </button>
        </section>
      </div>
    </div>
  );
}
