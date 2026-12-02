'use strict';

/**
 * backend/src/services/publicationPricing.js
 *
 * Fuente Única de Verdad (Single Source of Truth — DRY) para el cálculo económico de publicaciones,
 * congelación de precio al aceptar (Lock-on-Acceptance) y resolución de importe al liquidar.
 *
 * Estándares FinTech / Bancarios (CODEX-231):
 * - Aritmética exacta en punto fijo mediante BigInt (escala 6 decimales = 10^6 para importes,
 *   4 decimales = 10^4 para multiplicadores) eliminando errores de coma flotante binaria,
 *   subdesbordamiento de microimportes (0.000001 x 1 = 0.000001, jamás 0) y overflow a Infinity.
 * - Distinción estricta entre BLUE IOU (off-chain impulsor/prelanzamiento) y BLUE (on-chain V6).
 * - Exporta también el constructor SQL canónico para `adminAuditStatsController.js` (equivalencia DRY).
 */

const AMOUNT_DECIMALS = 6;
const IOU_DECIMALS = 4;
const MULT_DECIMALS = 4;
const AMOUNT_SCALE = 1_000_000n;       // 10^6
const IOU_UNIT_STEP = 10n ** BigInt(AMOUNT_DECIMALS - IOU_DECIMALS); // 100n (0.0001 en escala 10^6)
const MULT_SCALE = 10_000n;            // 10^4
// Límite superior seguro de negocio (100,000,000,000 = 1e11 BLUE en escala 10^6)
const MAX_AMOUNT_UNITS = 100_000_000_000n * AMOUNT_SCALE;
const MAX_MULT_UNITS = 100_000n * MULT_SCALE; // Multiplicador máximo permitido: 100,000x
const ALLOWED_UNITS = new Set(['BLUE', 'BLUE IOU']);

/**
 * Verifica que un importe en `BLUE IOU` (libro off-chain NUMERIC(19,4) en `booster_blue_ledger`
 * y `booster_transactions`, `databaseInit.js:484/502`) sea exactamente representable en 4 decimales
 * sin redondeo silencioso en PostgreSQL (CODEX-239 #1).
 * - `BLUE` (on-chain V6) conserva los 6 decimales exactos (`0.000001`).
 * - `BLUE IOU` rechaza fail-closed cualquier importe con dígitos significativos en el 5.º o 6.º decimal.
 */
function assertIouRepresentable(amountUnits, { status = 400, label = 'importe BLUE IOU' } = {}) {
    if (typeof amountUnits !== 'bigint' || amountUnits < 0n) {
        throw new RangeError(`${label} inválido para verificación de precisión IOU.`);
    }
    if (amountUnits % IOU_UNIT_STEP !== 0n) {
        const err = new RangeError(
            `${label} (${formatUnitsToDecimal(amountUnits, AMOUNT_DECIMALS)} BLUE IOU) excede la precisión máxima de ${IOU_DECIMALS} decimales del libro off-chain IOU.`
        );
        err.status = status;
        err.code = 'IOU_PRECISION_EXCEEDS_4_DECIMALS';
        throw err;
    }
    return true;
}

/**
 * Convierte un valor numérico o cadena decimal a unidades enteras BigInt con escala `10^decimals`.
 * Rechaza NaN, Infinity, negativos, notación científica fuera de rango o texto malformado.
 */
function parseDecimalToUnits(value, { decimals = AMOUNT_DECIMALS, allowZero = true, maxUnits = MAX_AMOUNT_UNITS, label = 'importe' } = {}) {
    if (value === null || value === undefined || value === '') {
        throw new RangeError(`${label} requerido y no puede estar vacío.`);
    }
    let raw;
    if (typeof value === 'bigint') {
        raw = value.toString();
    } else if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new RangeError(`${label} debe ser un número finito válido.`);
        }
        // Evitar notación exponencial para números válidos pequeños (ej. 1e-6 -> "0.000001")
        if (Math.abs(value) > 1e15) {
            throw new RangeError(`${label} excede el rango máximo permitido.`);
        }
        raw = value.toFixed(decimals + 2);
    } else if (typeof value === 'string') {
        raw = value.trim();
    } else {
        throw new RangeError(`${label} tiene un tipo de dato inválido.`);
    }

    if (raw.startsWith('-')) {
        throw new RangeError(`${label} no puede ser negativo.`);
    }
    // Rechazar notación científica arbitraria o texto no decimal
    if (!/^\d+(?:\.\d+)?$/.test(raw)) {
        throw new RangeError(`${label} tiene formato decimal inválido: "${raw}".`);
    }

    const [intPart, fracPart = ''] = raw.split('.');
    if (intPart.length > 18) {
        throw new RangeError(`${label} excede el rango máximo permitido.`);
    }

    const scale = 10n ** BigInt(decimals);
    let units = BigInt(intPart) * scale;

    if (fracPart.length <= decimals) {
        const padded = fracPart.padEnd(decimals, '0');
        units += BigInt(padded || '0');
    } else {
        // Redondeo exacto half-up sobre el dígito siguiente
        const kept = fracPart.slice(0, decimals);
        const nextDigit = Number(fracPart[decimals]);
        units += BigInt(kept || '0');
        if (nextDigit >= 5) {
            units += 1n;
        }
    }

    if (!allowZero && units === 0n) {
        throw new RangeError(`${label} debe ser mayor que cero.`);
    }
    if (units > maxUnits) {
        throw new RangeError(`${label} excede el límite máximo permitido.`);
    }
    return units;
}

/**
 * Formatea unidades enteras BigInt a cadena decimal exacta con `decimals` decimales fijos.
 */
function formatUnitsToDecimal(units, decimals = AMOUNT_DECIMALS) {
    if (typeof units !== 'bigint' || units < 0n) {
        throw new RangeError('Unidades enteras inválidas para formateo.');
    }
    const scale = 10n ** BigInt(decimals);
    const intPart = units / scale;
    const fracPart = (units % scale).toString().padStart(decimals, '0');
    return `${intPart.toString()}.${fracPart}`;
}

/**
 * Multiplica base (escala 10^6) por multiplicador (escala 10^4) con redondeo exacto half-up a 6 decimales.
 */
function multiplyExactUnits(baseUnits, multUnits) {
    if (typeof baseUnits !== 'bigint' || typeof multUnits !== 'bigint' || baseUnits < 0n || multUnits < 0n) {
        throw new RangeError('Operandos BigInt inválidos para multiplicación económica.');
    }
    const product = baseUnits * multUnits; // escala 10^10
    const rounded = (product + (MULT_SCALE / 2n)) / MULT_SCALE; // escala 10^6 exacto half-up
    if (rounded > MAX_AMOUNT_UNITS) {
        throw new RangeError('El importe multiplicado excede el límite máximo permitido.');
    }
    return rounded;
}

/**
 * Resuelve el precio vigente (para cupos libres aún no aceptados) usando aritmética exacta BigInt.
 */
function resolveEffectivePublicationPricing(pub, { preLaunchMode = false, activeMultiplier = 1 } = {}) {
    if (!pub || typeof pub !== 'object') {
        throw new RangeError('Publicación inválida para cálculo de precio.');
    }
    const isBoosterTx = Boolean(preLaunchMode || pub.is_booster_task);
    const unit = isBoosterTx ? 'BLUE IOU' : 'BLUE';

    // Preferir base_blue_cost > 0; fallback controlado a blue_cost para registros heredados sin base_blue_cost
    let baseUnits = 0n;
    const hasBase = pub.base_blue_cost !== null && pub.base_blue_cost !== undefined && String(pub.base_blue_cost).trim() !== '';
    if (hasBase) {
        baseUnits = parseDecimalToUnits(pub.base_blue_cost, { allowZero: true, label: 'base_blue_cost' });
    }
    if (baseUnits === 0n && pub.blue_cost !== null && pub.blue_cost !== undefined && String(pub.blue_cost).trim() !== '') {
        baseUnits = parseDecimalToUnits(pub.blue_cost, { allowZero: true, label: 'blue_cost' });
    }

    const appliedMultUnits = isBoosterTx
        ? parseDecimalToUnits(activeMultiplier, { decimals: MULT_DECIMALS, allowZero: false, maxUnits: MAX_MULT_UNITS, label: 'multiplicador' })
        : MULT_SCALE; // 1.0000 exacto en modo normal V6

    const effectiveUnits = isBoosterTx
        ? multiplyExactUnits(baseUnits, appliedMultUnits)
        : baseUnits;

    const baseCost = formatUnitsToDecimal(baseUnits, AMOUNT_DECIMALS);
    const appliedMultiplier = formatUnitsToDecimal(appliedMultUnits, MULT_DECIMALS);
    const effectiveCost = formatUnitsToDecimal(effectiveUnits, AMOUNT_DECIMALS);

    return {
        isBoosterTx,
        unit,
        baseUnits,
        appliedMultUnits,
        effectiveUnits,
        baseCost,
        baseCostNumber: Number(baseCost),
        appliedMultiplier,
        appliedMultiplierNumber: Number(appliedMultiplier),
        effectiveCost,
        effectiveCostNumber: Number(effectiveCost),
        // Compatibilidad con consumidores previos
        finalBlueCost: Number(effectiveCost),
        finalBlueCostExact: effectiveCost
    };
}

/**
 * Construye el snapshot inmutable de precio congelado que se persiste atómicamente al aceptar una tarea.
 * Para `BLUE IOU` exige representabilidad exacta en 4 decimales (fail-closed HTTP 400 antes de bloquear/aceptar).
 */
function buildAcceptancePricingSnapshot(pub, { preLaunchMode = false, activeMultiplier = 1 } = {}) {
    const resolved = resolveEffectivePublicationPricing(pub, { preLaunchMode, activeMultiplier });
    if (resolved.isBoosterTx) {
        assertIouRepresentable(resolved.effectiveUnits, { status: 400, label: 'locked_reward_amount' });
    }
    return {
        locked_base_cost: resolved.baseCost,
        locked_multiplier: resolved.appliedMultiplier,
        locked_reward_amount: resolved.effectiveCost,
        locked_unit: resolved.unit,
        isBoosterTx: resolved.isBoosterTx
    };
}

/**
 * Clasifica estrictamente el estado del snapshot `locked_*` de una fila de `publication_acceptances` (CODEX-238 #2):
 * - `'absent_legacy'`: los 5 campos `locked_*` están totalmente ausentes (NULL/vacío) -> registro histórico pre-132.
 * - `'valid'`: snapshot completo, tipos válidos, unidad permitida y coherencia exacta `base × multiplicador === reward`.
 * - `'corrupt_or_incomplete'`: existe al menos un campo histórico pero faltan otros, son inválidos o incoherentes -> FAIL-CLOSED 409.
 *
 * Nota de precisión de almacenamiento (Complemento P4 CODEX-238):
 * - `publication_acceptances` (`NUMERIC(30,6)`) y contratos V6 (`BlueToken`/`RedToken`) preservan 6 decimales exactos.
 * - El libro off-chain IOU (`booster_blue_ledger`/`booster_transactions` en `databaseInit.js:484/502`) usa `NUMERIC(19,4)` (4 decimales).
 */
function classifyLockedSnapshot(acceptance) {
    if (!acceptance || typeof acceptance !== 'object') return 'absent_legacy';
    const isEmpty = (v) => v === null || v === undefined || String(v).trim() === '';
    const { locked_base_cost, locked_multiplier, locked_reward_amount, locked_unit, locked_at } = acceptance;
    const allEmpty = isEmpty(locked_base_cost) && isEmpty(locked_multiplier) && isEmpty(locked_reward_amount) && isEmpty(locked_unit) && isEmpty(locked_at);
    if (allEmpty) return 'absent_legacy';

    // Si existe algún dato histórico pero falta cualquiera de los 4 campos económicos -> corrupto/incompleto
    if (
        isEmpty(locked_base_cost) ||
        isEmpty(locked_multiplier) ||
        isEmpty(locked_reward_amount) ||
        !ALLOWED_UNITS.has(String(locked_unit || ''))
    ) {
        return 'corrupt_or_incomplete';
    }
    try {
        const baseUnits = parseDecimalToUnits(locked_base_cost, { allowZero: true, label: 'locked_base_cost' });
        const multUnits = parseDecimalToUnits(locked_multiplier, { decimals: MULT_DECIMALS, allowZero: false, maxUnits: MAX_MULT_UNITS, label: 'locked_multiplier' });
        const rewardUnits = parseDecimalToUnits(locked_reward_amount, { allowZero: true, label: 'locked_reward_amount' });
        const unit = String(locked_unit);
        // Coherencia aritmética estricta
        if (unit === 'BLUE') {
            if (multUnits !== MULT_SCALE || rewardUnits !== baseUnits) return 'corrupt_or_incomplete';
        } else {
            if (multiplyExactUnits(baseUnits, multUnits) !== rewardUnits) return 'corrupt_or_incomplete';
        }
        return 'valid';
    } catch {
        return 'corrupt_or_incomplete';
    }
}

/**
 * Valida si una fila de `publication_acceptances` posee un snapshot histórico completo y válido.
 */
function hasValidLockedSnapshot(acceptance) {
    return classifyLockedSnapshot(acceptance) === 'valid';
}

/**
 * Resuelve el importe autoritativo para liquidar un pago (`processRequestPayment` y `processDirectPaymentCompletion`).
 * - `'valid'`: liquida EXCLUSIVAMENTE `locked_reward_amount` y `locked_unit`.
 * - `'absent_legacy'`: fallback dinámico controlado solo para filas totalmente NULL previas a migración 132.
 * - `'corrupt_or_incomplete'`: rechaza FAIL-CLOSED con HTTP 409 sin recalcular ni cambiar de unidad.
 */
function resolvePaymentAmountForAcceptance(acceptance, { preLaunchMode = false, activeMultiplier = 1 } = {}) {
    const classification = classifyLockedSnapshot(acceptance);
    if (classification === 'corrupt_or_incomplete') {
        const err = new Error('El snapshot de precio congelado de esta aceptación está incompleto o es incoherente. Requiere conciliación administrativa antes de liquidar.');
        err.status = 409;
        err.code = 'CORRUPT_OR_INCOMPLETE_LOCKED_SNAPSHOT';
        throw err;
    }
    if (classification === 'valid') {
        const rewardUnits = parseDecimalToUnits(acceptance.locked_reward_amount, { allowZero: true, label: 'locked_reward_amount' });
        const baseUnits = parseDecimalToUnits(acceptance.locked_base_cost, { allowZero: true, label: 'locked_base_cost' });
        const multUnits = parseDecimalToUnits(acceptance.locked_multiplier, { decimals: MULT_DECIMALS, allowZero: false, maxUnits: MAX_MULT_UNITS, label: 'locked_multiplier' });
        const amountExact = formatUnitsToDecimal(rewardUnits, AMOUNT_DECIMALS);
        const unit = String(acceptance.locked_unit);
        const isBoosterTx = unit === 'BLUE IOU';
        if (isBoosterTx) {
            assertIouRepresentable(rewardUnits, { status: 409, label: 'locked_reward_amount' });
        }
        return {
            source: 'locked_snapshot',
            isBoosterTx,
            unit,
            amountUnits: rewardUnits,
            amountExact,
            amountNumber: Number(amountExact),
            lockedBaseCost: formatUnitsToDecimal(baseUnits, AMOUNT_DECIMALS),
            lockedMultiplier: formatUnitsToDecimal(multUnits, MULT_DECIMALS)
        };
    }

    const dynamic = resolveEffectivePublicationPricing(acceptance, { preLaunchMode, activeMultiplier });
    if (dynamic.isBoosterTx) {
        assertIouRepresentable(dynamic.effectiveUnits, { status: 409, label: 'importe BLUE IOU' });
    }
    return {
        source: 'dynamic_legacy_fallback',
        isBoosterTx: dynamic.isBoosterTx,
        unit: dynamic.unit,
        amountUnits: dynamic.effectiveUnits,
        amountExact: dynamic.effectiveCost,
        amountNumber: dynamic.effectiveCostNumber,
        lockedBaseCost: null,
        lockedMultiplier: null
    };
}

/**
 * Constructor SQL canónico (DRY) para agregaciones en `adminAuditStatsController.js`.
 * Garantiza equivalencia 1:1 con `resolveEffectivePublicationPricing` y `resolvePaymentAmountForAcceptance`.
 */
function buildEffectivePricingSqlExpression({
    pubAlias = 'p',
    acceptanceAlias = null,
    multiplierParam = '$2',
    preLaunchParam = '$3'
} = {}) {
    const aliasRe = /^[a-z_][a-z0-9_]*$/i;
    const paramRe = /^\$[1-9]\d*$/;
    if (!aliasRe.test(String(pubAlias || ''))) throw new RangeError('pubAlias SQL inválido.');
    if (acceptanceAlias !== null && !aliasRe.test(String(acceptanceAlias))) throw new RangeError('acceptanceAlias SQL inválido.');
    if (!paramRe.test(String(multiplierParam || ''))) throw new RangeError('multiplierParam SQL inválido.');
    if (!paramRe.test(String(preLaunchParam || ''))) throw new RangeError('preLaunchParam SQL inválido.');

    const dynamicExpr = `ROUND(
        CASE
            WHEN (${preLaunchParam}::boolean OR COALESCE(${pubAlias}.is_booster_task, FALSE))
                THEN COALESCE(NULLIF(${pubAlias}.base_blue_cost, 0), ${pubAlias}.blue_cost, 0) * ${multiplierParam}::numeric
            ELSE COALESCE(NULLIF(${pubAlias}.base_blue_cost, 0), ${pubAlias}.blue_cost, 0)
        END,
        6
    )`;
    if (acceptanceAlias) {
        return `COALESCE(${acceptanceAlias}.locked_reward_amount, ${dynamicExpr})`;
    }
    return dynamicExpr;
}

module.exports = {
    AMOUNT_DECIMALS,
    IOU_DECIMALS,
    IOU_UNIT_STEP,
    MULT_DECIMALS,
    AMOUNT_SCALE,
    MULT_SCALE,
    MAX_AMOUNT_UNITS,
    MAX_MULT_UNITS,
    assertIouRepresentable,
    parseDecimalToUnits,
    formatUnitsToDecimal,
    multiplyExactUnits,
    resolveEffectivePublicationPricing,
    buildAcceptancePricingSnapshot,
    classifyLockedSnapshot,
    hasValidLockedSnapshot,
    resolvePaymentAmountForAcceptance,
    buildEffectivePricingSqlExpression
};
