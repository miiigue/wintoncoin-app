import React, { useMemo } from 'react';
import { slugifyHeading } from './economicRulesCatalog.js';

/**
 * ============================================================================
 * [WINTONCOIN] - VISOR MARKDOWN SEGURO (ZERO XSS / ZERO dangerouslySetInnerHTML)
 * ============================================================================
 * Renderiza Markdown canónico de `docs/*.md` usando exclusivamente nodos React.
 * Soporta encabezados (H1-H4), párrafos, negritas, cursivas, código en línea,
 * listas ordenadas y no ordenadas, citas, tablas, divisores y bloques de código,
 * además de resaltado seguro de coincidencias de búsqueda con `<mark>`.
 * ============================================================================
 */

function highlightText(text, query, keyPrefix) {
  const clean = String(query || '').trim();
  if (clean.length < 2 || !text) return text;

  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'gi');
  const parts = String(text).split(regex);
  if (parts.length === 1) return text;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={`${keyPrefix}-m-${idx}`} className="econ-mark">
        {part}
      </mark>
    ) : (
      <React.Fragment key={`${keyPrefix}-t-${idx}`}>{part}</React.Fragment>
    )
  );
}

function renderInline(text, query, keyPrefix) {
  if (!text) return null;
  const tokens = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(
        <React.Fragment key={`${keyPrefix}-p-${idx++}`}>
          {highlightText(text.slice(lastIndex, match.index), query, `${keyPrefix}-p-${idx}`)}
        </React.Fragment>
      );
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push(
        <strong key={`${keyPrefix}-b-${idx++}`}>
          {highlightText(token.slice(2, -2), query, `${keyPrefix}-b-${idx}`)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      tokens.push(
        <code key={`${keyPrefix}-c-${idx++}`} className="econ-inline-code">
          {highlightText(token.slice(1, -1), query, `${keyPrefix}-c-${idx}`)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      tokens.push(
        <em key={`${keyPrefix}-i-${idx++}`}>
          {highlightText(token.slice(1, -1), query, `${keyPrefix}-i-${idx}`)}
        </em>
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(
      <React.Fragment key={`${keyPrefix}-e-${idx++}`}>
        {highlightText(text.slice(lastIndex), query, `${keyPrefix}-e-${idx}`)}
      </React.Fragment>
    );
  }
  return tokens;
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function parseMarkdownBlocks(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const blocks = [];
  let i = 0;
  let headingCounter = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Bloque de código cercado
    if (trimmed.startsWith('```')) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ type: 'code', content: codeLines.join('\n') });
      continue;
    }

    // Separador horizontal
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Encabezados
    const hMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2];
      const plain = text.replace(/\*\*/g, '').replace(/`/g, '').trim();
      const id = level === 2 || level === 3 ? slugifyHeading(plain, headingCounter++) : undefined;
      blocks.push({ type: 'heading', level, text, id });
      i += 1;
      continue;
    }

    // Tablas Markdown
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const headers = parseTableRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Citas
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', content: quoteLines.join(' ') });
      continue;
    }

    // Listas no ordenadas
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Listas ordenadas
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Párrafo normal
    const paraLines = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,4}\s|```|>|[-*+]\s|\d+\.\s|---)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'p', content: paraLines.join(' ') });
  }

  return blocks;
}

function SafeMarkdownViewer({ raw, searchQuery = '' }) {
  const blocks = useMemo(() => parseMarkdownBlocks(raw), [raw]);

  return (
    <div className="econ-md-body">
      {blocks.map((block, idx) => {
        const key = `blk-${idx}`;
        if (block.type === 'hr') return <hr key={key} className="econ-md-hr" />;
        if (block.type === 'code') {
          return (
            <pre key={key} className="econ-md-pre">
              <code>{block.content}</code>
            </pre>
          );
        }
        if (block.type === 'heading') {
          const Tag = `h${block.level}`;
          return (
            <Tag key={key} id={block.id} className={`econ-md-h${block.level}`}>
              {renderInline(block.text, searchQuery, key)}
            </Tag>
          );
        }
        if (block.type === 'blockquote') {
          return (
            <blockquote key={key} className="econ-md-quote">
              {renderInline(block.content, searchQuery, key)}
            </blockquote>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul key={key} className="econ-md-list">
              {block.items.map((item, li) => (
                <li key={`${key}-li-${li}`}>{renderInline(item, searchQuery, `${key}-li-${li}`)}</li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={key} className="econ-md-list econ-md-list--ordered">
              {block.items.map((item, li) => (
                <li key={`${key}-li-${li}`}>{renderInline(item, searchQuery, `${key}-li-${li}`)}</li>
              ))}
            </ol>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={key} className="econ-md-table-wrap">
              <table className="econ-md-table">
                <thead>
                  <tr>
                    {block.headers.map((h, hi) => (
                      <th key={`${key}-th-${hi}`}>{renderInline(h, searchQuery, `${key}-th-${hi}`)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={`${key}-tr-${ri}`}>
                      {row.map((cell, ci) => (
                        <td key={`${key}-td-${ri}-${ci}`}>
                          {renderInline(cell, searchQuery, `${key}-td-${ri}-${ci}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={key} className="econ-md-p">
            {renderInline(block.content, searchQuery, key)}
          </p>
        );
      })}
    </div>
  );
}

export default SafeMarkdownViewer;
