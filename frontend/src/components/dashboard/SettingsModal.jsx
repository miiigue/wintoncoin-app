import React, { useState, useEffect } from 'react';
import { usePWA } from '../../context/PWAContext';
import { getApiUrl } from '../../modules/config';
import { showCustomAlert } from '../../modules/alerts';

/**
 * ============================================================================
 * [WINTONCOIN] - DASHBOARD: SettingsModal (React SPA 2026)
 * ============================================================================
 * Modal de configuración de usuario, preferencias y descarga PWA:
 * - Paridad visual 100% con #settingsModal de style.css y admin-switch.css.
 * - Tres switches canónicos de notificaciones:
 *   1. Seguridad y Transacciones (Siempre activo, inmutable por seguridad bancaria).
 *   2. Actividad Social.
 *   3. Novedades y Promociones.
 * - Guardado persistente contra PUT /api/notifications/settings.
 * - Sección de Descarga PWA (.settings-pwa-section) integrada con PWAContext.
 * - Cierre de sesión seguro.
 * ============================================================================
 */
export default function SettingsModal({ isOpen, onClose, onLogout }) {
  const { isInstallable, isInstalled, promptInstall } = usePWA();
  const [socialEnabled, setSocialEnabled] = useState(true);
  const [marketingEnabled, setMarketingEnabled] = useState(true);
  const [officialTasksEnabled, setOfficialTasksEnabled] = useState(false);
  const [initialPrefs, setInitialPrefs] = useState(null);
  const [loadStatus, setLoadStatus] = useState('idle'); // 'idle' | 'loading' | 'ready' | 'error'
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [pwaStatus, setPwaStatus] = useState('');

  // Cargar preferencias frescas del backend al abrir; descartar borrador y cancelar lecturas al cerrar.
  useEffect(() => {
    if (!isOpen) {
      setInitialPrefs(null);
      setLoadStatus('idle');
      setSocialEnabled(true);
      setMarketingEnabled(true);
      setOfficialTasksEnabled(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setLoadStatus('loading');
    setInitialPrefs(null);

    const loadSettings = async () => {
      try {
        const token = localStorage.getItem('token');
        if (!token) {
          if (active) setLoadStatus('error');
          return;
        }
        const API_URL = getApiUrl();
        const res = await fetch(`${API_URL}/api/notifications/settings`, {
          headers: { 'Authorization': `Bearer ${token}` },
          cache: 'no-store',
          signal: controller.signal
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!active) return;
        const loaded = {
          social: data.social !== false,
          marketing: data.marketing !== false,
          official_tasks: data.official_tasks === true
        };
        setSocialEnabled(loaded.social);
        setMarketingEnabled(loaded.marketing);
        setOfficialTasksEnabled(loaded.official_tasks);
        setInitialPrefs(loaded);
        setLoadStatus('ready');
      } catch (err) {
        if (!active || err?.name === 'AbortError') return;
        console.warn('[SettingsModal] Error al cargar preferencias:', err);
        setInitialPrefs(null);
        setLoadStatus('error');
      }
    };

    loadSettings();
    return () => {
      active = false;
      controller.abort();
    };
  }, [isOpen, loadAttempt]);

  if (!isOpen) return null;

  const isControlsLocked = loadStatus !== 'ready' || isSaving;

  const handleSaveSettings = async () => {
    if (loadStatus !== 'ready' || !initialPrefs) return;
    // Enviar únicamente los campos modificados durante esta apertura (actualización parcial segura).
    const changedSettings = {};
    if (socialEnabled !== initialPrefs.social) changedSettings.social = socialEnabled;
    if (marketingEnabled !== initialPrefs.marketing) changedSettings.marketing = marketingEnabled;
    if (officialTasksEnabled !== initialPrefs.official_tasks) changedSettings.official_tasks = officialTasksEnabled;

    if (Object.keys(changedSettings).length === 0) {
      showCustomAlert('No hay cambios pendientes por guardar.');
      return;
    }

    setIsSaving(true);
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        showCustomAlert('Debes iniciar sesión para guardar la configuración.');
        return;
      }
      const API_URL = getApiUrl();
      const res = await fetch(`${API_URL}/api/notifications/settings`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          settings: changedSettings
        })
      });

      if (res.ok) {
        const result = await res.json();
        const saved = result?.settings || { ...initialPrefs, ...changedSettings };
        const synced = {
          social: saved.social !== false,
          marketing: saved.marketing !== false,
          official_tasks: saved.official_tasks === true
        };
        setSocialEnabled(synced.social);
        setMarketingEnabled(synced.marketing);
        setOfficialTasksEnabled(synced.official_tasks);
        setInitialPrefs(synced);
        showCustomAlert('✅ Preferencias guardadas correctamente.');
      } else {
        showCustomAlert('Error al guardar las preferencias.');
      }
    } catch (err) {
      console.error('[SettingsModal] Error al guardar preferencias:', err);
      showCustomAlert('Error de conexión al guardar preferencias.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleInstallClick = async () => {
    try {
      const success = await promptInstall();
      if (success) {
        setPwaStatus('¡Gracias por instalar WintonCoin!');
      } else {
        setPwaStatus('Instalación pospuesta o no disponible en este navegador.');
      }
    } catch (_) {
      setPwaStatus('Usa el menú del navegador: "Agregar a pantalla principal".');
    }
  };

  return (
    <div
      id="settingsModal"
      className="modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      style={{ display: 'flex' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-content" style={{ maxWidth: '500px' }}>
        <span
          className="close-button"
          id="closeSettingsModal"
          onClick={onClose}
          role="button"
          tabIndex={0}
          aria-label="Cerrar"
        >
          &times;
        </span>

        <h2 id="settings-modal-title" style={{ marginBottom: '20px' }}>⚙️ Configuración</h2>

        {/* Sección de Notificaciones */}
        <div className="settings-section">
          <h3 style={{ marginBottom: '15px', color: '#4a90d9' }}>🔔 Notificaciones</h3>
          <p style={{ fontSize: '0.9em', color: '#888', marginBottom: '20px' }}>
            Controla qué tipo de notificaciones deseas recibir.
          </p>
          {loadStatus === 'loading' && (
            <p role="status" style={{ fontSize: '0.88em', color: '#94a3b8', marginBottom: '14px' }}>
              Cargando tus preferencias actuales…
            </p>
          )}
          {loadStatus === 'error' && (
            <div role="alert" style={{ marginBottom: '16px', padding: '10px 12px', borderRadius: '10px', background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fecaca', fontSize: '0.86em', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
              <span>No pudimos cargar tus preferencias. Reintenta antes de modificarlas.</span>
              <button type="button" onClick={() => setLoadAttempt(n => n + 1)} style={{ minHeight: '44px', padding: '6px 12px', borderRadius: '8px', border: '1px solid rgba(254, 202, 202, 0.4)', background: 'transparent', color: '#ffffff', cursor: 'pointer', whiteSpace: 'nowrap', touchAction: 'manipulation' }}>
                Reintentar
              </button>
            </div>
          )}

          {/* Switch 1: Seguridad y Transacciones (Bloqueado) */}
          <div className="notification-setting-item">
            <div className="notification-setting-info">
              <strong>🔒 Seguridad y Transacciones</strong>
              <p style={{ fontSize: '0.85em', color: '#999', margin: '5px 0 0 0' }}>
                Alertas críticas de seguridad, pagos y verificaciones. <strong>Siempre activas.</strong>
              </p>
            </div>
            <label className="admin-switch" style={{ opacity: 0.6, cursor: 'not-allowed' }}>
              <input type="checkbox" id="notifSecuritySwitch" checked disabled readOnly />
              <span className="admin-slider"></span>
            </label>
          </div>

          {/* Switch 2: Actividad Social */}
          <div className="notification-setting-item">
            <div className="notification-setting-info">
              <strong>👥 Actividad Social</strong>
              <p style={{ fontSize: '0.85em', color: '#999', margin: '5px 0 0 0' }}>
                Mensajes, interacciones, tareas completadas y actividad de tus publicaciones.
              </p>
            </div>
            <label className="admin-switch">
              <input
                type="checkbox"
                id="notifSocialSwitch"
                checked={socialEnabled}
                disabled={isControlsLocked}
                onChange={(e) => setSocialEnabled(e.target.checked)}
              />
              <span className="admin-slider"></span>
            </label>
          </div>

          {/* Switch 3: Novedades y Promociones */}
          <div className="notification-setting-item">
            <div className="notification-setting-info">
              <strong>📢 Novedades y Promociones</strong>
              <p style={{ fontSize: '0.85em', color: '#999', margin: '5px 0 0 0' }}>
                Nuevas campañas, bonos, actualizaciones de la plataforma y ofertas especiales.
              </p>
            </div>
            <label className="admin-switch">
              <input
                type="checkbox"
                id="notifMarketingSwitch"
                checked={marketingEnabled}
                disabled={isControlsLocked}
                onChange={(e) => setMarketingEnabled(e.target.checked)}
              />
              <span className="admin-slider"></span>
            </label>
          </div>

          {/* Switch 4: Tareas Oficiales Públicas (Opt-in estricto, desactivado por defecto) */}
          <div className="notification-setting-item">
            <div className="notification-setting-info">
              <strong>🚀 Tareas oficiales públicas</strong>
              <p style={{ fontSize: '0.85em', color: '#999', margin: '5px 0 0 0' }}>
                Avísame cuando haya nuevas tareas oficiales.
              </p>
            </div>
            <label className="admin-switch">
              <input
                type="checkbox"
                id="notifOfficialTasksSwitch"
                checked={officialTasksEnabled}
                disabled={isControlsLocked}
                onChange={(e) => setOfficialTasksEnabled(e.target.checked)}
              />
              <span className="admin-slider"></span>
            </label>
          </div>

          <button
            id="saveNotificationSettings"
            type="button"
            className="action-button"
            style={{ marginTop: '25px', width: '100%' }}
            onClick={handleSaveSettings}
            disabled={isControlsLocked}
          >
            {isSaving ? 'Guardando...' : 'Guardar Preferencias'}
          </button>
        </div>

        {/* Sección de Descarga de la Aplicación (PWA Install) */}
        <div className="settings-section settings-pwa-section" id="pwa-settings-section">
          <h3 style={{ marginBottom: '15px', color: '#00d4aa' }}>📲 Descargar App</h3>
          <p style={{ fontSize: '0.9em', color: '#888', marginBottom: '20px' }}>
            Instala WintonCoin en tu dispositivo para acceso rápido desde la pantalla de inicio.
          </p>
          {isInstalled ? (
            <div style={{ color: '#10b981', fontWeight: 600, fontSize: '0.9rem' }}>
              ✅ Aplicación instalada en este dispositivo
            </div>
          ) : (
            <button
              id="pwa-settings-install-btn"
              type="button"
              onClick={handleInstallClick}
            >
              📲 Descargar App
            </button>
          )}
          {pwaStatus && (
            <p id="pwa-settings-status" className="pwa-settings-status">
              {pwaStatus}
            </p>
          )}
        </div>

        {/* Botón de Cierre de Sesión Seguro */}
        {onLogout && (
          <div style={{ marginTop: '20px', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: '15px' }}>
            <button
              type="button"
              className="action-button"
              style={{ width: '100%', background: 'rgba(239, 68, 68, 0.2)', border: '1px solid rgba(239, 68, 68, 0.4)', color: '#ef4444' }}
              onClick={onLogout}
            >
              Cerrar Sesión
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
