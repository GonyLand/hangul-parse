// @summary: Native zero-dependency DOCX (with w:sdt, nested tables, headers/footers), bounded XLSX, and non-blocking async PDF parsers for HangulParse v2.0 | last-verified: 2026-12-15
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readZip } from './zip.mjs';
import { parseXml, findAllByLocal, findFirstByLocal, getTextContent } from './xml.mjs';
import { normalizeText, detectHeadingLevel, buildStructuredTable } from './markdown-utils.mjs';

const execFileAsync = promisify(execFile);

const MAX_XLSX_ROWS = 20_000;
const MAX_XLSX_COLS = 200;
const MAX_XLSX_GRID_CELLS = 200_000;

function parseCorePropsMetadata(coreXmlStr) {
  const meta = { title: null, author: null, subject: null, keywords: null, created: null, modified: null };
  if (!coreXmlStr) return meta;
  const doc = parseXml(coreXmlStr);
  const pick = (local) => {
    const node = findFirstByLocal(doc, local);
    return node ? normalizeText(getTextContent(node)) || null : null;
  };
  meta.title = pick('title');
  meta.author = pick('creator');
  meta.subject = pick('subject');
  meta.keywords = pick('keywords');
  meta.created = pick('created');
  meta.modified = pick('modified');
  return meta;
}

function parseDocxRels(relsXmlStr) {
  const rels = new Map();
  if (!relsXmlStr) return rels;
  const doc = parseXml(relsXmlStr);
  for (const r of findAllByLocal(doc, 'Relationship')) {
    if (r.attrs.Id && r.attrs.Target) {
      rels.set(r.attrs.Id, r.attrs.Target);
    }
  }
  return rels;
}

function extractDocxParagraph(pNode, rels, links) {
  const parts = [];
  let styleName = '';
  let outlineLevel = null;

  const pPr = (pNode.children || []).find((c) => c.local === 'pPr');
  if (pPr) {
    const pStyle = findFirstByLocal(pPr, 'pStyle');
    if (pStyle?.attrs?.val) styleName = pStyle.attrs.val;
    const outline = findFirstByLocal(pPr, 'outlineLvl');
    if (outline?.attrs?.val !== undefined) {
      const lv = Number(outline.attrs.val);
      if (Number.isFinite(lv) && lv >= 0 && lv <= 5) outlineLevel = lv + 1;
    }
  }

  function walkRunContainer(node) {
    if (!node) return;
    if (node.local === 'hyperlink') {
      const rId = node.attrs.id || node.attrs['r:id'];
      const url = rId ? rels.get(rId) : null;
      const linkParts = [];
      for (const ch of node.children || []) {
        if (ch.local === 'r') {
          for (const rc of ch.children || []) {
            if (rc.local === 't') linkParts.push(getTextContent(rc));
          }
        }
      }
      const label = normalizeText(linkParts.join(''));
      if (url && /^https?:\/\//i.test(url)) {
        links.push({ text: label || url, url });
        parts.push(label ? `[${label}](${url})` : url);
      } else if (label) {
        parts.push(label);
      }
      return;
    }
    if (node.local === 't') {
      parts.push(getTextContent(node));
      return;
    }
    if (node.local === 'br' || node.local === 'cr') {
      parts.push('\n');
      return;
    }
    if (node.local === 'tab') {
      parts.push('\t');
      return;
    }
    for (const ch of node.children || []) {
      if (ch.local === 'pPr' || ch.local === 'rPr' || ch.local === 'tbl') continue;
      walkRunContainer(ch);
    }
  }

  walkRunContainer(pNode);
  return { text: normalizeText(parts.join('')), styleName, outlineLevel };
}

/**
 * Unwrap Word container wrappers (w:sdt -> w:sdtContent, w:customXml, w:smartTag, w:ins)
 * into a flat document-order sequence of block nodes (`p` and `tbl`).
 */
function iterDocxBlocks(containerNode) {
  const out = [];
  function walk(node) {
    for (const ch of node.children || []) {
      if (ch.local === 'p' || ch.local === 'tbl') {
        out.push(ch);
      } else if (ch.local === 'sdt' || ch.local === 'sdtContent' || ch.local === 'customXml' || ch.local === 'smartTag' || ch.local === 'ins') {
        walk(ch);
      }
    }
  }
  walk(containerNode);
  return out;
}

function extractDocxTable(tblNode, { tableSeqRef, rels, links, tables, parentTableId = null }) {
  // Reserve unique table ID BEFORE recursing into nested child tables
  tableSeqRef.count += 1;
  const currentTableId = `tbl-${tableSeqRef.count}`;

  const trNodes = (tblNode.children || []).filter((c) => c.local === 'tr');
  const rawRows = [];
  const activeVmerge = new Map();
  const nestedChildren = [];

  for (let rIdx = 0; rIdx < trNodes.length; rIdx++) {
    const tcNodes = (trNodes[rIdx].children || []).filter((c) => c.local === 'tc');
    let colIdx = 0;
    const rowCells = [];

    for (const tc of tcNodes) {
      const tcPr = (tc.children || []).find((c) => c.local === 'tcPr');
      const gridSpanNode = tcPr ? findFirstByLocal(tcPr, 'gridSpan') : null;
      const vMergeNode = tcPr ? findFirstByLocal(tcPr, 'vMerge') : null;
      const colSpan = Math.max(1, Number(gridSpanNode?.attrs?.val || 1));
      const vMergeVal = vMergeNode ? (vMergeNode.attrs.val || 'continue') : null;

      const cellTexts = [];
      for (const child of iterDocxBlocks(tc)) {
        if (child.local === 'p') {
          const { text } = extractDocxParagraph(child, rels, links);
          if (text) cellTexts.push(text);
        } else if (child.local === 'tbl') {
          const { structured: nested, nestedChildren: deepNested } = extractDocxTable(child, {
            tableSeqRef,
            rels,
            links,
            tables,
            parentTableId: currentTableId,
          });
          if (nested.rowCount > 0) {
            tables.push(nested);
            nestedChildren.push(nested, ...deepNested);
            const summary = nested.headers.filter(Boolean).slice(0, 4).join(' | ');
            cellTexts.push(`[Nested Table ${nested.tableId}: ${summary || `${nested.rowCount}x${nested.colCount}`}]`);
          }
        }
      }
      const text = cellTexts.join('\n');

      if (vMergeNode && vMergeVal !== 'restart') {
        const prev = activeVmerge.get(colIdx);
        if (prev) {
          prev.rowSpan += 1;
          if (text) prev.text = prev.text ? `${prev.text}\n${text}` : text;
        }
      } else {
        const cellObj = { row: rIdx, col: colIdx, rowSpan: 1, colSpan, text };
        rowCells.push(cellObj);
        if (vMergeVal === 'restart') {
          activeVmerge.set(colIdx, cellObj);
        } else {
          activeVmerge.delete(colIdx);
        }
      }
      colIdx += colSpan;
    }
    rawRows.push(...rowCells);
  }

  const structured = buildStructuredTable({
    tableId: currentTableId,
    sectionIndex: 0,
    pageEstimate: 1,
    rowCount: trNodes.length,
    colCount: 0,
    cells: rawRows,
    parentTableId,
    isNested: Boolean(parentTableId),
  });

  return { structured, nestedChildren };
}

/**
 * Native pure-Node OOXML DOCX parser (headings, w:sdt content controls, merged/nested tables with unique IDs, hyperlinks, headers/footers, metadata).
 */
export function parseDocxBuffer(buf, { includeHeadersFooters = false } = {}) {
  const zipFiles = readZip(buf);
  const docBuf = zipFiles.get('word/document.xml');
  if (!docBuf) throw new Error('DOCX_MISSING_DOCUMENT_XML');

  const coreBuf = zipFiles.get('docProps/core.xml');
  const relsBuf = zipFiles.get('word/_rels/document.xml.rels');
  const metadataBase = parseCorePropsMetadata(coreBuf ? coreBuf.toString('utf8') : null);
  const rels = parseDocxRels(relsBuf ? relsBuf.toString('utf8') : null);

  const doc = parseXml(docBuf.toString('utf8'));
  const body = findFirstByLocal(doc, 'body') || doc;

  const blocks = [];
  const tables = [];
  const footnotes = [];
  const links = [];
  const headersFooters = { headers: [], footers: [] };
  const tableSeqRef = { count: 0 };
  let pageEstimate = 1;
  let paragraphCount = 0;

  // Parse DOCX headers and footers (`word/header*.xml`, `word/footer*.xml`)
  for (const [entryPath, entryBuf] of [...zipFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (/^word\/header\d*\.xml$/i.test(entryPath)) {
      const hDoc = parseXml(entryBuf.toString('utf8'));
      const hText = normalizeText(findAllByLocal(hDoc, 'p').map((p) => extractDocxParagraph(p, rels, links).text).filter(Boolean).join(' '));
      if (hText) {
        headersFooters.headers.push(hText);
        if (includeHeadersFooters) {
          blocks.push({ type: 'paragraph', text: `[HEADER] ${hText}`, sectionIndex: 0, pageEstimate: 1 });
        }
      }
    } else if (/^word\/footer\d*\.xml$/i.test(entryPath)) {
      const fDoc = parseXml(entryBuf.toString('utf8'));
      const fText = normalizeText(findAllByLocal(fDoc, 'p').map((p) => extractDocxParagraph(p, rels, links).text).filter(Boolean).join(' '));
      if (fText) {
        headersFooters.footers.push(fText);
      }
    }
  }

  for (const child of iterDocxBlocks(body)) {
    if (child.local === 'p') {
      const hasPageBreak = Boolean(findAllByLocal(child, 'br').find((b) => b.attrs.type === 'page'));
      if (hasPageBreak) pageEstimate++;

      const { text, styleName, outlineLevel } = extractDocxParagraph(child, rels, links);
      if (text) {
        paragraphCount++;
        const level = detectHeadingLevel({ text, styleName, outlineLevel });
        if (level) {
          blocks.push({ type: 'heading', level, text, sectionIndex: 0, pageEstimate });
        } else {
          blocks.push({ type: 'paragraph', text, sectionIndex: 0, pageEstimate });
        }
      }
    } else if (child.local === 'tbl') {
      const { structured, nestedChildren } = extractDocxTable(child, {
        tableSeqRef,
        rels,
        links,
        tables,
      });
      if (structured.rowCount > 0) {
        tables.push(structured);
        blocks.push({
          type: 'table',
          tableId: structured.tableId,
          table: structured,
          sectionIndex: 0,
          pageEstimate,
        });
        for (const nested of nestedChildren) {
          blocks.push({
            type: 'table',
            tableId: nested.tableId,
            table: nested,
            sectionIndex: 0,
            pageEstimate,
          });
        }
      }
    }
  }

  if (includeHeadersFooters) {
    for (const fText of headersFooters.footers) {
      blocks.push({ type: 'paragraph', text: `[FOOTER] ${fText}`, sectionIndex: 0, pageEstimate });
    }
  }

  const fnBuf = zipFiles.get('word/footnotes.xml');
  if (fnBuf) {
    const fnDoc = parseXml(fnBuf.toString('utf8'));
    for (const fn of findAllByLocal(fnDoc, 'footnote')) {
      const id = Number(fn.attrs.id);
      if (Number.isFinite(id) && id <= 0) continue;
      const text = normalizeText(findAllByLocal(fn, 't').map(getTextContent).join(''));
      if (text) {
        footnotes.push({ id: `fn-${footnotes.length + 1}`, kind: 'footnote', sectionIndex: 0, pageEstimate: 1, text });
      }
    }
  }

  const totalChars = blocks.reduce((acc, b) => acc + (b.type === 'table' ? b.table.markdown.length : (b.text?.length || 0)), 0);
  const finalPageCount = Math.max(pageEstimate, Math.max(1, Math.ceil(totalChars / 1800)));

  return {
    parser: 'hangulparse-native-docx@2.0.0',
    format: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pageCount: finalPageCount,
    warnings: [],
    metadata: {
      ...metadataBase,
      hwpVersion: null,
      sectionCount: 1,
      tableCount: tables.length,
      paragraphCount,
      footnoteCount: footnotes.length,
      linkCount: links.length,
    },
    blocks,
    tables,
    footnotes,
    links,
    equations: [],
    headersFooters,
  };
}

function colLettersToIndex(letters) {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseCellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/i.exec(String(ref || '').trim());
  if (!m) return null;
  return { col: colLettersToIndex(m[1].toUpperCase()), row: Number(m[2]) - 1 };
}

/**
 * Native pure-Node OOXML XLSX parser with strict memory/grid-size bounds and sparse compaction.
 */
export function parseXlsxBuffer(buf) {
  const zipFiles = readZip(buf);
  const wbBuf = zipFiles.get('xl/workbook.xml');
  if (!wbBuf) throw new Error('XLSX_MISSING_WORKBOOK_XML');

  const coreBuf = zipFiles.get('docProps/core.xml');
  const metadataBase = parseCorePropsMetadata(coreBuf ? coreBuf.toString('utf8') : null);

  const sharedStrings = [];
  const ssBuf = zipFiles.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssDoc = parseXml(ssBuf.toString('utf8'));
    for (const si of findAllByLocal(ssDoc, 'si')) {
      const tNodes = findAllByLocal(si, 't');
      sharedStrings.push(tNodes.map(getTextContent).join(''));
    }
  }

  const wbDoc = parseXml(wbBuf.toString('utf8'));
  const relsBuf = zipFiles.get('xl/_rels/workbook.xml.rels');
  const rels = parseDocxRels(relsBuf ? relsBuf.toString('utf8') : null);

  const sheets = [];
  for (const sh of findAllByLocal(wbDoc, 'sheet')) {
    const name = sh.attrs.name || `Sheet${sheets.length + 1}`;
    const rId = sh.attrs.id || sh.attrs['r:id'];
    const target = rId ? rels.get(rId) : null;
    const sheetPath = target
      ? (target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.?\//, '')}`)
      : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    if (zipFiles.has(sheetPath)) {
      sheets.push({ name, path: sheetPath });
    }
  }

  if (sheets.length === 0) {
    const sheetKeys = [...zipFiles.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort();
    sheetKeys.forEach((k, idx) => sheets.push({ name: `Sheet${idx + 1}`, path: k }));
  }

  const blocks = [];
  const tables = [];
  const warnings = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sh = sheets[sIdx];
    const shDoc = parseXml(zipFiles.get(sh.path).toString('utf8'));

    // First collect non-empty cells and raw coordinates without expanding huge blank ranges
    const rawCells = [];
    for (const rowNode of findAllByLocal(shDoc, 'row')) {
      const fallbackRow = Number(rowNode.attrs.r || 1) - 1;
      let fallbackCol = 0;
      for (const cNode of (rowNode.children || []).filter((c) => c.local === 'c')) {
        const parsedRef = parseCellRef(cNode.attrs.r);
        const row = parsedRef ? parsedRef.row : fallbackRow;
        const col = parsedRef ? parsedRef.col : fallbackCol;
        fallbackCol = col + 1;

        const t = cNode.attrs.t || '';
        let val = '';
        if (t === 's') {
          const vNode = findFirstByLocal(cNode, 'v');
          const idx = Number(vNode ? getTextContent(vNode) : -1);
          val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (t === 'inlineStr') {
          val = findAllByLocal(cNode, 't').map(getTextContent).join('');
        } else if (t === 'b') {
          const vNode = findFirstByLocal(cNode, 'v');
          val = getTextContent(vNode) === '1' ? 'TRUE' : 'FALSE';
        } else {
          const vNode = findFirstByLocal(cNode, 'v');
          val = vNode ? getTextContent(vNode) : '';
        }

        const text = normalizeText(val);
        if (!text) continue; // Ignore empty styled cells that inflate sparse sheets!
        rawCells.push({ row, col, text });
      }
    }

    if (rawCells.length === 0) continue;

    // Validate grid bounds BEFORE expanding merges or allocating 2D arrays (prevents sparse-sheet OOM)
    let minRow = Infinity;
    let maxRow = 0;
    let minCol = Infinity;
    let maxCol = 0;
    for (const c of rawCells) {
      if (c.row < minRow) minRow = c.row;
      if (c.row > maxRow) maxRow = c.row;
      if (c.col < minCol) minCol = c.col;
      if (c.col > maxCol) maxCol = c.col;
    }

    const spanRows = maxRow - minRow + 1;
    const spanCols = maxCol - minCol + 1;
    const denseGridCells = spanRows * spanCols;

    blocks.push({ type: 'heading', level: 2, text: sh.name, sectionIndex: sIdx, pageEstimate: sIdx + 1 });

    if (spanRows > MAX_XLSX_ROWS || spanCols > MAX_XLSX_COLS || denseGridCells > MAX_XLSX_GRID_CELLS) {
      // Sparse fallback: emit compact row/cell list instead of allocating a giant dense grid
      warnings.push(`XLSX_SHEET_${sIdx}_SPARSE_COMPACTION`);
      const sparseLines = rawCells.slice(0, 5000).map((c) => `R${c.row + 1}C${c.col + 1}: ${c.text}`);
      blocks.push({
        type: 'paragraph',
        text: sparseLines.join('\n'),
        sectionIndex: sIdx,
        pageEstimate: sIdx + 1,
      });
      continue;
    }

    // Parse mergeCells strictly within the validated bounding box
    const mergeSpans = new Map();
    const coveredByMerge = new Set();
    for (const mc of findAllByLocal(shDoc, 'mergeCell')) {
      const ref = mc.attrs.ref || '';
      const [startStr, endStr] = ref.split(':');
      const start = parseCellRef(startStr);
      const end = parseCellRef(endStr || startStr);
      if (!start || !end) continue;
      if (start.row < minRow || start.col < minCol || start.row > maxRow || start.col > maxCol) continue;
      const clampedEndRow = Math.min(maxRow, end.row);
      const clampedEndCol = Math.min(maxCol, end.col);
      const rowSpan = Math.max(1, clampedEndRow - start.row + 1);
      const colSpan = Math.max(1, clampedEndCol - start.col + 1);
      if (rowSpan * colSpan > 5000) continue; // Guard against pathological whole-sheet merges
      mergeSpans.set(`${start.row}:${start.col}`, { rowSpan, colSpan });
      for (let r = start.row; r <= clampedEndRow; r++) {
        for (let c = start.col; c <= clampedEndCol; c++) {
          if (r !== start.row || c !== start.col) coveredByMerge.add(`${r}:${c}`);
        }
      }
    }

    const cells = [];
    for (const c of rawCells) {
      if (coveredByMerge.has(`${c.row}:${c.col}`)) continue;
      const span = mergeSpans.get(`${c.row}:${c.col}`) || { rowSpan: 1, colSpan: 1 };
      cells.push({
        row: c.row - minRow,
        col: c.col - minCol,
        rowSpan: span.rowSpan,
        colSpan: span.colSpan,
        text: c.text,
      });
    }

    const structured = buildStructuredTable({
      tableId: `tbl-${tables.length + 1}`,
      sectionIndex: sIdx,
      pageEstimate: sIdx + 1,
      caption: sh.name,
      rowCount: spanRows,
      colCount: spanCols,
      cells,
    });
    if (structured.rowCount > 0) {
      tables.push(structured);
      blocks.push({
        type: 'table',
        tableId: structured.tableId,
        table: structured,
        sectionIndex: sIdx,
        pageEstimate: sIdx + 1,
      });
    }
  }

  return {
    parser: 'hangulparse-native-xlsx@2.0.0',
    format: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pageCount: Math.max(1, sheets.length),
    warnings,
    metadata: {
      ...metadataBase,
      hwpVersion: null,
      sectionCount: sheets.length,
      tableCount: tables.length,
      paragraphCount: 0,
      footnoteCount: 0,
    },
    blocks,
    tables,
    footnotes: [],
    links: [],
    equations: [],
    headersFooters: { headers: [], footers: [] },
  };
}

function unescapePdfLiteral(str) {
  return str
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\b/g, '\b')
    .replace(/\\f/g, '\f')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.alloc(bytes.length - 2);
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      swapped[i - 2] = bytes[i + 1];
      swapped[i - 1] = bytes[i];
    }
    return swapped.toString('utf16le');
  }
  return bytes.toString('latin1');
}

function extractTextFromPdfStream(streamStr) {
  const lines = [];
  const btBlocks = streamStr.match(/BT[\s\S]*?ET/g) || [streamStr];
  for (const blk of btBlocks) {
    const tokens = [];
    const re = /\[([\s\S]*?)\]\s*TJ|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj/g;
    let m;
    while ((m = re.exec(blk)) !== null) {
      if (m[1] !== undefined) {
        const arrRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>/g;
        let am;
        while ((am = arrRe.exec(m[1])) !== null) {
          if (am[1] !== undefined) tokens.push(unescapePdfLiteral(am[1]));
          else if (am[2] !== undefined) tokens.push(decodePdfHexString(am[2]));
        }
      } else if (m[2] !== undefined) {
        tokens.push(unescapePdfLiteral(m[2]));
      } else if (m[3] !== undefined) {
        tokens.push(decodePdfHexString(m[3]));
      }
    }
    const line = normalizeText(tokens.join(''));
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

function extractPdfPureNode(buf) {
  const latin = buf.toString('latin1');
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches ? pageMatches.length : 1);

  const infoMeta = { title: null, author: null, subject: null, keywords: null, created: null, modified: null };
  const pickInfo = (key) => {
    const m = new RegExp(`\\/${key}\\s*(?:\\(([^()\\\\]*(?:\\\\.[^()\\\\]*)*)\\)|<([0-9A-Fa-f\\s]+)>)`).exec(latin);
    if (!m) return null;
    const raw = m[1] !== undefined ? unescapePdfLiteral(m[1]) : decodePdfHexString(m[2]);
    return normalizeText(raw) || null;
  };
  infoMeta.title = pickInfo('Title');
  infoMeta.author = pickInfo('Author');
  infoMeta.subject = pickInfo('Subject');

  const streamTexts = [];
  let pos = 0;
  while (pos < buf.length) {
    const streamIdx = buf.indexOf('stream', pos, 'latin1');
    if (streamIdx === -1) break;
    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    const endIdx = buf.indexOf('endstream', dataStart, 'latin1');
    if (endIdx === -1) break;

    const dictSlice = latin.slice(Math.max(0, streamIdx - 300), streamIdx);
    const rawStream = buf.subarray(dataStart, endIdx);
    let contentStr = null;

    if (/\/FlateDecode\b/.test(dictSlice)) {
      try {
        contentStr = zlib.inflateSync(rawStream).toString('latin1');
      } catch {
        try {
          contentStr = zlib.inflateRawSync(rawStream).toString('latin1');
        } catch {
          contentStr = null;
        }
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/JBIG2Decode|\/CCITTFaxDecode/.test(dictSlice)) {
      contentStr = rawStream.toString('latin1');
    }

    if (contentStr && contentStr.includes('BT') && (contentStr.includes('Tj') || contentStr.includes('TJ'))) {
      const txt = extractTextFromPdfStream(contentStr);
      if (txt) streamTexts.push(txt);
    }

    pos = endIdx + 9;
  }

  return { streamTexts, pageCount, metadata: infoMeta };
}

function buildBlocksFromPages(pagesEntries, tablesOut) {
  const blocks = [];
  let paragraphCount = 0;

  for (const { text: pageRaw, pageNumber } of pagesEntries) {
    if (!pageRaw || !pageRaw.trim()) continue; // Preserve interior blank page numbering!
    const lines = pageRaw.replace(/\r\n/g, '\n').split('\n');

    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        i++;
        continue;
      }

      const splitCols = (ln) => ln.trim().split(/\s{2,}|\t+/).map((s) => s.trim()).filter(Boolean);
      const firstCols = splitCols(lines[i]);
      if (firstCols.length >= 2) {
        const tableRows = [firstCols];
        let j = i + 1;
        while (j < lines.length) {
          const nextTrim = lines[j].trim();
          if (!nextTrim) break;
          const cols = splitCols(lines[j]);
          if (cols.length >= 2 && Math.abs(cols.length - firstCols.length) <= 1) {
            tableRows.push(cols);
            j++;
          } else {
            break;
          }
        }
        if (tableRows.length >= 2) {
          const maxCols = Math.max(...tableRows.map((r) => r.length));
          const cells = [];
          tableRows.forEach((rowArr, rIdx) => {
            for (let cIdx = 0; cIdx < maxCols; cIdx++) {
              cells.push({ row: rIdx, col: cIdx, rowSpan: 1, colSpan: 1, text: rowArr[cIdx] || '' });
            }
          });
          const structured = buildStructuredTable({
            tableId: `tbl-${tablesOut.length + 1}`,
            sectionIndex: 0,
            pageEstimate: pageNumber,
            rowCount: tableRows.length,
            colCount: maxCols,
            cells,
          });
          if (structured.rowCount > 0) {
            tablesOut.push(structured);
            blocks.push({
              type: 'table',
              tableId: structured.tableId,
              table: structured,
              sectionIndex: 0,
              pageEstimate: pageNumber,
            });
          }
          i = j;
          continue;
        }
      }

      const paraLines = [trimmed];
      let j = i + 1;
      while (j < lines.length && lines[j].trim() && splitCols(lines[j]).length < 2) {
        paraLines.push(lines[j].trim());
        j++;
      }
      const text = normalizeText(paraLines.join(' '));
      if (text) {
        paragraphCount++;
        const level = detectHeadingLevel({ text });
        if (level) {
          blocks.push({ type: 'heading', level, text, sectionIndex: 0, pageEstimate: pageNumber });
        } else {
          blocks.push({ type: 'paragraph', text, sectionIndex: 0, pageEstimate: pageNumber });
        }
      }
      i = j;
    }
  }

  return { blocks, paragraphCount };
}

/**
 * Non-blocking async dual-path PDF parser:
 * 1) Uses poppler-utils (`pdftotext -layout` + `pdfinfo`) asynchronously so Standby event loop never stalls.
 * 2) Falls back to pure-Node FlateDecode PDF content-stream parser without misreporting multi-page citations.
 */
export async function parsePdfBuffer(buf, { timeoutMs = 20_000 } = {}) {
  const warnings = [];
  let tmpDir = null;
  let pagesEntries = null;
  let pageCount = 1;
  let parserName = 'hangulparse-native-pdf@2.0.0';
  const metadata = { title: null, author: null, subject: null, keywords: null, created: null, modified: null };

  // 1. Try poppler-utils asynchronously (never blocks Node event loop in Standby!)
  try {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hangulparse-pdf-'));
    const inFile = path.join(tmpDir, 'doc.pdf');
    await fs.writeFile(inFile, buf);

    const { stdout } = await execFileAsync('pdftotext', ['-layout', '-enc', 'UTF-8', inFile, '-'], {
      timeout: timeoutMs,
      maxBuffer: 40 * 1024 * 1024,
      encoding: 'utf8',
    });

    if (stdout && stdout.trim().length > 0) {
      parserName = 'hangulparse-poppler-pdf@2.0.0';
      // Preserve interior empty pages (e.g. blank cover / image-only pages) while dropping only the trailing \f slot
      const rawPages = stdout.split('\f');
      if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === '') {
        rawPages.pop();
      }
      pagesEntries = rawPages.map((text, idx) => ({ text: text.trim(), pageNumber: idx + 1 }));
      pageCount = Math.max(1, pagesEntries.length);

      try {
        const infoRes = await execFileAsync('pdfinfo', [inFile], { timeout: 5000, encoding: 'utf8' });
        if (infoRes.stdout) {
          for (const line of infoRes.stdout.split('\n')) {
            const m = /^([^:]+):\s*(.+)$/.exec(line);
            if (!m) continue;
            const k = m[1].trim().toLowerCase();
            const v = m[2].trim();
            if (k === 'title') metadata.title = v;
            else if (k === 'author') metadata.author = v;
            else if (k === 'subject') metadata.subject = v;
            else if (k === 'keywords') metadata.keywords = v;
            else if (k === 'creationdate') metadata.created = v;
            else if (k === 'moddate') metadata.modified = v;
            else if (k === 'pages' && Number(v) > 0) pageCount = Number(v);
          }
        }
      } catch {
        // pdfinfo optional
      }
    }
  } catch {
    // Fall through to pure-Node PDF extractor
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 2. Pure-Node PDF fallback
  if (!pagesEntries || pagesEntries.length === 0) {
    const pure = extractPdfPureNode(buf);
    if (pure.streamTexts.length > 0) {
      pageCount = pure.pageCount;
      Object.assign(metadata, pure.metadata);
      warnings.push('PDF_PURE_NODE_FALLBACK');
      if (pure.streamTexts.length === pure.pageCount) {
        pagesEntries = pure.streamTexts.map((text, idx) => ({ text, pageNumber: idx + 1 }));
      } else if (pure.pageCount === 1) {
        pagesEntries = [{ text: pure.streamTexts.join('\n\n'), pageNumber: 1 }];
      } else {
        // Multi-page PDF where stream->page mapping is ambiguous: mark pageEstimate null (unknown) rather than misreporting page 1
        warnings.push('PDF_PAGE_POSITIONS_UNAVAILABLE');
        pagesEntries = [{ text: pure.streamTexts.join('\n\n'), pageNumber: null }];
      }
    } else {
      const err = new Error('PDF_TEXT_LAYER_EMPTY_OR_SCANNED_IMAGE');
      err.code = 'PDF_EMPTY_TEXT_LAYER';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
  }

  const tables = [];
  const { blocks, paragraphCount } = buildBlocksFromPages(pagesEntries, tables);

  return {
    parser: parserName,
    format: 'pdf',
    mimeType: 'application/pdf',
    pageCount,
    warnings,
    metadata: {
      ...metadata,
      hwpVersion: null,
      sectionCount: pagesEntries.length,
      tableCount: tables.length,
      paragraphCount,
      footnoteCount: 0,
    },
    blocks,
    tables,
    footnotes: [],
    links: [],
    equations: [],
    headersFooters: { headers: [], footers: [] },
  };
}
