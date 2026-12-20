import React, { useState } from 'react';

/**
 * ============================================================================
 * [WINTONCOIN] - DIAGRAMAS ANIMADOS DE REGLAS ECONÓMICAS
 * ============================================================================
 * Formato unificado interactivo (Arco de Flujo con Cambio de Estado + Cuadrícula
 * 2x2 de resumen) con botones de selección alineados junto al título de cada
 * sección, flujo vertical legible en teléfonos (<= 640px) y terminología
 * canónica (compromiso RED).
 * ============================================================================
 */

/**
 * Flujo vertical animado para teléfonos (<= 640px).
 * Evita encoger SVGs horizontales de 760–820px a letras de 4px en celular:
 * muestra exactamente el mismo recorrido de arriba hacia abajo con letra
 * grande (14px–16px), alto contraste y puntos animados (respetando reduced-motion).
 */
function MobileFlowSteps({ steps, branches = [], ariaLabel }) {
  return (
    <div className="econ-mobile-flow" role="group" aria-label={ariaLabel}>
      {steps.map((step, index) => (
        <React.Fragment key={`${step.title}-${index}`}>
          <div className={`econ-mflow-node econ-mflow-node--${step.tone || 'blue'}`}>
            <strong className="econ-mflow-title">{step.title}</strong>
            {step.sub && <span className="econ-mflow-sub">{step.sub}</span>}
          </div>

          {step.connector && (
            <div
              className={`econ-mflow-connector${step.connector.blocked ? ' is-blocked' : ''}`}
              aria-hidden="true"
            >
              <span className={`econ-mflow-line econ-mflow-line--${step.connector.tone || 'blue'}`}>
                {!step.connector.blocked && (
                  <span className={`econ-mflow-dot econ-mflow-dot--${step.connector.tone || 'blue'}`} />
                )}
              </span>
              <span className={`econ-mflow-badge econ-mflow-badge--${step.connector.tone || 'blue'}`}>
                {step.connector.label}
              </span>
            </div>
          )}
        </React.Fragment>
      ))}

      {branches.length > 0 && (
        <div className="econ-mflow-branches">
          {branches.map((branch, idx) => (
            <div
              key={`${branch.title}-${idx}`}
              className={`econ-mflow-branch econ-mflow-branch--${branch.tone || 'blue'}${branch.blocked ? ' is-blocked' : ''}`}
            >
              <span className={`econ-mflow-badge econ-mflow-badge--${branch.badgeTone || branch.tone || 'blue'}`}>
                {branch.badge}
              </span>
              <strong className="econ-mflow-title">{branch.title}</strong>
              {branch.sub && <span className="econ-mflow-sub">{branch.sub}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* --- 1. Los Dos Estados del Token BLUE --- */
function BlueStatesArcDiagram({ isUser = false }) {
  const [blueState, setBlueState] = useState('parking');
  const isParking = blueState === 'parking';

  const mobileSteps = [
    {
      title: isUser ? '1. Cobras BLUE' : '1. Emisión',
      sub: 'Al completar una tarea o venta',
      tone: 'blue',
      connector: {
        label: isUser ? '1 BLUE = 1 RED' : '1:1 RED',
        tone: 'blue',
        blocked: false,
      },
    },
    {
      title: isUser
        ? isParking
          ? '2. 🔒 En espera (30 días)'
          : '2. 🔓 Disponible'
        : isParking
        ? '2. 🔒 En Parking'
        : '2. 🔓 Liberado',
      sub: isUser ? 'En tu cuenta de WintonCoin' : 'WintonProtocol',
      tone: isParking ? 'amber' : 'green',
    },
  ];

  const mobileBranches = [
    {
      badge: 'PERMITIDO ✓',
      badgeTone: 'green',
      tone: 'green',
      blocked: false,
      title: 'Uso dentro de la app',
      sub: isUser ? 'Pagar servicios o cancelar tus compromisos RED' : 'Ruta A · Saldar RED (1:1)',
    },
    {
      badge: isParking ? 'EN ESPERA (30 DÍAS)' : 'HABILITADO ✓',
      badgeTone: isParking ? 'red' : 'green',
      tone: isParking ? 'red' : 'green',
      blocked: isParking,
      title: isUser ? 'Cambiar a dólares (USDT) y retirar' : 'Exchange / Retiro',
      sub: isParking
        ? 'Disponible apenas pasen los 30 días'
        : isUser
        ? 'Cambiar por USDT en el mercado de cambio y retirar'
        : 'Vender por USDT · Retirar',
    },
  ];

  return (
    <article
      className={`econ-diag-card econ-diag-card--wide econ-arc-card ${
        isParking ? 'econ-arc-card--amber' : 'econ-arc-card--green'
      }`}
    >
      <div className="econ-diag-head">
        <span className={`econ-state-pill ${isParking ? 'is-amber' : 'is-green'}`}>
          {isUser
            ? isParking
              ? 'En espera · Protegido 30 días'
              : 'Disponible · Listo para usar o cambiar'
            : isParking
            ? 'EN PARKING · RETENIDO (EJ. 30 DÍAS)'
            : 'LIBERADO · DISPONIBLE'}
        </span>
        <div className="econ-title-bar">
          <h3>{isUser ? 'Los dos momentos de tu saldo BLUE' : 'Los Dos Estados del Token BLUE'}</h3>
          <div className="econ-toggle" role="tablist" aria-label="Estado del saldo BLUE">
            <button
              type="button"
              role="tab"
              aria-selected={isParking}
              className={isParking ? 'active' : ''}
              onClick={() => setBlueState('parking')}
            >
              {isUser ? 'En espera' : 'En Parking'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isParking}
              className={!isParking ? 'active' : ''}
              onClick={() => setBlueState('liberado')}
            >
              {isUser ? 'Disponible' : 'Liberado'}
            </button>
          </div>
        </div>
        <p>
          {isUser
            ? isParking
              ? 'Cuando recibes BLUE por una tarea o venta, permanece protegido durante 30 días. Desde el primer día puedes usarlo dentro de la app para pagar o cancelar tus compromisos RED.'
              : 'Cuando pasan los 30 días, tu BLUE queda libre para cambiarlo por dólares digitales (USDT, donde 1 USDT equivale a 1 dólar) en el mercado de cambio y retirarlo cuando quieras.'
            : isParking
            ? 'Todo BLUE recién emitido entra en custodia en WintonProtocol durante el plazo de la política (habitualmente 30 días, configurable para nuevas políticas).'
            : 'Al transcurrir el plazo exacto de parking, el token se consolida como saldo disponible para vender en el Exchange por USDT y retirar el USDT obtenido.'}
        </p>
      </div>

      <div className="econ-arc-stage">
        <MobileFlowSteps
          steps={mobileSteps}
          branches={mobileBranches}
          ariaLabel={
            isParking
              ? 'BLUE en espera: uso interno permitido; cambio por dólares digitales en espera de 30 días.'
              : 'BLUE disponible: uso interno y cambio por dólares digitales habilitados.'
          }
        />

        <svg
          viewBox="0 0 780 220"
          className="econ-arc-svg"
          role="img"
          aria-label={
            isParking
              ? 'BLUE en espera: uso interno permitido; cambio por dólares digitales en espera.'
              : 'BLUE disponible: uso interno y cambio por dólares digitales habilitados.'
          }
        >
          <path d="M 110 110 Q 210 38 310 110" className="econ-arc-path econ-arc-path--blue" />
          <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
            <animateMotion dur="2.4s" repeatCount="indefinite" path="M 110 110 Q 210 38 310 110" />
          </circle>

          <path d="M 378 100 Q 485 38 592 64" className="econ-arc-path econ-arc-path--green" />
          <circle r="5" className="econ-arc-dot econ-arc-dot--green">
            <animateMotion dur="2.4s" begin="0.45s" repeatCount="indefinite" path="M 378 100 Q 485 38 592 64" />
          </circle>

          <path
            d="M 378 120 Q 485 182 592 156"
            className={`econ-arc-path ${isParking ? 'econ-arc-path--blocked' : 'econ-arc-path--green'}`}
          />
          {!isParking && (
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.4s" begin="0.9s" repeatCount="indefinite" path="M 378 120 Q 485 182 592 156" />
            </circle>
          )}

          <rect x="160" y="48" width="100" height="20" rx="5" className="econ-arc-badge-bg" />
          <text x="210" y="62" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">
            {isUser ? '1 BLUE = 1 RED' : '1:1 RED'}
          </text>

          <rect x="438" y="34" width="94" height="20" rx="5" className="econ-arc-badge-bg" />
          <text x="485" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">PERMITIDO ✓</text>

          <rect x="437" y="166" width="96" height="20" rx="5" className="econ-arc-badge-bg" />
          <text
            x="485"
            y="180"
            textAnchor="middle"
            className={`econ-arc-badge-txt ${isParking ? 'econ-arc-txt--red' : 'econ-arc-txt--green'}`}
          >
            {isParking ? (isUser ? 'EN ESPERA' : 'BLOQUEADO ✕') : 'HABILITADO ✓'}
          </text>

          <g transform="translate(110, 110)">
            <rect x="-64" y="-28" width="128" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
            <text y="-5" textAnchor="middle" className="econ-svg-title">{isUser ? 'COBRAS BLUE' : 'EMISIÓN'}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">Tarea / Venta</text>
          </g>
          <g transform="translate(310, 110)">
            <rect
              x="-68"
              y="-30"
              width="136"
              height="60"
              rx="12"
              className={`econ-svg-node ${isParking ? 'econ-svg-node--amber' : 'econ-svg-node--green'}`}
            />
            <text y="-5" textAnchor="middle" className="econ-svg-title">
              {isUser ? (isParking ? '🔒 EN ESPERA' : '🔓 DISPONIBLE') : (isParking ? '🔒 PARKING' : '🔓 LIBERADO')}
            </text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">{isUser ? 'Tu cuenta' : 'WintonProtocol'}</text>
          </g>
          <g transform="translate(668, 64)">
            <rect x="-76" y="-28" width="152" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
            <text y="-5" textAnchor="middle" className="econ-svg-title">USO INTERNO</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">
              {isUser ? 'Pagar · Cancelar RED' : 'Ruta A · Saldar RED (1:1)'}
            </text>
          </g>
          <g transform="translate(668, 156)">
            <rect
              x="-76"
              y="-28"
              width="152"
              height="56"
              rx="12"
              className={`econ-svg-node ${isParking ? 'econ-svg-node--red' : 'econ-svg-node--green'}`}
            />
            <text y="-5" textAnchor="middle" className="econ-svg-title">{isUser ? 'CAMBIAR / RETIRAR' : 'EXCHANGE / RETIRO'}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">
              {isParking ? 'Espera 30 días' : isUser ? 'Cambiar por USDT · Retirar' : 'Vender por USDT · Retirar'}
            </text>
          </g>
        </svg>
      </div>

      <div className="econ-arc-hero">
        <div className={`econ-arc-big ${isParking ? 'is-amber' : 'is-green'}`}>
          {isParking ? 'SOLO USO INTERNO' : '100% DISPONIBLE'}
        </div>
        <p className="econ-arc-sub">
          {isUser
            ? isParking
              ? 'Puedes pagar nuevos servicios o cancelar tus propios compromisos RED desde el primer día; a los 30 días ya podrás cambiarlo por dólares digitales (USDT).'
              : 'Ya está libre en tu saldo disponible: puedes cambiarlo por dólares digitales (USDT) en el mercado de cambio y retirarlo cuando quieras.'
            : isParking
            ? 'Puedes pagar nuevos servicios (Ruta A) o saldar compromisos RED propios; sin venta ni retiro externo.'
            : 'Consolidado en tu saldo disponible: habilitado para vender en el Exchange por USDT y retirar el USDT obtenido.'}
        </p>
        <span className="econ-arc-rule">
          {isUser
            ? isParking
              ? 'Protegido en WintonCoin · Cada 1 BLUE está respaldado por 1 compromiso RED.'
              : 'Se libera automáticamente al cumplirse los 30 días.'
            : isParking
            ? 'CUSTODIA ACTIVA: WINTONPROTOCOL · PARIDAD 1 BLUE == 1 RED'
            : 'LIBERACIÓN AL CUMPLIRSE EL PLAZO EXACTO DE PARKING'}
        </span>
      </div>
    </article>
  );
}

/* --- 2. Tokens RED: Intransferibles y Cómo se Queman --- */
function RedIntransferibleDiagram({ isUser = false }) {
  const [tab, setTab] = useState('transfer');

  const isTransfer = tab === 'transfer';
  const isWork = tab === 'work';
  const isUsdt = tab === 'usdt';
  const tone = isTransfer ? 'red' : isWork ? 'green' : 'blue';

  const mobileConfig = isTransfer
    ? {
        steps: [
          {
            title: '🔒 Tu billetera',
            sub: isUser ? '100 RED (Es personal y solo tuyo)' : '100 RED (Intransferible)',
            tone: 'red',
          },
        ],
        branches: [
          {
            badge: 'BLOQUEADO ✕',
            badgeTone: 'red',
            tone: 'red',
            blocked: true,
            title: 'Otra persona',
            sub: 'No se puede enviar ni regalar',
          },
          {
            badge: 'BLOQUEADO ✕',
            badgeTone: 'red',
            tone: 'red',
            blocked: true,
            title: isUser ? 'Mercado de cambio' : 'Exchange FIFO',
            sub: 'El compromiso RED nunca entra allí',
          },
        ],
      }
    : isWork
    ? {
        steps: [
          {
            title: '1. Haces una tarea o venta',
            sub: 'Recibes 100 BLUE en tu cuenta',
            tone: 'blue',
            connector: { label: '+100 BLUE', tone: 'blue', blocked: false },
          },
          {
            title: '2. Se juntan en tu billetera',
            sub: 'Tus 100 BLUE con tus 100 RED',
            tone: 'amber',
            connector: {
              label: isUser ? '1 BLUE cancela 1 RED' : 'QUEMA 1:1',
              tone: 'green',
              blocked: false,
            },
          },
          {
            title: '3. ✓ Quedas en cero',
            sub: '0 RED · Compromiso cancelado',
            tone: 'green',
          },
        ],
        branches: [],
      }
    : {
        steps: [
          {
            title: isUser ? '1. Espacio de respaldo (USDT)' : '1. Bóveda USDT (CollateralVault)',
            sub: isUser ? 'Depositas dólares digitales (USDT)' : 'Tu respaldo en USDT',
            tone: 'green',
            connector: { label: 'SOLO USDT', tone: 'green', blocked: false },
          },
          {
            title: isUser ? '2. Mercado de cambio' : '2. Exchange FIFO',
            sub: isUser ? 'Tu USDT compra BLUE por orden de llegada' : 'USDT → BLUE (sin RED)',
            tone: 'blue',
            connector: { label: 'COMPRA BLUE', tone: 'blue', blocked: false },
          },
          {
            title: '3. 🔒 Tu billetera',
            sub: isUser ? 'Ese BLUE cancela tu compromiso RED' : 'Llega BLUE a tu RED',
            tone: 'amber',
            connector: {
              label: isUser ? 'CANCELA RED' : 'QUEMA RED',
              tone: 'green',
              blocked: false,
            },
          },
          {
            title: isUser ? '4. ✓ Cancelado' : '4. ✓ Quemados',
            sub: '0 RED · 0 BLUE',
            tone: 'green',
          },
        ],
        branches: [],
      };

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${tone}`}>
          {isTransfer
            ? isUser
              ? 'Personal · Siempre queda en tu cuenta'
              : 'INTRANSFERIBLE · ANCLADO A TU BILLETERA'
            : isWork
            ? isUser
              ? 'Con BLUE · 1 BLUE cancela 1 RED'
              : 'QUEMA CON BLUE · 1 BLUE + 1 RED = 0'
            : isUser
            ? 'Con dólares (USDT) · Compra BLUE para cancelar tu RED'
            : 'USDT COMPRA BLUE · RED NUNCA SALE'}
        </span>
        <div className="econ-title-bar">
          <h3>{isUser ? 'Compromiso RED: es personal y así se cancela' : 'Tokens RED: Intransferibles y Cómo se Queman'}</h3>
          <div className="econ-toggle" role="tablist" aria-label="Comportamiento del compromiso RED">
            <button
              type="button"
              role="tab"
              aria-selected={isTransfer}
              className={isTransfer ? 'active' : ''}
              onClick={() => setTab('transfer')}
            >
              {isUser ? 'No se envía' : 'Intentar transferir'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isWork}
              className={isWork ? 'active' : ''}
              onClick={() => setTab('work')}
            >
              {isUser ? 'Con BLUE' : 'Quemar con BLUE'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isUsdt}
              className={isUsdt ? 'active' : ''}
              onClick={() => setTab('usdt')}
            >
              {isUser ? 'Con USDT' : 'Quemar con USDT'}
            </button>
          </div>
        </div>
        <p>
          {isUser
            ? isTransfer
              ? 'Un compromiso RED nunca puede enviarse a otra persona ni ponerse a la venta. Permanece en tu cuenta hasta que lo canceles.'
              : isWork
              ? 'La forma principal de cancelar tu compromiso RED: haces una tarea o venta, recibes BLUE (incluso si aún está en espera) y ambos se cancelan 1 a 1 dentro de tu billetera.'
              : 'Si no tienes BLUE, puedes depositar dólares digitales (USDT, 1 USDT equivale a 1 dólar) en tu espacio de respaldo. Esos dólares compran BLUE automáticamente para cancelar tu compromiso RED.'
            : isTransfer
            ? 'Un compromiso RED nunca puede enviarse a otra persona ni trasladarse al Exchange FIFO. Solo existe en tu cuenta hasta que lo quemas.'
            : isWork
            ? 'La vía principal para eliminar tus RED: realizas una tarea o venta, recibes BLUE (incluso en parking) y se queman en pareja dentro de tu billetera.'
            : 'Si no tienes BLUE, depositas USDT en la bóveda (CollateralVault). Tu USDT compra BLUE en el Exchange FIFO y ese BLUE regresa a quemar tu RED.'}
        </p>
      </div>

      <div className="econ-arc-stage">
        <MobileFlowSteps
          steps={mobileConfig.steps}
          branches={mobileConfig.branches}
          ariaLabel="Flujo del compromiso RED en formato vertical para móvil"
        />

        {isTransfer && (
          <svg
            viewBox="0 0 780 215"
            className="econ-arc-svg"
            role="img"
            aria-label="Intentar enviar compromiso RED: bloqueado hacia otra billetera y bloqueado hacia el mercado de cambio."
          >
            <path d="M 300 96 Q 430 34 560 62" className="econ-arc-path econ-arc-path--blocked" />
            <path d="M 300 118 Q 430 180 560 152" className="econ-arc-path econ-arc-path--blocked" />

            <rect x="372" y="34" width="116" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="430" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--red">BLOQUEADO ✕</text>

            <rect x="372" y="160" width="116" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="430" y="174" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--red">BLOQUEADO ✕</text>

            <g transform="translate(195, 108)">
              <rect x="-105" y="-34" width="210" height="68" rx="14" className="econ-svg-node econ-svg-node--red" />
              <text y="-7" textAnchor="middle" className="econ-svg-title">🔒 TU BILLETERA</text>
              <text y="12" textAnchor="middle" className="econ-svg-sub">
                {isUser ? '100 RED (Solo tuyo)' : '100 RED (Intransferible)'}
              </text>
            </g>
            <g transform="translate(642, 62)">
              <rect x="-82" y="-28" width="164" height="56" rx="12" className="econ-svg-node econ-svg-node--red" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'OTRA PERSONA' : 'OTRA BILLETERA'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">No se puede enviar</text>
            </g>
            <g transform="translate(642, 152)">
              <rect x="-82" y="-28" width="164" height="56" rx="12" className="econ-svg-node econ-svg-node--red" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'MERCADO DE CAMBIO' : 'EXCHANGE FIFO'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Nunca recibe RED</text>
            </g>
          </svg>
        )}

        {isWork && (
          <svg
            viewBox="0 0 780 185"
            className="econ-arc-svg"
            role="img"
            aria-label="Cancelar RED con BLUE: trabajas o vendes, recibes 100 BLUE y se cancelan 1 a 1 con tus 100 RED dentro de tu billetera."
          >
            <path d="M 145 106 Q 268 26 390 106" className="econ-arc-path econ-arc-path--blue" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.3s" repeatCount="indefinite" path="M 145 106 Q 268 26 390 106" />
            </circle>

            <path d="M 390 106 Q 512 26 635 106" className="econ-arc-path econ-arc-path--green" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.3s" begin="0.55s" repeatCount="indefinite" path="M 390 106 Q 512 26 635 106" />
            </circle>

            <rect x="218" y="38" width="100" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="268" y="52" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">+100 BLUE</text>

            <rect x="456" y="38" width="112" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="512" y="52" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">
              {isUser ? '1 BLUE = 1 RED' : 'QUEMA 1:1'}
            </text>

            <g transform="translate(145, 112)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">TAREA O VENTA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Recibes 100 BLUE</text>
            </g>
            <g transform="translate(390, 112)">
              <rect x="-92" y="-30" width="184" height="60" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">TU BILLETERA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">
                {isUser ? '100 BLUE cancelan 100 RED' : '100 BLUE + 100 RED'}
              </text>
            </g>
            <g transform="translate(635, 112)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">✓ QUEDAS EN CERO</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">0 RED · 0 BLUE</text>
            </g>
          </svg>
        )}

        {isUsdt && (
          <svg
            viewBox="0 0 820 190"
            className="econ-arc-svg"
            role="img"
            aria-label="Cancelar RED con USDT: tu USDT entra a tu respaldo, compra BLUE en el mercado de cambio, ese BLUE vuelve a tu billetera y cancela tu RED."
          >
            <path d="M 105 110 Q 202 32 300 110" className="econ-arc-path econ-arc-path--green" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.6s" repeatCount="indefinite" path="M 105 110 Q 202 32 300 110" />
            </circle>

            <path d="M 300 110 Q 405 32 510 110" className="econ-arc-path econ-arc-path--blue" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.6s" begin="0.5s" repeatCount="indefinite" path="M 300 110 Q 405 32 510 110" />
            </circle>

            <path d="M 510 110 Q 612 32 715 110" className="econ-arc-path econ-arc-path--green" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.6s" begin="1s" repeatCount="indefinite" path="M 510 110 Q 612 32 715 110" />
            </circle>

            <rect x="160" y="42" width="84" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="202" y="56" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">SOLO USDT</text>

            <rect x="352" y="42" width="106" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="405" y="56" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">COMPRA BLUE</text>

            <rect x="562" y="42" width="100" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="612" y="56" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">
              {isUser ? 'CANCELA RED' : 'QUEMA RED'}
            </text>

            <g transform="translate(105, 116)">
              <rect x="-68" y="-28" width="136" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'RESPALDO USDT' : 'BÓVEDA USDT'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">{isUser ? 'Tus dólares digitales' : 'CollateralVault'}</text>
            </g>
            <g transform="translate(300, 116)">
              <rect x="-72" y="-28" width="144" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'MERCADO CAMBIO' : 'EXCHANGE FIFO'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">{isUser ? 'Cambia USDT por BLUE' : 'USDT → BLUE (sin RED)'}</text>
            </g>
            <g transform="translate(510, 116)">
              <rect x="-78" y="-28" width="156" height="56" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">🔒 TU BILLETERA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">{isUser ? 'BLUE cancela tu RED' : 'Llega BLUE a tu RED'}</text>
            </g>
            <g transform="translate(715, 116)">
              <rect x="-72" y="-28" width="144" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? '✓ CANCELADO' : '✓ QUEMADOS'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">0 RED · 0 BLUE</text>
            </g>
          </svg>
        )}
      </div>

      <div className="econ-arc-hero">
        <div className={`econ-arc-big is-${tone}`}>
          {isTransfer
            ? isUser
              ? 'NUNCA SALE DE TU CUENTA'
              : 'NUNCA SALEN DE TU BILLETERA'
            : isWork
            ? isUser
              ? '100 BLUE CANCELAN 100 RED'
              : '100 BLUE + 100 RED = 0'
            : isUser
            ? 'USDT COMPRA BLUE → CANCELA TU RED'
            : 'USDT COMPRA BLUE → QUEMA RED'}
        </div>
        <p className="econ-arc-sub">
          {isUser
            ? isTransfer
              ? 'Tu compromiso RED es personal y no se puede pasar a otra cuenta. La única manera de eliminarlo es cancelándolo 1 a 1 con BLUE dentro de tu propia billetera.'
              : isWork
              ? 'Cada 1 BLUE cancela 1 compromiso RED hasta dejarlo en cero. Incluso el BLUE que aún está en espera sirve para cancelarlo.'
              : 'Al mercado de cambio solo entra tu USDT para comprar BLUE a la persona que lleva más tiempo en fila. Tu RED jamás sale de tu billetera.'
            : isTransfer
            ? 'El RED no es transferible ni negociable. La única manera de eliminarlo es quemándolo 1:1 con tokens BLUE dentro de tu propia cuenta.'
            : isWork
            ? 'El RED desaparece dentro de tu propia cuenta al encontrarse con el BLUE ganado. Incluso el BLUE en parking sirve para quemarlo.'
            : 'Al Exchange FIFO solo entra tu USDT para comprar BLUE a otros usuarios. Tu RED jamás sale de tu billetera; se quema cuando llega el BLUE.'}
        </p>
        <span className="econ-arc-rule">
          {isUser
            ? isTransfer
              ? 'Regla permanente: tu compromiso RED nunca puede transferirse a otra persona.'
              : 'Equilibrio exacto: cada BLUE y cada compromiso RED se cancelan 1 a 1.'
            : isTransfer
            ? 'REDTOKEN.SOL: TRANSFERENCIAS DESHABILITADAS PERMANENTEMENTE'
            : 'EXTINCIÓN PAREADA: TOTALSUPPLY(BLUE) Y TOTALSUPPLY(RED) BAJAN IGUAL'}
        </span>
      </div>
    </article>
  );
}

/* --- 3. Comisiones: Solicitud vs Venta --- */
function CommissionsArcDiagram({ isUser = false }) {
  const [mode, setMode] = useState('solicitud');
  const isSolicitud = mode === 'solicitud';
  const tone = isSolicitud ? 'blue' : 'amber';

  const mobileSteps = [
    {
      title: isSolicitud ? 'Quien pide la tarea' : 'Quien compra',
      sub: 'Asume 105 RED (100 + 5% de comisión)',
      tone: 'red',
    },
  ];

  const mobileBranches = isSolicitud
    ? [
        {
          badge: isUser ? 'RECIBE 100%' : 'ÍNTEGRO 100%',
          badgeTone: 'blue',
          tone: 'blue',
          title: 'Trabajador',
          sub: isUser ? '+100 BLUE completos (30 días en espera)' : '+100 BLUE (Parking)',
        },
        {
          badge: 'COMISIÓN 5%',
          badgeTone: 'green',
          tone: 'green',
          title: isUser ? 'Plataforma (WintonCoin)' : 'Tesorería',
          sub: isUser ? '+5 BLUE (mantenimiento de la app)' : '+5 BLUE (Parking)',
        },
      ]
    : [
        {
          badge: isUser ? 'RECIBE 96%' : 'NETO 96%',
          badgeTone: 'blue',
          tone: 'blue',
          title: 'Vendedor',
          sub: '+96 BLUE (100 menos 4%)',
        },
        {
          badge: 'COMISIÓN 5%',
          badgeTone: 'green',
          tone: 'green',
          title: isUser ? 'Plataforma (WintonCoin)' : 'Tesorería',
          sub: '+5 BLUE (5%)',
        },
        {
          badge: isUser ? 'PROTECCIÓN 4%' : 'RESERVA 4%',
          badgeTone: 'amber',
          tone: 'amber',
          title: isUser ? 'Fondo de protección' : 'Reserva',
          sub: isUser ? '+4 BLUE (protege a la comunidad)' : '+4 BLUE (4%)',
        },
      ];

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${tone}`}>
          {isSolicitud
            ? isUser
              ? 'Pedir tarea · Quien pide asume 5%'
              : 'SOLICITUD · COMISIÓN 5% PAGADOR'
            : isUser
            ? 'Venta · 5% comprador + 4% vendedor'
            : 'VENTA · 5% COMPRADOR + 4% VENDEDOR'}
        </span>
        <div className="econ-title-bar">
          <h3>{isUser ? 'Comisiones claras: Pedir tarea vs Vender' : 'Comisiones V6.1: Solicitud vs Venta'}</h3>
          <div className="econ-toggle" role="tablist" aria-label="Tipo de publicación">
            <button
              type="button"
              role="tab"
              aria-selected={isSolicitud}
              className={isSolicitud ? 'active' : ''}
              onClick={() => setMode('solicitud')}
            >
              {isUser ? 'Pedir tarea (100)' : 'Solicitud (100)'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isSolicitud}
              className={!isSolicitud ? 'active' : ''}
              onClick={() => setMode('venta')}
            >
              {isUser ? 'Vender (100)' : 'Venta (100)'}
            </button>
          </div>
        </div>
        <p>
          {isSolicitud
            ? isUser
              ? 'En una tarea de 100: quien la pide asume el 5% de comisión y quien realiza el trabajo recibe los 100 BLUE completos (sin descuentos).'
              : 'En una solicitud de 100: quien solicita asume el 5% de comisión y quien realiza el trabajo recibe íntegros los 100 BLUE.'
            : isUser
            ? 'En una venta de 100: el comprador suma 5% de comisión y al vendedor se le descuenta 4% que va al fondo de protección de la comunidad.'
            : 'En una venta normal de 100: el comprador suma 5% de comisión y al vendedor se le descuenta 4% que respalda el ecosistema.'}
        </p>
      </div>

      <div className="econ-arc-stage">
        <MobileFlowSteps
          steps={mobileSteps}
          branches={mobileBranches}
          ariaLabel={
            isSolicitud
              ? 'Comisiones al pedir una tarea de 100: solicitante asume 105 RED; trabajador recibe 100 BLUE y plataforma 5 BLUE.'
              : 'Comisiones en una venta de 100: comprador asume 105 RED; vendedor recibe 96 BLUE, plataforma 5 BLUE y fondo de protección 4 BLUE.'
          }
        />

        {isSolicitud ? (
          <svg
            viewBox="0 0 780 210"
            className="econ-arc-svg"
            role="img"
            aria-label="Comisiones en Solicitud de 100: Solicitante asume +105 RED; Trabajador recibe +100 BLUE y Plataforma recibe +5 BLUE."
          >
            <path d="M 270 96 Q 415 34 560 60" className="econ-arc-path econ-arc-path--blue" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.3s" repeatCount="indefinite" path="M 270 96 Q 415 34 560 60" />
            </circle>

            <path d="M 270 116 Q 415 178 560 152" className="econ-arc-path econ-arc-path--green" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.3s" begin="0.55s" repeatCount="indefinite" path="M 270 116 Q 415 178 560 152" />
            </circle>

            <rect x="360" y="34" width="110" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">
              {isUser ? 'RECIBE 100%' : 'ÍNTEGRO 100%'}
            </text>

            <rect x="366" y="158" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="172" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">COMISIÓN 5%</text>

            <g transform="translate(170, 106)">
              <rect x="-100" y="-32" width="200" height="64" rx="14" className="econ-svg-node econ-svg-node--red" />
              <text y="-6" textAnchor="middle" className="econ-svg-title">{isUser ? 'QUIEN PIDE' : 'SOLICITANTE'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">+105 RED (100 + 5%)</text>
            </g>
            <g transform="translate(646, 60)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">TRABAJADOR</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">
                {isUser ? '+100 BLUE (30d espera)' : '+100 BLUE (Parking)'}
              </text>
            </g>
            <g transform="translate(646, 152)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'PLATAFORMA' : 'TESORERÍA'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">
                {isUser ? '+5 BLUE (30d espera)' : '+5 BLUE (Parking)'}
              </text>
            </g>
          </svg>
        ) : (
          <svg
            viewBox="0 0 780 245"
            className="econ-arc-svg"
            role="img"
            aria-label="Comisiones en Venta de 100: Comprador asume +105 RED; Vendedor recibe +96 BLUE, Plataforma +5 BLUE y Fondo de protección +4 BLUE."
          >
            <path d="M 270 108 Q 415 34 560 44" className="econ-arc-path econ-arc-path--blue" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.4s" repeatCount="indefinite" path="M 270 108 Q 415 34 560 44" />
            </circle>

            <path d="M 270 122 L 560 122" className="econ-arc-path econ-arc-path--green" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.4s" begin="0.45s" repeatCount="indefinite" path="M 270 122 L 560 122" />
            </circle>

            <path d="M 270 136 Q 415 210 560 200" className="econ-arc-path econ-arc-path--blue" />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.4s" begin="0.9s" repeatCount="indefinite" path="M 270 136 Q 415 210 560 200" />
            </circle>

            <rect x="366" y="34" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">
              {isUser ? 'RECIBE 96%' : 'NETO 96%'}
            </text>

            <rect x="366" y="112" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="126" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">COMISIÓN 5%</text>

            <rect x="360" y="190" width="110" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="204" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">
              {isUser ? 'PROTECCIÓN 4%' : 'RESERVA 4%'}
            </text>

            <g transform="translate(170, 122)">
              <rect x="-100" y="-32" width="200" height="64" rx="14" className="econ-svg-node econ-svg-node--red" />
              <text y="-6" textAnchor="middle" className="econ-svg-title">COMPRADOR</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">+105 RED (100 + 5%)</text>
            </g>
            <g transform="translate(646, 44)">
              <rect x="-86" y="-26" width="172" height="52" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">VENDEDOR</text>
              <text y="12" textAnchor="middle" className="econ-svg-sub">+96 BLUE (100 − 4%)</text>
            </g>
            <g transform="translate(646, 122)">
              <rect x="-86" y="-26" width="172" height="52" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'PLATAFORMA' : 'TESORERÍA'}</text>
              <text y="12" textAnchor="middle" className="econ-svg-sub">+5 BLUE (5%)</text>
            </g>
            <g transform="translate(646, 200)">
              <rect x="-86" y="-26" width="172" height="52" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'PROTECCIÓN' : 'RESERVA'}</text>
              <text y="12" textAnchor="middle" className="econ-svg-sub">+4 BLUE (4%)</text>
            </g>
          </svg>
        )}
      </div>

      <div className="econ-arc-hero">
        <div className={`econ-arc-big is-${tone}`}>
          {isUser
            ? isSolicitud
              ? '100 + 5 = 105 BLUE y 105 RED'
              : '96 + 5 + 4 = 105 BLUE y 105 RED'
            : isSolicitud
            ? '100 + 5 = 105 BLUE == 105 RED'
            : '96 + 5 + 4 = 105 BLUE == 105 RED'}
        </div>
        <p className="econ-arc-sub">
          {isUser
            ? 'La comisión se cobra una sola vez cuando el pago se confirma. Nadie puede comprarse o pagarse a sí mismo.'
            : 'La comisión se cobra una sola vez al liquidar con éxito. El autor nunca puede ser contraparte de su propia publicación.'}
        </p>
        <span className="econ-arc-rule">
          {isUser
            ? 'Equilibrio exacto en cada pago · Plazo normal de 30 días.'
            : 'PARIDAD EXACTA EN CADA LIQUIDACIÓN · PLAZO ORDINARIO 30 DÍAS'}
        </span>
      </div>
    </article>
  );
}

/* --- 4. Ciclo de Compromiso RED: Al día, Mora y Recuperación --- */
const RED_STATES = {
  aldia: {
    pill: 'AL DÍA · DÍA 0 A DÍA 30',
    tone: 'green',
    hero: 'LÍMITE AL 100%',
    sub: 'Si dispones de BLUE al llegar el día 30 (incluso en parking), se amortiza en pareja sin penalización.',
    rule: 'SIN PERÍODO DE GRACIA · QUEMA PAREADA 1 BLUE + 1 RED = 0',
    desc: 'Todo compromiso RED vence exactamente en su fecha pactada (dueAt). El usuario puede amortizar antes voluntariamente.',
    midTitle: '✓ AL DÍA',
    midSub: 'Lote vigente',
    endTitle: 'QUEMA 1:1',
    endSub: '1 BLUE + 1 RED = 0',
    arc2Label: 'AMORTIZA ✓',
    arc2Blocked: false,
  },
  mora: {
    pill: 'EN MORA · DÍA 31+ SIN SALDO',
    tone: 'red',
    hero: 'LÍMITE AL 50%',
    sub: 'Al vencer sin BLUE suficiente, el límite disponible se reduce a la mitad y se bloquean nuevas operaciones de crédito.',
    rule: 'HALVING −50% POR MORA · NUNCA EXPULSA AL USUARIO',
    desc: 'El remanente vencido bloquea nuevas operaciones de compromiso RED, pero el usuario puede seguir trabajando para obtener BLUE.',
    midTitle: '⚠ VENCIDO',
    midSub: 'Falta BLUE',
    endTitle: 'CRÉDITO BLOQUEADO',
    endSub: 'Halving −50% límite',
    arc2Label: 'PENALIZACIÓN ✕',
    arc2Blocked: true,
  },
  recuperacion: {
    pill: 'RECUPERACIÓN · POST-PAGO 100%',
    tone: 'amber',
    hero: '+10% CADA MES',
    sub: 'Tras saldar el 100% del compromiso RED vencido, recuperas 10% mensual del límite recortado (restauración total en 10 meses).',
    rule: 'CONDUCTA INTACHABLE · RECUPERACIÓN GRADUAL EN 10 MESES',
    desc: 'Una vez liquidado el saldo vencido con BLUE (o USDT vía CollateralVault), la cuenta entra en recuperación progresiva.',
    midTitle: '↻ RECUPERACIÓN',
    midSub: 'Saldo vencido = 0',
    endTitle: 'LÍMITE 100%',
    endSub: '+10% mensual',
    arc2Label: 'RECUPERA ↑',
    arc2Blocked: false,
  },
};

const RED_STATES_USER = {
  aldia: {
    pill: 'Al día · Día 0 a Día 30',
    tone: 'green',
    hero: 'LÍMITE AL 100%',
    sub: 'Si tienes BLUE al llegar el día 30 (incluso si está en espera), tu compromiso RED se cancela automáticamente 1 a 1 sin multas.',
    rule: 'Sin días extra automáticos · 1 BLUE cancela 1 compromiso RED.',
    desc: 'Cada cuenta tiene un límite máximo para pedir con RED. Cada compromiso vence a los 30 días y puedes cancelarlo antes cuando quieras.',
    midTitle: '✓ Al día',
    midSub: 'Compromiso vigente',
    endTitle: 'Cancelado 1 a 1',
    endSub: '1 BLUE cancela 1 RED',
    arc2Label: 'CANCELA ✓',
    arc2Blocked: false,
  },
  mora: {
    pill: 'Con atraso · Día 31+ sin saldo',
    tone: 'red',
    hero: 'LÍMITE A LA MITAD (50%)',
    sub: 'Nunca pierdes tu cuenta ni tu saldo. Si llega el día 30 sin BLUE suficiente, tu límite máximo para pedir baja a la mitad (ej.: de 100 a 50) y se pausan nuevos compromisos RED hasta ponerte al día.',
    rule: 'Nunca pierdes tu cuenta · Siempre puedes trabajar o vender para ganar BLUE.',
    desc: 'Mientras tengas un compromiso vencido no puedes asumir uno nuevo, pero siempre puedes seguir trabajando o vendiendo para ganar BLUE y saldarlo.',
    midTitle: '⚠ Vencido',
    midSub: 'Falta BLUE',
    endTitle: 'Pausa temporal',
    endSub: 'Límite baja a la mitad',
    arc2Label: 'PAUSA TEMPORAL',
    arc2Blocked: true,
  },
  recuperacion: {
    pill: 'Recuperación · Al ponerte al día',
    tone: 'amber',
    hero: '+10% CADA MES',
    sub: 'Cuando terminas de cancelar tu compromiso RED vencido, recuperas 10% de tu límite cada mes hasta volver al 100% en 10 meses.',
    rule: 'Buen cumplimiento · Recuperación gradual mes a mes.',
    desc: 'Una vez saldado el compromiso vencido con BLUE (o con USDT desde tu espacio de respaldo), tu cuenta recupera su límite poco a poco.',
    midTitle: '↻ Recuperación',
    midSub: 'Saldo vencido en 0',
    endTitle: 'Límite al 100%',
    endSub: '+10% cada mes',
    arc2Label: 'RECUPERA ↑',
    arc2Blocked: false,
  },
};

function RedCycleArcDiagram({ isUser = false }) {
  const [mode, setMode] = useState('aldia');
  const st = (isUser ? RED_STATES_USER : RED_STATES)[mode];

  const mobileSteps = [
    {
      title: isUser ? '1. Inicio del compromiso RED' : '1. Emisión RED',
      sub: 'Día 0 · Tienes 30 días para cancelarlo',
      tone: 'blue',
      connector: { label: 'DÍA 30', tone: 'blue', blocked: false },
    },
    {
      title: `2. ${st.midTitle}`,
      sub: st.midSub,
      tone: st.tone,
      connector: {
        label: st.arc2Label,
        tone: st.arc2Blocked ? 'red' : 'green',
        blocked: st.arc2Blocked,
      },
    },
    {
      title: `3. ${st.endTitle}`,
      sub: st.endSub,
      tone: st.tone,
    },
  ];

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${st.tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${st.tone}`}>{st.pill}</span>
        <div className="econ-title-bar">
          <h3>
            {isUser
              ? '¿Qué pasa si pagas a tiempo o te atrasas con tu RED?'
              : 'Ciclo de Compromiso RED: Al día, Mora y Recuperación'}
          </h3>
          <div className="econ-toggle" role="tablist" aria-label="Estado de compromiso RED">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'aldia'}
              className={mode === 'aldia' ? 'active' : ''}
              onClick={() => setMode('aldia')}
            >
              Al día
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'mora'}
              className={mode === 'mora' ? 'active' : ''}
              onClick={() => setMode('mora')}
            >
              {isUser ? 'Con atraso' : 'Mora'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'recuperacion'}
              className={mode === 'recuperacion' ? 'active' : ''}
              onClick={() => setMode('recuperacion')}
            >
              Recuperación
            </button>
          </div>
        </div>
        <p>{st.desc}</p>
      </div>

      <div className="econ-arc-stage">
        <MobileFlowSteps
          steps={mobileSteps}
          ariaLabel={`Estado de compromiso RED (${mode}): ${st.hero}`}
        />

        <svg
          viewBox="0 0 760 175"
          className="econ-arc-svg"
          role="img"
          aria-label={`Ciclo de compromiso RED en estado ${mode}: ${st.hero}`}
        >
          <path d="M 140 102 Q 260 22 380 102" className="econ-arc-path econ-arc-path--blue" />
          <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
            <animateMotion dur="2.5s" repeatCount="indefinite" path="M 140 102 Q 260 22 380 102" />
          </circle>

          <path
            d="M 380 102 Q 500 22 620 102"
            className={`econ-arc-path ${st.arc2Blocked ? 'econ-arc-path--blocked' : 'econ-arc-path--green'}`}
          />
          {!st.arc2Blocked && (
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2.5s" begin="0.6s" repeatCount="indefinite" path="M 380 102 Q 500 22 620 102" />
            </circle>
          )}

          <rect x="215" y="34" width="90" height="20" rx="5" className="econ-arc-badge-bg" />
          <text x="260" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">DÍA 30</text>

          <rect x="448" y="34" width="104" height="20" rx="5" className="econ-arc-badge-bg" />
          <text
            x="500"
            y="48"
            textAnchor="middle"
            className={`econ-arc-badge-txt ${st.arc2Blocked ? 'econ-arc-txt--red' : 'econ-arc-txt--green'}`}
          >
            {st.arc2Label}
          </text>

          <g transform="translate(140, 108)">
            <rect x="-78" y="-28" width="156" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
            <text y="-5" textAnchor="middle" className="econ-svg-title">{isUser ? 'INICIO RED' : 'EMISIÓN RED'}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">Día 0 · Compromiso</text>
          </g>
          <g transform="translate(380, 108)">
            <rect
              x="-82"
              y="-28"
              width="164"
              height="56"
              rx="12"
              className={`econ-svg-node econ-svg-node--${st.tone}`}
            />
            <text y="-5" textAnchor="middle" className="econ-svg-title">{st.midTitle}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">{st.midSub}</text>
          </g>
          <g transform="translate(620, 108)">
            <rect
              x="-84"
              y="-28"
              width="168"
              height="56"
              rx="12"
              className={`econ-svg-node econ-svg-node--${st.tone}`}
            />
            <text y="-5" textAnchor="middle" className="econ-svg-title">{st.endTitle}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">{st.endSub}</text>
          </g>
        </svg>
      </div>

      <div className="econ-arc-hero">
        <div className={`econ-arc-big is-${st.tone}`}>{st.hero}</div>
        <p className="econ-arc-sub">{st.sub}</p>
        <span className="econ-arc-rule">{st.rule}</span>
      </div>
    </article>
  );
}

/* --- 5. Cuadrícula 2x2 de Reglas Clave en Español Claro --- */
const SPLIT_CARDS = [
  {
    num: 1,
    title: 'Pago de 100 (con 5% de comisión)',
    formula: '100 + 5 = 105 BLUE nuevos == 105 RED nuevos',
    caption: 'En cada pago nace exactamente la misma cantidad de BLUE que de compromiso RED.',
    leftTop: 'PAGAS 100',
    leftSub: '+105 RED tuyos',
    targets: [
      { label: 'Trabajador: +100 BLUE', tone: 'blue' },
      { label: 'Tesorería: +5 BLUE', tone: 'green' },
    ],
  },
  {
    num: 2,
    title: 'Pago Mixto (ya tenías 40 BLUE)',
    formula: '105 total − 40 BLUE tuyos = +65 RED nuevos',
    caption: 'Primero usas los BLUE que ya tienes; solo asumes compromiso RED por la diferencia.',
    leftTop: 'PAGAS 105',
    leftSub: 'Aportas 40 BLUE',
    targets: [
      { label: '40 BLUE cubren 40 RED', tone: 'green' },
      { label: 'Solo sumas +65 RED', tone: 'amber' },
    ],
  },
  {
    num: 3,
    title: 'Pagar tu RED con BLUE en Parking',
    formula: '1 BLUE en Parking + 1 RED = 0',
    caption: 'Aunque tu BLUE aún esté en parking y no pueda venderse, sí sirve para quemar tu RED.',
    leftTop: 'TU PARKING',
    leftSub: 'BLUE retenido',
    targets: [
      { label: 'Quema tu RED vencido', tone: 'green' },
      { label: 'El sobrante queda tuyo', tone: 'blue' },
    ],
  },
];

function CoreMechanicsLiveGrid() {
  return (
    <article className="econ-diag-card econ-diag-card--wide">
      <div className="econ-diag-head">
        <span className="econ-state-pill is-purple">RESUMEN VISUAL · 4 REGLAS CLAVE</span>
        <h3>Cómo se mueven BLUE, RED y USDT en la práctica</h3>
        <p>Ejemplos rápidos con números simples de lo que ocurre en cada operación.</p>
      </div>

      <div className="econ-live-grid">
        {SPLIT_CARDS.map((card, cIdx) => (
          <div key={card.num} className="econ-live-card">
            <div className="econ-live-head">
              <span className="econ-live-num">{card.num}</span>
              <h4>{card.title}</h4>
            </div>

            <svg viewBox="0 0 380 112" className="econ-live-svg" aria-hidden="true">
              <path d="M 118 56 C 160 56, 160 28, 202 28" className="econ-live-edge" />
              <path d="M 118 56 C 160 56, 160 84, 202 84" className="econ-live-edge" />

              <circle r="4" className="econ-arc-dot econ-arc-dot--blue">
                <animateMotion
                  dur="2.3s"
                  begin={`${cIdx * 0.3}s`}
                  repeatCount="indefinite"
                  path="M 118 56 C 160 56, 160 28, 202 28"
                />
              </circle>
              <circle r="4" className="econ-arc-dot econ-arc-dot--green">
                <animateMotion
                  dur="2.3s"
                  begin={`${cIdx * 0.3 + 0.9}s`}
                  repeatCount="indefinite"
                  path="M 118 56 C 160 56, 160 84, 202 84"
                />
              </circle>

              <rect x="8" y="30" width="110" height="52" rx="10" className="econ-svg-node econ-svg-node--blue" />
              <text x="63" y="51" textAnchor="middle" className="econ-svg-title" style={{ fontSize: '10px' }}>
                {card.leftTop}
              </text>
              <text x="63" y="67" textAnchor="middle" className="econ-svg-sub" style={{ fontSize: '9px' }}>
                {card.leftSub}
              </text>

              {card.targets.map((t, ti) => (
                <g key={t.label} transform={`translate(202, ${ti === 0 ? 10 : 66})`}>
                  <rect width="170" height="36" rx="9" className={`econ-svg-node econ-svg-node--${t.tone}`} />
                  <text
                    x="85"
                    y="22"
                    textAnchor="middle"
                    className="econ-svg-sub"
                    style={{ fill: '#f1f5f9', fontWeight: 700, fontSize: '9.5px' }}
                  >
                    {t.label}
                  </text>
                </g>
              ))}
            </svg>

            <code className="econ-live-formula">{card.formula}</code>
            <p className="econ-live-caption">{card.caption}</p>
          </div>
        ))}

        {/* Tarjeta 4: Flujo secuencial Compra BLUE en Exchange -> Ese BLUE quema tu RED */}
        <div className="econ-live-card">
          <div className="econ-live-head">
            <span className="econ-live-num">4</span>
            <h4>Amortizar usando USDT (Bóveda)</h4>
          </div>

          <svg viewBox="0 0 380 112" className="econ-live-svg" aria-hidden="true">
            <path d="M 178 56 L 214 56" className="econ-live-edge" />
            <circle r="4" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion dur="2s" repeatCount="indefinite" path="M 178 56 L 214 56" />
            </circle>

            <rect x="8" y="28" width="170" height="56" rx="10" className="econ-svg-node econ-svg-node--blue" />
            <text x="93" y="51" textAnchor="middle" className="econ-svg-title" style={{ fontSize: '9.8px' }}>
              COMPRA BLUE
            </text>
            <text x="93" y="67" textAnchor="middle" className="econ-svg-sub" style={{ fontSize: '9px' }}>
              en Exchange (con tu USDT)
            </text>

            <rect x="214" y="28" width="158" height="56" rx="10" className="econ-svg-node econ-svg-node--green" />
            <text x="293" y="51" textAnchor="middle" className="econ-svg-title" style={{ fontSize: '9.8px' }}>
              ESE BLUE QUEMA
            </text>
            <text x="293" y="67" textAnchor="middle" className="econ-svg-sub" style={{ fontSize: '9px' }}>
              tu compromiso RED (1:1)
            </text>
          </svg>

          <code className="econ-live-formula">Compra BLUE en Exchange → Ese BLUE quema tu RED</code>
          <p className="econ-live-caption">
            Al Exchange solo va tu USDT para comprar BLUE. Tu RED nunca sale de tu billetera.
          </p>
        </div>
      </div>
    </article>
  );
}

function EconomicDiagrams({ audience = 'admin', showSummaryCards = audience !== 'user' }) {
  const isUser = audience === 'user';
  return (
    <div className="econ-diagrams-grid">
      <BlueStatesArcDiagram isUser={isUser} />
      <RedIntransferibleDiagram isUser={isUser} />
      <CommissionsArcDiagram isUser={isUser} />
      <RedCycleArcDiagram isUser={isUser} />
      {showSummaryCards && <CoreMechanicsLiveGrid />}
    </div>
  );
}

export default EconomicDiagrams;
