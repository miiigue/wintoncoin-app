import React, { useEffect, useMemo, useState } from 'react';
import {
  ECONOMIC_RULES_DOCS,
  searchEconomicDocs,
} from '../components/admin/economicRulesCatalog.js';
import SafeMarkdownViewer from '../components/admin/SafeMarkdownViewer.jsx';
import EconomicDiagrams from '../components/admin/EconomicDiagrams.jsx';
import '../styles/admin-economic-rules.css';

/**
 * ============================================================================
 * [WINTONCOIN] - PANEL ADMIN: Centro de Reglas Económicas (/admin/economic-rules)
 * ============================================================================
 * Protegida por `<AdminGate>` en `App.jsx`. Lee directamente los documentos
 * oficiales `docs/*.md` vía Vite `?raw` (actualización automática en cada build
 * y en HMR local), ofrece buscador de texto completo seguro contra XSS,
 * separación clara entre documentos vigentes e histórico derogado (SOC 2),
 * e incluye diagramas visuales animados de los pilares del protocolo.
 * ============================================================================
 */
function AdminEconomicRules() {
  const [viewMode, setViewMode] = useState('docs');
  const [activeDocId, setActiveDocId] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('doc');
    if (requested && ECONOMIC_RULES_DOCS.some((d) => d.id === requested)) {
      return requested;
    }
    return ECONOMIC_RULES_DOCS[0].id;
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [includeHistorical, setIncludeHistorical] = useState(false);

  useEffect(() => {
    document.title = 'Reglas Económicas — Auditoría Admin | WintonCoin';
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') === 'diagrams') {
      setViewMode('diagrams');
    }
  }, []);

  const activeDoc = useMemo(
    () => ECONOMIC_RULES_DOCS.find((d) => d.id === activeDocId) || ECONOMIC_RULES_DOCS[0],
    [activeDocId]
  );

  const vigentes = useMemo(
    () => ECONOMIC_RULES_DOCS.filter((d) => d.group === 'vigentes'),
    []
  );
  const historico = useMemo(
    () => ECONOMIC_RULES_DOCS.filter((d) => d.group === 'historico'),
    []
  );

  const searchResults = useMemo(
    () => searchEconomicDocs(searchQuery, includeHistorical),
    [searchQuery, includeHistorical]
  );

  const totalHits = useMemo(
    () => searchResults.reduce((acc, group) => acc + group.matches.length, 0),
    [searchResults]
  );

  const handleJumpToHit = (docId, headingId) => {
    setViewMode('docs');
    setActiveDocId(docId);
    if (headingId) {
      window.setTimeout(() => {
        const el = document.getElementById(headingId);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <div className="admin-econ-page">
      <header className="econ-topbar">
        <div className="econ-topbar-inner">
          <a href="/admin-panel.html#audit-log" className="econ-back-link">
            <span aria-hidden="true">←</span> Volver a Auditoría
          </a>
          <span className="econ-sync-pill">
            Fuente Única: docs/*.md · Actualización automática
          </span>
        </div>
      </header>

      <main className="econ-shell">
        <div className="econ-hero">
          <div>
            <h1>Centro de Reglas Económicas</h1>
            <p>
              Documentación canónica del ecosistema WintonCoin sincronizada directamente desde el
              repositorio, con buscador global, archivo histórico SOC 2 y diagramas animados.
            </p>
          </div>

          <div className="econ-view-tabs" role="tablist" aria-label="Vista del centro de reglas">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'docs'}
              className={viewMode === 'docs' ? 'active' : ''}
              onClick={() => setViewMode('docs')}
            >
              Documentos ({ECONOMIC_RULES_DOCS.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'diagrams'}
              className={viewMode === 'diagrams' ? 'active' : ''}
              onClick={() => setViewMode('diagrams')}
            >
              Diagramas Visuales (4)
            </button>
          </div>
        </div>

        {/* Buscador instantáneo de texto completo */}
        <div className="econ-search-bar" role="search">
          <span aria-hidden="true">🔍</span>
          <input
            type="search"
            className="econ-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar en todas las reglas económicas (ej: comisión, parking, 30 días, mora, FIFO, CollateralVault)..."
            aria-label="Buscar en reglas económicas"
          />
          <label className="econ-search-toggle">
            <input
              type="checkbox"
              checked={includeHistorical}
              onChange={(e) => setIncludeHistorical(e.target.checked)}
            />
            Incluir histórico (V2)
          </label>
          {searchQuery && (
            <button
              type="button"
              className="econ-search-clear"
              onClick={() => setSearchQuery('')}
            >
              Limpiar
            </button>
          )}
        </div>

        {searchQuery.trim().length >= 2 && (
          <section className="econ-search-results" aria-label="Resultados de búsqueda">
            <div className="econ-search-meta">
              {totalHits > 0
                ? `${totalHits} coincidencia(s) en ${searchResults.length} documento(s) para "${searchQuery.trim()}"`
                : `No se encontraron coincidencias para "${searchQuery.trim()}"${includeHistorical ? '' : ' (prueba activar "Incluir histórico")'}.`}
            </div>
            {searchResults.map(({ doc, matches }) => (
              <div key={doc.id} className="econ-search-group">
                <div className="econ-search-doc-title">
                  {doc.shortTitle} · <small>{doc.statusLabel}</small>
                </div>
                {matches.map((m, idx) => (
                  <button
                    key={`${doc.id}-${m.lineNumber}-${idx}`}
                    type="button"
                    className="econ-search-hit"
                    onClick={() => handleJumpToHit(doc.id, m.headingId)}
                  >
                    <small>
                      {m.heading} · Línea {m.lineNumber}
                    </small>
                    {m.snippet}
                  </button>
                ))}
              </div>
            ))}
          </section>
        )}

        {viewMode === 'diagrams' ? (
          <EconomicDiagrams />
        ) : (
          <div className="econ-workspace">
            {/* Barra lateral: selector de documentos e índice TOC */}
            <aside className="econ-sidebar" aria-label="Navegación de documentos">
              <div className="econ-side-box">
                <h2 className="econ-side-label">Vigentes / Canónicos</h2>
                {vigentes.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    className={`econ-doc-btn ${activeDoc.id === doc.id ? 'active' : ''}`}
                    onClick={() => {
                      setActiveDocId(doc.id);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  >
                    <strong>{doc.shortTitle}</strong>
                    <span className={`econ-badge econ-badge--${doc.status}`}>
                      {doc.statusLabel}
                    </span>
                  </button>
                ))}

                <h2 className="econ-side-label" style={{ marginTop: '1rem' }}>
                  Archivo Histórico (SOC 2)
                </h2>
                {historico.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    className={`econ-doc-btn ${activeDoc.id === doc.id ? 'active' : ''}`}
                    onClick={() => {
                      setActiveDocId(doc.id);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  >
                    <strong>{doc.shortTitle}</strong>
                    <span className={`econ-badge econ-badge--${doc.status}`}>
                      {doc.statusLabel}
                    </span>
                  </button>
                ))}
              </div>

              {activeDoc.headings.length > 0 && (
                <div className="econ-side-box">
                  <h2 className="econ-side-label">En este documento</h2>
                  <ul className="econ-toc-list">
                    {activeDoc.headings.map((h) => (
                      <li key={h.id} className={`level-${h.level}`}>
                        <a href={`#${h.id}`}>{h.text}</a>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </aside>

            {/* Contenido principal del documento */}
            <article className="econ-reader">
              {activeDoc.status === 'derogado' && (
                <div className="econ-reader-banner econ-reader-banner--derogado" role="note">
                  <strong>Documento histórico derogado:</strong> Esta versión fue sustituida por{' '}
                  <strong>Reglas Económicas Oficiales (V3 - 2026)</strong>. Se conserva únicamente
                  para consulta y trazabilidad de auditoría SOC 2.
                </div>
              )}

              {activeDoc.status === 'demo' && (
                <div className="econ-reader-banner econ-reader-banner--demo" role="note">
                  <strong>Especificación activa para Demo (V6.1):</strong> Decisiones de producto de
                  diciembre de 2026 sobre comisiones y plazos adicionales de compromiso RED.
                </div>
              )}

              <div className="econ-reader-meta">
                <span>
                  Archivo fuente: <code className="econ-inline-code">{activeDoc.fileName}</code>
                </span>
                <span className={`econ-badge econ-badge--${activeDoc.status}`}>
                  {activeDoc.statusLabel}
                </span>
              </div>

              <SafeMarkdownViewer raw={activeDoc.raw} searchQuery={searchQuery} />
            </article>
          </div>
        )}
      </main>
    </div>
  );
}

export default AdminEconomicRules;
