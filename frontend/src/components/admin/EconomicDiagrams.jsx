import React, { useState } from 'react';

/**
 * ============================================================================
 * [WINTONCOIN] - DIAGRAMAS ANIMADOS DE REGLAS ECONÓMICAS
 * ============================================================================
 * Implementa los 3 formatos visuales definidos en `.agents/skills/winton-animaciones`:
 * - Formato 1: Carriles Comparativos en Paralelo (Comisiones V6.1)
 * - Formato 2: Arco de Flujo con Cambio de Estado y Titular Hero
 *   (Estados del Token BLUE + Ciclo de Compromiso RED)
 * - Formato 3: Cuadrícula de Tarjetas en Vivo (4 Mecánicas Atómicas)
 * ============================================================================
 */

/* --- FORMATO 2: Los Dos Estados del Token BLUE --- */
function BlueStatesArcDiagram() {
  const [blueState, setBlueState] = useState('parking');
  const isParking = blueState === 'parking';

  return (
    <article
      className={`econ-diag-card econ-diag-card--wide econ-arc-card ${
        isParking ? 'econ-arc-card--amber' : 'econ-arc-card--green'
      }`}
    >
      <div className="econ-diag-head">
        <div className="econ-diag-head-row">
          <div>
            <span className={`econ-state-pill ${isParking ? 'is-amber' : 'is-green'}`}>
              {isParking ? 'EN PARKING · RETENIDO (EJ. 30 DÍAS)' : 'LIBERADO · DISPONIBLE'}
            </span>
            <h3>Los Dos Estados del Token BLUE</h3>
            <p>
              {isParking
                ? 'Todo BLUE recién emitido entra en custodia en WintonProtocol durante el plazo de la política (habitualmente 30 días, configurable para nuevas políticas).'
                : 'Al transcurrir el plazo exacto de parking, el token se consolida como saldo disponible para vender en el Exchange por USDT y retirar el USDT obtenido.'}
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

      <div className="econ-arc-stage">
        <svg
          viewBox="0 0 780 220"
          className="econ-arc-svg"
          role="img"
          aria-label={
            isParking
              ? 'Flujo de BLUE en Parking: Uso Interno permitido; Exchange y retiro externo bloqueados.'
              : 'Flujo de BLUE Liberado: Uso Interno y Exchange por USDT habilitados.'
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
            <text y="-5" textAnchor="middle" className="econ-svg-title">EMISIÓN</text>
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
            <text y="-5" textAnchor="middle" className="econ-svg-title">{isParking ? '🔒 PARKING' : '🔓 LIBERADO'}</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">WintonProtocol</text>
          </g>
          <g transform="translate(668, 64)">
            <rect x="-76" y="-28" width="152" height="56" rx="12" className="econ-svg-node econ-svg-node--green" />
            <text y="-5" textAnchor="middle" className="econ-svg-title">USO INTERNO</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">Ruta A · Saldar RED (1:1)</text>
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
            <text y="-5" textAnchor="middle" className="econ-svg-title">EXCHANGE / RETIRO</text>
            <text y="13" textAnchor="middle" className="econ-svg-sub">
              {isParking ? 'En espera de plazo' : 'Vender por USDT · Retirar'}
            </text>
          </g>
        </svg>
      </div>

      <div className="econ-arc-hero">
        <div className={`econ-arc-big ${isParking ? 'is-amber' : 'is-green'}`}>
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
  );
}

/* --- FORMATO 1: Carriles Comparativos en Paralelo (Comisiones V6.1) --- */
const COMMISSION_LANES = [
  {
    id: 'solicitud',
    theme: 'blue',
    title: 'Solicitud',
    subtitle: 'Ejemplo base: 100',
    originLabel: 'SOLICITANTE',
    originAmount: '+105 RED',
    originNote: '100 oferta + 5%',
    deductionLabel: '0% DESC. TRABAJADOR',
    deductionPct: 0,
    outputs: [
      { label: 'Trabajador (íntegro)', value: '+100 BLUE', tone: 'blue' },
      { label: 'Tesorería (5%)', value: '+5 BLUE', tone: 'green' },
    ],
    pills: ['30 DÍAS', '105 BLUE == 105 RED ✓'],
  },
  {
    id: 'venta',
    theme: 'amber',
    title: 'Venta (30d)',
    subtitle: 'Ejemplo base: 100',
    originLabel: 'COMPRADOR',
    originAmount: '+105 RED',
    originNote: '100 precio + 5%',
    deductionLabel: '4% RESERVA VENDEDOR',
    deductionPct: 4,
    outputs: [
      { label: 'Vendedor (neto)', value: '+96 BLUE', tone: 'blue' },
      { label: 'Tesorería (5%)', value: '+5 BLUE', tone: 'green' },
      { label: 'Reserva (4%)', value: '+4 BLUE', tone: 'amber' },
    ],
    pills: ['30 DÍAS', '105 BLUE == 105 RED ✓'],
  },
  {
    id: 'venta-180',
    theme: 'purple',
    title: 'Venta (+180d)',
    subtitle: 'Ejemplo base: 100',
    originLabel: 'COMPRADOR',
    originAmount: '+117 RED',
    originNote: '100 + 5% + 12% plazo',
    deductionLabel: '+12% PLAZO EXTRA (6×2%)',
    deductionPct: 12,
    outputs: [
      { label: 'Vendedor (neto)', value: '+96 BLUE', tone: 'blue' },
      { label: 'Tesorería (5% + 12%)', value: '+17 BLUE', tone: 'green' },
      { label: 'Reserva (4%)', value: '+4 BLUE', tone: 'amber' },
    ],
    pills: ['210 DÍAS TOTAL', '117 BLUE == 117 RED ✓'],
  },
];

function CommissionsLanesDiagram() {
  return (
    <article className="econ-diag-card econ-diag-card--wide">
      <div className="econ-diag-head">
        <span className="econ-state-pill is-blue">FORMATO COMPARATIVO · V6.1 DEMO</span>
        <h3>Solicitud vs Venta vs Venta con Plazo Extendido</h3>
        <p>
          Comparativa en paralelo para una operación hipotética de <strong>100</strong>. El autor
          nunca puede ser contraparte de su propia publicación y la comisión se cobra una sola vez
          al liquidar con éxito.
        </p>
      </div>

      <div className="econ-lanes-grid">
        {COMMISSION_LANES.map((lane, idx) => (
          <div key={lane.id} className={`econ-lane econ-lane--${lane.theme}`}>
            <div className="econ-lane-header">
              <h4>{lane.title}</h4>
              <span>{lane.subtitle}</span>
            </div>

            <div className="econ-lane-origin">
              <small>{lane.originLabel}</small>
              <strong>{lane.originAmount}</strong>
              <span>{lane.originNote}</span>
            </div>

            {/* Riel vertical con partícula animada */}
            <div className="econ-lane-rail" aria-hidden="true">
              <span
                className="econ-lane-packet"
                style={{ animationDelay: `${idx * 0.45}s` }}
              />
              {lane.deductionPct > 0 && (
                <span className="econ-lane-meter">{lane.deductionLabel}</span>
              )}
            </div>

            {/* Destino tipo tarjeta / billetera */}
            <div className="econ-lane-device">
              <div className="econ-lane-device-notch" aria-hidden="true" />
              {lane.outputs.map((out) => (
                <div key={out.label} className={`econ-lane-row econ-lane-row--${out.tone}`}>
                  <span>{out.label}</span>
                  <strong>{out.value}</strong>
                </div>
              ))}
            </div>

            <div className="econ-lane-pills">
              {lane.pills.map((p) => (
                <span key={p} className="econ-lane-pill">{p}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </article>
  );
}

/* --- FORMATO 2: Ciclo de Compromiso RED (Al día / Mora / Cura) --- */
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
  cura: {
    pill: 'EN CURA · POST-PAGO 100%',
    tone: 'amber',
    hero: '+10% CADA MES',
    sub: 'Tras saldar el 100% del compromiso RED vencido, recuperas 10% mensual del límite recortado (restauración total en 10 meses).',
    rule: 'CONDUCTA INTACHABLE · RECUPERACIÓN GRADUAL EN 10 MESES',
    desc: 'Una vez liquidado el saldo vencido con BLUE (o USDT vía CollateralVault), la cuenta entra en recuperación progresiva.',
    midTitle: '↻ EN CURA',
    midSub: 'Saldo vencido = 0',
    endTitle: 'LÍMITE 100%',
    endSub: '+10% mensual',
    arc2Label: 'RECUPERA ↑',
    arc2Blocked: false,
  },
};

function RedCycleArcDiagram() {
  const [mode, setMode] = useState('aldia');
  const st = RED_STATES[mode];

  return (
    <article className={`econ-diag-card econ-diag-card--wide econ-arc-card econ-arc-card--${st.tone}`}>
      <div className="econ-diag-head">
        <div className="econ-diag-head-row">
          <div>
            <span className={`econ-state-pill is-${st.tone}`}>{st.pill}</span>
            <h3>Ciclo de Compromiso RED: Al día, Mora y Cura</h3>
            <p>{st.desc}</p>
          </div>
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
              Mora
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'cura'}
              className={mode === 'cura' ? 'active' : ''}
              onClick={() => setMode('cura')}
            >
              Cura
            </button>
          </div>
        </div>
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
            <text y="-5" textAnchor="middle" className="econ-svg-title">EMISIÓN RED</text>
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

/* --- FORMATO 3: Cuadrícula 2x2 de Tarjetas en Vivo (Mecánicas Atómicas) --- */
const LIVE_CARDS = [
  {
    num: 1,
    title: 'Emisión Pareada (1:1)',
    formula: 'TotalSupply(BLUE) == TotalSupply(RED)',
    caption: 'Si ambos suministros no coinciden al cerrar la operación, CoreProtocol revierte todo.',
    left: 'Pagador\n+105 RED',
    targets: [
      { label: 'A · Prestador +100', tone: 'blue' },
      { label: 'B · Tesorería +5', tone: 'green' },
    ],
  },
  {
    num: 2,
    title: 'Pago Mixto (BLUE + RED)',
    formula: '40 BLUE previos + 65 RED = 105',
    caption: 'Emite el total bruto en pareja y quema el BLUE aportado contra el RED FIFO.',
    left: 'Aporte\n40 BLUE',
    targets: [
      { label: 'A · Quema FIFO −40', tone: 'green' },
      { label: 'B · ΔRED neto +65', tone: 'amber' },
    ],
  },
  {
    num: 3,
    title: 'Quema con Parking',
    formula: 'settleMatured() → 1 BLUE + 1 RED = 0',
    caption: 'El BLUE en parking no puede venderse, pero sí amortizar compromisos RED vencidos.',
    left: 'Parking\nBLUE',
    targets: [
      { label: 'A · RED vencido −X', tone: 'red' },
      { label: 'B · Remanente libre', tone: 'blue' },
    ],
  },
  {
    num: 4,
    title: 'Cobertura FIFO (USDT)',
    formula: 'depositAndRepayWithCollateral()',
    caption: 'Cuentas con RED usan CollateralVault en una sola transacción atómica.',
    left: 'USDT\nBóveda',
    targets: [
      { label: 'A · Orden FIFO RED', tone: 'amber' },
      { label: 'B · Quema 1:1', tone: 'green' },
    ],
  },
];

function CoreMechanicsLiveGrid() {
  return (
    <article className="econ-diag-card econ-diag-card--wide">
      <div className="econ-diag-head">
        <span className="econ-state-pill is-purple">CUADRÍCULA EN VIVO · INVARIANTES ON-CHAIN</span>
        <h3>4 Mecánicas Atómicas del Protocolo</h3>
        <p>Vista panorámica de las reglas ejecutadas en tiempo real por los contratos inteligentes.</p>
      </div>

      <div className="econ-live-grid">
        {LIVE_CARDS.map((card, cIdx) => (
          <div key={card.num} className="econ-live-card">
            <div className="econ-live-head">
              <span className="econ-live-num">{card.num}</span>
              <h4>{card.title}</h4>
            </div>

            <svg viewBox="0 0 360 110" className="econ-live-svg" aria-hidden="true">
              <path d="M 104 55 C 155 55, 155 28, 206 28" className="econ-live-edge" />
              <path d="M 104 55 C 155 55, 155 82, 206 82" className="econ-live-edge" />

              <circle r="4" className="econ-arc-dot econ-arc-dot--blue">
                <animateMotion
                  dur="2.2s"
                  begin={`${cIdx * 0.3}s`}
                  repeatCount="indefinite"
                  path="M 104 55 C 155 55, 155 28, 206 28"
                />
              </circle>
              <circle r="4" className="econ-arc-dot econ-arc-dot--green">
                <animateMotion
                  dur="2.2s"
                  begin={`${cIdx * 0.3 + 0.9}s`}
                  repeatCount="indefinite"
                  path="M 104 55 C 155 55, 155 82, 206 82"
                />
              </circle>

              <rect x="12" y="30" width="92" height="50" rx="10" className="econ-svg-node econ-svg-node--blue" />
              {card.left.split('\n').map((line, li) => (
                <text
                  key={line}
                  x="58"
                  y={li === 0 ? 50 : 66}
                  textAnchor="middle"
                  className={li === 0 ? 'econ-svg-title' : 'econ-svg-sub'}
                >
                  {line}
                </text>
              ))}

              {card.targets.map((t, ti) => (
                <g key={t.label} transform={`translate(206, ${ti === 0 ? 10 : 64})`}>
                  <rect width="142" height="36" rx="9" className={`econ-svg-node econ-svg-node--${t.tone}`} />
                  <text x="71" y="22" textAnchor="middle" className="econ-svg-sub" style={{ fill: '#f1f5f9', fontWeight: 700 }}>
                    {t.label}
                  </text>
                </g>
              ))}
            </svg>

            <code className="econ-live-formula">{card.formula}</code>
            <p className="econ-live-caption">{card.caption}</p>
          </div>
        ))}
      </div>
    </article>
  );
}

function EconomicDiagrams() {
  return (
    <div className="econ-diagrams-grid">
      <BlueStatesArcDiagram />
      <CommissionsLanesDiagram />
      <RedCycleArcDiagram />
      <CoreMechanicsLiveGrid />
    </div>
  );
}

export default EconomicDiagrams;
