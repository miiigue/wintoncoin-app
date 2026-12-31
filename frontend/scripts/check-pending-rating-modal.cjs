const path = require('node:path');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

// Prueba de interfaz en memoria para PendingRatingModal.jsx.
// No usa red real, credenciales reales ni el entorno Demo.
async function buildModalBundle() {
  const root = path.resolve(__dirname, '..');
  const result = await esbuild.build({
    stdin: {
      resolveDir: root,
      loader: 'jsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import PendingRatingModal from './src/components/PendingRatingModal.jsx';

        window.__ratedCount = 0;
        const container = document.getElementById('root');
        const root = createRoot(container);
        root.render(React.createElement(PendingRatingModal, {
          requestTimeoutMs: window.__requestTimeoutMs,
          onRated: () => { window.__ratedCount++; }
        }));
      `
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'transform',
    plugins: [
      {
        name: 'pending-rating-fixtures',
        setup(build) {
          build.onLoad({ filter: /modules[\\/]config\.js$/ }, () => ({
            contents: 'export function getApiUrl() { return "https://fixture.invalid"; }'
          }));
          build.onLoad({ filter: /\.css$/ }, () => ({
            contents: 'export default {};',
            loader: 'js'
          }));
        }
      }
    ]
  });
  return result.outputFiles[0].text;
}

async function mountScenario(browser, bundle, { pendingItems, onRate, onRatingStatus, requestTimeoutMs }) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === 'https://fixture.invalid/app') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
    }
    if (url.includes('/api/me/operations/rating-status')) {
      if (typeof onRatingStatus === 'function') return onRatingStatus(route);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, rated: false }) });
    }
    if (url.endsWith('/api/me/operations/pending-ratings')) {
      if (typeof pendingItems === 'function') {
        const res = pendingItems(route);
        if (res === undefined) return;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pendingItems) });
    }
    if (url.endsWith('/rate')) {
      return onRate(route);
    }
    return route.abort();
  });

  await page.goto('https://fixture.invalid/app');
  await page.evaluate((timeoutMs) => {
    localStorage.setItem('token', 'fake-test-token');
    localStorage.setItem('username', 'buyer_test');
    if (typeof timeoutMs === 'number') {
      window.__requestTimeoutMs = timeoutMs;
    }
  }, requestTimeoutMs);
  await page.addScriptTag({ content: bundle });
  return { page, errors };
}

(async () => {
  const bundle = await buildModalBundle();
  const browser = await chromium.launch();
  try {
    // 1, 2, 3, 4: Modal sin cierre, comprobante limpio, deduplicación por par y respeto a firma activa
    {
      const items = [
        {
          operationId: '11111111-1111-4111-8111-111111111111',
          reference: '11111111',
          publicationId: 42,
          role: 'payer',
          counterpartyUsername: 'seller_one',
          concept: 'Compra de prueba',
          amount: '25.00',
          fee: '1.25',
          total: '26.25',
          blueUsed: '20.00',
          redAssumed: '6.25',
          durationDays: 30
        },
        // Mismo par (publicationId=42, counterpartyUsername='seller_one'), distinto operationId
        {
          operationId: '22222222-2222-4222-8222-222222222222',
          reference: '22222222',
          publicationId: 42,
          role: 'payer',
          counterpartyUsername: 'SELLER_ONE',
          concept: 'Compra repetida',
          amount: '25.00'
        }
      ];
      let listAfterRated = { success: true, items };
      let rateCalls = 0;
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => listAfterRated,
        onRate: (route) => {
          rateCalls++;
          listAfterRated = { success: true, items: [] };
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, rated: true, code: 'RATING_SAVED' }) });
        }
      });

      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });

      // Sin botón × y comprobante limpio
      assert.equal(await dialog.getByRole('button', { name: /[×x]|cerrar/i }).count(), 0);
      const text = await dialog.innerText();
      assert.match(text, /¡Pago confirmado!/);
      assert.doesNotMatch(text, /Tu pago quedó confirmado y registrado/);
      assert.match(text, /BLUE utilizado:/);
      assert.match(text, /Compromiso RED nuevo:/);

      // No cierra con clic en fondo ni con Escape
      await dialog.click({ position: { x: 4, y: 4 } });
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(), true);

      // Respeta [data-priority="signature"]: se oculta mientras haya firma y vuelve al terminar
      await page.evaluate(() => {
        const sig = document.createElement('div');
        sig.setAttribute('data-priority', 'signature');
        sig.id = 'sig-gate-test';
        document.body.appendChild(sig);
      });
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      await page.evaluate(() => document.getElementById('sig-gate-test')?.remove());
      await dialog.waitFor({ state: 'visible', timeout: 2500 });

      // Deduplicación por (publicationId, counterpartyUsername): calificar cierra ambos operationId
      await dialog.getByRole('button', { name: /Calificar a @seller_one/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      assert.equal(rateCalls, 1);
      assert.equal(await page.evaluate(() => window.__ratedCount), 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: checks 1-4 (sin cierre, comprobante limpio, deduplicación por par, firma prioritaria)');
    }

    // 5: Recuperación ante 409 (ya calificado en otra pestaña -> se cierra y quita todo el par)
    {
      const baseItems = [
        { operationId: 'aaa-1', reference: 'aaaaaaaa', publicationId: 77, role: 'payer', counterpartyUsername: 'ana', amount: '10' },
        { operationId: 'aaa-2', reference: 'bbbbbbbb', publicationId: 77, role: 'payer', counterpartyUsername: 'ana', amount: '10' }
      ];
      let currentItems = { success: true, items: baseItems };
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => currentItems,
        onRate: (route) => {
          currentItems = { success: true, items: [] };
          return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ success: false, code: 'RATING_ALREADY_SUBMITTED', message: 'Ya calificado' }) });
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @ana/ }).click();
      await dialog.getByRole('button', { name: /4 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 5 (recuperación ante 409)');
    }

    // 6: Recuperación ante 429 sin Retry-After (fallback seguro, muestra espera visible y bloquea reenvío)
    {
      let attempt = 0;
      const items = [{ operationId: '429-1', reference: '42911111', publicationId: 88, role: 'payer', counterpartyUsername: 'luis', amount: '15' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => ({ success: true, items }),
        onRate: (route) => {
          attempt++;
          return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ message: 'Too many requests' }) });
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @luis/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible' });
      assert.match(await dialog.getByRole('alert').innerText(), /Demasiados intentos seguidos\. Espera \d+ s para volver a intentar\./);
      assert.equal(await dialog.locator('button[type="submit"]').isDisabled(), true);
      assert.equal(attempt, 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 6 (429 con espera visible y bloqueo)');
    }

    // 7: Recuperación ante red caída (aviso claro y reintento exitoso con 201)
    {
      let attempt = 0;
      const items = [{ operationId: 'net-1', reference: 'net11111', publicationId: 91, role: 'payer', counterpartyUsername: 'sofia', amount: '12' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => ({ success: true, items: attempt >= 2 ? [] : items }),
        onRate: (route) => {
          attempt++;
          if (attempt === 1) return route.abort('failed');
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, rated: true, code: 'RATING_SAVED' }) });
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @sofia/ }).click();
      await dialog.getByRole('button', { name: /3 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible' });
      assert.match(await dialog.getByRole('alert').innerText(), /No pudimos confirmar que se guardara tu calificación/);
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      assert.equal(attempt, 2);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 7 (recuperación ante red caída)');
    }

    // 8: Recuperación ante 401 (sesión vencida -> NO deja atrapado al usuario en el modal bloqueante)
    {
      const items = [{ operationId: '401-1', reference: '40111111', publicationId: 95, role: 'payer', counterpartyUsername: 'pedro', amount: '9' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => ({ success: true, items }),
        onRate: (route) => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ message: 'Unauthorized' }) })
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @pedro/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      const expired = page.locator('[data-modal="pending-rating-session-expired"]');
      await expired.waitFor({ state: 'visible', timeout: 2500 });
      assert.match(await expired.innerText(), /Tu sesión venció/);
      assert.equal(await expired.getByRole('link', { name: 'Iniciar sesión' }).count(), 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 8 (recuperación ante 401 sin atrapar al usuario)');
    }

    // 9: Rol payee (muestra ¡Cobro confirmado! y oculta financiamiento del pagador)
    {
      const items = [{
        operationId: 'pay-1',
        reference: 'pay11111',
        publicationId: 99,
        role: 'payee',
        counterpartyUsername: 'maria_pagadora',
        concept: 'Servicio entregado',
        amount: '50.00',
        fee: '2.50',
        total: '52.50',
        blueUsed: '40.00',
        redAssumed: '12.50',
        durationDays: 30
      }];
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => ({ success: true, items }),
        onRate: (route) => route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, rated: true, code: 'RATING_SAVED' }) })
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      const text = await dialog.innerText();
      assert.match(text, /¡Cobro confirmado!/);
      assert.doesNotMatch(text, /BLUE utilizado/);
      assert.doesNotMatch(text, /Compromiso RED nuevo/);
      assert.doesNotMatch(text, /Plazo del compromiso/);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 9 (rol payee oculta financiamiento del pagador)');
    }

    // 10: Petición colgada (timeout): libera isSubmitting, conserva estrellas/comentario y no reenvía POST
    {
      let postCount = 0;
      const items = [{ operationId: 'to-1', reference: 'to111111', publicationId: 101, role: 'payer', counterpartyUsername: 'carlos', amount: '20' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: () => ({ success: true, items }),
        onRate: () => {
          postCount++;
          // Nunca responder para simular petición colgada y forzar AbortController timeout.
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @carlos/ }).click();
      await dialog.getByRole('button', { name: /4 estrellas/ }).click();
      await dialog.locator('#pending-rating-comment').fill('Todo excelente, gracias');
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
      assert.match(await dialog.getByRole('alert').innerText(), /No pudimos confirmar que se guardara tu calificación/);
      assert.equal(await dialog.getByRole('button', { name: /4 estrellas/ }).getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'Todo excelente, gracias');
      assert.equal(await dialog.getByRole('button', { name: 'Enviar calificación' }).isDisabled(), false);
      assert.equal(postCount, 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 10 (timeout libera envío, conserva estrellas/comentario y no reenvía POST)');
    }

    // 11: Servidor guardó pero perdió la respuesta -> GET /rating-status confirma rated:true y cierra sin reenviar POST
    {
      let postCount = 0;
      let serverSaved = false;
      const items = [{ operationId: 'lost-1', reference: 'lost1111', publicationId: 102, role: 'payer', counterpartyUsername: 'elena', amount: '30' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: () => ({ success: true, items: serverSaved ? [] : items }),
        onRatingStatus: (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, rated: serverSaved })
        }),
        onRate: () => {
          postCount++;
          serverSaved = true;
          // Simular que el servidor guardó pero la respuesta se perdió (timeout).
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @elena/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 3000 });
      assert.equal(postCount, 1);
      assert.equal(await page.evaluate(() => window.__ratedCount), 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 11 (respuesta perdida resuelta por GET sin reenviar POST)');
    }

    // 12: Segundo clic durante 429 con Retry-After: 2 -> espera visible, bloquea envío y luego habilita
    {
      let postCount = 0;
      const items = [{ operationId: 'ra-1', reference: 'ra111111', publicationId: 103, role: 'payer', counterpartyUsername: 'diego', amount: '18' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: () => ({ success: true, items: postCount >= 2 ? [] : items }),
        onRate: (route) => {
          postCount++;
          if (postCount === 1) {
            return route.fulfill({
              status: 429,
              headers: {
                'Retry-After': '2',
                'Access-Control-Expose-Headers': 'Retry-After'
              },
              contentType: 'application/json',
              body: JSON.stringify({ message: 'Too many requests' })
            });
          }
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, rated: true, code: 'RATING_SAVED' }) });
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @diego/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible' });
      assert.match(await dialog.getByRole('alert').innerText(), /Espera [12] s para volver a intentar/);
      const submitBtn = dialog.locator('button[type="submit"]');
      assert.equal(await submitBtn.isDisabled(), true);
      // Intentar forzar segundo envío durante el cooldown (submit click no debe disparar POST).
      await submitBtn.click({ force: true });
      assert.equal(postCount, 1);
      // Esperar a que termine el cooldown de 2s y confirmar que se habilita y permite reintentar.
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-modal="pending-rating"] button[type="submit"]');
        return btn && !btn.disabled;
      }, null, { timeout: 4500 });
      await submitBtn.click();
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      assert.equal(postCount, 2);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 12 (429 Retry-After bloquea segundo clic y re-habilita al terminar)');
    }

    // 13: GET /rating-status incompleto (HTTP 200 { success: false } sin rated) -> fail-closed
    {
      let postCount = 0;
      const items = [{ operationId: 'inc-1', reference: 'inc11111', publicationId: 104, role: 'payer', counterpartyUsername: 'valeria', amount: '22' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: () => ({ success: true, items }),
        onRatingStatus: (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: false })
        }),
        onRate: () => {
          postCount++;
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @valeria/ }).click();
      await dialog.getByRole('button', { name: /4 estrellas/ }).click();
      await dialog.locator('#pending-rating-comment').fill('Borrador intacto');
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
      assert.match(await dialog.getByRole('alert').innerText(), /No pudimos verificar si tu calificación se guardó/);
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await dialog.getByRole('button', { name: /4 estrellas/ }).getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'Borrador intacto');
      assert.equal(await page.evaluate(() => window.__ratedCount), 0);
      assert.equal(postCount, 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 13 (GET /rating-status incompleto fail-closed)');
    }

    // 14: JSON truncado/inválido en GET /rating-status y GET /pending-ratings -> fail-closed
    {
      let postCount = 0;
      let pendingCalls = 0;
      const items = [{ operationId: 'tr-1', reference: 'tr111111', publicationId: 105, role: 'payer', counterpartyUsername: 'mateo', amount: '11' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: (route) => {
          pendingCalls++;
          if (pendingCalls === 1) return { success: true, items };
          // Respuesta truncada en recarga posterior: no debe vaciar la cola.
          route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true,"items":[' });
          return undefined;
        },
        onRatingStatus: (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"success":true,"rat'
        }),
        onRate: () => {
          postCount++;
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @mateo/ }).click();
      await dialog.getByRole('button', { name: /3 estrellas/ }).click();
      await dialog.locator('#pending-rating-comment').fill('No perder texto');
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
      assert.match(await dialog.getByRole('alert').innerText(), /No pudimos verificar si tu calificación se guardó/);
      // Disparar focus para provocar otro GET /pending-ratings con JSON truncado.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForTimeout(300);
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await dialog.getByRole('button', { name: /3 estrellas/ }).getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'No perder texto');
      assert.equal(await page.evaluate(() => window.__ratedCount), 0);
      assert.equal(postCount, 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 14 (JSON truncado en rating-status y pending-ratings fail-closed)');
    }

    // 15: Par fuera de página de 20 pendientes: pending-ratings=[] pero rating-status=false -> sigue abierto
    {
      let postCount = 0;
      let pendingCalls = 0;
      let ratedOnServer = false;
      const items = [{ operationId: 'pg-1', reference: 'pg111111', publicationId: 106, role: 'payer', counterpartyUsername: 'camila', amount: '40' }];
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: () => {
          pendingCalls++;
          // Primera carga devuelve el par; luego simula que salió de la página de 20.
          return { success: true, items: pendingCalls === 1 ? items : [] };
        },
        onRatingStatus: (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, rated: ratedOnServer })
        }),
        onRate: (route) => {
          postCount++;
          if (postCount === 1) {
            // Timeout mientras ratedOnServer sigue false.
            return undefined;
          }
          // Segundo intento del usuario: servidor confirma en rating-status tras respuesta truncada.
          ratedOnServer = true;
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":tr' });
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @camila/ }).click();
      await dialog.getByRole('button', { name: /5 estrellas/ }).click();
      await dialog.locator('#pending-rating-comment').fill('Excelente servicio');
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
      assert.match(await dialog.getByRole('alert').innerText(), /No pudimos confirmar que se guardara tu calificación/);
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await page.evaluate(() => window.__ratedCount), 0);
      assert.equal(postCount, 1);
      assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'Excelente servicio');
      // Usuario decide reintentar: POST devuelve JSON truncado pero rating-status confirma rated:true.
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 3000 });
      assert.equal(postCount, 2);
      assert.equal(await page.evaluate(() => window.__ratedCount), 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 15 (par fuera de página: rated:false mantiene abierto, rated:true cierra)');
    }

    // 16: Respuestas ambiguas en POST /rate (200 {}, 200 null, 201 sin code, 409 sin code) con rating-status rated:false
    {
      const ambiguousResponses = [
        { label: '200 {}', status: 200, body: '{}' },
        { label: '200 null', status: 200, body: 'null' },
        { label: '201 sin code', status: 201, body: JSON.stringify({ success: true }) },
        { label: '409 sin code', status: 409, body: JSON.stringify({ success: false }) }
      ];
      for (const variant of ambiguousResponses) {
        let postCount = 0;
        const items = [{ operationId: 'amb-1', reference: 'amb11111', publicationId: 201, role: 'payer', counterpartyUsername: 'amb_user', amount: '15' }];
        const { page, errors } = await mountScenario(browser, bundle, {
          pendingItems: () => ({ success: true, items }),
          onRatingStatus: (route) => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, rated: false })
          }),
          onRate: (route) => {
            postCount++;
            return route.fulfill({ status: variant.status, contentType: 'application/json', body: variant.body });
          }
        });
        const dialog = page.locator('[data-modal="pending-rating"]');
        await dialog.waitFor({ state: 'visible' });
        await dialog.getByRole('button', { name: /Calificar a @amb_user/ }).click();
        await dialog.getByRole('button', { name: /4 estrellas/ }).click();
        await dialog.locator('#pending-rating-comment').fill('Mantener borrador');
        await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
        await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
        assert.equal(await dialog.isVisible(), true, `Debe seguir abierto en ${variant.label}`);
        assert.equal(await dialog.getByRole('button', { name: /4 estrellas/ }).getAttribute('aria-pressed'), 'true');
        assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'Mantener borrador');
        assert.equal(await page.evaluate(() => window.__ratedCount), 0);
        assert.equal(postCount, 1);
        assert.deepEqual(errors, []);
        await page.close();
      }
      console.log('PASS: check 16 (respuestas ambiguas POST /rate con rated:false mantienen modal y borrador)');
    }

    // 17: Respuestas ambiguas en POST /rate con rating-status rated:true -> concilia y cierra sin reenviar POST
    {
      const variants = [
        { status: 200, body: '{}' },
        { status: 409, body: JSON.stringify({ success: false }) }
      ];
      for (const variant of variants) {
        let postCount = 0;
        const items = [{ operationId: 'amb2-1', reference: 'amb21111', publicationId: 202, role: 'payer', counterpartyUsername: 'amb2_user', amount: '16' }];
        const { page, errors } = await mountScenario(browser, bundle, {
          pendingItems: () => ({ success: true, items }),
          onRatingStatus: (route) => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, rated: true })
          }),
          onRate: (route) => {
            postCount++;
            return route.fulfill({ status: variant.status, contentType: 'application/json', body: variant.body });
          }
        });
        const dialog = page.locator('[data-modal="pending-rating"]');
        await dialog.waitFor({ state: 'visible' });
        await dialog.getByRole('button', { name: /Calificar a @amb2_user/ }).click();
        await dialog.getByRole('button', { name: /5 estrellas/ }).click();
        await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
        await dialog.waitFor({ state: 'hidden', timeout: 3000 });
        assert.equal(postCount, 1);
        assert.equal(await page.evaluate(() => window.__ratedCount), 1);
        assert.deepEqual(errors, []);
        await page.close();
      }
      console.log('PASS: check 17 (respuestas ambiguas POST /rate con rated:true concilian sin reenviar POST)');
    }

    // 18: Refresco GET /pending-ratings con 20 pares distintos tras focus NO elimina el par activo ni su borrador
    {
      let postCount = 0;
      let pendingCalls = 0;
      const activePair = [{ operationId: 'act-1', reference: 'act11111', publicationId: 300, role: 'payer', counterpartyUsername: 'par_activo', amount: '55' }];
      const otherTwentyPairs = Array.from({ length: 20 }, (_, i) => ({
        operationId: `oth-${i + 1}`,
        reference: `oth${String(i + 1).padStart(5, '0')}`,
        publicationId: 400 + i,
        role: 'payer',
        counterpartyUsername: `otro_${i + 1}`,
        amount: '10'
      }));
      const { page, errors } = await mountScenario(browser, bundle, {
        requestTimeoutMs: 400,
        pendingItems: () => {
          pendingCalls++;
          return { success: true, items: pendingCalls === 1 ? activePair : otherTwentyPairs };
        },
        onRatingStatus: (route) => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, rated: false })
        }),
        onRate: () => {
          postCount++;
          // Sin respuesta para disparar reconciliación con rating-status: rated: false.
          return undefined;
        }
      });
      const dialog = page.locator('[data-modal="pending-rating"]');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /Calificar a @par_activo/ }).click();
      await dialog.getByRole('button', { name: /3 estrellas/ }).click();
      await dialog.locator('#pending-rating-comment').fill('Borrador protegido tras focus');
      await dialog.getByRole('button', { name: 'Enviar calificación' }).click();
      await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 3000 });
      // Disparar focus para que llegue una página de 20 pares distintos sin par_activo.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForTimeout(300);
      assert.equal(pendingCalls >= 2, true);
      assert.equal(await dialog.isVisible(), true);
      assert.match(await dialog.innerText(), /@par_activo/);
      assert.equal(await dialog.getByRole('button', { name: /3 estrellas/ }).getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.locator('#pending-rating-comment').inputValue(), 'Borrador protegido tras focus');
      assert.equal(await page.evaluate(() => window.__ratedCount), 0);
      assert.equal(postCount, 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 18 (par activo y borrador intactos tras GET con 20 pares distintos)');
    }

    // 19 (CODEX-372): eventos winton:outgoing-payment-settled y winton:incoming-payment-confirmed disparan GET y respetan 429 Retry-After
    {
      let pendingCalls = 0;
      const settledItem = { operationId: 'ev-1', reference: 'ev111111', publicationId: 109, role: 'payer', counterpartyUsername: 'sofia', amount: '12' };
      const { page, errors } = await mountScenario(browser, bundle, {
        pendingItems: (route) => {
          pendingCalls++;
          if (pendingCalls === 1) return { success: true, items: [] };
          if (pendingCalls === 2) {
            // Responde 429 Retry-After: 60s -> eventos posteriores NO deben saltarse el backoff.
            route.fulfill({
              status: 429,
              headers: { 'Retry-After': '60' },
              contentType: 'application/json',
              body: JSON.stringify({ message: 'rate limited' })
            });
            return undefined;
          }
          return { success: true, items: [settledItem] };
        }
      });
      await page.waitForTimeout(150);
      assert.equal(pendingCalls, 1);
      // Disparar evento de liquidación del pagador -> dispara consulta #2 (que responde 429).
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('winton:outgoing-payment-settled')));
      await page.waitForTimeout(200);
      assert.equal(pendingCalls, 2);
      // Con 429 activo (60s), eventos rápidos y focus NO deben emitir nuevas consultas.
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('winton:incoming-payment-confirmed'));
        window.dispatchEvent(new CustomEvent('winton:outgoing-payment-settled'));
        window.dispatchEvent(new Event('focus'));
      });
      await page.waitForTimeout(250);
      assert.equal(pendingCalls, 2, 'Los eventos deben respetar 429 Retry-After sin emitir consultas extra');
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: check 19 (eventos de liquidación disparan consulta y respetan 429 Retry-After)');
    }
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
