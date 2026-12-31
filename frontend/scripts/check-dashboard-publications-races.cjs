'use strict';
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const built = await esbuild.build({
    stdin: {
      resolveDir: root,
      loader: 'jsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import Dashboard from './src/pages/Dashboard.jsx';
        window.mountDashboard = () => {
          const rootEl = document.getElementById('app');
          createRoot(rootEl).render(
            <MemoryRouter initialEntries={['/dashboard']}>
              <Dashboard />
            </MemoryRouter>
          );
        };
      `
    },
    bundle: true,
    write: false,
    define: { 'import.meta.env.MODE': '"development"', 'import.meta.env.VITE_API_URL': '""' },
    plugins: [{ name: 'css-noop', setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })); } }]
  });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div></body></html>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(e.message));

    await page.goto(baseUrl);
    await page.evaluate(() => {
      localStorage.setItem('token', 'synthetic-jwt');
      localStorage.setItem('username', 'alice');
      window.__deferred = {};
      window.__calls = [];
      const mkPub = (id, title, cat = 'sell') => ({
        id, title, description: 'Desc ' + id, blue_cost: '10', created_at: '2026-12-30T12:00:00Z',
        category: cat, is_sell_post: cat === 'sell', available_slots: 5, total_slots: 5,
        author_username: 'bob', author_average_rating: 5, author_ratings_count: 1, participants: []
      });
      const jsonRes = (body, status = 200) => Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(body)
      });
      window.__defer = (key) => new Promise((resolve, reject) => {
        window.__deferred[key] = { resolve, reject };
      });
      window.fetch = (input) => {
        const url = String(input);
        if (url.includes('/publications/active')) {
          const u = new URL(url, location.origin);
          const cat = u.searchParams.get('category') || 'all';
          const offset = Number(u.searchParams.get('offset') || '0');
          window.__calls.push({ cat, offset });
          if (cat === 'all' && offset === 0) {
            return jsonRes({ publications: [mkPub(1, 'All-1', 'request'), mkPub(2, 'All-2', 'request')], total: 201, hasMore: true, limit: 200, offset: 0 });
          }
          if (cat === 'all' && offset === 2) {
            return window.__defer('all_more');
          }
          if (cat === 'sell' && offset === 0) {
            return jsonRes({ publications: [mkPub(101, 'Sell-1', 'sell')], total: 205, hasMore: true, limit: 200, offset: 0 });
          }
          if (cat === 'sell' && offset === 1) {
            return jsonRes({ publications: [mkPub(102, 'Sell-2', 'sell')], total: 205, hasMore: false, limit: 200, offset: 1 });
          }
          return jsonRes({ publications: [], total: 0, hasMore: false, limit: 200, offset: 0 });
        }
        if (url.includes('/api/publications/hide')) {
          return window.__defer('hide_inflight');
        }
        if (url.includes('/api/humanitarian/causes/approved')) return jsonRes({ success: true, causes: [] });
        if (url.includes('/api/platform-settings')) return jsonRes({ pre_launch_mode_enabled: false });
        if (url.includes('/api/me/balance')) return jsonRes({ username: 'alice', blue_balance: 0, red_balance: 0 });
        if (url.includes('/api/me/booster-profile')) return jsonRes({ total_booster_blue: 0 });
        if (url.includes('/api/me/notifications')) return jsonRes([]);
        if (url.includes('/api/legal/status')) return jsonRes({ requires_terms_acceptance: false });
        if (url.includes('/api/me/pending-ratings')) return jsonRes({ pending: [] });
        return jsonRes({});
      };
    });

    await page.addScriptTag({ content: built.outputFiles[0].text });
    await page.evaluate(() => window.mountDashboard());

    // 1. Carga inicial de Todas con Cargar más disponible.
    await page.getByText('All-1').waitFor();
    const loadMoreBtn = page.getByRole('button', { name: /Cargar más/ });
    await loadMoreBtn.waitFor();

    // 2. Pulsar Cargar más (queda en vuelo) y cambiar inmediatamente a Venta.
    await loadMoreBtn.click();
    await page.getByRole('button', { name: 'Venta', exact: true }).click();
    await page.getByText('Sell-1').waitFor();

    // Resolver tardíamente la respuesta anterior con error 503: no debe sobrescribir ni trabar Cargar más.
    await page.evaluate(() => {
      window.__deferred.all_more.resolve({ ok: false, status: 503, json: () => Promise.resolve({ message: 'err' }) });
    });
    await page.waitForTimeout(100);
    assert.equal(await page.getByRole('alert').count(), 0, 'Error tardío no debe mostrar alerta en Venta');
    assert.equal(await loadMoreBtn.isDisabled(), false, 'Cargar más en Venta debe quedar habilitado');

    // 3. Cargar página siguiente de Venta funciona con offset=1 (sin perder filas).
    await loadMoreBtn.click();
    await page.getByText('Sell-2').waitFor();

    // 4. Ocultar en vuelo y cambiar de filtro antes de responder no resta offset del nuevo filtro.
    const hideBtn = page.locator('.card-close-btn').first();
    await hideBtn.click();
    await page.getByRole('button', { name: 'Todas', exact: true }).click();
    await page.getByText('All-1').waitFor();
    await page.evaluate(() => {
      window.__deferred.hide_inflight.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    });
    await page.waitForTimeout(100);
    // Pulsar Cargar más en Todas debe enviar offset=2 (no 1).
    await page.getByRole('button', { name: /Cargar más/ }).click();
    const lastCall = await page.evaluate(() => window.__calls[window.__calls.length - 1]);
    assert.deepEqual(lastCall, { cat: 'all', offset: 2 }, 'Ocultar en vuelo en Venta no debe restar offset de Todas');
    assert.deepEqual(pageErrors, []);
    console.log('PASS: Dashboard loadMode único, descarte de error tardío, paginación de Venta y hide en vuelo verificados.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
