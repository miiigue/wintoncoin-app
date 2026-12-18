/**
 * ============================================================================
 * [WINTONCOIN] - CATÁLOGO DE REGLAS ECONÓMICAS (Docs-as-Code / DRY)
 * ============================================================================
 * Importa directamente los archivos Markdown oficiales desde `docs/*.md` vía
 * Vite `?raw`. Cualquier edición en `docs/` se refleja automáticamente en dev
 * (HMR) y en cada compilación sin duplicar textos ni depender del backend.
 * ============================================================================
 */

// Lista blanca de carga en tiempo de compilación: evita fallos ENOENT si un
// documento falta en CI y evita empaquetar otros .md internos de docs/ en el JS.
const DOC_MODULES = import.meta.glob(
  [
    '@docs/ECONOMIC_RULES_V3_2026.md',
    '@docs/ECONOMIC_INVARIANTS_V5.md',
    '@docs/REGLAS_PUBLICACIONES_V6_1.md',
    '@docs/USER_LEVELS_AND_TIERS_2026.md',
    '@docs/ECONOMIC_RULES_V2_DEC2025.md',
  ],
  {
    query: '?raw',
    import: 'default',
    eager: true,
  }
);

function readDocRaw(fileName) {
  const normalizedTarget = `/${fileName}`.toLowerCase();
  for (const [modulePath, content] of Object.entries(DOC_MODULES)) {
    const cleanPath = modulePath.replace(/\\/g, '/').toLowerCase();
    if (cleanPath.endsWith(normalizedTarget) && typeof content === 'string') {
      return content;
    }
  }
  return '';
}

/**
 * Normaliza un encabezado Markdown a un identificador de ancla estable (ASCII).
 */
export function slugifyHeading(text, index = 0) {
  const base = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
  return base ? `sec-${base}` : `sec-${index}`;
}

/**
 * Extrae encabezados H2 y H3 del Markdown crudo para construir el índice (TOC).
 */
export function extractHeadings(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const headings = [];
  let inCodeBlock = false;
  let counter = 0;

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (match) {
      const level = match[1].length;
      const text = match[2].replace(/\*\*/g, '').replace(/`/g, '').trim();
      headings.push({
        id: slugifyHeading(text, counter++),
        level,
        text,
      });
    }
  }
  return headings;
}

const DOC_DEFINITIONS = [
  {
    id: 'v3-2026',
    title: 'Reglas Económicas Oficiales (V3 - 2026)',
    shortTitle: 'Reglas Maestras V3',
    fileName: 'docs/ECONOMIC_RULES_V3_2026.md',
    baseName: 'ECONOMIC_RULES_V3_2026.md',
    group: 'vigentes',
    status: 'vigente',
    statusLabel: 'Vigente · Maestro',
    summary:
      'Especificación canónica de emisión pareada BLUE/RED, balance cero, comisiones comerciales, donaciones y reglas de mora y recuperación.',
  },
  {
    id: 'invariants-v5',
    title: 'Invariantes Económicas en Smart Contracts (V5 / V6)',
    shortTitle: 'Invariantes Técnicas V5',
    fileName: 'docs/ECONOMIC_INVARIANTS_V5.md',
    baseName: 'ECONOMIC_INVARIANTS_V5.md',
    group: 'vigentes',
    status: 'vigente',
    statusLabel: 'Vigente · On-Chain',
    summary:
      'Reglas estrictas de emisión y quema 1:1 en CoreProtocol, pagos mixtos, vencimiento, BLUE en parking y garantías FIFO en CollateralVault.',
  },
  {
    id: 'v6-1-publicaciones',
    title: 'Publicaciones, Comisiones y Plazos (V6.1)',
    shortTitle: 'Publicaciones y Comisiones V6.1',
    fileName: 'docs/REGLAS_PUBLICACIONES_V6_1.md',
    baseName: 'REGLAS_PUBLICACIONES_V6_1.md',
    group: 'vigentes',
    status: 'demo',
    statusLabel: 'Vigente · Demo V6.1',
    summary:
      'Decisiones de diciembre 2026 sobre comisiones de venta (4% vendedor / 5% pagador), solicitudes, plazos de 30 a 180 días y exclusión de autoparticipación.',
  },
  {
    id: 'user-levels-2026',
    title: 'Niveles y Beneficios de Usuarios (2026)',
    shortTitle: 'Niveles y Tiers 2026',
    fileName: 'docs/USER_LEVELS_AND_TIERS_2026.md',
    baseName: 'USER_LEVELS_AND_TIERS_2026.md',
    group: 'vigentes',
    status: 'vigente',
    statusLabel: 'Vigente · Niveles',
    summary:
      'Estructura de niveles, umbrales, límites de compromiso RED y beneficios o descuentos de comisión asociados.',
  },
  {
    id: 'v2-2025-legacy',
    title: 'Reglas Económicas V2 (Diciembre 2025)',
    shortTitle: 'Histórico V2 (2025)',
    fileName: 'docs/ECONOMIC_RULES_V2_DEC2025.md',
    baseName: 'ECONOMIC_RULES_V2_DEC2025.md',
    group: 'historico',
    status: 'derogado',
    statusLabel: 'Derogado por V3',
    summary:
      'Versión preliminar sustituida por V3 - 2026. Conservada únicamente como archivo histórico de referencia y trazabilidad de auditoría SOC 2.',
  },
];

export const ECONOMIC_RULES_DOCS = DOC_DEFINITIONS.map((def) => {
  const raw = readDocRaw(def.baseName);
  return {
    ...def,
    raw: raw || `# ${def.title}\n\n_Documento no disponible en este entorno de compilación (\`${def.fileName}\`)._`,
    headings: extractHeadings(raw),
  };
});

/**
 * Busca texto libre de forma insensible a mayúsculas y acentos en todos los
 * documentos seleccionados, devolviendo coincidencias con extracto limpio.
 */
export function searchEconomicDocs(query, includeHistorical = false) {
  const clean = String(query || '').trim();
  if (clean.length < 2) return [];

  const normQuery = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const pool = includeHistorical
    ? ECONOMIC_RULES_DOCS
    : ECONOMIC_RULES_DOCS.filter((d) => d.group === 'vigentes');

  const results = [];

  for (const doc of pool) {
    const lines = doc.raw.split(/\r?\n/);
    let currentHeading = doc.shortTitle;
    let currentHeadingId = '';
    let headingIdx = 0;
    let inCode = false;
    const matches = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        inCode = !inCode;
        continue;
      }
      if (!inCode) {
        const hMatch = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
        if (hMatch) {
          currentHeading = hMatch[2].replace(/\*\*/g, '').replace(/`/g, '').trim();
          currentHeadingId = slugifyHeading(currentHeading, headingIdx++);
        }
      }

      const plain = line.replace(/[#*`>|_]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!plain) continue;

      const normLine = plain
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();

      const pos = normLine.indexOf(normQuery);
      if (pos !== -1) {
        const start = Math.max(0, pos - 55);
        const end = Math.min(plain.length, pos + clean.length + 95);
        const snippet =
          (start > 0 ? '…' : '') + plain.slice(start, end).trim() + (end < plain.length ? '…' : '');
        matches.push({
          lineNumber: i + 1,
          heading: currentHeading,
          headingId: currentHeadingId,
          snippet,
        });
        if (matches.length >= 8) break;
      }
    }

    if (matches.length > 0) {
      results.push({ doc, matches });
    }
  }

  return results;
}
