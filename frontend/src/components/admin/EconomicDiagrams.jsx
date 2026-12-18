import React, { useState } from 'react';

/**
 * ============================================================================
 * [WINTONCOIN] - DIAGRAMAS ANIMADOS DE REGLAS ECONÓMICAS
 * ============================================================================
 * Explicación visual e interactiva (SVG/CSS, sin dependencias externas) de los
 * 4 pilares del protocolo: emisión pareada 1:1, comisiones V6.1 (Venta vs
 * Solicitud), ciclo de compromiso RED (30 días / mora / cura) y cobertura FIFO.
 * ============================================================================
 */
function EconomicDiagrams() {
  const [feeMode, setFeeMode] = useState('venta');
  const [blueState, setBlueState] = useState('parking');

  const isParking = blueState === 'parking';

  return (
    <div className="econ-diagrams-grid">
      {/* 0. Regla 05 (Formato 2: Arco de Flujo con Cambio de Estado — Los Dos Estados del Token BLUE) */}
      <article
        className={`econ-diag-card econ-diag-card--wide econ-arc-card ${
          isParking ? 'econ-arc-card--parking' : 'econ-arc-card--liberado'
        }`}
      >
        <div className="econ-diag-head">
          <div className="econ-diag-head-row">
            <div>
              <span className={`econ-state-pill ${isParking ? 'is-parking' : 'is-liberado'}`}>
                {isParking ? 'EN PARKING · RETENIDO (EJ. 30 DÍAS)' : 'LIBERADO · DISPONIBLE'}
              </span>
              <h3>Los Dos Estados del Token BLUE</h3>
              <p>
                {isParking
                  ? 'Todo BLUE recién emitido entra en custodia en WintonProtocol durante el plazo de la política (habitualmente 30 días, configurable para nuevas políticas).'
                  : 'Al transcurrir el plazo exacto de parking, el token se consolida como saldo disponible para retirar o vender en el Exchange por USDT.'}
              </p>
            </div>
            <div className="econ-toggle" role="tablist" aria-label="Estado del token BLUE">
              <button
                type="button"
                role="tab"
                aria-selected={isParking}
                className={isParking ? 'active' : ''}
                onClick={() => setBlueState('parking')}
              >
                En Parking
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!isParking}
                className={!isParking ? 'active' : ''}
                onClick={() => setBlueState('liberado')}
              >
                Liberado
              </button>
            </div>
          </div>
        </div>

        {/* Escena SVG con arcos curvos y bifurcación real desde WintonProtocol */}
        <div className="econ-arc-stage">
          <svg
            viewBox="0 0 780 220"
            className="econ-arc-svg"
            role="img"
            aria-label={
              isParking
                ? 'Flujo de BLUE en Parking: desde WintonProtocol salen dos ramas paralelas; Uso Interno (Ruta A y saldar compromisos RED) está permitido, mientras Exchange / Retiro externo está bloqueado.'
                : 'Flujo de BLUE Liberado: desde WintonProtocol ambas ramas están habilitadas; Uso Interno y Exchange para vender por USDT.'
            }
          >
            {/* Arco 1: Emisión -> WintonProtocol */}
            <path
              id="arc-emit"
              d="M 110 110 Q 210 38 310 110"
              className="econ-arc-path econ-arc-path--blue"
            />
            <circle r="5" className="econ-arc-dot econ-arc-dot--blue">
              <animateMotion dur="2.4s" repeatCount="indefinite" path="M 110 110 Q 210 38 310 110" />
            </circle>

            {/* Arco 2 (Rama superior): WintonProtocol -> Uso Interno (siempre permitido) */}
            <path
              id="arc-internal"
              d="M 378 100 Q 485 38 592 64"
              className="econ-arc-path econ-arc-path--green"
            />
            <circle r="5" className="econ-arc-dot econ-arc-dot--green">
              <animateMotion
                dur="2.4s"
                begin="0.45s"
                repeatCount="indefinite"
                path="M 378 100 Q 485 38 592 64"
              />
            </circle>

            {/* Arco 3 (Rama inferior): WintonProtocol -> Exchange / Retiro (depende del estado) */}
            <path
              id="arc-external"
              d="M 378 120 Q 485 182 592 156"
              className={`econ-arc-path ${
                isParking ? 'econ-arc-path--blocked' : 'econ-arc-path--green'
              }`}
            />
            {!isParking && (
              <circle r="5" className="econ-arc-dot econ-arc-dot--green">
                <animateMotion
                  dur="2.4s"
                  begin="0.9s"
                  repeatCount="indefinite"
                  path="M 378 120 Q 485 182 592 156"
                />
              </circle>
            )}

            {/* Etiquetas sobre los arcos */}
            <rect x="170" y="48" width="80" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="210" y="62" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--blue">
              1:1 RED
            </text>

            <rect x="438" y="34" width="94" height="20" rx="5" className="econ-arc-badge-bg" />
            <text x="485" y="48" textAnchor="middle" className="econ-arc-badge-txt econ-arc-txt--green">
              PERMITIDO ✓
            </text>

            <rect x="437" y="166" width="96" height="20" rx="5" className="econ-arc-badge-bg" />
            <text
              x="485"
              y="180"
              textAnchor="middle"
              className={`econ-arc-badge-txt ${isParking ? 'econ-arc-txt--red' : 'econ-arc-txt--green'}`}
            >
              {isParking ? 'BLOQUEADO ✕' : 'HABILITADO ✓'}
            </text>

            {/* Nodo 1: Emisión */}
            <g transform="translate(110, 110)">
              <rect x="-64" y="-28" width="128" height="56" rx="12" className="econ-svg-node econ-svg-node--blue" />
              <text y="-5" textAnchor="middle" className="econ-svg-title">EMISIÓN</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Tarea / Venta</text>
            </g>

            {/* Nodo 2: WintonProtocol (centro de decisión y bifurcación) */}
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
                {isParking ? '🔒 PARKING' : '🔓 LIBERADO'}
              </text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">WintonProtocol</text>
            </g>

            {/* Nodo 3 (Rama superior): Uso Interno */}
            <g transform="translate(668, 64)">
              <rect x="-76" y="-28" width="152" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
              <text y="-5" textAnchor="middle" className="econ-svg-title">USO INTERNO</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">Ruta A · Saldar RED (1:1)</text>
            </g>

            {/* Nodo 4 (Rama inferior): Exchange / Retiro */}
            <g transform="translate(668, 156)">
              <rect
                x="-76"
                y="-28"
                width="152"
                height="56"
                rx="12"
                className={`econ-svg-node ${isParking ? 'econ-svg-node--red' : 'econ-svg-node--green'}`}
              />
              <text y="-5" textAnchor="middle" className="econ-svg-title">EXCHANGE / RETIRO</text>
              <text y="13" textAnchor="middle" className="econ-svg-sub">
                {isParking ? 'En espera de plazo' : 'Vender por USDT · Retirar'}
              </text>
            </g>
          </svg>
        </div>

        {/* Titular Hero de impacto (Formato 2) */}
        <div className="econ-arc-hero">
          <div className={`econ-arc-big ${isParking ? 'is-parking' : 'is-liberado'}`}>
            {isParking ? 'SOLO USO INTERNO' : '100% DISPONIBLE'}
          </div>
          <p className="econ-arc-sub">
            {isParking
              ? 'Puedes pagar nuevos servicios (Ruta A) o saldar compromisos RED propios; sin venta ni retiro externo.'
              : 'Consolidado en tu saldo disponible: habilitado para vender en el Exchange por USDT y retirar el USDT obtenido.'}
          </p>
          <span className="econ-arc-rule">
            {isParking
              ? 'CUSTODIA ACTIVA: WINTONPROTOCOL · PARIDAD 1 BLUE == 1 RED'
              : 'LIBERACIÓN AL CUMPLIRSE EL PLAZO EXACTO DE PARKING'}
          </span>
        </div>
      </article>
      {/* 1. Emisión pareada y balance cero */}
      <article className="econ-diag-card">
        <div className="econ-diag-head">
          <span className="econ-diag-tag">Regla 01 · Balance Cero</span>
          <h3>Emisión Pareada BLUE / RED (1:1)</h3>
          <p>
            Cada token BLUE nace exactamente al mismo tiempo que un compromiso RED. Al cerrar
            cada operación, <code>CoreProtocol</code> exige{' '}
            <strong>TotalSupply(BLUE) == TotalSupply(RED)</strong>.
          </p>
        </div>

        <div className="econ-flow-row">
          <div className="econ-node econ-node--red">
            <span className="econ-node-title">Pagador</span>
            <strong>+105 RED</strong>
            <small>100 servicio + 5 comisión</small>
          </div>
          <div className="econ-connector" aria-hidden="true">⇄</div>
          <div className="econ-node-stack">
            <div className="econ-node econ-node--blue">
              <span className="econ-node-title">Prestador</span>
              <strong>+100 BLUE</strong>
              <small>En Parking</small>
            </div>
            <div className="econ-node econ-node--teal">
              <span className="econ-node-title">Tesorería</span>
              <strong>+5 BLUE</strong>
              <small>Comisión 5% en Parking</small>
            </div>
          </div>
        </div>

        <div className="econ-diag-footer">
          <strong>Invariante verificada:</strong> 100 + 5 = 105 BLUE &nbsp;==&nbsp; 105 RED
        </div>
      </article>

      {/* 2. Comisiones V6.1 (Venta vs Solicitud) */}
      <article className="econ-diag-card">
        <div className="econ-diag-head">
          <div className="econ-diag-head-row">
            <span className="econ-diag-tag econ-diag-tag--demo">Regla 02 · V6.1 Demo</span>
            <div className="econ-toggle" role="tablist" aria-label="Tipo de publicación">
              <button
                type="button"
                role="tab"
                aria-selected={feeMode === 'venta'}
                className={feeMode === 'venta' ? 'active' : ''}
                onClick={() => setFeeMode('venta')}
              >
                Venta (100)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={feeMode === 'solicitud'}
                className={feeMode === 'solicitud' ? 'active' : ''}
                onClick={() => setFeeMode('solicitud')}
              >
                Solicitud (100)
              </button>
            </div>
          </div>
          <h3>Desglose de Comisiones V6.1</h3>
          <p>
            {feeMode === 'venta'
              ? 'En una venta ordinaria de 100 con reserva activa: el comprador asume +5% y al vendedor se le descuenta 4%.'
              : 'En una solicitud de 100: el solicitante asume exclusivamente el 5% y el trabajador recibe íntegros los 100 BLUE.'}
          </p>
        </div>

        {feeMode === 'venta' ? (
          <div className="econ-flow-row">
            <div className="econ-node econ-node--red">
              <span className="econ-node-title">Comprador</span>
              <strong>+105 RED</strong>
              <small>Precio 100 + 5%</small>
            </div>
            <div className="econ-connector" aria-hidden="true">➔</div>
            <div className="econ-node-stack">
              <div className="econ-node econ-node--blue">
                <span className="econ-node-title">Vendedor (neto)</span>
                <strong>+96 BLUE</strong>
                <small>100 − 4% comisión</small>
              </div>
              <div className="econ-node-split">
                <div className="econ-node econ-node--teal">
                  <span className="econ-node-title">Tesorería</span>
                  <strong>+5 BLUE</strong>
                </div>
                <div className="econ-node econ-node--amber">
                  <span className="econ-node-title">Reserva</span>
                  <strong>+4 BLUE</strong>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="econ-flow-row">
            <div className="econ-node econ-node--red">
              <span className="econ-node-title">Solicitante</span>
              <strong>+105 RED</strong>
              <small>Oferta 100 + 5%</small>
            </div>
            <div className="econ-connector" aria-hidden="true">➔</div>
            <div className="econ-node-stack">
              <div className="econ-node econ-node--blue">
                <span className="econ-node-title">Trabajador</span>
                <strong>+100 BLUE</strong>
                <small>Importe íntegro</small>
              </div>
              <div className="econ-node econ-node--teal">
                <span className="econ-node-title">Tesorería</span>
                <strong>+5 BLUE</strong>
                <small>Comisión 5%</small>
              </div>
            </div>
          </div>
        )}

        <div className="econ-diag-footer">
          El autor nunca puede actuar como contraparte de su propia publicación.
        </div>
      </article>

      {/* 3. Ciclo de Compromiso RED (30 días), Mora y Cura */}
      <article className="econ-diag-card econ-diag-card--wide">
        <div className="econ-diag-head">
          <span className="econ-diag-tag">Regla 03 · Ciclo de Vida</span>
          <h3>Compromiso RED: 30 días, Mora (−50%) y Recuperación (+10%/mes)</h3>
          <p>
            El plazo ordinario es de 30 días sin período de gracia (en ventas V6.1 pueden pactarse
            plazos adicionales de 30 a 180 días con +2% por cada 30 días extra, tope 20%).
          </p>
        </div>

        <div className="econ-timeline">
          <div className="econ-tl-step">
            <div className="econ-tl-dot econ-tl-dot--blue">1</div>
            <strong>Día 0 · Emisión</strong>
            <p>Se asume el compromiso RED y el prestador recibe BLUE.</p>
          </div>
          <div className="econ-tl-step">
            <div className="econ-tl-dot econ-tl-dot--teal">2</div>
            <strong>Día 30 · Vencimiento</strong>
            <p>
              Si tienes BLUE (incluso en parking), se quema en pareja (<code>1 BLUE + 1 RED = 0</code>).
            </p>
          </div>
          <div className="econ-tl-step">
            <div className="econ-tl-dot econ-tl-dot--red">3</div>
            <strong>Mora · Halving −50%</strong>
            <p>Si falta BLUE, el límite disponible se reduce a la mitad y se bloquea nuevo crédito.</p>
          </div>
          <div className="econ-tl-step">
            <div className="econ-tl-dot econ-tl-dot--amber">4</div>
            <strong>Cura · +10% / mes</strong>
            <p>Al saldar el 100% vencido, recuperas 10% mensual del límite recortado (10 meses).</p>
          </div>
        </div>
      </article>

      {/* 4. Cobertura FIFO con USDT (CollateralVault) */}
      <article className="econ-diag-card econ-diag-card--wide">
        <div className="econ-diag-head">
          <span className="econ-diag-tag econ-diag-tag--onchain">Regla 04 · On-Chain V5/V6</span>
          <h3>Cobertura FIFO con USDT (<code>CollateralVault</code>)</h3>
          <p>
            Una cuenta con saldo RED no crea órdenes ordinarias <code>USDT_FOR_BLUE</code> en{' '}
            <code>FifoExchange</code>; usa <code>depositAndRepayWithCollateral</code> en una sola
            transacción atómica:
          </p>
        </div>

        <div className="econ-flow-row econ-flow-row--compact">
          <div className="econ-node econ-node--teal">
            <span className="econ-node-title">1. Liquidación previa</span>
            <strong>BLUE / RED</strong>
            <small>Quema vencidos disponibles</small>
          </div>
          <div className="econ-connector" aria-hidden="true">➔</div>
          <div className="econ-node econ-node--blue">
            <span className="econ-node-title">2. Depósito</span>
            <strong>USDT ➔ Bóveda</strong>
            <small>Queda como garantía</small>
          </div>
          <div className="econ-connector" aria-hidden="true">➔</div>
          <div className="econ-node econ-node--amber">
            <span className="econ-node-title">3. Orden FIFO</span>
            <strong>Especial RED</strong>
            <small>Reserva de amortización</small>
          </div>
          <div className="econ-connector" aria-hidden="true">➔</div>
          <div className="econ-node econ-node--red">
            <span className="econ-node-title">4. Extinción</span>
            <strong>−RED / −BLUE</strong>
            <small>Quema pareada 1:1</small>
          </div>
        </div>
      </article>
    </div>
  );
}

export default EconomicDiagrams;
