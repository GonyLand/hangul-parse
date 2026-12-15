// @summary: Deterministic Markdown/HTML table renderer, heading tree builder, and provenance-preserving RAG chunker with independent table chunks | last-verified: 2026-12-15
import crypto from 'node:crypto';
import { estimateKoreanAwareTokens } from './markdown-utils.mjs';

function formatTableBlock(table, tableFormat = 'markdown') {
  if (!table) return '';
  if (tableFormat === 'html') return table.html || table.markdown || '';
  if (tableFormat === 'both') {
    const parts = [];
    if (table.markdown) parts.push(table.markdown);
    if (table.html) parts.push(table.html);
    return parts.join('\n\n');
  }
  return table.markdown || '';
}

/**
 * Render parsed blocks + footnotes into clean Markdown (with markdown/html/both table mode) and build a hierarchical heading tree.
 */
export function renderMarkdownAndTree(blocks = [], footnotes = [], { tableFormat = 'markdown' } = {}) {
  const mdParts = [];
  const headingTree = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'heading') {
      const hashes = '#'.repeat(Math.max(1, Math.min(4, b.level || 1)));
      mdParts.push(`${hashes} ${b.text}`);
      headingTree.push({
        id: `h-${headingTree.length + 1}`,
        level: b.level || 1,
        title: b.text,
        sectionIndex: b.sectionIndex ?? 0,
        pageEstimate: b.pageEstimate ?? 1,
        blockIndex: i,
      });
    } else if (b.type === 'table') {
      const rendered = formatTableBlock(b.table, tableFormat);
      if (rendered) mdParts.push(rendered);
    } else if (b.type === 'paragraph') {
      if (b.text) mdParts.push(b.text);
    }
  }

  if (footnotes.length > 0) {
    mdParts.push('---');
    footnotes.forEach((fn, idx) => {
      mdParts.push(`[^${idx + 1}]: ${fn.text}`);
    });
  }

  return {
    markdown: mdParts.join('\n\n').trim(),
    headingTree,
  };
}

/**
 * Split a Markdown table into atomic row-aligned segments if it exceeds maxChunkChars,
 * repeating the table header on every split segment so RAG chunks never lose column names.
 */
function splitLargeTableMarkdown(tableMd, maxChunkChars) {
  if (tableMd.length <= maxChunkChars) return [tableMd];
  const lines = tableMd.split('\n');
  let headerStart = 0;
  if (lines[0]?.startsWith('*') && lines[1]?.startsWith('|')) {
    headerStart = 1;
  }
  if (lines.length < headerStart + 3) return [tableMd];

  const prefix = lines.slice(0, headerStart + 2).join('\n');
  const bodyRows = lines.slice(headerStart + 2);
  const parts = [];
  let current = prefix;

  for (const row of bodyRows) {
    if (current.length + row.length + 1 > maxChunkChars && current !== prefix) {
      parts.push(current);
      current = `${prefix}\n${row}`;
    } else {
      current += `\n${row}`;
    }
  }
  if (current !== prefix) parts.push(current);
  return parts;
}

/**
 * Produce deterministic RAG chunks with heading breadcrumb provenance, page estimates, table links, and optional independent table chunks.
 */
export function buildRagChunks({
  blocks = [],
  sourceFileHash = '00000000',
  maxChunkChars = 1200,
  overlapChars = 150,
  includeHeadingBreadcrumb = true,
  tableFormat = 'markdown',
  splitTablesAsChunks = false,
}) {
  const safeMax = Math.max(300, Math.min(16000, Number(maxChunkChars) || 1200));
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeMax / 3), Number(overlapChars) || 0));

  const headingStack = []; // [{ level, title }]
  const rawChunks = [];

  let bufParts = [];
  let bufBlockTypes = new Set();
  let bufTableIds = new Set();
  let bufSection = 0;
  let bufPageStart = 1;
  let bufPageEnd = 1;
  let bufHeadingPath = [];

  const currentBufLength = () => bufParts.join('\n\n').length;

  const flush = (carryOverlap = false) => {
    if (bufParts.length === 0) return;
    const body = bufParts.join('\n\n').trim();
    if (!body) {
      bufParts = [];
      return;
    }
    const breadcrumb =
      includeHeadingBreadcrumb && bufHeadingPath.length > 0
        ? `[${bufHeadingPath.join(' > ')}]\n\n`
        : '';
    const content = `${breadcrumb}${body}`;

    rawChunks.push({
      chunkKind: bufBlockTypes.size === 1 && bufBlockTypes.has('table') ? 'table' : 'text',
      headingPath: [...bufHeadingPath],
      sectionIndex: bufSection,
      pageStart: bufPageStart,
      pageEnd: bufPageEnd,
      blockTypes: [...bufBlockTypes],
      tableIds: [...bufTableIds],
      content,
    });

    const prevBody = body;
    bufParts = [];
    bufBlockTypes = new Set();
    bufTableIds = new Set();

    if (carryOverlap && safeOverlap > 0 && prevBody.length > 40) {
      const tail = prevBody.slice(-safeOverlap).trim();
      if (tail) {
        bufParts.push(tail);
        bufBlockTypes.add('overlap');
      }
    }
  };

  for (const b of blocks) {
    const sec = b.sectionIndex ?? 0;
    const page = b.pageEstimate ?? 1;

    if (b.type === 'heading') {
      if (bufParts.length > 0 && currentBufLength() >= Math.floor(safeMax * 0.35)) {
        flush(false);
      }
      const lvl = b.level || 1;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= lvl) {
        headingStack.pop();
      }
      headingStack.push({ level: lvl, title: b.text });

      if (bufParts.length === 0) {
        bufSection = sec;
        bufPageStart = page;
        bufHeadingPath = headingStack.map((h) => h.title);
      }
      bufPageEnd = Math.max(bufPageEnd, page);
      bufParts.push(`${'#'.repeat(Math.min(4, lvl))} ${b.text}`);
      bufBlockTypes.add('heading');
      continue;
    }

    if (b.type === 'table') {
      const segments = [];
      if (tableFormat === 'html') {
        if (b.table?.html) segments.push(b.table.html);
        else if (b.table?.markdown) segments.push(...splitLargeTableMarkdown(b.table.markdown, safeMax));
      } else if (tableFormat === 'both') {
        // Split only Markdown by rows; keep HTML as one complete atomic table so <table> is never severed!
        if (b.table?.markdown) segments.push(...splitLargeTableMarkdown(b.table.markdown, safeMax));
        if (b.table?.html) segments.push(b.table.html);
      } else {
        if (b.table?.markdown) segments.push(...splitLargeTableMarkdown(b.table.markdown, safeMax));
      }
      if (segments.length === 0) continue;

      if (splitTablesAsChunks) {
        // Flush any preceding text chunk so each table gets its own clean, dedicated RAG chunk(s)
        flush(false);
        const hPath = headingStack.map((h) => h.title);
        for (const seg of segments) {
          const breadcrumb = includeHeadingBreadcrumb && hPath.length > 0 ? `[${hPath.join(' > ')}]\n\n` : '';
          rawChunks.push({
            chunkKind: 'table',
            headingPath: [...hPath],
            sectionIndex: sec,
            pageStart: page,
            pageEnd: page,
            blockTypes: ['table'],
            tableIds: [b.tableId],
            content: `${breadcrumb}${seg}`,
          });
        }
        continue;
      }

      for (const seg of segments) {
        if (bufParts.length > 0 && currentBufLength() + seg.length + 2 > safeMax) {
          flush(false);
        }
        if (bufParts.length === 0) {
          bufSection = sec;
          bufPageStart = page;
          bufHeadingPath = headingStack.map((h) => h.title);
        }
        bufPageEnd = Math.max(bufPageEnd, page);
        bufParts.push(seg);
        bufBlockTypes.add('table');
        bufTableIds.add(b.tableId);
        if (currentBufLength() >= safeMax) {
          flush(false);
        }
      }
      continue;
    }

    if (b.type === 'paragraph') {
      const text = b.text || '';
      if (!text) continue;

      if (bufParts.length > 0 && currentBufLength() + text.length + 2 > safeMax) {
        flush(true);
      }
      if (bufParts.length === 0) {
        bufSection = sec;
        bufPageStart = page;
        bufHeadingPath = headingStack.map((h) => h.title);
      }
      bufPageEnd = Math.max(bufPageEnd, page);
      bufParts.push(text);
      bufBlockTypes.add('paragraph');
    }
  }

  flush(false);

  const totalChunks = rawChunks.length;
  return rawChunks.map((c, idx) => ({
    chunkId: crypto
      .createHash('sha256')
      .update(`${sourceFileHash}:v1:${idx}`)
      .digest('hex')
      .slice(0, 16),
    chunkIndex: idx,
    totalChunks,
    chunkKind: c.chunkKind,
    headingPath: c.headingPath,
    sectionIndex: c.sectionIndex,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
    blockTypes: c.blockTypes,
    tableIds: c.tableIds,
    charCount: c.content.length,
    estimatedTokens: estimateKoreanAwareTokens(c.content),
    content: c.content,
  }));
}
