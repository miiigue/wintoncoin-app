import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import DashboardHeader from '../components/dashboard/DashboardHeader';
import WalletTabs from '../components/dashboard/WalletTabs';
import ReferralPromoCard from '../components/dashboard/ReferralPromoCard';
import QuickActions from '../components/dashboard/QuickActions';
import PublicationsFeed from '../components/dashboard/PublicationsFeed';
// BottomNav eliminado: no existía en contract_interaction.html original
import SettingsModal from '../components/dashboard/SettingsModal';
import PublicationTypeModal from '../components/dashboard/PublicationTypeModal';
import QuickSaleModal from '../components/dashboard/QuickSaleModal';
import SolidarioHistoryModal from '../components/dashboard/SolidarioHistoryModal';
import { getApiUrl } from '../modules/config';
import { displayAmount } from '../modules/financialUnits';
import { silentRefreshIfNeeded } from '../modules/auth';
import { showLegalAcceptanceModal } from '../modules/alerts';

/**
 * ============================================================================
 * [WINTONCOIN] - PÁGINA CENTRAL: Dashboard (React SPA 2026)
 * ============================================================================
 * Orquestador principal del panel de usuario, sucesor de contract_interaction.html:
 * - Paridad Visual Estricta: Conserva la identidad visual, colores y accesos que el usuario conoce.
 * - Arquitectura 100% React SPA: Cero parpadeos, cero saltos al monolito HTML legado.
 * - Desempeño Móvil de Alto Nivel: Navegación inferior fija, adaptada para la app Android y PWA.
 * - Cumplimiento FinTech: Regla terminológica absoluta ("Compromiso RED").
 * - Optimización de Recursos: Page Visibility API (suspensión inteligente de sondeos).
 * - Compliance SOC 2 / Legal: Verificación de términos y condiciones en arranque.
 * ============================================================================
 */
// Helper DRY para leer causas ocultas en localStorage sin lanzar ante JSON corrupto, null u objetos.
function readHiddenCauseIds(user) {
  if (!user) return [];
  try {
    const raw = localStorage.getItem(`hidden_causes_${user}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const PUBLICATIONS_PAGE_SIZE = 200;

/**
 * Suma dos importes decimales con precisión exacta de 6 decimales (BigInt).
 * Devuelve null si alguno de los dos valores falta o es inválido (fail-closed, sin inventar 0).
 */
function sumSixDecimalAmounts(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const toMicro = (val) => {
    const raw = String(val).trim().replace(',', '.');
    if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
    const negative = raw.startsWith('-');
    const clean = negative ? raw.slice(1) : raw;
    const [whole, frac = ''] = clean.split('.');
    const padded = (frac + '000000').slice(0, 6);
    const units = BigInt(whole || '0') * 1000000n + BigInt(padded);
    return negative ? -units : units;
  };
  const ua = toMicro(a);
  const ub = toMicro(b);
  if (ua === null || ub === null) return null;
  const total = ua + ub;
  const sign = total < 0n ? '-' : '';
  const abs = total < 0n ? -total : total;
  const whole = abs / 1000000n;
  const frac = String(abs % 1000000n).padStart(6, '0');
  return `${sign}${whole}.${frac}`;
}

export default function Dashboard() {
  const navigate = useNavigate();

  // Estados de Usuario y Autenticación
  const [username, setUsername] = useState(() => localStorage.getItem('username') || 'Usuario');
  const [token] = useState(() => localStorage.getItem('token'));

  // Estados Financieros
  const [activeTab, setActiveTab] = useState(() => localStorage.getItem('walletActiveTab') || 'billetera');
  const [platformSettings, setPlatformSettings] = useState(null);
  const [boosterBalance, setBoosterBalance] = useState('0');
  const [totalBlue, setTotalBlue] = useState(null);
  const [liquidBlue, setLiquidBlue] = useState(null);
  const [parkingBlue, setParkingBlue] = useState(null);
  const [redCommitment, setRedCommitment] = useState('0.0000');
  const [availableRedCapacity, setAvailableRedCapacity] = useState(null);
  const [reservedInTasks, setReservedInTasks] = useState(null);
  const [walletAddress, setWalletAddress] = useState('');

  // Timers de Cuentas Regresivas FinTech
  const [nextUnlockAt, setNextUnlockAt] = useState(null);
  const [nextUnlockAmount, setNextUnlockAmount] = useState(null);
  const [nextDueAt, setNextDueAt] = useState(null);
  const [nextDueAmount, setNextDueAmount] = useState(null);

  // Expediente SOS Venezuela (si el usuario tiene uno registrado)
  const [sosCase, setSosCase] = useState(null);

  // Feed de Publicaciones (estado único de carga para evitar desincronización entre carga inicial y Cargar más)
  const [publications, setPublications] = useState([]);
  const [publicationsLoadMode, setPublicationsLoadMode] = useState('initial'); // 'idle' | 'initial' | 'more'
  const isLoadingPublications = publicationsLoadMode === 'initial';
  const isLoadingMore = publicationsLoadMode === 'more';
  const [hasMorePublications, setHasMorePublications] = useState(false);
  const [publicationsError, setPublicationsError] = useState(null);
  const publicationsQueryRef = useRef({ filter: 'all', sort: 'recent', search: '' });
  const publicationsOffsetRef = useRef(0);
  const publicationsRequestSeqRef = useRef(0);
  const explicitPublicationsInFlightRef = useRef(false);
  const silentPublicationsInFlightRef = useRef(false);

  // Notificaciones
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);

  // Estados de Modales
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [publicationTypeModalOpen, setPublicationTypeModalOpen] = useState(false);
  const [quickSaleModalOpen, setQuickSaleModalOpen] = useState(false);
  const [solidarioHistoryOpen, setSolidarioHistoryOpen] = useState(false);

  // Estados de Configuración, Tooltips y Enlaces Dinámicos
  const [isPreLaunch, setIsPreLaunch] = useState(false);
  const [showPrelaunchTooltip, setShowPrelaunchTooltip] = useState(false);
  const [loginNotice, setLoginNotice] = useState('');
  const [hasMomentum, setHasMomentum] = useState(false);
  const [hasDonations, setHasDonations] = useState(false);

  // Referencia para control de intervalo de sondeo
  const pollingIntervalRef = useRef(null);

  // 1. Guard de Autenticación
  useEffect(() => {
    if (!token) {
      const returnTo = encodeURIComponent(window.location.pathname + window.location.search);
      navigate(`/login?returnTo=${returnTo}`, { replace: true });
    }
  }, [token, navigate]);

  useEffect(() => {
    const notice = sessionStorage.getItem('winton_login_notice');
    if (!notice) return undefined;
    sessionStorage.removeItem('winton_login_notice');
    setLoginNotice(notice);
    const timer = window.setTimeout(() => setLoginNotice(''), 3000);
    return () => window.clearTimeout(timer);
  }, []);

  // 2. Consulta de Saldos del Usuario (Sincronización dual: Balance + Perfil Impulsor)
  const fetchUserBalances = useCallback(async () => {
    if (!token) return;
    try {
      const API_URL = getApiUrl();
      const [balRes, boostRes] = await Promise.all([
        fetch(`${API_URL}/api/me/balance`, {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        fetch(`${API_URL}/api/me/booster-profile`, {
          headers: { 'Authorization': `Bearer ${token}` }
        })
      ]);

      if (balRes.ok) {
        const data = await balRes.json();
        if (data.username) setUsername(data.username);
        if (data.web3_wallet_address) setWalletAddress(data.web3_wallet_address);

        // Mapeo preciso de saldos FinTech (fail-closed: nunca convertir datos ausentes en 0 falso):
        // Saldo total BLUE = disponible para vender + en espera, manteniendo ambos desglosados.
        const blueLiqRaw = data.blue_balance ?? data.balance_blue;
        const blueEscrowRaw = data.escrow_blue_balance ?? data.escrow_balance_blue;
        const hasBlueLiq = blueLiqRaw !== null && blueLiqRaw !== undefined && String(blueLiqRaw).trim() !== '' && Number.isFinite(Number(blueLiqRaw));
        const hasBlueEscrow = blueEscrowRaw !== null && blueEscrowRaw !== undefined && String(blueEscrowRaw).trim() !== '' && Number.isFinite(Number(blueEscrowRaw));
        const computedTotalBlue = sumSixDecimalAmounts(blueLiqRaw, blueEscrowRaw);
        const redBal = data.red_balance ?? data.balance_red ?? 0;
        const hasAvailCap = data.available_capacity !== null && data.available_capacity !== undefined && String(data.available_capacity).trim() !== '' && Number.isFinite(Number(data.available_capacity)) && Number(data.available_capacity) >= 0;
        const availRed = hasAvailCap ? Number(data.available_capacity) : null;
        const rawTasksReserved = data.reserved_in_tasks ?? data.tasks_reserved;
        const hasTasksReserved = rawTasksReserved !== null && rawTasksReserved !== undefined && String(rawTasksReserved).trim() !== '' && Number.isFinite(Number(rawTasksReserved)) && Number(rawTasksReserved) >= 0;

        setTotalBlue(computedTotalBlue !== null ? displayAmount(computedTotalBlue) : null);
        setLiquidBlue(hasBlueLiq ? displayAmount(blueLiqRaw) : null);
        setParkingBlue(hasBlueEscrow ? displayAmount(blueEscrowRaw) : null);
        setRedCommitment(displayAmount(redBal));
        setAvailableRedCapacity(availRed !== null ? displayAmount(availRed) : null);
        setReservedInTasks(hasTasksReserved ? displayAmount(rawTasksReserved) : null);

        // Timers de cuenta regresiva
        setNextUnlockAt(data.next_unlock_at || null);
        setNextUnlockAmount(data.next_unlock_amount || null);
        setNextDueAt(data.next_due_at || null);
        setNextDueAmount(data.next_due_amount || null);
      }

      if (boostRes.ok) {
        const bData = await boostRes.json();
        setBoosterBalance(displayAmount(bData.total_booster_blue ?? bData.booster_balance ?? 0));
      }
    } catch (err) {
      console.warn('[Dashboard] Aviso al consultar balance:', err);
    }
  }, [token]);

  // 3. Verificación de Cumplimiento Legal (Gate Regulatorio SOC 2)
  const checkLegalCompliance = useCallback(async () => {
    if (!token) return;
    try {
      const API_URL = getApiUrl();
      const res = await fetch(`${API_URL}/api/legal/status`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        const payload = await res.json();
        if (payload.requires_terms_acceptance && payload.pending_documents?.length > 0) {
          if (typeof showLegalAcceptanceModal === 'function') {
            showLegalAcceptanceModal(
              payload.pending_documents,
              () => {
                console.log('[LEGAL] Términos y condiciones aceptados.');
              },
              () => {
                console.log('[LEGAL] Aceptación pospuesta.');
              }
            );
          }
        }
      }
    } catch (err) {
      console.warn('[Dashboard] Aviso al verificar estado legal:', err);
    }
  }, [token]);

  // 4. Consulta de Expediente SOS Venezuela
  const fetchSosCase = useCallback(async (user) => {
    if (!user) return;
    try {
      const API_URL = getApiUrl();
      const res = await fetch(`${API_URL}/api/public/sos-venezuela/my-case?username=${encodeURIComponent(user)}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.has_case && data.case) {
          setSosCase(data.case);
        }
      }
    } catch (_) {}
  }, []);

  // 5. Consulta de Publicaciones Activas y Causas Solidarias (paginación real + prioridad a cargas explícitas)
  const fetchPublications = useCallback(async (filterMode = 'all', options = {}) => {
    const append = options.append === true;
    const silent = options.silent === true && !append;
    // Prioridad absoluta a cargas explícitas (initial/more): un refresco silencioso jamás
    // incrementa la secuencia ni cancela o deja atascada una solicitud del usuario.
    if (silent && (
      explicitPublicationsInFlightRef.current
      || silentPublicationsInFlightRef.current
      || publicationsOffsetRef.current > PUBLICATIONS_PAGE_SIZE
    )) {
      return;
    }

    const nextSort = options.sort || publicationsQueryRef.current.sort || 'recent';
    const nextSearch = typeof options.search === 'string' ? options.search : publicationsQueryRef.current.search;
    const normalizedFilter = filterMode || 'all';
    const nextOffset = append ? publicationsOffsetRef.current : 0;
    const reqSeq = ++publicationsRequestSeqRef.current;

    if (silent) {
      silentPublicationsInFlightRef.current = true;
    } else {
      explicitPublicationsInFlightRef.current = true;
      publicationsQueryRef.current = { filter: normalizedFilter, sort: nextSort, search: nextSearch };
    }

    if (append) {
      setPublicationsLoadMode('more');
    } else if (!silent) {
      setPublicationsLoadMode('initial');
      setPublicationsError(null);
      publicationsOffsetRef.current = 0;
    }

    try {
      const API_URL = getApiUrl();
      const user = username || localStorage.getItem('username') || '';
      const params = new URLSearchParams({
        user,
        limit: String(PUBLICATIONS_PAGE_SIZE),
        offset: String(nextOffset),
        includeMeta: '1',
        sort: nextSort === 'default' ? 'recent' : nextSort
      });
      if (normalizedFilter === 'hidden') {
        params.set('filter', 'hidden');
      } else {
        params.set('category', normalizedFilter);
      }
      if (nextSearch.trim()) {
        params.set('search', nextSearch.trim().slice(0, 100));
      }

      const authHeaders = token ? { 'Authorization': `Bearer ${token}` } : {};
      const [pubRes, causesRes] = await Promise.all([
        fetch(`${API_URL}/publications/active?${params.toString()}`, { headers: authHeaders }),
        (!append && token) ? fetch(`${API_URL}/api/humanitarian/causes/approved`, {
          headers: authHeaders
        }) : Promise.resolve(null)
      ]);

      // Descartar si ya se disparó una consulta más reciente o cambió la sesión.
      if (reqSeq !== publicationsRequestSeqRef.current) return;

      if (pubRes.status === 401) {
        if (!append) setPublications([]);
        setHasMorePublications(false);
        setPublicationsError({
          kind: 'auth',
          message: normalizedFilter === 'hidden'
            ? 'Tu sesión venció. Inicia sesión de nuevo para ver tus publicaciones ocultas.'
            : 'Tu sesión venció. Inicia sesión de nuevo para actualizar tus publicaciones.'
        });
        return;
      }

      if (!pubRes.ok) {
        if (silent) return;
        if (!append) setPublications([]);
        setHasMorePublications(false);
        setPublicationsError({
          kind: 'network',
          message: 'No pudimos cargar las publicaciones en este momento. Intenta de nuevo.'
        });
        return;
      }

      const data = await pubRes.json();
      if (reqSeq !== publicationsRequestSeqRef.current) return;

      // Validar forma estricta de respuesta 200 (nunca aceptar JSON incompleto como lista vacía).
      const hasValidShape = Array.isArray(data) || (Boolean(data) && typeof data === 'object' && Array.isArray(data.publications));
      if (!hasValidShape) {
        if (silent) return;
        if (!append) setPublications([]);
        setHasMorePublications(false);
        setPublicationsError({
          kind: 'network',
          message: 'La respuesta del servidor no llegó completa. Intenta de nuevo.'
        });
        return;
      }

      const pubs = Array.isArray(data) ? data : data.publications;
      const serverHasMore = !Array.isArray(data) && Boolean(data.hasMore);
      publicationsOffsetRef.current = nextOffset + pubs.length;
      setHasMorePublications(serverHasMore);
      setPublicationsError(null);

      let mappedCauses = [];
      if (!append) {
        let causes = [];
        if (causesRes && causesRes.ok) {
          const cData = await causesRes.json();
          if (reqSeq !== publicationsRequestSeqRef.current) return;
          if (cData.success && Array.isArray(cData.causes)) {
            causes = cData.causes;
          }
        }

        // Lectura segura de causas humanitarias ocultadas (tolera JSON corrupto, null u objeto).
        const hiddenCauseIds = readHiddenCauseIds(user);
        const filteredCauses = causes.filter(c => {
          const isHidden = hiddenCauseIds.includes(c.id);
          return normalizedFilter === 'hidden' ? isHidden : !isHidden;
        });

        mappedCauses = filteredCauses.map(cause => ({
          id: `cause-${cause.id}`,
          cause_id: cause.id,
          title: cause.title,
          description: cause.story,
          goal_amount: cause.goal_amount,
          current_amount: cause.current_amount,
          amount_on_hold: cause.amount_on_hold,
          created_at: cause.created_at,
          author_username: cause.creator_username,
          beneficiary_username: cause.beneficiary_username,
          foundation_name: cause.foundation_name,
          category: 'donation',
          is_humanitarian_cause: true,
          image_urls: (cause.evidence_urls || []).filter(url => {
            if (!url || typeof url !== 'string') return false;
            const lower = url.toLowerCase();
            return lower.includes('/uploads/') || /\.(webp|png|jpg|jpeg|gif)(\?.*)?$/i.test(lower);
          }),
          available_slots: 1,
          blue_cost: 0
        }));
      }

      if (reqSeq !== publicationsRequestSeqRef.current) return;

      if (append) {
        setPublications(prev => {
          const seen = new Set(prev.map(p => String(p.id)));
          const uniqueNew = pubs.filter(p => !seen.has(String(p.id)));
          return [...prev, ...uniqueNew];
        });
      } else {
        setPublications([...mappedCauses, ...pubs]);
      }
    } catch (err) {
      if (reqSeq !== publicationsRequestSeqRef.current) return;
      if (silent) return;
      console.error('[Dashboard] Error al consultar publicaciones:', err);
      if (!append) setPublications([]);
      setHasMorePublications(false);
      setPublicationsError({
        kind: 'network',
        message: 'No pudimos conectar para cargar las publicaciones. Revisa tu conexión e intenta de nuevo.'
      });
    } finally {
      if (silent) {
        silentPublicationsInFlightRef.current = false;
      } else if (reqSeq === publicationsRequestSeqRef.current) {
        explicitPublicationsInFlightRef.current = false;
        setPublicationsLoadMode('idle');
      }
    }
  }, [token, username]);

  // Manejador para ocultar publicación o causa
  const handleHidePublication = async (pub) => {
    const API_URL = getApiUrl();
    const user = username || localStorage.getItem('username');
    const seqAtStart = publicationsRequestSeqRef.current;
    if (pub.is_humanitarian_cause) {
      const key = `hidden_causes_${user}`;
      const hidden = readHiddenCauseIds(user);
      if (!hidden.includes(pub.cause_id)) {
        hidden.push(pub.cause_id);
        try { localStorage.setItem(key, JSON.stringify(hidden)); } catch { /* noop */ }
      }
      if (seqAtStart === publicationsRequestSeqRef.current) {
        setPublications(prev => prev.filter(p => p.id !== pub.id));
      }
    } else {
      try {
        const res = await fetch(`${API_URL}/api/publications/hide`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ publicationId: pub.id, username: user })
        });
        // Solo descontar offset y quitar de la lista si seguimos en la misma consulta/filtro.
        if (res.ok && seqAtStart === publicationsRequestSeqRef.current) {
          publicationsOffsetRef.current = Math.max(0, publicationsOffsetRef.current - 1);
          setPublications(prev => prev.filter(p => p.id !== pub.id));
        }
      } catch (err) {
        console.warn('[Dashboard] Error al ocultar publicación:', err);
      }
    }
  };

  // Manejador para restaurar publicación o causa oculta
  const handleUnhidePublication = async (pub) => {
    const API_URL = getApiUrl();
    const user = username || localStorage.getItem('username');
    const seqAtStart = publicationsRequestSeqRef.current;
    if (pub.is_humanitarian_cause) {
      const key = `hidden_causes_${user}`;
      const hidden = readHiddenCauseIds(user);
      const updated = hidden.filter(id => id !== pub.cause_id);
      try { localStorage.setItem(key, JSON.stringify(updated)); } catch { /* noop */ }
      if (seqAtStart === publicationsRequestSeqRef.current) {
        setPublications(prev => prev.filter(p => p.id !== pub.id));
      }
    } else {
      try {
        const res = await fetch(`${API_URL}/api/publications/unhide`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ publicationId: pub.id, username: user })
        });
        // Solo descontar offset y quitar de la lista si seguimos en la misma consulta/filtro.
        if (res.ok && seqAtStart === publicationsRequestSeqRef.current) {
          publicationsOffsetRef.current = Math.max(0, publicationsOffsetRef.current - 1);
          setPublications(prev => prev.filter(p => p.id !== pub.id));
        }
      } catch (err) {
        console.warn('[Dashboard] Error al restaurar publicación:', err);
      }
    }
  };

  // 6. Consulta de Notificaciones del Usuario (/api/me/notifications)
  const fetchNotifications = useCallback(async () => {
    if (!token) return;
    try {
      const API_URL = getApiUrl();
      const res = await fetch(`${API_URL}/api/me/notifications`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        const notifs = Array.isArray(data) ? data : data.notifications || [];
        setNotifications(notifs);
        setUnreadCount(notifs.filter(n => !n.is_read).length);
      }
    } catch (_) {}
  }, [token]);

  // Acciones de Notificaciones
  const handleClearNotifications = async () => {
    if (!token) return;
    try {
      const API_URL = getApiUrl();
      await fetch(`${API_URL}/api/me/notifications/mark-read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        }
      });
      setNotifications([]);
      setUnreadCount(0);
    } catch (_) {}
  };

  const handleDismissNotification = async (notifId) => {
    if (!token) return;
    try {
      const API_URL = getApiUrl();
      await fetch(`${API_URL}/api/me/notifications/${notifId}/dismiss`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        }
      });
      setNotifications(prev => prev.filter(n => n.id !== notifId));
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch (_) {}
  };

  // 7. Verificación de Plataforma (Pre-Lanzamiento), Momentum y Causas Propias
  const fetchAppConfigAndStatus = useCallback(async () => {
    try {
      const API_URL = getApiUrl();
      // Verificación de Pre-Lanzamiento y Paridad Canónica con Vanilla
      const setRes = await fetch(`${API_URL}/api/platform-settings`);
      if (setRes.ok) {
        const sData = await setRes.json();
        const preLaunchActive = sData.pre_launch_mode_enabled === true;
        setIsPreLaunch(preLaunchActive);
        setPlatformSettings(sData);

        // Canónico con Vanilla (contract-interaction.js líneas 713-722):
        // Si pre-lanzamiento está activo -> 'impulsor'
        // Si pre-lanzamiento está DESACTIVADO -> 'billetera' (o preferencia del usuario en localStorage)
        setActiveTab(prev => {
          if (preLaunchActive) {
            return 'impulsor';
          }
          const savedTab = localStorage.getItem('walletActiveTab');
          return savedTab || 'billetera';
        });
      }

      // Verificación de Momentum
      if (token) {
        const momRes = await fetch(`${API_URL}/api/momentum/profile`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (momRes.ok) {
          const mData = await momRes.json();
          if (mData && mData.tier && mData.tier !== 'PENDIENTE' && mData.tier !== 'RECHAZADO') {
            setHasMomentum(true);
          }
        }

        // Verificación de Donaciones Propias
        const causeRes = await fetch(`${API_URL}/api/humanitarian/causes/my`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (causeRes.ok) {
          const cData = await causeRes.json();
          if (cData && cData.causes && cData.causes.length > 0) {
            setHasDonations(true);
          }
        }
      }
    } catch (err) {
      console.warn('[Dashboard] Aviso consultando estado de plataforma y enlaces dinámicos:', err);
    }
  }, [token]);

  // Carga inicial y orquestación del ciclo de vida
  useEffect(() => {
    // 1. Silent token refresh para mantener viva la sesión sin interrupciones
    silentRefreshIfNeeded().catch(err => console.warn('[Dashboard] Silent refresh en arranque:', err));

    // 2. Cargas iniciales
    fetchUserBalances();
    fetchSosCase(username);
    fetchPublications();
    fetchNotifications();
    checkLegalCompliance();
    fetchAppConfigAndStatus();

    const refreshLiveData = () => {
      void fetchUserBalances();
      void fetchNotifications();
      const q = publicationsQueryRef.current;
      void fetchPublications(q.filter, { sort: q.sort, search: q.search, silent: true });
    };
    window.addEventListener('winton:incoming-payment-confirmed', refreshLiveData);
    window.addEventListener('winton:outgoing-payment-settled', refreshLiveData);
    window.addEventListener('winton:rating-submitted', refreshLiveData);

    // 3. Page Visibility API: sondeo inteligente de saldos, publicaciones y notificaciones sin recargar
    const startPolling = () => {
      if (!pollingIntervalRef.current) {
        pollingIntervalRef.current = setInterval(() => {
          if (document.visibilityState === 'visible') {
            refreshLiveData();
          }
        }, 15000);
      }
    };

    const stopPolling = () => {
      if (pollingIntervalRef.current) {
        clearInterval(pollingIntervalRef.current);
        pollingIntervalRef.current = null;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshLiveData();
        startPolling();
      } else {
        stopPolling();
      }
    };

    const handleWindowFocus = () => {
      if (document.visibilityState === 'visible') {
        refreshLiveData();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    startPolling();

    return () => {
      publicationsRequestSeqRef.current += 1;
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('winton:incoming-payment-confirmed', refreshLiveData);
      window.removeEventListener('winton:outgoing-payment-settled', refreshLiveData);
      window.removeEventListener('winton:rating-submitted', refreshLiveData);
    };
  }, [fetchUserBalances, fetchSosCase, fetchPublications, fetchNotifications, checkLegalCompliance, fetchAppConfigAndStatus, username]);

  // Manejo de cambio de pestaña con persistencia local
  const handleTabChange = (newTab) => {
    setActiveTab(newTab);
    localStorage.setItem('walletActiveTab', newTab);
  };

  // Manejo de Cierre de Sesión Seguro
  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('username');
    navigate('/login', { replace: true });
  };

  return (
    <div className="dashboard-main-content">
      {loginNotice && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed', top: '16px', left: '50%', transform: 'translateX(-50%)',
            zIndex: 10000, padding: '12px 18px', borderRadius: '12px',
            background: '#0f766e', color: '#fff', boxShadow: '0 10px 30px rgba(0,0,0,.25)'
          }}
        >
          {loginNotice}
        </div>
      )}
      {/* 1. Barra de Navegación Superior (header-menu legacy) */}
      <DashboardHeader
        username={username}
        unreadCount={unreadCount}
        notifications={notifications}
        hasMomentum={hasMomentum}
        hasDonations={hasDonations}
        onClearNotifications={handleClearNotifications}
        onDismissNotification={handleDismissNotification}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenSolidarioHistory={() => setSolidarioHistoryOpen(true)}
        onLogout={handleLogout}
      />

      {/* Contenedor principal: las clases .container .interaction-container ya tienen
          max-width, padding, border-radius, box-shadow y centrado definidos en style.css */}
      <div className="container interaction-container">
        {/* Banda diagonal de Pre-lanzamiento (pre-launch-ribbon legacy) - Siempre visible como en Vanilla */}
        <div className="pre-launch-ribbon">
          <span className="pre-launch-text">
            <span className="ribbon-shine-overlay"></span>
            <span
              className="ribbon-text-content info-text-clickable"
              role="button"
              tabIndex={0}
              aria-label="Información sobre el estado de pre-lanzamiento"
              data-tooltip-id="tooltip-prelaunch"
              onClick={(e) => {
                e.stopPropagation();
                setShowPrelaunchTooltip(prev => !prev);
              }}
            >
              Pre-lanzamiento<br />
              <span className="ribbon-subtext">VERSION BETA</span>
            </span>
          </span>
          <div
            id="tooltip-prelaunch"
            className={`info-tooltip prelaunch-tooltip ${showPrelaunchTooltip ? 'show' : ''}`}
            role="tooltip"
            aria-hidden={!showPrelaunchTooltip}
            onClick={(e) => e.stopPropagation()}
          >
            <p>
              Etapa inicial: tus recompensas se guardan en tu saldo de Impulsor hasta el lanzamiento oficial.
            </p>
          </div>
        </div>

        {/* Logotipo y Título de Marca usando clases legacy */}
        <div className="main-title-container">
          <div className="main-title-row">
            <h1 className="main-title">
              <span className="logo-winton">Winton</span>
              <span className="logo-coin">Coin</span>
            </h1>
          </div>
        </div>

        {/* 2. Tarjeta de Saldos y Compromisos (Impulsor vs Billetera) con Cuentas Regresivas */}
        <WalletTabs
          activeTab={activeTab}
          onTabChange={handleTabChange}
          isPreLaunch={isPreLaunch}
          boosterBalance={boosterBalance}
          totalBlue={totalBlue}
          liquidBlue={liquidBlue}
          parkingBlue={parkingBlue}
          redCommitment={redCommitment}
          availableRedCapacity={availableRedCapacity}
          reservedInTasks={reservedInTasks}
          walletAddress={walletAddress}
          sosCase={sosCase}
          nextUnlockAt={nextUnlockAt}
          nextUnlockAmount={nextUnlockAmount}
          nextDueAt={nextDueAt}
          nextDueAmount={nextDueAmount}
        />

        {/* 3. Tarjeta Promocional de Referidos con Web Share API y Campañas Dinámicas */}
        <ReferralPromoCard username={username} />

        {/* 4. Feed de Publicaciones del Marketplace (publications-section legacy) */}
        <div id="publications-feed-section" className="publications-section">
          {/* Botones de Acción Rápida (Publicar / Venta Rápida / Exchange) con paridad de márgenes y settings */}
          <QuickActions
            onOpenCreatePublication={() => setPublicationTypeModalOpen(true)}
            onOpenQuickSale={() => setQuickSaleModalOpen(true)}
            isPreLaunch={isPreLaunch}
            allowQuickSale={platformSettings?.allow_quick_sale_publications !== false}
          />

          {/* Destino del portal para el aviso compacto "Pago recibido" debajo de los botones principales */}
          <div id="incoming-payment-banner-slot" />

          <PublicationsFeed
            publications={publications}
            isLoading={isLoadingPublications}
            isLoadingMore={isLoadingMore}
            hasMore={hasMorePublications}
            error={publicationsError}
            currentUsername={username}
            isPreLaunch={isPreLaunch}
            onFilterChange={(filter, opts) => fetchPublications(filter, opts)}
            onLoadMore={() => fetchPublications(publicationsQueryRef.current.filter, { append: true })}
            onRetry={() => fetchPublications(publicationsQueryRef.current.filter)}
            onLoginRedirect={() => navigate(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`, { replace: true })}
            onHidePublication={handleHidePublication}
            onUnhidePublication={handleUnhidePublication}
            onSelectPublication={(pub) => {
              if (pub.is_humanitarian_cause) {
                window.location.href = `causa-solidaria.html?id=${pub.cause_id}`;
              } else {
                window.location.href = `publication-detail.html?id=${pub.id}`;
              }
            }}
          />
        </div>
      </div>

      {/* 6. Modal de Configuración y Descarga PWA */}
      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onLogout={handleLogout}
      />

      {/* 7. Modal Selector de Tipo de Publicación */}
      <PublicationTypeModal
        isOpen={publicationTypeModalOpen}
        onClose={() => setPublicationTypeModalOpen(false)}
        username={username}
      />

      {/* 11. Modal de Venta Rápida con Código QR Dinámico */}
      <QuickSaleModal
        isOpen={quickSaleModalOpen}
        onClose={() => setQuickSaleModalOpen(false)}
        username={username}
        isPreLaunch={isPreLaunch}
      />

      {/* 12. Modal Historial de Causas Solidarias Propias */}
      <SolidarioHistoryModal
        isOpen={solidarioHistoryOpen}
        onClose={() => setSolidarioHistoryOpen(false)}
      />
    </div>
  );
}
