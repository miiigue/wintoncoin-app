// ============================================================================
// WintonCoin Frontend - Vite Configuration
// ============================================================================
// Configuración profesional siguiendo mejores prácticas fintech/bancaria
// - Build optimizado con tree-shaking
// - PWA con Workbox automático
// - Cache busting con hashes
// - Sourcemaps para debugging
// ============================================================================

import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

const PRODUCT_BACKEND_URL = 'https://wintoncoin-backend.onrender.com';
const DEMO_BACKEND_URL = 'https://wintoncoin-backend-demo.onrender.com';
const PRODUCT_WEB_ORIGIN_PATTERN = /https:\/\/(?:www\.)?(?:crm\.|boosters\.)?wintoncoin\.com(?:\/[^"'\x60\s<)]*)?/gi;
const DEMO_DISABLED_EXTERNAL_URL = '/#demo-external-link-disabled';

const sanitizeDemoContent = (content) => content
  .replaceAll(PRODUCT_BACKEND_URL, DEMO_BACKEND_URL)
  .replace(PRODUCT_WEB_ORIGIN_PATTERN, DEMO_DISABLED_EXTERNAL_URL);

// Plugin personalizado para inyectar alertas visuales de DEMO en la interfaz
const demoModePlugin = (mode) => {
  return {
    name: 'html-transform-demo',
    enforce: 'pre',
    transform(code, id) {
      if (mode !== 'demo' || !id || id.includes('node_modules')) return null;
      if (!code.includes(PRODUCT_BACKEND_URL) && !PRODUCT_WEB_ORIGIN_PATTERN.test(code)) return null;
      PRODUCT_WEB_ORIGIN_PATTERN.lastIndex = 0;
      return {
        code: sanitizeDemoContent(code),
        map: null,
      };
    },
    transformIndexHtml(html) {
      if (mode === 'demo') {
        // Ribbon diagonal profesional 
        const demoRibbon = `
          <div style="position: fixed; top: 0; right: 0; width: 150px; height: 150px; overflow: hidden; z-index: 999999; pointer-events: none;">
            <div style="position: absolute; top: 30px; right: -40px; background: linear-gradient(90deg, #e83e8c, #8B5CF6); color: white; padding: 5px 40px; transform: rotate(45deg); font-family: 'Inter', sans-serif; font-size: 12px; font-weight: 800; text-align: center; box-shadow: 0 5px 15px rgba(0,0,0,0.5); border: 1px solid rgba(255,255,255,0.2); letter-spacing: 2px; text-shadow: 1px 1px 2px rgba(0,0,0,0.5);">
              DEMO MODE
            </div>
          </div>
        `;

        // Inyectamos el ribbon estático antes del cierre del body
        let modifiedHtml = html
          .replace(/<html(\s|>)/i, '<html data-winton-environment="demo"$1')
          .replace(PRODUCT_WEB_ORIGIN_PATTERN, DEMO_DISABLED_EXTERNAL_URL)
          .replaceAll(PRODUCT_BACKEND_URL, DEMO_BACKEND_URL)
          .replace('</body>', `${demoRibbon}\n</body>`);

        // Interceptamos la etiqueta title para anteponerle la palabra [DEMO]
        modifiedHtml = modifiedHtml.replace(/<title>(.*?)<\/title>/, '<title>[DEMO] $1</title>');

        // CRÍTICO: Interceptamos la referencia al manifest.json para que apunte al de la demo
        modifiedHtml = modifiedHtml.replace(/href="manifest\.json"/g, 'href="manifest.demo.json"');
        modifiedHtml = modifiedHtml.replace(/href="\.\/manifest\.json"/g, 'href="./manifest.demo.json"');

        return modifiedHtml;
      }
      return html;
    },
    generateBundle(_options, bundle) {
      if (mode !== 'demo') return;
      const leaks = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        // Los mapas conservan sourcesContent original aun cuando el módulo ya
        // fue transformado. Se sanea ese texto sin alterar el código generado.
        if (output.type === 'asset' && fileName.endsWith('.map') && typeof output.source === 'string') {
          output.source = sanitizeDemoContent(output.source);
        }
        const content = output.type === 'chunk'
          ? output.code
          : (typeof output.source === 'string' ? output.source : output.source?.toString());
        PRODUCT_WEB_ORIGIN_PATTERN.lastIndex = 0;
        if (content?.includes(PRODUCT_BACKEND_URL) || PRODUCT_WEB_ORIGIN_PATTERN.test(content)) leaks.push(fileName);
      }
      if (leaks.length > 0) {
        throw new Error(`El build Demo contiene referencias al backend productivo: ${leaks.join(', ')}`);
      }
    }
  };
};

// Plugin para enrutar rutas SPA React (/dashboard, /wallet, /exchange, /register, /login, etc.) hacia dashboard.html
const SPA_FALLBACK_ROUTES = new Set([
  '/wallet',
  '/wallet.html',
  '/wallet/red',
  '/wallet/red.html',
  '/wallet/blue',
  '/wallet/blue.html',
  '/kyc',
  '/kyc.html',
  '/exchange',
  '/exchange.html',
  '/dashboard',
  '/register',
  '/register.html',
  '/login',
  '/login.html',
  '/forgot-password',
  '/forgot-password.html',
  '/admin/web3',
  '/admin-web3',
  '/admin/economic-rules',
  '/admin-economic-rules',
  '/admin-economic-rules.html',
  '/flows',
  '/architecture',
  '/admin/flows',
  '/recovery',
  '/recovery.html',
  '/blue-iou',
  '/blue-iou.html',
  '/como-funciona',
  '/como-funciona.html',
]);

const spaFallbackPlugin = () => {
  return {
    name: 'spa-fallback-plugin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawPathname = req.url ? req.url.split('?')[0] : '';
        const pathname = rawPathname.length > 1 && rawPathname.endsWith('/') ? rawPathname.slice(0, -1) : rawPathname;
        // Rutas React SPA 2026: servir dashboard.html para montar React SPA preservando query params
        if (SPA_FALLBACK_ROUTES.has(pathname)) {
          const query = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
          req.url = '/dashboard.html' + query;
        }
        next();
      });
    }
  };
};

export default defineConfig(({ mode }) => ({
  // Directorio raíz del proyecto
  root: '.',

  // Base URL absoluta para assets (garantiza resolución correcta en rutas SPA profundas como /register)
  base: '/',

  // Directorio para archivos estáticos (se copian tal cual al dist)
  publicDir: 'public',

  // Configuración de resolución de módulos
  resolve: {
    alias: {
      buffer: 'buffer/',
      '@': resolve(__dirname, 'src'),
      '@modules': resolve(__dirname, 'src/modules'),
      '@styles': resolve(__dirname, 'src/styles'),
      '@docs': resolve(__dirname, '../docs'),
    }
  },

  // ============================================================================
  // BUILD CONFIGURATION
  // ============================================================================
  build: {
    // Directorio de salida dinámico: aisla el entorno demo del de producción
    outDir: mode === 'demo' ? 'dist-demo' : 'dist',

    // Directorio para assets (CSS, JS, imágenes procesadas)
    assetsDir: 'assets',

    // Generar sourcemaps para debugging (desactivar en producción si es necesario)
    sourcemap: true,

    // Limpiar directorio antes de build
    emptyOutDir: true,

    // Configuración de Rollup
    rollupOptions: {
      // Entry points - cada HTML es un entry point
      input: {
        // Páginas principales
        main: resolve(__dirname, 'index.html'),
        sosVenezuela: resolve(__dirname, 'sos-venezuela.html'),
        legalesCampana: resolve(__dirname, 'legales-campana.html'),
        login: resolve(__dirname, 'login.html'),
        contractInteraction: resolve(__dirname, 'contract_interaction.html'),
        register: resolve(__dirname, 'register.html'),
        forgotPassword: resolve(__dirname, 'forgot-password.html'),
        migrate: resolve(__dirname, 'migrate.html'),

        // Páginas de funcionalidad
        publish: resolve(__dirname, 'publish.html'),
        publicationDetail: resolve(__dirname, 'publication-detail.html'),
        profile: resolve(__dirname, 'profile.html'),
        history: resolve(__dirname, 'history.html'),
        transactions: resolve(__dirname, 'transactions.html'),
        referrals: resolve(__dirname, 'referrals.html'),
        boosterProfile: resolve(__dirname, 'booster-profile.html'),
        estadoCuenta: resolve(__dirname, 'estado-cuenta.html'),

        // Páginas de Marketing
        faq: resolve(__dirname, 'faq.html'),
        pedirAyuda: resolve(__dirname, 'pedir-ayuda.html'),
        blueIou: resolve(__dirname, 'blue-iou.html'),

        // Web3 React SPA 2026 (Oficial)
        dashboard: resolve(__dirname, 'dashboard.html'),
        wallet: resolve(__dirname, 'wallet.html'),
        exchange: resolve(__dirname, 'exchange.html'),

        // P2P Legacy
        p2p: resolve(__dirname, 'p2p.html'),
        p2pHistory: resolve(__dirname, 'p2p-history.html'),

        // Páginas informativas
        docs: resolve(__dirname, 'docs.html'),
        documentation: resolve(__dirname, 'documentation.html'),
        roadmap: resolve(__dirname, 'roadmap.html'),
        comoFunciona: resolve(__dirname, 'como-funciona.html'),
        legado: resolve(__dirname, 'legado.html'),
        love: resolve(__dirname, 'love.html'),
        terms: resolve(__dirname, 'terms.html'),
        privacy: resolve(__dirname, 'privacy.html'),

        // Admin
        admin: resolve(__dirname, 'admin.html'),
        adminPanel: resolve(__dirname, 'admin-panel.html'),
        adminUserDetail: resolve(__dirname, 'admin-user-detail.html'),
        adminRegister: resolve(__dirname, 'admin-register.html'),
        adminWeb3: resolve(__dirname, 'admin-web3.html'),
        adminEconomicRules: resolve(__dirname, 'admin-economic-rules.html'),

        // Momentum System
        momentumLanding: resolve(__dirname, 'momentum-landing.html'),
        momentumDashboard: resolve(__dirname, 'momentum-dashboard.html'),
        momentumAdmin: resolve(__dirname, 'momentum-admin.html'),

        // WintonCoin Solidario (Casos Humanitarios)
        solicitudSolidaria: resolve(__dirname, 'solicitud-solidaria.html'),
        causaSolidaria: resolve(__dirname, 'causa-solidaria.html'),

        // Talent & Recruitment
        recruitment: resolve(__dirname, 'trabaja-con-nosotros.html'),
        adminRecruitment: resolve(__dirname, 'admin-recruitment.html'),

        // Admin Email CMS & Templates
        adminEmailTemplates: resolve(__dirname, 'admin-email-templates.html'),

        // Governance (Winton-Consensus)
        governancePanel: resolve(__dirname, 'governance-panel.html'),

        // Seguridad y Recuperación
        recovery: resolve(__dirname, 'recovery.html'),
      },



      // Optimización de chunks
      output: {
        // Nombres de archivos con hash para cache busting
        entryFileNames: 'assets/[name].[hash].js',
        chunkFileNames: 'assets/[name].[hash].js',
        assetFileNames: 'assets/[name].[hash].[ext]',

        // Separar vendors en chunk propio (mejor caching)
        manualChunks: {
          vendor: ['workbox-window'],
        }
      }
    },

    // Target de navegadores
    target: 'es2020',

    // Minificación
    minify: 'esbuild',
  },

  // ============================================================================
  // PWA CONFIGURATION (Workbox) & CUSTOM PLUGINS
  // ============================================================================
  plugins: [
    react(), // Soporte para React SPA
    spaFallbackPlugin(), // Enruta /register, /login, /forgot-password y rutas React SPA hacia dashboard.html
    demoModePlugin(mode), // Inyecta listones visuales si mode === 'demo'
    {
      name: 'versioned-worker-registration',
      apply: 'build',
      transformIndexHtml: { order: 'pre', handler() {
        return [{ tag: 'script', attrs: { type: 'module', src: '/src/modules/swRegistration.js' }, injectTo: 'head' }];
      } }
    },
    VitePWA({
      injectRegister: false,
      // Modo de registro del Service Worker
      registerType: 'autoUpdate',

      // CRÍTICO: Usar injectManifest para incluir push notification handlers
      // generateSW NO soporta custom event listeners (push, notificationclick)
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw-source.js',

      // Assets que se incluyen siempre
      includeAssets: [
        'manifest.json'
      ],

      // No generar manifest, usar el existente
      manifest: false,

      // Configuración de InjectManifest
      injectManifest: {
        // Patrones de archivos a precachear
        globPatterns: [
          '**/*.{js,css,html,png,jpg,jpeg,svg,ico,woff,woff2,ttf}'
        ],

        // Excluir archivos
        globIgnores: [
          '**/node_modules/**',
          '**/admin*.html', 'governance-panel.html', 'momentum-admin.html',
          'sw.js',
          'generate-*.js',
          'generate-*.html'
        ],
      },

      // Dev options
      devOptions: {
        enabled: true,
        type: 'module'
      }
    })
  ],

  // ============================================================================
  // DEV SERVER CONFIGURATION
  // ============================================================================
  server: {
    // Puerto de desarrollo
    port: 5173,

    // Abrir navegador automáticamente
    open: false,

    // Proxy para API (evitar CORS en desarrollo)
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        secure: false
      },
      '/notifications': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        secure: false
      }
    },

    // CORS headers
    cors: true,

    // Host para acceso desde LAN
    host: true,

    // Permitir lectura controlada de docs/*.md para Docs-as-Code (AdminEconomicRules)
    fs: {
      allow: [resolve(__dirname, '.'), resolve(__dirname, '../docs')]
    }
  },

  // ============================================================================
  // PREVIEW SERVER (para probar builds)
  // ============================================================================
  preview: {
    port: 4173,
    host: true
  }
}));
