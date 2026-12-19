import React, { useState } from 'react';

/**
 * ============================================================================
 * [WINTONCOIN] - DIAGRAMAS ANIMADOS DE REGLAS ECONÓMICAS
 * ============================================================================
 * Formato unificado interactivo (Arco de Flujo con Cambio de Estado + Cuadrícula
 * 2x2 de resumen) con botones de selección alineados junto al título de cada
 * sección y terminología canónica (compromiso RED).
 * ============================================================================
 */

/* --- 1. Los Dos Estados del Token BLUE --- */
function BlueStatesArcDiagram({ isUser = false }) {
  const [blueState, setBlueState] = useState('parking');
  const isParking = blueState === 'parking';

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
              ? 'EN ESPERA · PROTEGIDO (30 DÍAS)'
              : 'DISPONIBLE · LISTO PARA USAR O CAMBIAR'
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
              ? 'Cuando recibes BLUE por una tarea o venta, permanece protegido durante 30 días. En ese tiempo ya puedes usarlo dentro de la plataforma para pagar o cancelar tus compromisos RED.'
              : 'Cuando pasan los 30 días, tu BLUE queda libre para cambiarlo por dólares digitales (USDT) en el intercambio y retirarlo cuando quieras.'
            : isParking
            ? 'Todo BLUE recién emitido entra en custodia en WintonProtocol durante el plazo de la política (habitualmente 30 días, configurable para nuevas políticas).'
            : 'Al transcurrir el plazo exacto de parking, el token se consolida como saldo disponible para vender en el Exchange por USDT y retirar el USDT obtenido.'}
        </p>
      </div>

      <div className="econ-arc-stage">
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

          <rect x="170" y="48" width="80" height="20" rx="5" className="econ-arc-badge-bg" />
          <text x="210" y="62" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">1:1 RED</text>

          <rect x="438" y="34" width="94" height="20" rx="5" className="econ-arc-badge-bg" />
          <text x="485" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">PERMITIDO ✓</text>

          <rect x="437" y="166" width="96" height="20" rx="5" className="econ-arc-badge-bg" />
          <text
            x="485"
            y="180"
            textAnchor="middle"
            className={`econ-arc-badge-txt ${isParking ? 'econ-arc-txt--red' : 'econ-arc-txt--green'}`}
          >
            {isParking ? 'BLOQUEADO ✕' : 'HABILITADO ✓'}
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
              {isParking ? 'En espera de plazo' : isUser ? 'Cambiar por USDT · Retirar' : 'Vender por USDT · Retirar'}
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
              ? 'Puedes pagar nuevos servicios o cancelar tus propios compromisos RED desde el primer día; todavía no puedes cambiarlo por USDT.'
              : 'Ya está libre en tu saldo disponible: puedes cambiarlo por dólares digitales (USDT) en el intercambio y retirarlo cuando quieras.'
            : isParking
            ? 'Puedes pagar nuevos servicios (Ruta A) o saldar compromisos RED propios; sin venta ni retiro externo.'
            : 'Consolidado en tu saldo disponible: habilitado para vender en el Exchange por USDT y retirar el USDT obtenido.'}
        </p>
        <span className="econ-arc-rule">
          {isUser
            ? isParking
              ? 'PROTEGIDO EN WINTONCOIN · CADA BLUE ESTÁ RESPALDADO POR 1 COMPROMISO RED'
              : 'SE LIBERA AUTOMÁTICAMENTE AL CUMPLIRSE LOS 30 DÍAS'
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

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${tone}`}>
          {isTransfer
            ? isUser
              ? 'PERSONAL · SIEMPRE QUEDA EN TU CUENTA'
              : 'INTRANSFERIBLE · ANCLADO A TU BILLETERA'
            : isWork
            ? isUser
              ? 'CANCELACIÓN CON BLUE · 1 BLUE CANCELA 1 RED'
              : 'QUEMA CON BLUE · 1 BLUE + 1 RED = 0'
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
              {isUser ? 'Intentar enviar' : 'Intentar transferir'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isWork}
              className={isWork ? 'active' : ''}
              onClick={() => setTab('work')}
            >
              {isUser ? 'Cancelar con BLUE' : 'Quemar con BLUE'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isUsdt}
              className={isUsdt ? 'active' : ''}
              onClick={() => setTab('usdt')}
            >
              {isUser ? 'Cancelar con USDT' : 'Quemar con USDT'}
            </button>
          </div>
        </div>
        <p>
          {isUser
            ? isTransfer
              ? 'Un compromiso RED nunca puede enviarse a otra persona ni ponerse a la venta. Permanece en tu cuenta hasta que lo canceles.'
              : isWork
              ? 'La forma principal de cancelar tu compromiso RED: realizas una tarea o venta, recibes BLUE (incluso si aún está en espera) y se cancelan en pareja dentro de tu billetera.'
              : 'Si no tienes BLUE, depositas dólares digitales (USDT) en tu bóveda de respaldo. Ese USDT compra BLUE en el intercambio y ese BLUE vuelve a cancelar tu compromiso RED.'
            : isTransfer
            ? 'Un compromiso RED nunca puede enviarse a otra persona ni trasladarse al Exchange FIFO. Solo existe en tu cuenta hasta que lo quemas.'
            : isWork
            ? 'La vía principal para eliminar tus RED: realizas una tarea o venta, recibes BLUE (incluso en parking) y se queman en pareja dentro de tu billetera.'
            : 'Si no tienes BLUE, depositas USDT en la bóveda (CollateralVault). Tu USDT compra BLUE en el Exchange FIFO y ese BLUE regresa a quemar tu RED.'}
        </p>
      </div>

      <div className="econ-arc-stage">
        {isTransfer && (
          <svg
            viewBox="0 0 780 215"
            className="econ-arc-svg"
            role="img"
            aria-label="Intentar enviar compromiso RED: bloqueado hacia otra billetera y bloqueado hacia el intercambio."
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
              <text y="-4" textAnchor="middle" className="econ-svg-title">OTRA BILLETERA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">No se puede enviar</text>
            </g>
            <g transform="translate(642, 152)">
              <rect x="-82" y="-28" width="164" height="56" rx="12" className="econ-svg-node econ-svg-node--red" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'INTERCAMBIO' : 'EXCHANGE FIFO'}</text>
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

            <rect x="462" y="38" width="100" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="512" y="52" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">
              {isUser ? 'CANCELA 1:1' : 'QUEMA 1:1'}
            </text>

            <g transform="translate(145, 112)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">TAREA O VENTA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Recibes 100 BLUE</text>
            </g>
            <g transform="translate(390, 112)">
              <rect x="-92" y="-30" width="184" height="60" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">TU BILLETERA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">100 BLUE + 100 RED</text>
            </g>
            <g transform="translate(635, 112)">
              <rect x="-86" y="-28" width="172" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">✓ SALDO EN CERO</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">0 RED · 0 BLUE</text>
            </g>
          </svg>
        )}

        {isUsdt && (
          <svg
            viewBox="0 0 820 190"
            className="econ-arc-svg"
            role="img"
            aria-label="Cancelar RED con USDT: tu USDT entra a tu bóveda, compra BLUE en el intercambio, ese BLUE vuelve a tu billetera y cancela tu RED."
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
              <text y="-4" textAnchor="middle" className="econ-svg-title">BÓVEDA USDT</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">{isUser ? 'Tu respaldo' : 'CollateralVault'}</text>
            </g>
            <g transform="translate(300, 116)">
              <rect x="-72" y="-28" width="144" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">{isUser ? 'INTERCAMBIO' : 'EXCHANGE FIFO'}</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">USDT → BLUE (sin RED)</text>
            </g>
            <g transform="translate(510, 116)">
              <rect x="-78" y="-28" width="156" height="56" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">🔒 TU BILLETERA</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Llega BLUE a tu RED</text>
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
            ? 'NUNCA SALEN DE TU BILLETERA'
            : isWork
            ? '100 BLUE + 100 RED = 0'
            : isUser
            ? 'USDT COMPRA BLUE → CANCELA RED'
            : 'USDT COMPRA BLUE → QUEMA RED'}
        </div>
        <p className="econ-arc-sub">
          {isUser
            ? isTransfer
              ? 'Tu compromiso RED es personal y no se puede pasar a otra cuenta. La única manera de eliminarlo es cancelándolo 1 a 1 con BLUE dentro de tu propia billetera.'
              : isWork
              ? 'El compromiso RED desaparece dentro de tu propia cuenta al juntarse con el BLUE ganado. Incluso el BLUE que aún está en espera sirve para cancelarlo.'
              : 'Al intercambio solo entra tu USDT para comprar BLUE a otros usuarios por orden de llegada. Tu RED jamás sale de tu billetera; se cancela cuando llega el BLUE.'
            : isTransfer
            ? 'El RED no es transferible ni negociable. La única manera de eliminarlo es quemándolo 1:1 con tokens BLUE dentro de tu propia cuenta.'
            : isWork
            ? 'El RED desaparece dentro de tu propia cuenta al encontrarse con el BLUE ganado. Incluso el BLUE en parking sirve para quemarlo.'
            : 'Al Exchange FIFO solo entra tu USDT para comprar BLUE a otros usuarios. Tu RED jamás sale de tu billetera; se quema cuando llega el BLUE.'}
        </p>
        <span className="econ-arc-rule">
          {isUser
            ? isTransfer
              ? 'REGLA PERMANENTE: TU COMPROMISO RED NUNCA PUEDE TRANSFERIRSE A OTRA PERSONA'
              : 'EQUILIBRIO EXACTO: CADA BLUE Y CADA COMPROMISO RED SE CANCELAN EN PAREJA'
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

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${tone}`}>
          {isSolicitud ? 'SOLICITUD · COMISIÓN 5% PAGADOR' : 'VENTA · 5% COMPRADOR + 4% VENDEDOR'}
        </span>
        <div className="econ-title-bar">
          <h3>{isUser ? 'Comisiones claras: Solicitud vs Venta' : 'Comisiones V6.1: Solicitud vs Venta'}</h3>
          <div className="econ-toggle" role="tablist" aria-label="Tipo de publicación">
            <button
              type="button"
              role="tab"
              aria-selected={isSolicitud}
              className={isSolicitud ? 'active' : ''}
              onClick={() => setMode('solicitud')}
            >
              Solicitud (100)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isSolicitud}
              className={!isSolicitud ? 'active' : ''}
              onClick={() => setMode('venta')}
            >
              Venta (100)
            </button>
          </div>
        </div>
        <p>
          {isSolicitud
            ? 'En una solicitud de 100: quien solicita asume el 5% de comisión y quien realiza el trabajo recibe íntegros los 100 BLUE.'
            : 'En una venta normal de 100: el comprador suma 5% de comisión y al vendedor se le descuenta 4% que respalda el ecosistema.'}
        </p>
      </div>

      <div className="econ-arc-stage">
        {isSolicitud ? (
          <svg
            viewBox="0 0 780 210"
            className="econ-arc-svg"
            role="img"
            aria-label="Comisiones en Solicitud de 100: Solicitante asume +105 RED; Trabajador recibe +100 BLUE y Tesorería recibe +5 BLUE."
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
            <text x="415" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">ÍNTEGRO 100%</text>

            <rect x="366" y="158" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="172" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">COMISIÓN 5%</text>

            <g transform="translate(170, 106)">
              <rect x="-100" y="-32" width="200" height="64" rx="14" className="econ-svg-node econ-svg-node--red" />
              <text y="-6" textAnchor="middle" className="econ-svg-title">SOLICITANTE</text>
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
              <text y="-4" textAnchor="middle" className="econ-svg-title">TESORERÍA</text>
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
            aria-label="Comisiones en Venta de 100: Comprador asume +105 RED; Vendedor recibe +96 BLUE, Tesorería +5 BLUE y Reserva +4 BLUE."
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
            <text x="415" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">NETO 96%</text>

            <rect x="366" y="112" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="126" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">COMISIÓN 5%</text>

            <rect x="366" y="190" width="98" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="415" y="204" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">RESERVA 4%</text>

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
              <text y="-4" textAnchor="middle" className="econ-svg-title">TESORERÍA</text>
              <text y="12" textAnchor="middle" className="econ-svg-sub">+5 BLUE (5%)</text>
            </g>
            <g transform="translate(646, 200)">
              <rect x="-86" y="-26" width="172" height="52" rx="12" className="econ-svg-node econ-svg-node--amber" />
              <text y="-4" textAnchor="middle" className="econ-svg-title">RESERVA</text>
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
            ? 'EQUILIBRIO EXACTO EN CADA PAGO · PLAZO NORMAL DE 30 DÍAS'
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
    pill: 'AL DÍA · DÍA 0 A DÍA 30',
    tone: 'green',
    hero: 'LÍMITE AL 100%',
    sub: 'Si tienes BLUE al llegar el día 30 (incluso si está en espera), tu compromiso RED se cancela en pareja sin penalización.',
    rule: 'SIN PRÓRROGA AUTOMÁTICA · 1 BLUE CANCELA 1 RED',
    desc: 'Cada compromiso RED vence en su fecha acordada. Puedes cancelarlo antes cuando quieras.',
    midTitle: '✓ AL DÍA',
    midSub: 'Compromiso vigente',
    endTitle: 'CANCELA 1:1',
    endSub: '1 BLUE + 1 RED = 0',
    arc2Label: 'CANCELA ✓',
    arc2Blocked: false,
  },
  mora: {
    pill: 'CON ATRASO · DÍA 31+ SIN SALDO',
    tone: 'red',
    hero: 'LÍMITE AL 50%',
    sub: 'Si llega la fecha sin BLUE suficiente, tu límite disponible baja a la mitad y se pausan nuevos compromisos RED hasta ponerte al día.',
    rule: 'TU LÍMITE BAJA A LA MITAD POR ATRASO · NUNCA PIERDES TU CUENTA',
    desc: 'Mientras tengas un compromiso vencido no puedes asumir uno nuevo, pero siempre puedes seguir trabajando o vendiendo para ganar BLUE y saldarlo.',
    midTitle: '⚠ VENCIDO',
    midSub: 'Falta BLUE',
    endTitle: 'NUEVOS RED PAUSADOS',
    endSub: 'Límite a la mitad',
    arc2Label: 'PENALIZACIÓN ✕',
    arc2Blocked: true,
  },
  recuperacion: {
    pill: 'RECUPERACIÓN · AL SALDAR EL 100%',
    tone: 'amber',
    hero: '+10% CADA MES',
    sub: 'Al cancelar el 100% de tu compromiso RED vencido, recuperas 10% mensual de tu límite hasta volver al 100% en 10 meses.',
    rule: 'BUEN CUMPLIMIENTO · RECUPERACIÓN GRADUAL EN 10 MESES',
    desc: 'Una vez saldado el compromiso vencido con BLUE (o con USDT desde tu bóveda de respaldo), tu cuenta recupera su límite mes a mes.',
    midTitle: '↻ RECUPERACIÓN',
    midSub: 'Vencido = 0',
    endTitle: 'LÍMITE 100%',
    endSub: '+10% mensual',
    arc2Label: 'RECUPERA ↑',
    arc2Blocked: false,
  },
};

function RedCycleArcDiagram({ isUser = false }) {
  const [mode, setMode] = useState('aldia');
  const st = (isUser ? RED_STATES_USER : RED_STATES)[mode];

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${st.tone}`}>
      <div className="econ-diag-head">
        <span className={`econ-state-pill is-${st.tone}`}>{st.pill}</span>
        <div className="econ-title-bar">
          <h3>
            {isUser
              ? 'Ciclo de Compromiso RED: Al día, Con atraso y Recuperación'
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
