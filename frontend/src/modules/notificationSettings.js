// ============================================================================
// WintonCoin - Notification Settings Module
// ============================================================================

import { getApiUrl, showCustomAlert, getAuthToken } from './index.js';

let loadedLegacySettings = null;
let legacyLoadSeq = 0;

function setLegacyControlsDisabled(disabled) {
    const saveBtn = document.getElementById('saveNotificationSettings');
    const socialEl = document.getElementById('notifSocialSwitch');
    const marketingEl = document.getElementById('notifMarketingSwitch');
    const officialTasksEl = document.getElementById('notifOfficialTasksSwitch');
    if (saveBtn) saveBtn.disabled = disabled;
    if (socialEl) socialEl.disabled = disabled;
    if (marketingEl) marketingEl.disabled = disabled;
    if (officialTasksEl) officialTasksEl.disabled = disabled;
}

/**
 * Initializes notification settings modal and event listeners
 */
export function initializeNotificationSettings() {
    const modal = document.getElementById('settingsModal');
    const openBtn = document.getElementById('openSettingsModal');
    const closeBtn = document.getElementById('closeSettingsModal');
    const saveBtn = document.getElementById('saveNotificationSettings');

    if (!modal || !openBtn || !closeBtn || !saveBtn) {
        console.warn('[NotificationSettings] Required elements not found');
        return;
    }

    const dismiss = () => {
        legacyLoadSeq++;
        loadedLegacySettings = null;
        setLegacyControlsDisabled(true);
        modal.style.display = 'none';
    };

    // Open modal
    openBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        loadedLegacySettings = null;
        setLegacyControlsDisabled(true);
        modal.style.display = 'block';
        await loadNotificationSettings();
    });

    // Close modal
    closeBtn.addEventListener('click', dismiss);

    // Close on outside click
    window.addEventListener('click', (e) => {
        if (e.target === modal) dismiss();
    });

    // Save settings
    saveBtn.addEventListener('click', async () => {
        await saveNotificationSettings();
    });
}

/**
 * Loads current notification settings from server
 */
async function loadNotificationSettings() {
    const API_URL = getApiUrl();
    const token = getAuthToken();
    const seq = ++legacyLoadSeq;

    if (!token) {
        showCustomAlert('Debes iniciar sesión para acceder a la configuración.');
        return;
    }

    try {
        const response = await fetch(`${API_URL}/api/notifications/settings`, {
            method: 'GET',
            cache: 'no-store',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });

        if (!response.ok) {
            throw new Error('Error al cargar preferencias');
        }

        const settings = await response.json();
        if (seq !== legacyLoadSeq) return;

        const normalized = {
            social: settings.social !== false,
            marketing: settings.marketing !== false,
            official_tasks: settings.official_tasks === true
        };
        loadedLegacySettings = normalized;

        // Update UI
        document.getElementById('notifSecuritySwitch').checked = true; // Always true
        document.getElementById('notifSocialSwitch').checked = normalized.social;
        document.getElementById('notifMarketingSwitch').checked = normalized.marketing;
        const officialTasksEl = document.getElementById('notifOfficialTasksSwitch');
        if (officialTasksEl) officialTasksEl.checked = normalized.official_tasks;
        setLegacyControlsDisabled(false);

    } catch (error) {
        if (seq !== legacyLoadSeq) return;
        loadedLegacySettings = null;
        setLegacyControlsDisabled(true);
        console.error('[NotificationSettings] Load error:', error);
        showCustomAlert('No se pudieron cargar las preferencias de notificaciones.');
    }
}

/**
 * Saves ONLY modified notification settings to server (partial atomic update).
 */
async function saveNotificationSettings() {
    if (!loadedLegacySettings) return;
    const API_URL = getApiUrl();
    const token = getAuthToken();

    if (!token) {
        showCustomAlert('Debes iniciar sesión para guardar la configuración.');
        return;
    }

    try {
        const social = document.getElementById('notifSocialSwitch').checked;
        const marketing = document.getElementById('notifMarketingSwitch').checked;
        const officialTasksEl = document.getElementById('notifOfficialTasksSwitch');
        const payloadSettings = {};
        if (social !== loadedLegacySettings.social) payloadSettings.social = social;
        if (marketing !== loadedLegacySettings.marketing) payloadSettings.marketing = marketing;
        if (officialTasksEl && officialTasksEl.checked !== loadedLegacySettings.official_tasks) {
            payloadSettings.official_tasks = officialTasksEl.checked;
        }
        if (Object.keys(payloadSettings).length === 0) {
            showCustomAlert('No hay cambios pendientes por guardar.');
            return;
        }

        const response = await fetch(`${API_URL}/api/notifications/settings`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                settings: payloadSettings
            })
        });

        if (!response.ok) {
            throw new Error('Error al guardar preferencias');
        }

        const result = await response.json();
        const saved = result?.settings || { ...loadedLegacySettings, ...payloadSettings };
        loadedLegacySettings = {
            social: saved.social !== false,
            marketing: saved.marketing !== false,
            official_tasks: saved.official_tasks === true
        };
        showCustomAlert('✅ Preferencias guardadas correctamente');

        // Close modal after success
        setTimeout(() => {
            document.getElementById('settingsModal').style.display = 'none';
        }, 1500);

    } catch (error) {
        console.error('[NotificationSettings] Save error:', error);
        showCustomAlert('❌ No se pudieron guardar las preferencias. Inténtalo de nuevo.');
    }
}
