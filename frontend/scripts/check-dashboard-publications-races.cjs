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
        if (url.includes('/api/me/balance')) {
          return jsonRes(window.__balancePayload || {
            username: 'alice',
            blue_balance: 10,
            escrow_blue_balance: 90,
            red_balance: 45.55,
            credit_limit: 100,
            onchain_available_capacity: 54.45,
            available_capacity: 41.95,
            reserved_in_tasks: 12.5
          });
        }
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
    // 5. CODEX-378: Prioridad de solicitudes explícitas (append/initial) frente a refresco silencioso (focus/eventos).
    // Disparar focus y eventos mientras all_more está en vuelo NO debe cancelar append ni bloquear el botón.
    await page.evaluate(() => {
      window.__callsBeforeSilent = window.__calls.length;
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new CustomEvent('winton:incoming-payment-confirmed'));
      window.dispatchEvent(new CustomEvent('winton:outgoing-payment-settled'));
    });
    await page.waitForTimeout(80);
    const callsDuringAppend = await page.evaluate(() => window.__calls.length - window.__callsBeforeSilent);
    assert.equal(callsDuringAppend, 0, 'Refresco silencioso no debe dispararse mientras append está en curso');

    // Resolver all_more con la fila 3 (simulando página siguiente) y verificar que no se pierda ni quede atascado en more.
    await page.evaluate(() => {
      window.__deferred.all_more.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          publications: [{
            id: 3, title: 'All-3-Appended', description: 'Desc 3', blue_cost: '10',
            created_at: '2026-12-30T11:00:00Z', category: 'request', is_sell_post: false,
            available_slots: 1, total_slots: 1, author_username: 'bob',
            author_average_rating: 5, author_ratings_count: 1, participants: []
          }],
          total: 3, hasMore: false, limit: 200, offset: 2
        })
      });
    });
    await page.getByText('All-3-Appended').waitFor();

    // 6. Balance BLUE + desglose Disponible/En espera (molde unificado con punto decimal) y desglose RED (Capacidad disponible / Reservado).
    const blueText100 = await page.locator('#saldoBlue').textContent();
    const breakdown100 = await page.locator('#blue-balance-breakdown').textContent();
    const redBreakdown = await page.locator('#red-commitment-breakdown').textContent();
    assert(blueText100.includes('100.0000'), `Se esperaba 100.0000 en Balance BLUE, obtenido: ${blueText100}`);
    assert(breakdown100.includes('Disponible para vender:') && breakdown100.includes('10.0000'), `Desglose disponible incorrecto: ${breakdown100}`);
    assert(breakdown100.includes('En espera:') && breakdown100.includes('90.0000'), `Desglose en espera incorrecto: ${breakdown100}`);
    assert(await page.getByText('BALANCE BLUE').isVisible(), 'Debe mostrar título BALANCE BLUE');
    assert(redBreakdown.includes('Capacidad disponible:') && redBreakdown.includes('41.9500'), `Capacidad disponible neta RED incorrecta: ${redBreakdown}`);
    assert(redBreakdown.includes('Reservado:') && redBreakdown.includes('12.5000'), `Reservado RED incorrecto: ${redBreakdown}`);

    // Verificar en Chromium que ambas monedas (BLUE y RED) tienen exactamente el mismo tamaño (42x42) y misma alineación horizontal (<= 1px).
    const iconGeometry = await page.evaluate(() => {
      const b = document.querySelector('#panelBilletera .token-icon-blue')?.getBoundingClientRect();
      const r = document.querySelector('#panelBilletera .token-icon-red')?.getBoundingClientRect();
      if (!b || !r) return null;
      return {
        bW: b.width, bH: b.height, bLeft: b.left,
        rW: r.width, rH: r.height, rLeft: r.left
      };
    });
    assert(iconGeometry, 'Deben existir ambos iconos BLUE y RED en #panelBilletera');
    assert(Math.abs(iconGeometry.bW - 42) <= 1 && Math.abs(iconGeometry.rW - 42) <= 1, `Anchos de iconos desiguales: ${JSON.stringify(iconGeometry)}`);
    assert(Math.abs(iconGeometry.bH - iconGeometry.rH) <= 1, `Alturas de iconos desiguales: ${JSON.stringify(iconGeometry)}`);
    assert(Math.abs(iconGeometry.bLeft - iconGeometry.rLeft) <= 1, `Alineación horizontal desigual entre BLUE y RED: ${JSON.stringify(iconGeometry)}`);

    // Caso cero (0 + 0 y capacidad neta 0):
    await page.evaluate(() => {
      window.__balancePayload = { username: 'alice', blue_balance: 0, escrow_blue_balance: 0, red_balance: 0, available_capacity: 0, reserved_in_tasks: 0 };
      window.dispatchEvent(new CustomEvent('winton:rating-submitted'));
    });
    await page.waitForFunction(() => document.getElementById('saldoBlue')?.textContent?.includes('0.0000'));
    const breakdownZero = await page.locator('#blue-balance-breakdown').textContent();
    const redBreakdownZero = await page.locator('#red-commitment-breakdown').textContent();
    assert(breakdownZero.includes('0.0000'), `Desglose cero incorrecto: ${breakdownZero}`);
    assert(redBreakdownZero.includes('Capacidad disponible:') && redBreakdownZero.includes('0.0000'), `Capacidad RED cero debe respetarse: ${redBreakdownZero}`);
    assert(redBreakdownZero.includes('Reservado:') && redBreakdownZero.includes('0.0000'), `Reserva RED cero debe respetarse: ${redBreakdownZero}`);

    // Caso CODEX-385: available_capacity ausente (aun con credit_limit=100 y onchain_available_capacity=54.45 -> No disponible, nunca 54.4500):
    await page.evaluate(() => {
      window.__balancePayload = {
        username: 'alice',
        blue_balance: 10,
        escrow_blue_balance: 90,
        red_balance: 45.55,
        credit_limit: 100,
        onchain_available_capacity: 54.45,
        reserved_in_tasks: 12.5
      };
      window.dispatchEvent(new CustomEvent('winton:rating-submitted'));
    });
    await page.waitForFunction(() => document.getElementById('red-commitment-breakdown')?.textContent?.includes('No disponible'));
    const redMissingCap = await page.locator('#red-commitment-breakdown').textContent();
    assert(!redMissingCap.includes('54.4500'), `No debe estimar capacidad por credit_limit - red_balance: ${redMissingCap}`);
    assert(redMissingCap.includes('Capacidad disponible: No disponible'), `Falta de available_capacity debe mostrar No disponible: ${redMissingCap}`);
    assert(redMissingCap.includes('Reservado:') && redMissingCap.includes('12.5000'), `Reserva válida debe conservarse: ${redMissingCap}`);

    // Caso datos ausentes / null (null/undefined -> — y No disponible, nunca 0 falso):
    await page.evaluate(() => {
      window.__balancePayload = { username: 'alice', blue_balance: null, escrow_blue_balance: null, red_balance: 0, available_capacity: null, reserved_in_tasks: null };
      window.dispatchEvent(new CustomEvent('winton:rating-submitted'));
    });
    await page.waitForFunction(() => document.getElementById('saldoBlue')?.textContent?.trim() === '—');
    const breakdownMissing = await page.locator('#blue-balance-breakdown').textContent();
    const redMissingNull = await page.locator('#red-commitment-breakdown').textContent();
    assert(breakdownMissing.includes('No disponible'), `Datos ausentes deben mostrar No disponible: ${breakdownMissing}`);
    assert(redMissingNull.includes('Capacidad disponible: No disponible') && redMissingNull.includes('Reservado: No disponible'), `Campos null RED deben mostrar No disponible: ${redMissingNull}`);

    assert.deepEqual(pageErrors, []);
    console.log('PASS: Dashboard loadMode único, prioridad explícita sobre silent, Saldo Total BLUE (10+90, 0, ausente) y hide en vuelo verificados.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
