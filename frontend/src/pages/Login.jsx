import React, { useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import styles from './Login.module.css';
import { getApiUrl, showCustomAlert, getSafeReturnTo } from '../modules/index.js';
import { initPWAInstall } from '../modules/pwa-install.js';
import { syncPendingPushSubscription } from '../modules/pushManager.js';

/**
 * ============================================================================
 * [WINTONCOIN] - PÁGINA: Login (Inicio de Sesión)
 * ============================================================================
 * Módulo de autenticación FinTech con diseño encapsulado (CSS Modules).
 * 
 * Principios de Seguridad & Ciberseguridad:
 * - Zero-Leakage: Estilos 100% aislados que nunca interfieren con la Landing.
 * - Zero Hardcoded Secrets: Endpoints y configuraciones dinámicas.
 * - OWASP A07: Sanitización de inputs y prevención de replay attacks.
 * - Soporte nativo para cookies de sesión HttpOnly y sincronización push.
 * ============================================================================
 */
function Login() {
  const location = useLocation();

  // Estados del formulario
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  // Parámetro de retorno seguro (returnTo)
  const urlParams = new URLSearchParams(location.search);
  const returnTo = getSafeReturnTo(urlParams.get('returnTo'));

  useEffect(() => {
    // Inicialización del instalador PWA
    initPWAInstall();
  }, []);

  /**
   * Alterna la visibilidad del campo contraseña
   */
  const togglePassword = () => {
    setShowPassword(prev => !prev);
  };

  /**
   * Procesa el envío seguro del formulario de inicio de sesión
   */
  const handleSubmit = async (event) => {
    event.preventDefault();

    const trimmedIdentifier = identifier.trim();
    if (!trimmedIdentifier || !password) {
      showCustomAlert('Por favor, ingresa tu usuario/email y tu contraseña.');
      return;
    }

    setIsLoading(true);
    const API_URL = getApiUrl();
    const loginUrl = `${API_URL}/login`;

    try {
      const response = await fetch(loginUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include', // Imprescindible para cookies de sesión en Android WebView y Web
        body: JSON.stringify({ identifier: trimmedIdentifier, password }),
      });

      if (response.ok) {
        const result = await response.json();

        if (result.token && result.username) {
          localStorage.setItem('token', result.token);
          localStorage.setItem('username', result.username);

          if (result.requires_terms_acceptance) {
            localStorage.setItem('requires_terms_acceptance', 'true');
          } else {
            localStorage.removeItem('requires_terms_acceptance');
          }

          // Sincronizar suscripción push en segundo plano (si existe)
          try {
            await syncPendingPushSubscription();
          } catch (pushErr) {
            console.warn('[Login] Aviso no crítico en sincronización push:', pushErr);
          }

          if (result.requires_terms_acceptance) {
            showCustomAlert(
              'Actualizamos nuestras condiciones; acéptalas al entrar para operar normalmente.',
              () => {
                window.location.href = returnTo || '/dashboard';
              }
            );
          } else {
            sessionStorage.setItem('winton_login_notice', 'Sesión iniciada correctamente.');
            // Redirección exitosa hacia el Dashboard en React
            window.location.href = returnTo || '/dashboard';
          }
        } else {
          showCustomAlert('No pudimos iniciar tu sesión ahora. Intenta de nuevo en un momento.');
        }
      } else {
        const errorResult = await response.json().catch(() => ({ message: 'Revisa tu usuario y contraseña.' }));
        showCustomAlert(errorResult.message || 'Revisa tu usuario y contraseña.');
        setPassword(''); // Limpieza defensiva del campo contraseña
      }
    } catch (error) {
      console.error('[Login] Error de red o conexión al servidor:', error);
      showCustomAlert('No pudimos conectarnos ahora. Revisa tu internet e inténtalo de nuevo.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className={styles.authWrapper}>
      <div className={styles.authCard}>
        {/* Logo oficial enlazado al inicio */}
        <Link to="/" title="Ir al Inicio">
          <img src="assets/icons/icon-192x192.png" alt="WintonCoin" className={styles.authLogo} />
        </Link>
        <h1 className={styles.authTitle}>Bienvenido</h1>

        {/* Formulario de Login */}
        <form id="loginForm" onSubmit={handleSubmit}>
          <div className={styles.formGroup}>
            <label htmlFor="identifier" className={styles.formLabel}>
              Inicia sesión con tu Usuario o Email:
            </label>
            <input
              type="text"
              id="identifier"
              name="identifier"
              placeholder="Tu nombre de usuario o correo electrónico"
              required
              autoComplete="username"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              disabled={isLoading}
              className={styles.formInput}
            />
          </div>

          <div className={styles.formGroup}>
            <label htmlFor="password" className={styles.formLabel}>
              Contraseña:
            </label>
            <div className={styles.passwordWrapper}>
              <input
                type={showPassword ? 'text' : 'password'}
                id="password"
                name="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={isLoading}
                className={styles.formInput}
              />
              <span
                className={styles.passwordToggle}
                onClick={togglePassword}
                role="button"
                tabIndex={0}
                aria-label={showPassword ? 'Ocultar contraseña' : 'Ver contraseña'}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  {showPassword ? (
                    <>
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </>
                  ) : (
                    <>
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </>
                  )}
                </svg>
              </span>
            </div>
            <div className={styles.forgotPasswordWrapper}>
              <Link to="/forgot-password" className={styles.forgotPasswordLink}>
                ¿Olvidaste tu contraseña?
              </Link>
            </div>
          </div>

          <div>
            <button
              type="submit"
              disabled={isLoading}
              className={styles.btnSubmit}
              style={{ opacity: isLoading ? 0.7 : 1 }}
            >
              {isLoading ? 'Ingresando...' : 'Ingresar'}
            </button>
          </div>
        </form>

        {/* Botón hacia Registro */}
        <Link
          to={returnTo ? `/register?returnTo=${encodeURIComponent(returnTo)}` : '/register'}
          className={styles.btnSecondary}
        >
          Registrarse
        </Link>

        {/* Nota discreta de política de cuenta única (sin pop-up bloqueante) */}
        <p style={{ marginTop: '1rem', textAlign: 'center', fontSize: '0.84rem', color: '#94a3b8' }}>
          Solo se permite una cuenta por persona.
        </p>

        {/* Enlace de regreso instantáneo con React Router */}
        <div style={{ marginTop: '1.25rem', textAlign: 'center' }}>
          <Link to="/" className={styles.backHomeLink}>
            ← Volver al sitio principal
          </Link>
        </div>
      </div>
    </div>
  );
}

export default Login;
