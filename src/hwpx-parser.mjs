// @summary: Native KS X 6101 (OWPML) HWPX parser preserving headings, recursive nested & merged-cell tables, equations, hyperlinks, textboxes, footnotes, and headers/footers | last-verified: 2026-12-15
import { readZip } from './zip.mjs';
import { parseXml, findAllByLocal, findFirstByLocal, getTextContent } from './xml.mjs';
import { normalizeText, detectHeadingLevel, buildStructuredTable } from './markdown-utils.mjs';

function parseHeaderStyles(headerXmlStr) {
  const styles = new Map();
  const charProps = new Map();
  const paraProps = new Map();

  if (!headerXmlStr) return { styles, charProps, paraProps };
  const doc = parseXml(headerXmlStr);

  for (const cp of findAllByLocal(doc, 'charPr')) {
    const id = cp.attrs.id;
    const heightRaw = Number(cp.attrs.height);
    const fontSizePt = Number.isFinite(heightRaw) && heightRaw > 0 ? heightRaw / 100 : null;
    const isBold = Boolean(findFirstByLocal(cp, 'bold')) || cp.attrs.bold === '1' || cp.attrs.bold === 'true';
    if (id !== undefined) charProps.set(String(id), { fontSizePt, isBold });
  }

  for (const pp of findAllByLocal(doc, 'paraPr')) {
    const id = pp.attrs.id;
    const headingNode = findFirstByLocal(pp, 'heading');
    let outlineLevel = null;
    if (headingNode && (headingNode.attrs.type === 'OUTLINE' || headingNode.attrs.level !== undefined)) {
      const lvl = Number(headingNode.attrs.level);
      if (Number.isFinite(lvl) && lvl >= 0) outlineLevel = lvl + 1;
    }
    if (id !== undefined) paraProps.set(String(id), { outlineLevel });
  }

  for (const st of findAllByLocal(doc, 'style')) {
    const id = st.attrs.id;
    if (id !== undefined) {
      styles.set(String(id), {
        name: st.attrs.name || '',
        engName: st.attrs.engName || '',
        paraPrIDRef: st.attrs.paraPrIDRef !== undefined ? String(st.attrs.paraPrIDRef) : null,
        charPrIDRef: st.attrs.charPrIDRef !== undefined ? String(st.attrs.charPrIDRef) : null,
      });
    }
  }

  return { styles, charProps, paraProps };
}

function parseHpfMetadata(hpfXmlStr) {
  const meta = { title: null, subject: null, author: null, keywords: null, created: null, modified: null };
  if (!hpfXmlStr) return meta;
  const doc = parseXml(hpfXmlStr);
  const metaNode = findFirstByLocal(doc, 'metadata');
  if (!metaNode) return meta;

  const titleNode = findFirstByLocal(metaNode, 'title');
  if (titleNode) meta.title = normalizeText(getTextContent(titleNode)) || null;

  for (const m of findAllByLocal(metaNode, 'meta')) {
    const name = String(m.attrs.name || '').toLowerCase();
    const val = normalizeText(getTextContent(m));
    if (!val) continue;
    if (name === 'creator' || name === 'author') meta.author = val;
    if (name === 'subject') meta.subject = val;
    if (name === 'keyword' || name === 'keywords') meta.keywords = val;
    if (name === 'createddate' || name === 'created') meta.created = val;
    if (name === 'modifieddate' || name === 'modified') meta.modified = val;
  }
  return meta;
}

/**
 * Find direct top-level `tbl` descendants of a node WITHOUT descending inside another `tbl`.
 */
function findDirectTables(rootNode) {
  const found = [];
  function walk(node) {
    if (!node || !node.children) return;
    for (const ch of node.children) {
      if (ch.local === 'tbl') {
        found.push(ch);
      } else {
        walk(ch);
      }
    }
  }
  walk(rootNode);
  return found;
}

function extractPlainTextFromP(pNode, equations = null, sectionIndex = 0, pageEstimate = 1) {
  const parts = [];
  function walk(node) {
    if (!node) return;
    if (node.local === 'tbl') return;
    if (node.local === 'equation') {
      const scriptNode = findFirstByLocal(node, 'script');
      const script = normalizeText(scriptNode ? getTextContent(scriptNode) : getTextContent(node));
      if (script) {
        if (equations) equations.push({ id: `eq-${equations.length + 1}`, script, sectionIndex, pageEstimate });
        parts.push(`$${script}$`);
      }
      return;
    }
    if (node.local === 't') {
      for (const ch of node.children) {
        if (ch.local === '#text') parts.push(ch.text);
        else if (ch.local === 'lineBreak') parts.push('\n');
        else if (ch.local === 'tab') parts.push(' ');
        else if (ch.local === 'fwSpace' || ch.local === 'nbSpace') parts.push(' ');
        else parts.push(getTextContent(ch));
      }
      return;
    }
    if (node.local === 'lineBreak') {
      parts.push('\n');
      return;
    }
    for (const ch of node.children || []) walk(ch);
  }
  walk(pNode);
  return normalizeText(parts.join(''));
}

function extractParagraphTextAndNotes(pNode, { footnotes, equations, links, headersFooters, includeHeadersFooters, sectionIndex, pageEstimate }) {
  const parts = [];
  let dominantCharPrId = null;
  let activeHyperlinkUrl = null;
  let activeHyperlinkParts = [];

  const pushText = (s) => {
    if (activeHyperlinkUrl) activeHyperlinkParts.push(s);
    else parts.push(s);
  };

  function walk(node) {
    if (!node) return;
    if (node.local === '#text') return;
    if (node.local === 'tbl') return;

    if (node.local === 'footNote' || node.local === 'endNote') {
      const noteText = normalizeText(
        findAllByLocal(node, 'p')
          .map((np) => extractPlainTextFromP(np, equations, sectionIndex, pageEstimate))
          .filter(Boolean)
          .join(' ')
      );
      if (noteText) {
        const noteId = `fn-${footnotes.length + 1}`;
        footnotes.push({
          id: noteId,
          kind: node.local === 'endNote' ? 'endnote' : 'footnote',
          sectionIndex,
          pageEstimate,
          text: noteText,
        });
        pushText(`[^${footnotes.length}]`);
      }
      return;
    }

    if (node.local === 'header' || node.local === 'footer') {
      const hfText = normalizeText(
        findAllByLocal(node, 'p')
          .map((np) => extractPlainTextFromP(np))
          .filter(Boolean)
          .join(' ')
      );
      if (hfText) {
        if (node.local === 'header') headersFooters.headers.push(hfText);
        else headersFooters.footers.push(hfText);
        if (includeHeadersFooters) {
          pushText(`[${node.local.toUpperCase()}] ${hfText}`);
        }
      }
      return;
    }

    if (node.local === 'equation') {
      const scriptNode = findFirstByLocal(node, 'script');
      const script = normalizeText(scriptNode ? getTextContent(scriptNode) : getTextContent(node));
      if (script) {
        equations.push({ id: `eq-${equations.length + 1}`, script, sectionIndex, pageEstimate });
        pushText(`$${script}$`);
      }
      return;
    }

    if (node.local === 'fieldBegin' && String(node.attrs.type || '').toUpperCase() === 'HYPERLINK') {
      const params = findAllByLocal(node, 'stringParam');
      const pathParam = params.find((p) => /^(path|command|url)$/i.test(p.attrs.name || ''));
      const rawUrl = pathParam ? normalizeText(getTextContent(pathParam)) : '';
      const m = /https?:\/\/[^\s;"'<>|]+/i.exec(rawUrl);
      if (m) {
        activeHyperlinkUrl = m[0].replace(/\\;.*$/, '');
        activeHyperlinkParts = [];
      }
      return;
    }

    if (node.local === 'fieldEnd' && activeHyperlinkUrl) {
      const label = normalizeText(activeHyperlinkParts.join(''));
      links.push({ text: label || activeHyperlinkUrl, url: activeHyperlinkUrl, sectionIndex, pageEstimate });
      parts.push(label ? `[${label}](${activeHyperlinkUrl})` : activeHyperlinkUrl);
      activeHyperlinkUrl = null;
      activeHyperlinkParts = [];
      return;
    }

    // TextBoxes / callout shapes (hp:drawText -> hp:subList -> hp:p)
    if (node.local === 'drawText') {
      const boxParas = findAllByLocal(node, 'p')
        .map((bp) => extractPlainTextFromP(bp, equations, sectionIndex, pageEstimate))
        .filter(Boolean);
      if (boxParas.length > 0) {
        pushText(boxParas.join('\n'));
      }
      return;
    }

    if (node.local === 'run') {
      if (dominantCharPrId === null && node.attrs.charPrIDRef !== undefined) {
        dominantCharPrId = String(node.attrs.charPrIDRef);
      }
    }

    if (node.local === 't') {
      for (const ch of node.children) {
        if (ch.local === '#text') pushText(ch.text);
        else if (ch.local === 'lineBreak') pushText('\n');
        else if (ch.local === 'tab') pushText('\t');
        else if (ch.local === 'fwSpace' || ch.local === 'nbSpace') pushText(' ');
        else pushText(getTextContent(ch));
      }
      return;
    }

    if (node.local === 'lineBreak') {
      pushText('\n');
      return;
    }
    if (node.local === 'tab') {
      pushText('\t');
      return;
    }

    for (const ch of node.children || []) {
      walk(ch);
    }
  }

  walk(pNode);

  // Flush unclosed hyperlink if fieldEnd was in a sibling paragraph
  if (activeHyperlinkUrl) {
    const label = normalizeText(activeHyperlinkParts.join(''));
    links.push({ text: label || activeHyperlinkUrl, url: activeHyperlinkUrl, sectionIndex, pageEstimate });
    parts.push(label ? `[${label}](${activeHyperlinkUrl})` : activeHyperlinkUrl);
  }

  return {
    text: normalizeText(parts.join('')),
    charPrIDRef: dominantCharPrId,
  };
}

function extractTableNode(tblNode, { tableSeqRef, tablesOut, equations, sectionIndex, pageEstimate, parentTableId = null }) {
  tableSeqRef.count += 1;
  const currentTableId = `tbl-${tableSeqRef.count}`;

  const rowCount = Number(tblNode.attrs.rowCnt || 0);
  const colCount = Number(tblNode.attrs.colCnt || 0);
  const captionNode = findFirstByLocal(tblNode, 'caption');
  const caption = captionNode
    ? normalizeText(findAllByLocal(captionNode, 'p').map((p) => extractPlainTextFromP(p)).filter(Boolean).join(' '))
    : null;

  const cells = [];
  const trNodes = (tblNode.children || []).filter((c) => c.local === 'tr');
  let fallbackRow = 0;

  for (const tr of trNodes) {
    const tcNodes = (tr.children || []).filter((c) => c.local === 'tc');
    let fallbackCol = 0;
    for (const tc of tcNodes) {
      const addrNode = findFirstByLocal(tc, 'cellAddr');
      const spanNode = findFirstByLocal(tc, 'cellSpan');
      const col = addrNode && addrNode.attrs.colAddr !== undefined ? Number(addrNode.attrs.colAddr) : fallbackCol;
      const row = addrNode && addrNode.attrs.rowAddr !== undefined ? Number(addrNode.attrs.rowAddr) : fallbackRow;
      const colSpan = spanNode && spanNode.attrs.colSpan !== undefined ? Number(spanNode.attrs.colSpan) : 1;
      const rowSpan = spanNode && spanNode.attrs.rowSpan !== undefined ? Number(spanNode.attrs.rowSpan) : 1;

      const subList = findFirstByLocal(tc, 'subList') || tc;
      const cellParagraphs = [];

      for (const ch of (subList.children || [])) {
        if (ch.local !== 'p') continue;
        const pText = extractPlainTextFromP(ch, equations, sectionIndex, pageEstimate);
        if (pText) cellParagraphs.push(pText);

        // Recursively extract nested tables inside this cell!
        const childTables = findDirectTables(ch);
        for (const nestedTbl of childTables) {
          const nestedStruct = extractTableNode(nestedTbl, {
            tableSeqRef,
            tablesOut,
            equations,
            sectionIndex,
            pageEstimate,
            parentTableId: currentTableId,
          });
          if (nestedStruct.rowCount > 0) {
            tablesOut.push(nestedStruct);
            const summary = nestedStruct.headers.filter(Boolean).slice(0, 4).join(' | ');
            cellParagraphs.push(`[Nested Table ${nestedStruct.tableId}: ${summary || `${nestedStruct.rowCount}x${nestedStruct.colCount}`}]`);
          }
        }
      }

      cells.push({
        row,
        col,
        rowSpan,
        colSpan,
        text: cellParagraphs.join('\n'),
      });
      fallbackCol = col + colSpan;
    }
    fallbackRow++;
  }

  return buildStructuredTable({
    tableId: currentTableId,
    sectionIndex,
    pageEstimate,
    caption,
    rowCount,
    colCount,
    cells,
    parentTableId,
    isNested: Boolean(parentTableId),
  });
}

/**
 * Parse a KS X 6101 / OWPML HWPX buffer into structured blocks, tables (including nested), footnotes, equations, links, and metadata.
 */
export function parseHwpxBuffer(buf, { includeHeadersFooters = false } = {}) {
  const zipFiles = readZip(buf);

  const warnings = [];
  const headerBuf = zipFiles.get('Contents/header.xml');
  const hpfBuf = zipFiles.get('Contents/content.hpf');
  const versionBuf = zipFiles.get('version.xml');

  const styleInfo = parseHeaderStyles(headerBuf ? headerBuf.toString('utf8') : null);
  const metadata = parseHpfMetadata(hpfBuf ? hpfBuf.toString('utf8') : null);

  let hwpVersion = 'HWPX';
  if (versionBuf) {
    const vDoc = parseXml(versionBuf.toString('utf8'));
    const hv = findFirstByLocal(vDoc, 'HCFVersion');
    if (hv) {
      const maj = hv.attrs.major || '5';
      const min = hv.attrs.minor || '0';
      const mic = hv.attrs.micro || '0';
      hwpVersion = `HWPX-${maj}.${min}.${mic}`;
    }
  }

  const sectionNames = [...zipFiles.keys()]
    .filter((k) => /^Contents\/section\d+\.xml$/i.test(k))
    .sort((a, b) => Number(/section(\d+)/i.exec(a)?.[1] || 0) - Number(/section(\d+)/i.exec(b)?.[1] || 0));

  if (sectionNames.length === 0) {
    throw new Error('HWPX_NO_SECTIONS_FOUND');
  }

  const blocks = [];
  const tables = [];
  const footnotes = [];
  const equations = [];
  const links = [];
  const headersFooters = { headers: [], footers: [] };
  const tableSeqRef = { count: 0 };
  let pageEstimate = 1;
  let paragraphCount = 0;

  for (let sIdx = 0; sIdx < sectionNames.length; sIdx++) {
    if (sIdx > 0) pageEstimate++;
    const secXml = zipFiles.get(sectionNames[sIdx]).toString('utf8');
    const secDoc = parseXml(secXml);
    const secRoot = findFirstByLocal(secDoc, 'sec') || secDoc;

    const topParagraphs = (secRoot.children || []).filter((c) => c.local === 'p');

    for (const pNode of topParagraphs) {
      if (pNode.attrs.pageBreak === '1' || pNode.attrs.pageBreak === 'true') {
        pageEstimate++;
      }

      const styleId = pNode.attrs.styleIDRef !== undefined ? String(pNode.attrs.styleIDRef) : null;
      const paraPrId = pNode.attrs.paraPrIDRef !== undefined ? String(pNode.attrs.paraPrIDRef) : null;
      const styleObj = styleId ? styleInfo.styles.get(styleId) : null;
      const ppObj = paraPrId
        ? styleInfo.paraProps.get(paraPrId)
        : styleObj?.paraPrIDRef
          ? styleInfo.paraProps.get(styleObj.paraPrIDRef)
          : null;

      const { text, charPrIDRef } = extractParagraphTextAndNotes(pNode, {
        footnotes,
        equations,
        links,
        headersFooters,
        includeHeadersFooters,
        sectionIndex: sIdx,
        pageEstimate,
      });

      const cpObj = charPrIDRef
        ? styleInfo.charProps.get(charPrIDRef)
        : styleObj?.charPrIDRef
          ? styleInfo.charProps.get(styleObj.charPrIDRef)
          : null;

      if (text) {
        paragraphCount++;
        const level = detectHeadingLevel({
          text,
          outlineLevel: ppObj?.outlineLevel ?? null,
          styleName: styleObj?.name || styleObj?.engName || '',
          fontSizePt: cpObj?.fontSizePt ?? null,
          isBold: Boolean(cpObj?.isBold),
        });

        if (level) {
          blocks.push({ type: 'heading', level, text, sectionIndex: sIdx, pageEstimate });
        } else {
          blocks.push({ type: 'paragraph', text, sectionIndex: sIdx, pageEstimate });
        }
      }

      // Extract ONLY direct tables inside this paragraph (nested tables are extracted recursively inside extractTableNode!)
      const directTables = findDirectTables(pNode);
      for (const tblNode of directTables) {
        const nestedBefore = tables.length;
        const structured = extractTableNode(tblNode, {
          tableSeqRef,
          tablesOut: tables,
          equations,
          sectionIndex: sIdx,
          pageEstimate,
        });
        const nestedAdded = tables.slice(nestedBefore);
        if (structured.rowCount > 0) {
          tables.push(structured);
          blocks.push({
            type: 'table',
            tableId: structured.tableId,
            table: structured,
            sectionIndex: sIdx,
            pageEstimate,
          });
          // Emit nested tables as blocks after parent so Markdown & RAG preserve all nested rows + tableIds
          for (const nestedStruct of nestedAdded) {
            blocks.push({
              type: 'table',
              tableId: nestedStruct.tableId,
              table: nestedStruct,
              sectionIndex: sIdx,
              pageEstimate,
            });
          }
        }
      }
    }
  }

  if (blocks.length === 0 && zipFiles.has('Preview/PrvText.txt')) {
    const prv = normalizeText(zipFiles.get('Preview/PrvText.txt').toString('utf8'));
    if (prv) {
      warnings.push('FALLBACK_TO_PREVIEW_TEXT');
      blocks.push({ type: 'paragraph', text: prv, sectionIndex: 0, pageEstimate: 1 });
      paragraphCount = 1;
    }
  }

  const totalChars = blocks.reduce((acc, b) => acc + (b.type === 'table' ? b.table.markdown.length : (b.text?.length || 0)), 0);
  const heuristicPages = Math.max(1, Math.ceil(totalChars / 1800));
  const finalPageCount = Math.max(pageEstimate, heuristicPages);

  return {
    parser: 'hangulparse-native-hwpx@2.0.0',
    format: 'hwpx',
    mimeType: 'application/hwp+zip',
    pageCount: finalPageCount,
    warnings,
    metadata: {
      ...metadata,
      hwpVersion,
      sectionCount: sectionNames.length,
      tableCount: tables.length,
      paragraphCount,
      footnoteCount: footnotes.length,
      equationCount: equations.length,
      linkCount: links.length,
    },
    blocks,
    tables,
    footnotes,
    equations,
    links,
    headersFooters,
  };
}
