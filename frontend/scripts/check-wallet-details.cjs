/**
 * frontend/scripts/check-wallet-details.cjs
 * Verificación en Chromium real (Playwright) para la Fase 3:
 *  - Tarjetas Hero BLUE y Hero RED (paleta roja/rubí) clickeables en Wallet.jsx.
 *  - Vista /wallet/red (orden por vencimiento, cuenta regresiva, vencido vs en plazo, 503 fail-closed).
 *  - Vista /wallet/blue (conciliación 1:1, lotes en espera, historial auditable, 503 fail-closed).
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
    const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
    const page = await context.newPage();

    await page.addInitScript(() => {
      window.localStorage.setItem('token', 'demo-jwt');
      window.localStorage.setItem('username', 'Test5');
    });

    const now = Date.now();
    const HASH_A = '0x' + 'aa'.repeat(32);
    const HASH_B = '0x' + 'bb'.repeat(32);
    const WALLET = '0x89902e67aa4b89d153b2772d099cd39e0937ab34';
    let mode = 'ok'; // 'ok' | 'history_error' | 'no_wallet' | 'fail503' | 'red_same_height_reorg' | 'red_partial_same_block' | 'blue_51_lots' | 'blue_same_height_reorg' | 'blue_partial_same_block'
    let redMoreCalls = 0;
    let redPartialReset = false;
    let blueMoreCalls = 0;
    let blueReorgReset = false;
    let bluePartialReset = false;
    const blue51Lots = Array.from({ length: 51 }, (_, i) => ({
      index: String(i),
      amount: '1.0',
      releaseAt: new Date(now + 86400 * 1000 * (i + 1)).toISOString(),
      isReleased: false,
      status: 'parking'
    }));

    await page.route('**/api/me/operations/red-commitments*', async (route) => {
      const url = new URL(route.request().url());
      const offset = Number(url.searchParams.get('offset') || 0);
      const atBlock = url.searchParams.get('atBlock');

      if (mode === 'red_same_height_reorg') {
        if (offset === 0 && redMoreCalls === 0) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalRed: '75.0',
              maturedRed: '25.0',
              activeRed: '50.0',
              reconciledExact: true,
              unenumeratedRed: '0.0',
              lots: [{ id: '10', remainingAmount: '25.0', dueAt: new Date(now + 86400000).toISOString(), isOverdue: false }],
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        if (offset > 0) {
          redMoreCalls += 1;
          assert.equal(atBlock, '54000000', 'Ver más RED debe enviar atBlock de la página 1');
          if (redMoreCalls === 1) {
            await route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ success: false, message: 'Error temporal paginando RED.' })
            });
            return;
          }
          // Misma altura 54000000 pero distinto blockHash (HASH_B) tras amortización de #10.
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_B,
              totalRed: '50.0',
              maturedRed: '0.0',
              activeRed: '50.0',
              reconciledExact: true,
              unenumeratedRed: '0.0',
              lots: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        // Reinicio automático tras detectar distinto blockHash a igual altura
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: true,
            wallet: WALLET,
            blockNumber: 54000000,
            blockHash: HASH_B,
            totalRed: '50.0',
            maturedRed: '0.0',
            activeRed: '50.0',
            reconciledExact: true,
            unenumeratedRed: '0.0',
            lots: [{ id: '11', remainingAmount: '50.0', dueAt: new Date(now + 172800000).toISOString(), isOverdue: false }],
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }

      if (mode === 'red_partial_same_block') {
        if (offset === 0 && !redPartialReset) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalRed: '75.0',
              maturedRed: '25.0',
              activeRed: '50.0',
              reconciledExact: true,
              unenumeratedRed: '0.0',
              lots: [{ id: '10', remainingAmount: '25.0', dueAt: new Date(now + 86400000).toISOString(), isOverdue: false }],
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        if (offset > 0) {
          redPartialReset = true;
          // Mismo bloque y hash, pero lectura parcial (reconciledExact: false)
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalRed: '75.0',
              maturedRed: '25.0',
              activeRed: '50.0',
              reconciledExact: false,
              unenumeratedRed: '50.0',
              lots: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: true,
            wallet: WALLET,
            blockNumber: 54000000,
            blockHash: HASH_A,
            totalRed: '75.0',
            maturedRed: '25.0',
            activeRed: '50.0',
            reconciledExact: false,
            unenumeratedRed: '50.0',
            lots: [{ id: '10', remainingAmount: '25.0', dueAt: new Date(now + 86400000).toISOString(), isOverdue: false }],
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }

      if (mode === 'fail503') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: 'Servicio temporalmente no disponible.' })
        });
        return;
      }
      if (mode === 'no_wallet') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: false,
            wallet: null,
            totalRed: null,
            maturedRed: null,
            activeRed: null,
            reconciledExact: false,
            lots: [],
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          hasWallet: true,
          wallet: '0x89902e67aa4b89d153b2772d099cd39e0937ab34',
          totalRed: '75.0',
          maturedRed: '25.0',
          activeRed: '50.0',
          reconciledExact: true,
          unenumeratedRed: '0.0',
          lots: [
            {
              id: '3',
              remainingAmount: '25.0',
              dueAt: new Date(now - 3600 * 1000 * 5).toISOString(),
              isOverdue: true,
              status: 'overdue'
            },
            {
              id: '1',
              remainingAmount: '50.0',
              dueAt: new Date(now + 86400 * 1000 * 12).toISOString(),
              isOverdue: false,
              status: 'active'
            }
          ],
          pagination: { offset: 0, limit: 50, total: 2, hasMore: false, nextOffset: null },
          historyStatus: mode === 'history_error' ? 'unavailable' : 'ok',
          historyError: mode === 'history_error' ? 'No pudimos cargar tu historial reciente.' : null,
          history: mode === 'history_error' ? [] : [
            {
              operationId: '11111111-2222-4333-8444-555555555555',
              reference: '11111111',
              kind: 'marketplace',
              concept: 'Diseño de logo',
              counterpartyUsername: 'Test7',
              amount: '25.0',
              settledAt: new Date(now - 7200 * 1000).toISOString(),
              txHash: '0x' + 'bb'.repeat(32)
            }
          ]
        })
      });
    });

    await page.route('**/api/me/operations/blue-positions*', async (route) => {
      const url = new URL(route.request().url());
      const offset = Number(url.searchParams.get('offset') || 0);
      const atBlock = url.searchParams.get('atBlock');

      if (mode === 'blue_51_lots') {
        if (offset > 0) {
          blueMoreCalls += 1;
          assert.equal(atBlock, '54000000', 'Ver más BLUE debe enviar atBlock de la página 1');
          if (blueMoreCalls === 1) {
            await route.fulfill({
              status: 401,
              contentType: 'application/json',
              body: JSON.stringify({ success: false, message: 'Sesión vencida.' })
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalBlue: '51.0',
              availableBlue: '0.0',
              lockedBlue: '51.0',
              ordinaryParkingBlue: '51.0',
              strictLockedBlue: '0.0',
              reconciledExact: true,
              unenumeratedParkingBlue: '0.0',
              parkingLots: blue51Lots.slice(50, 51),
              pagination: { offset: 50, limit: 50, total: 51, hasMore: false, nextOffset: null },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: true,
            wallet: WALLET,
            blockNumber: 54000000,
            blockHash: HASH_A,
            totalBlue: '51.0',
            availableBlue: '0.0',
            lockedBlue: '51.0',
            ordinaryParkingBlue: '51.0',
            strictLockedBlue: '0.0',
            reconciledExact: true,
            unenumeratedParkingBlue: '0.0',
            parkingLots: blue51Lots.slice(0, 50),
            pagination: { offset: 0, limit: 50, total: 51, hasMore: true, nextOffset: 50 },
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }

      if (mode === 'blue_same_height_reorg') {
        if (offset === 0 && !blueReorgReset) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalBlue: '51.0',
              availableBlue: '0.0',
              lockedBlue: '51.0',
              ordinaryParkingBlue: '51.0',
              strictLockedBlue: '0.0',
              reconciledExact: true,
              unenumeratedParkingBlue: '0.0',
              parkingLots: blue51Lots.slice(0, 1),
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        if (offset > 0) {
          blueReorgReset = true;
          // Igual altura 54000000 pero distinto blockHash (HASH_B)
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_B,
              totalBlue: '50.0',
              availableBlue: '1.0',
              lockedBlue: '49.0',
              ordinaryParkingBlue: '49.0',
              strictLockedBlue: '0.0',
              reconciledExact: true,
              unenumeratedParkingBlue: '0.0',
              parkingLots: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: true,
            wallet: WALLET,
            blockNumber: 54000000,
            blockHash: HASH_B,
            totalBlue: '50.0',
            availableBlue: '1.0',
            lockedBlue: '49.0',
            ordinaryParkingBlue: '49.0',
            strictLockedBlue: '0.0',
            reconciledExact: true,
            unenumeratedParkingBlue: '0.0',
            parkingLots: [{ index: '9', amount: '49.0', releaseAt: new Date(now + 86400000).toISOString(), isReleased: false }],
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }

      if (mode === 'blue_partial_same_block') {
        if (offset === 0 && !bluePartialReset) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalBlue: '51.0',
              availableBlue: '0.0',
              lockedBlue: '51.0',
              ordinaryParkingBlue: '51.0',
              strictLockedBlue: '0.0',
              reconciledExact: true,
              unenumeratedParkingBlue: '0.0',
              parkingLots: blue51Lots.slice(0, 1),
              pagination: { offset: 0, limit: 1, total: 2, hasMore: true, nextOffset: 1 },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        if (offset > 0) {
          bluePartialReset = true;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              hasWallet: true,
              wallet: WALLET,
              blockNumber: 54000000,
              blockHash: HASH_A,
              totalBlue: '51.0',
              availableBlue: '0.0',
              lockedBlue: '51.0',
              ordinaryParkingBlue: '51.0',
              strictLockedBlue: '0.0',
              reconciledExact: false,
              unenumeratedParkingBlue: '50.0',
              parkingLots: [],
              pagination: { offset: 1, limit: 1, total: 1, hasMore: false, nextOffset: null },
              historyStatus: 'ok',
              history: []
            })
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: true,
            wallet: WALLET,
            blockNumber: 54000000,
            blockHash: HASH_A,
            totalBlue: '51.0',
            availableBlue: '0.0',
            lockedBlue: '51.0',
            ordinaryParkingBlue: '51.0',
            strictLockedBlue: '0.0',
            reconciledExact: false,
            unenumeratedParkingBlue: '50.0',
            parkingLots: blue51Lots.slice(0, 1),
            pagination: { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null },
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }

      if (mode === 'fail503') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: 'No pudimos verificar tu detalle de BLUE.' })
        });
        return;
      }
      if (mode === 'no_wallet') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            hasWallet: false,
            wallet: null,
            totalBlue: null,
            availableBlue: null,
            lockedBlue: null,
            ordinaryParkingBlue: null,
            strictLockedBlue: null,
            reconciledExact: false,
            parkingLots: [],
            historyStatus: 'ok',
            history: []
          })
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          hasWallet: true,
          wallet: '0x89902e67aa4b89d153b2772d099cd39e0937ab34',
          totalBlue: '120.5',
          availableBlue: '20.5',
          lockedBlue: '100.0',
          ordinaryParkingBlue: '100.0',
          strictLockedBlue: '0.0',
          reconciledExact: true,
          unenumeratedParkingBlue: '0.0',
          parkingLots: [
            {
              index: '1',
              amount: '40.0',
              releaseAt: new Date(now + 86400 * 1000 * 3).toISOString(),
              isReleased: false,
              status: 'parking'
            },
            {
              index: '2',
              amount: '60.0',
              releaseAt: new Date(now + 86400 * 1000 * 10).toISOString(),
              isReleased: false,
              status: 'parking'
            }
          ],
          pagination: { offset: 0, limit: 50, total: 2, hasMore: false, nextOffset: null },
          historyStatus: mode === 'history_error' ? 'unavailable' : 'ok',
          historyError: mode === 'history_error' ? 'No pudimos cargar tu historial reciente.' : null,
          history: mode === 'history_error' ? [] : [
            {
              operationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              reference: 'aaaaaaaa',
              kind: 'sale',
              concept: 'Venta rápida café',
              counterpartyUsername: 'Test7',
              amount: '60.0',
              settledAt: new Date(now - 3600 * 1000).toISOString(),
              txHash: '0x' + 'cc'.repeat(32)
            }
          ]
        })
      });
    });

    await page.route('https://demo.wintoncoin.com/wallet/red', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`
      });
    });

    await page.goto('https://demo.wintoncoin.com/wallet/red', { waitUntil: 'domcontentloaded' });
    await page.addScriptTag({ content: js });

    // 1. Verificar /wallet/red
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Compromiso #3');
    const redText = await page.textContent('body');
    assert(redText.includes('Desglose verificado'), 'RED debe mostrar badge Desglose verificado');
    assert(!redText.includes('Conciliado 1:1'), 'RED no debe mostrar texto Conciliado 1:1');
    assert(redText.includes('Vencido hace'), 'RED debe mostrar cuenta regresiva vencida');
    assert(redText.includes('Vence en'), 'RED debe mostrar cuenta regresiva en plazo');
    assert(redText.includes('Diseño de logo'), 'RED debe mostrar historial auditable');
    const noOverflowRed = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert(noOverflowRed, 'RED no debe tener desbordamiento horizontal a 360px');

    // 2. Verificar /wallet/blue
    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=BLUE en espera (2)');
    const blueText = await page.textContent('body');
    assert(blueText.includes('Desglose verificado'), 'BLUE debe mostrar badge Desglose verificado');
    assert(!blueText.includes('Conciliado 1:1'), 'BLUE no debe mostrar texto Conciliado 1:1');
    assert(blueText.includes('Se libera en'), 'BLUE debe mostrar cuenta regresiva de liberación');
    assert(blueText.includes('Venta rápida café'), 'BLUE debe mostrar historial auditable');
    const noOverflowBlue = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert(noOverflowBlue, 'BLUE no debe tener desbordamiento horizontal a 360px');

    // 3. Verificar hasWallet=false sin badge Desglose verificado
    mode = 'no_wallet';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Aún no tienes una billetera activa');
    assert(!(await page.textContent('body')).includes('Desglose verificado'), 'RED sin billetera no debe mostrar Desglose verificado');

    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=Aún no tienes una billetera activa');
    assert(!(await page.textContent('body')).includes('Desglose verificado'), 'BLUE sin billetera no debe mostrar Desglose verificado');

    // 4. Verificar historyStatus=unavailable conserva saldos on-chain y permite reintentar
    mode = 'history_error';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Reintentar historial');
    const redHistErr = await page.textContent('body');
    assert(redHistErr.includes('Compromiso #3'), 'RED debe conservar compromisos on-chain ante error de historial');
    assert(!redHistErr.includes('Todavía no hay pagos confirmados'), 'RED no debe mostrar lista vacía ante error de historial');

    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=Reintentar historial');
    const blueHistErr = await page.textContent('body');
    assert(blueHistErr.includes('BLUE en espera (2)'), 'BLUE debe conservar lotes on-chain ante error de historial');
    assert(!blueHistErr.includes('Todavía no hay cobros BLUE confirmados'), 'BLUE no debe mostrar lista vacía ante error de historial');

    // 5. Verificar paginación RED con error 503 + igual altura 54000000 con distinto blockHash (reinicio limpio)
    mode = 'red_same_height_reorg';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Compromiso #10');
    await page.click('text=Ver más compromisos');
    await page.waitForSelector('text=Error temporal paginando RED');
    assert((await page.textContent('body')).includes('Compromiso #10'), 'Error en Ver más RED no debe borrar la página 1');
    await page.click('text=Reintentar carga');
    await page.waitForSelector('text=Compromiso #11');
    const redAfterShift = await page.textContent('body');
    assert(!redAfterShift.includes('Compromiso #10'), 'Distinto blockHash a igual altura debe reiniciar y retirar #10');

    // 5b. Verificar RED con respuesta parcial al mismo bloque y hash (debe retirar insignia Desglose verificado)
    mode = 'red_partial_same_block';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Desglose verificado');
    await page.click('text=Ver más compromisos');
    await page.waitForSelector('text=adicionales dentro de tu total verificado');
    assert(!(await page.textContent('body')).includes('Desglose verificado'), 'RED parcial al mismo bloque debe retirar insignia Desglose verificado');

    // 6. Verificar paginación BLUE con 51 lotes activos (401 en Ver más + carga exitosa del lote #51 sin duplicados)
    mode = 'blue_51_lots';
    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=BLUE en espera (51)');
    await page.click('text=Ver más lotes');
    await page.waitForSelector('text=Tu sesión venció');
    await page.click('text=Reintentar carga');
    await page.waitForSelector('text=Lote #51');
    const blue51Text = await page.textContent('body');
    assert(!blue51Text.includes('Ver más lotes'), 'Al cargar los 51 lotes debe ocultarse el botón Ver más lotes');

    // 6b. Verificar BLUE a igual altura 54000000 con distinto blockHash (reinicio limpio a Lote #10)
    mode = 'blue_same_height_reorg';
    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=Lote #1');
    await page.click('text=Ver más lotes');
    await page.waitForSelector('text=Lote #10');
    assert(!(await page.textContent('body')).includes('Lote #1 ·'), 'BLUE distinto blockHash a igual altura debe reiniciar y retirar Lote #1');

    // 6c. Verificar BLUE con respuesta parcial al mismo bloque y hash (debe retirar insignia Desglose verificado)
    mode = 'blue_partial_same_block';
    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=Desglose verificado');
    await page.click('text=Ver más lotes');
    await page.waitForSelector('text=adicionales dentro de tu saldo en espera');
    assert(!(await page.textContent('body')).includes('Desglose verificado'), 'BLUE parcial al mismo bloque debe retirar insignia Desglose verificado');

    // 7. Verificar fail-closed 503 en ambos
    mode = 'fail503';
    await page.evaluate(() => window.renderPage('/wallet/red'));
    await page.waitForSelector('text=Reintentar');
    const redErrText = await page.textContent('body');
    assert(redErrText.includes('Servicio temporalmente no disponible'), 'RED debe mostrar error fail-closed');

    await page.evaluate(() => window.renderPage('/wallet/blue'));
    await page.waitForSelector('text=Reintentar');
    const blueErrText = await page.textContent('body');
    assert(blueErrText.includes('No pudimos verificar tu detalle de BLUE'), 'BLUE debe mostrar error fail-closed');

    console.log('✅ check-wallet-details PASS (RED + BLUE + paging shift + 51 BLUE lots + no_wallet + history_error + 360px + 503)');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('❌ check-wallet-details FAILED:', err);
  process.exit(1);
});
