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
        import PendingTaskConfirmationModal from './src/components/PendingTaskConfirmationModal.jsx';
        window.mountTaskModal = () => {
          createRoot(document.getElementById('app')).render(<PendingTaskConfirmationModal requestTimeoutMs={2000} />);
        };
      `
    },
    bundle: true,
    write: false,
    define: { 'import.meta.env.MODE': '"development"', 'import.meta.env.VITE_API_URL': '""' },
    plugins: [{
      name: 'css-modules-stub',
      setup(b) {
        b.onLoad({ filter: /\.module\.css$/ }, () => ({
          contents: 'export default new Proxy({}, { get: (_, k) => String(k) });',
          loader: 'js'
        }));
      }
    }]
  });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="app"></div></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(baseUrl);
    await page.evaluate(() => {
      localStorage.setItem('token', 'synthetic-jwt');
      window.__calls = 0;
      window.__mode = 'normal';
      window.fetch = async (url) => {
        if (!String(url).includes('/api/me/operations/pending-task-confirmations')) {
          return { ok: true, status: 200, json: async () => ({}) };
        }
        window.__calls += 1;
        if (window.__mode === '429') {
          return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '60' }), json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            items: [{
              acceptanceId: 501,
              publicationId: 77,
              title: 'Lavar auto',
              workerUsername: 'carlos',
              requiresEvidence: true,
              evidenceCount: 2,
              amount: '15.0'
            }]
          })
        };
      };
    });

    await page.addScriptTag({ content: built.outputFiles[0].text });
    await page.evaluate(() => window.mountTaskModal());

    // 1. Muestra el modal con botón Confirmar apuntando directo a publication-detail.html?id=77 y conteo de evidencias.
    await page.getByText('¡Tarea terminada!').waitFor();
    const confirmLink = page.getByRole('link', { name: 'Confirmar' });
    assert.equal(await confirmLink.getAttribute('href'), '/publication-detail.html?id=77');
    assert(await page.getByText('2 fotos para revisar').isVisible());

    // 2. Respeta firma activa y modal de calificación (se aparta automáticamente).
    await page.evaluate(() => {
      const el = document.createElement('div');
      el.id = 'sig-gate';
      el.setAttribute('data-priority', 'signature');
      document.body.appendChild(el);
    });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-modal="pending-task-confirmation"]').count(), 0, 'Debe apartarse durante firma activa');
    await page.evaluate(() => document.getElementById('sig-gate')?.remove());
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-modal="pending-task-confirmation"]').count(), 1, 'Debe reaparecer al cerrar firma');

    // 3. Permite salir sin confirmar ("Más tarde") y recuerda el descarte en sessionStorage.
    await page.getByRole('button', { name: 'Más tarde' }).click();
    assert.equal(await page.locator('[data-modal="pending-task-confirmation"]').count(), 0, 'Debe cerrarse al pulsar Más tarde');
    const dismissed = await page.evaluate(() => sessionStorage.getItem('winton-task-confirm-dismissed:501'));
    assert.equal(dismissed, '1');

    // 4. Respeta 429 Retry-After ante focus/eventos.
    await page.evaluate(() => {
      window.__mode = '429';
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForTimeout(100);
    const after429 = await page.evaluate(() => window.__calls);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new CustomEvent('winton:incoming-payment-confirmed'));
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__calls), after429, '429 Retry-After debe frenar llamadas extra');

    assert.deepEqual(errors, []);
    console.log('PASS: PendingTaskConfirmationModal (Confirmar -> publication-detail, evidencias, firma prioritaria, salir sin confirmar y 429) verificado.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
