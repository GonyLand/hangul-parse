// @summary: Native zero-dependency DOCX, XLSX, and dual-path PDF (poppler pdftotext + pure-Node stream) parsers for HangulParse v2.0 | last-verified: 2026-12-15
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { readZip } from './zip.mjs';
import { parseXml, findAllByLocal, findFirstByLocal, getTextContent } from './xml.mjs';
import { normalizeText, detectHeadingLevel, buildStructuredTable } from './markdown-utils.mjs';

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

function extractDocxTable(tblNode, { tableIndex, rels, links, tables, parentTableId = null }) {
  const trNodes = (tblNode.children || []).filter((c) => c.local === 'tr');
  const rawRows = [];
  const activeVmerge = new Map(); // colIdx -> cellObj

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
      for (const child of tc.children || []) {
        if (child.local === 'p') {
          const { text } = extractDocxParagraph(child, rels, links);
          if (text) cellTexts.push(text);
        } else if (child.local === 'tbl') {
          const nested = extractDocxTable(child, {
            tableIndex: tables.length + 1,
            rels,
            links,
            tables,
            parentTableId: `tbl-${tableIndex}`,
          });
          if (nested.rowCount > 0) {
            tables.push(nested);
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

  return buildStructuredTable({
    tableId: `tbl-${tableIndex}`,
    sectionIndex: 0,
    pageEstimate: 1,
    rowCount: trNodes.length,
    colCount: 0,
    cells: rawRows,
    parentTableId,
    isNested: Boolean(parentTableId),
  });
}

/**
 * Native pure-Node OOXML DOCX parser (headings, merged-cell tables, nested tables, hyperlinks, metadata).
 */
export function parseDocxBuffer(buf) {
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
  let pageEstimate = 1;
  let paragraphCount = 0;

  for (const child of body.children || []) {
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
      const structured = extractDocxTable(child, {
        tableIndex: tables.length + 1,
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
      }
    }
  }

  // Footnotes (word/footnotes.xml)
  const fnBuf = zipFiles.get('word/footnotes.xml');
  if (fnBuf) {
    const fnDoc = parseXml(fnBuf.toString('utf8'));
    for (const fn of findAllByLocal(fnDoc, 'footnote')) {
      const id = Number(fn.attrs.id);
      if (Number.isFinite(id) && id <= 0) continue; // skip separator/continuation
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
    headersFooters: { headers: [], footers: [] },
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
 * Native pure-Node OOXML XLSX parser (sharedStrings, merged cells, multi-sheet Markdown/HTML/CSV tables).
 */
export function parseXlsxBuffer(buf) {
  const zipFiles = readZip(buf);
  const wbBuf = zipFiles.get('xl/workbook.xml');
  if (!wbBuf) throw new Error('XLSX_MISSING_WORKBOOK_XML');

  const coreBuf = zipFiles.get('docProps/core.xml');
  const metadataBase = parseCorePropsMetadata(coreBuf ? coreBuf.toString('utf8') : null);

  // Shared strings
  const sharedStrings = [];
  const ssBuf = zipFiles.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssDoc = parseXml(ssBuf.toString('utf8'));
    for (const si of findAllByLocal(ssDoc, 'si')) {
      const tNodes = findAllByLocal(si, 't');
      sharedStrings.push(tNodes.map(getTextContent).join(''));
    }
  }

  // Sheet names from workbook.xml + rels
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

  // Fallback scan if workbook rels differed
  if (sheets.length === 0) {
    const sheetKeys = [...zipFiles.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort();
    sheetKeys.forEach((k, idx) => sheets.push({ name: `Sheet${idx + 1}`, path: k }));
  }

  const blocks = [];
  const tables = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sh = sheets[sIdx];
    const shDoc = parseXml(zipFiles.get(sh.path).toString('utf8'));

    // Parse mergeCells map
    const mergeSpans = new Map(); // "r:c" -> { rowSpan, colSpan }
    const coveredByMerge = new Set();
    for (const mc of findAllByLocal(shDoc, 'mergeCell')) {
      const ref = mc.attrs.ref || '';
      const [startStr, endStr] = ref.split(':');
      const start = parseCellRef(startStr);
      const end = parseCellRef(endStr || startStr);
      if (start && end) {
        const rowSpan = Math.max(1, end.row - start.row + 1);
        const colSpan = Math.max(1, end.col - start.col + 1);
        mergeSpans.set(`${start.row}:${start.col}`, { rowSpan, colSpan });
        for (let r = start.row; r <= end.row; r++) {
          for (let c = start.col; c <= end.col; c++) {
            if (r !== start.row || c !== start.col) coveredByMerge.add(`${r}:${c}`);
          }
        }
      }
    }

    const cells = [];
    for (const rowNode of findAllByLocal(shDoc, 'row')) {
      const fallbackRow = Number(rowNode.attrs.r || 1) - 1;
      let fallbackCol = 0;
      for (const cNode of (rowNode.children || []).filter((c) => c.local === 'c')) {
        const parsedRef = parseCellRef(cNode.attrs.r);
        const row = parsedRef ? parsedRef.row : fallbackRow;
        const col = parsedRef ? parsedRef.col : fallbackCol;
        fallbackCol = col + 1;
        if (coveredByMerge.has(`${row}:${col}`)) continue;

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

        const span = mergeSpans.get(`${row}:${col}`) || { rowSpan: 1, colSpan: 1 };
        cells.push({ row, col, rowSpan: span.rowSpan, colSpan: span.colSpan, text: normalizeText(val) });
      }
    }

    if (cells.length > 0) {
      blocks.push({ type: 'heading', level: 2, text: sh.name, sectionIndex: sIdx, pageEstimate: sIdx + 1 });
      const structured = buildStructuredTable({
        tableId: `tbl-${tables.length + 1}`,
        sectionIndex: sIdx,
        pageEstimate: sIdx + 1,
        caption: sh.name,
        rowCount: 0,
        colCount: 0,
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
  }

  return {
    parser: 'hangulparse-native-xlsx@2.0.0',
    format: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pageCount: Math.max(1, sheets.length),
    warnings: [],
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
    // UTF-16BE with BOM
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
    // Match TJ arrays [(...) -20 (...)] TJ or single (...) Tj or <hex> Tj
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

  const chunks = [];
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
      if (txt) chunks.push(txt);
    }

    pos = endIdx + 9;
  }

  return { text: chunks.join('\n\n'), pageCount, metadata: infoMeta };
}

function buildBlocksFromPages(pagesText, tablesOut) {
  const blocks = [];
  let paragraphCount = 0;

  pagesText.forEach((pageRaw, pIdx) => {
    const pageNum = pIdx + 1;
    const lines = pageRaw.replace(/\r\n/g, '\n').split('\n');

    // Detect simple multi-column aligned table blocks (3+ consecutive lines with 2+ multi-space columns)
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        i++;
        continue;
      }

      // Check if a run of >=2 lines splits into consistent >=2 columns separated by 2+ spaces or tabs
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
            pageEstimate: pageNum,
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
              pageEstimate: pageNum,
            });
          }
          i = j;
          continue;
        }
      }

      // Accumulate normal paragraph lines until blank line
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
          blocks.push({ type: 'heading', level, text, sectionIndex: 0, pageEstimate: pageNum });
        } else {
          blocks.push({ type: 'paragraph', text, sectionIndex: 0, pageEstimate: pageNum });
        }
      }
      i = j;
    }
  });

  return { blocks, paragraphCount };
}

/**
 * Dual-path PDF parser:
 * 1) Uses poppler-utils (`pdftotext -layout` + `pdfinfo`) when available (high-accuracy Korean/CJK/table layout)
 * 2) Falls back to pure-Node FlateDecode PDF content-stream parser for zero-dependency environments.
 */
export function parsePdfBuffer(buf, { timeoutMs = 20_000 } = {}) {
  const warnings = [];
  let tmpDir = null;
  let pagesText = null;
  let pageCount = 1;
  let parserName = 'hangulparse-native-pdf@2.0.0';
  const metadata = { title: null, author: null, subject: null, keywords: null, created: null, modified: null };

  // 1. Try poppler-utils pdftotext + pdfinfo
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangulparse-pdf-'));
    const inFile = path.join(tmpDir, 'doc.pdf');
    fs.writeFileSync(inFile, buf);

    const pdftotext = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', inFile, '-'], {
      timeout: timeoutMs,
      maxBuffer: 40 * 1024 * 1024,
      encoding: 'utf8',
    });

    if (!pdftotext.error && pdftotext.status === 0 && pdftotext.stdout && pdftotext.stdout.trim().length > 0) {
      parserName = 'hangulparse-poppler-pdf@2.0.0';
      pagesText = pdftotext.stdout.split('\f').map((p) => p.trim()).filter(Boolean);
      pageCount = Math.max(1, pagesText.length);

      const pdfinfo = spawnSync('pdfinfo', [inFile], { timeout: 5000, encoding: 'utf8' });
      if (!pdfinfo.error && pdfinfo.status === 0 && pdfinfo.stdout) {
        for (const line of pdfinfo.stdout.split('\n')) {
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
    }
  } catch {
    // Fall through to pure-Node PDF extractor
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  // 2. Pure-Node PDF fallback
  if (!pagesText || pagesText.length === 0) {
    const pure = extractPdfPureNode(buf);
    if (pure.text && pure.text.trim().length > 0) {
      pagesText = [pure.text];
      pageCount = pure.pageCount;
      Object.assign(metadata, pure.metadata);
      warnings.push('PDF_PURE_NODE_FALLBACK');
    } else {
      const err = new Error('PDF_TEXT_LAYER_EMPTY_OR_SCANNED_IMAGE');
      err.code = 'PDF_EMPTY_TEXT_LAYER';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
  }

  const tables = [];
  const { blocks, paragraphCount } = buildBlocksFromPages(pagesText, tables);

  return {
    parser: parserName,
    format: 'pdf',
    mimeType: 'application/pdf',
    pageCount,
    warnings,
    metadata: {
      ...metadata,
      hwpVersion: null,
      sectionCount: pagesText.length,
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
