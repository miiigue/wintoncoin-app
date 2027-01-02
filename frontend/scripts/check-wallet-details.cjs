/**
 * frontend/scripts/check-wallet-details.cjs
 * Verificación en Chromium real (Playwright) para la billetera unificada (CODEX-389):
 *  - Lista única por moneda (RED y BLUE), por defecto `Todos` con vencidos/vigentes primero.
 *  - Filtros táctiles `Todos` | `Pendientes` (RED) y `Todos` | `En saldo` (BLUE).
 *  - Sin palabras `RED` / `BLUE` repetidas en los montos de lista ni íconos `⏳`.
 *  - Títulos largos truncados con `...` sin empujar montos grandes (999999.9999) a la
 *    siguiente línea en 320px, 390px y zoom/fuente ampliada; título completo accesible al expandir.
 *  - Reinicio automático al cambiar `blockHash` a igual altura (reorganización) y 503 fail-closed.
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

async function buildBundle(entryCode) {
  const res = await esbuild.build({
    stdin: {
      contents: entryCode,
      resolveDir: ROOT,
      loader: 'jsx'
    },
    bundle: true,
    write: false,
    outfile: path.join(ROOT, 'check-wallet-details.bundle.js'),
    format: 'iife',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"test"',
      'import.meta.env.VITE_API_URL': '"https://demo-api.test"'
    },
    loader: { '.css': 'local-css', '.png': 'dataurl', '.svg': 'dataurl' }
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'))?.text || res.outputFiles[0].text;
  const css = res.outputFiles.find((f) => f.path.endsWith('.css'))?.text || '';
  return { js, css };
}

async function main() {
  const walletSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Wallet.jsx'), 'utf8');
  assert(walletSrc.includes('to="/wallet/blue"'), 'Wallet.jsx debe enlazar Hero BLUE a /wallet/blue');
  assert(walletSrc.includes('to="/wallet/red"'), 'Wallet.jsx debe enlazar Hero RED a /wallet/red');
  assert(walletSrc.includes('styles.heroCardRed'), 'Wallet.jsx debe aplicar heroCardRed a Compromiso RED');

  const entryCode = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { MemoryRouter, Routes, Route } from 'react-router-dom';
    import WalletRedDetail from './src/pages/WalletRedDetail.jsx';
    import WalletBlueDetail from './src/pages/WalletBlueDetail.jsx';

    window.renderPage = (initialRoute) => {
      const rootEl = document.getElementById('root');
      if (window.__root) window.__root.unmount();
      window.__root = createRoot(rootEl);
      window.__root.render(
        <MemoryRouter initialEntries={[initialRoute]}>
          <Routes>
            <Route path="/wallet/red" element={<WalletRedDetail />} />
            <Route path="/wallet/blue" element={<WalletBlueDetail />} />
            <Route path="/wallet" element={<div data-testid="wallet-back">Billetera</div>} />
          </Routes>
        </MemoryRouter>
      );
    };
  `;

  const { js, css } = await buildBundle(entryCode);
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext({ viewport: { width: 320, height: 780 } });
    const page = await context.newPage();

    await page.addInitScript(() => {
      window.localStorage.setItem('token', 'demo-jwt');
      window.localStorage.setItem('username', 'Test5');
    });

    const now = Date.now();
    const HASH_A = '0x' + 'aa'.repeat(32);
    const HASH_B = '0x' + 'bb'.repeat(32);
    const WALLET = '0x89902e67aa4b89d153b2772d099cd39e0937ab34';
    const LONG_TITLE = 'Servicio profesional de mantenimiento integral automotriz y lavado premium a domicilio completo';

    let mode = 'ok';
    let redMoreCalls = 0;
    let blueReorgTriggered = false;

    const redItemsAll = [
      {
        itemKey: 'red-lot-88-0',
        lotId: '88',
        operationId: 'op-88',
        reference: 'e0057a73',
        concept: LONG_TITLE,
        counterpartyUsername: 'Test5',
        status: 'partial',
        isActive: true,
        isOverdue: false,
        originalAmount: '999999.9999',
        addedFeeAmount: '2.0',
        hasExtension: true,
        remainingAmount: '3.55',
        dueAt: new Date(now + 86400 * 1000 * 28).toISOString(),
        settledAt: new Date(now - 86400 * 1000).toISOString(),
        txHash: '0x' + '11'.repeat(32)
      },
      {
        itemKey: 'red-lot-89-0',
        lotId: '89',
        operationId: 'op-89',
        reference: '4647a912',
        concept: 'Taxi aeropuerto',
        counterpartyUsername: 'Test7',
        status: 'pending',
        isActive: true,
        isOverdue: false,
        originalAmount: '42.0',
        addedFeeAmount: '0.0',
        hasExtension: false,
        remainingAmount: '42.0',
        dueAt: new Date(now + 86400 * 1000 * 29).toISOString(),
        settledAt: new Date(now - 3600 * 1000).toISOString(),
        txHash: '0x' + '22'.repeat(32)
      },
      {
        itemKey: 'red-lot-70-0',
        lotId: '70',
        operationId: 'op-70',
        reference: 'b14c728c',
        concept: 'Vendo gorras',
        counterpartyUsername: 'Test8',
        status: 'fulfilled',
        isActive: false,
        isOverdue: false,
        originalAmount: '2.1',
        addedFeeAmount: '0.0',
        hasExtension: false,
        remainingAmount: '0.0',
        dueAt: new Date(now - 86400 * 1000 * 2).toISOString(),
        settledAt: new Date(now - 86400 * 1000 * 3).toISOString(),
        txHash: '0x' + '33'.repeat(32)
      }
    ];

    const blueItemsAll = [
      {
        itemKey: 'blue-parking-40-0',
        assetType: 'BLUE_PARKING',
        lotIndex: '40',
        operationId: 'op-b40',
        reference: '1047209c',
        concept: LONG_TITLE,
        counterpartyUsername: 'Test7',
        status: 'partial',
        isActive: true,
        originalAmount: '999999.9999',
        remainingAmount: '6.699',
        releaseAt: new Date(now + 86400 * 1000 * 28).toISOString(),
        settledAt: new Date(now - 86400 * 1000).toISOString(),
        txHash: '0x' + '44'.repeat(32)
      },
      {
        itemKey: 'blue-term-1-0',
        assetType: 'BLUE_TERM',
        lotIndex: null,
        operationId: 'op-bt1',
        reference: '5576225b',
        concept: 'Venta a plazo',
        counterpartyUsername: 'Test8',
        status: 'term_locked',
        isActive: true,
        originalAmount: '15.0',
        remainingAmount: '15.0',
        releaseAt: new Date(now + 86400 * 1000 * 40).toISOString(),
        settledAt: new Date(now - 3600 * 1000).toISOString(),
        txHash: '0x' + '55'.repeat(32)
      },
      {
        itemKey: 'blue-parking-10-0',
        assetType: 'BLUE_PARKING',
        lotIndex: '10',
        operationId: 'op-b10',
        reference: '99887766',
        concept: 'Cobro ya liberado',
        counterpartyUsername: 'Test9',
        status: 'released',
        isActive: false,
        originalAmount: '25.0',
        remainingAmount: '0.0',
        releaseAt: new Date(now - 86400 * 1000).toISOString(),
        settledAt: new Date(now - 86400 * 1000 * 35).toISOString(),
        txHash: '0x' + '66'.repeat(32)
      }
    ];

    await page.route('**/api/me/operations/red-commitments*', async (route) => {
      const url = new URL(route.request().url());
      const filter = url.searchParams.get('filter') || 'all';
      const offset = Number(url.searchParams.get('offset') || 0);

      if (mode === 'fail503') {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, message: 'Servicio temporalmente no disponible.' }) });
        return;
      }
      if (mode === 'red_reorg') {
        if (offset === 0 && redMoreCalls === 0) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_A, projectionVersion: 1,
              totalRed: '45.55', maturedRed: '0.0', activeRed: '45.55', reconciledExact: true, unenumeratedRed: '0.0',
              activeCount: 2, totalItemsCount: 2, filter,
              items: [redItemsAll[0]],
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok'
            })
          });
          return;
        }
        if (offset > 0) {
          redMoreCalls += 1;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_B, projectionVersion: 2,
              totalRed: '42.0', maturedRed: '0.0', activeRed: '42.0', reconciledExact: true, unenumeratedRed: '0.0',
              activeCount: 1, totalItemsCount: 1, filter,
              items: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok'
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_B, projectionVersion: 2,
            totalRed: '42.0', maturedRed: '0.0', activeRed: '42.0', reconciledExact: true, unenumeratedRed: '0.0',
            activeCount: 1, totalItemsCount: 1, filter,
            items: [redItemsAll[1]],
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok'
          })
        });
        return;
      }

      const items = filter === 'active' ? redItemsAll.filter((i) => i.isActive) : redItemsAll;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          hasWallet: true,
          wallet: WALLET,
          blockNumber: 54000000,
          blockHash: HASH_A,
          projectionVersion: 1,
          totalRed: '45.55',
          maturedRed: '0.0',
          activeRed: '45.55',
          reconciledExact: true,
          unenumeratedRed: '0.0',
          activeCount: 2,
          totalItemsCount: 3,
          filter,
          items,
          pagination: { offset: 0, limit: 50, total: items.length, hasMore: false, nextOffset: null },
          historyStatus: 'ok'
        })
      });
    });

    await page.route('**/api/me/operations/blue-positions*', async (route) => {
      const url = new URL(route.request().url());
      const filter = url.searchParams.get('filter') || 'all';
      const offset = Number(url.searchParams.get('offset') || 0);

      if (mode === 'blue_reorg') {
        if (offset === 0 && !blueReorgTriggered) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_A, projectionVersion: 1,
              totalBlue: '46.699', availableBlue: '25.0', ordinaryParkingBlue: '6.699', strictLockedBlue: '15.0',
              reconciledExact: true, unenumeratedParkingBlue: '0.0', activeCount: 2, totalItemsCount: 2, filter,
              items: [blueItemsAll[0]],
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok'
            })
          });
          return;
        }
        if (offset > 0) {
          blueReorgTriggered = true;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_B, projectionVersion: 2,
              totalBlue: '15.0', availableBlue: '0.0', ordinaryParkingBlue: '0.0', strictLockedBlue: '15.0',
              reconciledExact: true, unenumeratedParkingBlue: '0.0', activeCount: 1, totalItemsCount: 1, filter,
              items: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok'
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true, hasWallet: true, wallet: WALLET, blockNumber: 54000000, blockHash: HASH_B, projectionVersion: 2,
            totalBlue: '15.0', availableBlue: '0.0', ordinaryParkingBlue: '0.0', strictLockedBlue: '15.0',
            reconciledExact: true, unenumeratedParkingBlue: '0.0', activeCount: 1, totalItemsCount: 1, filter,
            items: [blueItemsAll[1]],
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok'
          })
        });
        return;
      }

      const items = filter === 'active' ? blueItemsAll.filter((i) => i.isActive) : blueItemsAll;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          hasWallet: true,
          wallet: WALLET,
          blockNumber: 54000000,
          blockHash: HASH_A,
          projectionVersion: 1,
          totalBlue: '46.699',
          availableBlue: '25.0',
          ordinaryParkingBlue: '6.699',
          strictLockedBlue: '15.0',
          reconciledExact: true,
          unenumeratedParkingBlue: '0.0',
          activeCount: 2,
          totalItemsCount: 3,
          filter,
          items,
          pagination: { offset: 0, limit: 50, total: items.length, hasMore: false, nextOffset: null },
          historyStatus: 'ok'
        })
      });
    });

    await page.route('https://demo.wintoncoin.com/test-harness', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`
      });
    });
    await page.goto('https://demo.wintoncoin.com/test-harness', { waitUntil: 'domcontentloaded' });

    // 1. Verificar RED unificado en 320px y 390px + truncado sin salto de precio + expansión
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 780 });
      await page.evaluate(() => window.renderPage('/wallet/red'));
      await page.waitForSelector('article');

      const redAudit = await page.evaluate(() => {
        const listSection = document.querySelector('section[aria-label="Historial unificado de compromisos"]');
        const listText = listSection ? listSection.textContent : '';
        const firstArticle = document.querySelector('article');
        const titleEl = firstArticle.querySelector('span[title]');
        const topRow = titleEl.parentElement;
        const amountEl = topRow.children[1];
        const tRect = titleEl.getBoundingClientRect();
        const aRect = amountEl.getBoundingClientRect();
        return {
          hasHourglass: listText.includes('⏳'),
          hasRedWordInList: /\bRED\b/.test(listText),
          hasOldActiveSection: document.body.textContent.includes('Compromisos activos'),
          sameLine: Math.abs(tRect.top - aRect.top) < 12,
          noOverlap: tRect.right <= aRect.left + 1,
          truncated: titleEl.scrollWidth > titleEl.clientWidth,
          overflowX: document.documentElement.scrollWidth > window.innerWidth
        };
      });

      assert.equal(redAudit.hasHourglass, false, `RED (${width}px) no debe mostrar reloj de arena ⏳`);
      assert.equal(redAudit.hasRedWordInList, false, `RED (${width}px) no debe repetir la palabra RED en la lista`);
      assert.equal(redAudit.hasOldActiveSection, false, `RED (${width}px) no debe mostrar el bloque separado Compromisos activos`);
      assert.equal(redAudit.sameLine, true, `RED (${width}px) título largo no debe empujar el monto a la siguiente línea`);
      assert.equal(redAudit.noOverlap, true, `RED (${width}px) título y monto no deben solaparse`);
      assert.equal(redAudit.truncated, true, `RED (${width}px) título largo debe truncarse con ellipsis`);
      assert.equal(redAudit.overflowX, false, `RED (${width}px) no debe tener desbordamiento horizontal`);
    }

    // 2. Probar expansión de título completo + prórroga + filtro Pendientes en RED
    await page.locator('article button').first().click();
    const expandedRedText = await page.locator('article').first().textContent();
    assert(expandedRedText.includes(LONG_TITLE), 'Al expandir debe verse el título completo');
    assert(expandedRedText.includes('Recargo por prórroga'), 'Debe separar el recargo por prórroga del monto original');
    assert(expandedRedText.includes('Resta'), 'Debe mostrar Resta en pago parcial');

    await page.getByRole('tab', { name: /Pendientes/i }).click();
    await page.waitForFunction(() => document.querySelectorAll('article').length === 2);
    const pendingListText = await page.locator('section[aria-label="Historial unificado de compromisos"]').textContent();
    assert(!pendingListText.includes('Vendo gorras'), 'El filtro Pendientes no debe mostrar ítems Cumplido');

    // 3. Probar BLUE unificado en 320px con fuente ampliada (zoom) + filtro En saldo
    await page.setViewportSize({ width: 320, height: 780 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '18px';
      window.renderPage('/wallet/blue');
    });
    await page.waitForSelector('article');

    const blueAudit = await page.evaluate(() => {
      const listSection = document.querySelector('section[aria-label="Historial unificado de movimientos BLUE"]');
      const listText = listSection ? listSection.textContent : '';
      const firstArticle = document.querySelector('article');
      const titleEl = firstArticle.querySelector('span[title]');
      const amountEl = titleEl.parentElement.children[1];
      const tRect = titleEl.getBoundingClientRect();
      const aRect = amountEl.getBoundingClientRect();
      return {
        hasHourglass: listText.includes('⏳'),
        hasBlueWordInList: /\bBLUE\b/.test(listText),
        hasOldParkingSection: document.body.textContent.includes('BLUE en espera ('),
        hasDuplicateAvailCard: document.body.textContent.includes('Listos para usar o vender hoy'),
        sameLine: Math.abs(tRect.top - aRect.top) < 14,
        noOverlap: tRect.right <= aRect.left + 1,
        hasLiberado: listText.includes('Liberado'),
        hasEnPlazo: listText.includes('En plazo')
      };
    });

    assert.equal(blueAudit.hasHourglass, false, 'BLUE no debe mostrar reloj de arena ⏳');
    assert.equal(blueAudit.hasBlueWordInList, false, 'BLUE no debe repetir la palabra BLUE en la lista');
    assert.equal(blueAudit.hasOldParkingSection, false, 'BLUE no debe mostrar el bloque separado BLUE en espera');
    assert.equal(blueAudit.hasDuplicateAvailCard, false, 'BLUE no debe duplicar la tarjeta de disponibles');
    assert.equal(blueAudit.sameLine, true, 'BLUE con zoom y monto 999999.9999 debe mantener título y monto en la misma línea');
    assert.equal(blueAudit.noOverlap, true, 'BLUE título y monto no deben solaparse');
    assert.equal(blueAudit.hasLiberado, true, 'BLUE debe mostrar estado Liberado');
    assert.equal(blueAudit.hasEnPlazo, true, 'BLUE debe mostrar estado En plazo');

    await page.getByRole('tab', { name: /En saldo/i }).click();
    await page.waitForFunction(() => document.querySelectorAll('article').length === 2);

    // 4. Reorganización a igual altura en RED y BLUE (reinicia a página 1)
    await page.evaluate(() => { document.documentElement.style.fontSize = '16px'; });
    mode = 'red_reorg';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('button:has-text("Ver más movimientos")');
    await page.getByRole('button', { name: 'Ver más movimientos' }).click();
    await page.waitForFunction(() => document.body.textContent.includes('Taxi aeropuerto'));
    assert(!((await page.textContent('body')) || '').includes(LONG_TITLE), 'Reorg RED debe descartar página anterior');

    mode = 'blue_reorg';
    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('button:has-text("Ver más movimientos")');
    await page.getByRole('button', { name: 'Ver más movimientos' }).click();
    await page.waitForFunction(() => document.body.textContent.includes('Venta a plazo'));
    assert(!((await page.textContent('body')) || '').includes(LONG_TITLE), 'Reorg BLUE debe descartar página anterior');

    // 5. Fail-closed 503
    mode = 'fail503';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('[role="alert"]');
    assert(((await page.textContent('[role="alert"]')) || '').includes('Servicio temporalmente no disponible'));

    console.log('✅ check-wallet-details.cjs PASS (unificado 320/390px + zoom + montos grandes + filtros + reorg + 503)');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('❌ check-wallet-details.cjs FAIL:', err);
  process.exit(1);
});
