// @summary: Shared Korean document heading classifier, merged-cell table normalizer, and GFM Markdown renderer | last-verified: 2026-12-08

export function normalizeText(str) {
  return String(str || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\u3000/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Detect heading level (1..4) from explicit style/outline metadata or Korean public-document conventions.
 * Returns null if normal body paragraph.
 */
export function detectHeadingLevel({ text, outlineLevel = null, styleName = '', fontSizePt = null, isBold = false }) {
  const clean = normalizeText(text);
  if (!clean || clean.length > 140 || clean.includes('\n')) return null;

  if (Number.isInteger(outlineLevel) && outlineLevel >= 1 && outlineLevel <= 6) {
    return Math.min(4, outlineLevel);
  }

  const lowerStyle = String(styleName || '').toLowerCase();
  const hMatch = /(?:heading|개요|제목)\s*([1-6])/i.exec(lowerStyle);
  if (hMatch) {
    return Math.min(4, Number(hMatch[1]));
  }
  if (/^(?:title|문서\s*제목|표제)$/i.test(lowerStyle)) {
    return 1;
  }

  // Font-size heuristics (standard Korean gov doc body is 10~11pt)
  if (typeof fontSizePt === 'number') {
    if (fontSizePt >= 17) return 1;
    if (fontSizePt >= 14 && (isBold || clean.length <= 70)) return 2;
    if (fontSizePt >= 12.5 && isBold && clean.length <= 70) return 3;
  }

  // Korean public/legal document structural patterns (strictly short single-line titles)
  if (/^제\s*\d+\s*장(?:\s|$)/.test(clean)) return 1;
  if (/^[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]\.\s+\S+/.test(clean)) return 1;
  if (/^제\s*\d+\s*절(?:\s|$)/.test(clean)) return 2;
  if (/^제\s*\d+\s*조(?:의\s*\d+)?\s*\([^)]+\)/.test(clean)) return 2;
  if (/^\d+\.\s+[^\d]/.test(clean) && clean.length <= 65 && !/[.!?]$/.test(clean)) return 2;
  if (/^\d+\.\d+\.?\s+\S+/.test(clean) && clean.length <= 70 && !/[.!?]$/.test(clean)) return 3;

  return null;
}

/**
 * Normalize a parsed table into deterministic 2D grid + cell span metadata + GFM Markdown.
 * Preserves merged cell semantics (colSpan/rowSpan) in both structured JSON and GFM representation.
 */
export function buildStructuredTable({ tableId, sectionIndex, pageEstimate, caption = null, rowCount, colCount, cells = [] }) {
  // Determine actual dimensions from cells if needed
  let maxRow = Number(rowCount) || 0;
  let maxCol = Number(colCount) || 0;
  for (const c of cells) {
    maxRow = Math.max(maxRow, (c.row ?? 0) + (c.rowSpan || 1));
    maxCol = Math.max(maxCol, (c.col ?? 0) + (c.colSpan || 1));
  }
  if (maxRow === 0 || maxCol === 0) {
    return {
      tableId,
      sectionIndex,
      pageEstimate,
      caption,
      rowCount: 0,
      colCount: 0,
      hasMergedCells: false,
      headers: [],
      rows: [],
      cells: [],
      markdown: '',
    };
  }

  const grid = Array.from({ length: maxRow }, () => Array(maxCol).fill(null));
  const normalizedCells = [];
  let hasMergedCells = false;

  for (const raw of cells) {
    const row = Number(raw.row ?? 0);
    const col = Number(raw.col ?? 0);
    const rowSpan = Math.max(1, Number(raw.rowSpan ?? 1));
    const colSpan = Math.max(1, Number(raw.colSpan ?? 1));
    const text = normalizeText(raw.text || '');
    if (rowSpan > 1 || colSpan > 1) hasMergedCells = true;

    normalizedCells.push({ row, col, rowSpan, colSpan, text });

    for (let r = row; r < Math.min(maxRow, row + rowSpan); r++) {
      for (let c = col; c < Math.min(maxCol, col + colSpan); c++) {
        if (grid[r][c] === null) {
          // Fill origin cell with full text; fill vertically merged cells with text for RAG row self-containment,
          // and horizontally merged header cells cleanly.
          grid[r][c] = r === row && c === col ? text : (row === 0 && colSpan > 1 ? text : (r > row && c === col ? text : ''));
        }
      }
    }
  }

  const cleanGrid = grid.map((r) => r.map((v) => (v === null ? '' : v)));
  const headers = cleanGrid[0] || [];
  const dataRows = cleanGrid.slice(1);

  const escMd = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n+/g, '<br>');
  const mdLines = [];
  if (caption) {
    mdLines.push(`*${caption}*`);
  }
  mdLines.push(`| ${headers.map((h, idx) => escMd(h || `Col ${idx + 1}`)).join(' | ')} |`);
  mdLines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of dataRows) {
    mdLines.push(`| ${row.map(escMd).join(' | ')} |`);
  }

  return {
    tableId,
    sectionIndex,
    pageEstimate,
    caption: caption || null,
    rowCount: maxRow,
    colCount: maxCol,
    hasMergedCells,
    headers,
    rows: dataRows,
    cells: normalizedCells,
    markdown: mdLines.join('\n'),
  };
}

export function estimateKoreanAwareTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let koreanChars = 0;
  let otherChars = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x3131 && code <= 0x318e)) {
      koreanChars++;
    } else {
      otherChars++;
    }
  }
  // Empirically ~1.3 chars/token for Hangul, ~3.8 chars/token for ASCII/numbers
  return Math.max(1, Math.ceil(koreanChars / 1.3 + otherChars / 3.8));
}
