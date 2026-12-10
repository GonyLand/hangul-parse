// @summary: Unified HangulParse extractDocument & extractForRag API with magic-byte detection, SSRF guard, zero-retention privacy, and PPE billing rules | last-verified: 2026-12-08
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { isZipBuffer, readZip } from './zip.mjs';
import { isCfbfBuffer } from './cfbf.mjs';
import { parseHwpxBuffer } from './hwpx-parser.mjs';
import { parseHwp5Buffer } from './hwp5-parser.mjs';
import { parseWithLibreOfficeFallback } from './fallback-libreoffice.mjs';
import { renderMarkdownAndTree, buildRagChunks } from './rag-chunker.mjs';
import { getSampleBuffer, BUILTIN_SAMPLES } from './samples.mjs';

export const SCHEMA_VERSION = '1.0.0';
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024; // 50 MB hard cap
export const PPE_BASE_PRICE_USD = 0.02; // $0.02 per successfully parsed document
export const PPE_INCLUDED_PAGES = 50;
export const PPE_EXTRA_PAGE_USD = 0; // Page counts are estimates and are not billed.

const HWP3_MAGIC = Buffer.from('HWP Document File V3.00', 'ascii');
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');

/**
 * Magic-byte document format detector (ignores untrusted file extensions).
 */
export function detectDocumentFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    return { format: 'unknown', mimeType: 'application/octet-stream' };
  }
  if (buf.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    return { format: 'pdf', mimeType: 'application/pdf' };
  }
  if (buf.length >= HWP3_MAGIC.length && buf.subarray(0, HWP3_MAGIC.length).equals(HWP3_MAGIC)) {
    return { format: 'hwp3', mimeType: 'application/x-hwp' };
  }
  if (isCfbfBuffer(buf)) {
    return { format: 'hwp5', mimeType: 'application/x-hwp' };
  }
  if (isZipBuffer(buf)) {
    try {
      const files = readZip(buf, { maxEntries: 500, maxTotalBytes: 25 * 1024 * 1024 });
      const mimeBuf = files.get('mimetype');
      const mimeStr = mimeBuf ? mimeBuf.toString('utf8').trim() : '';
      if (mimeStr.includes('hwp+zip') || files.has('Contents/header.xml') || [...files.keys()].some((k) => /^Contents\/section\d+\.xml$/i.test(k))) {
        return { format: 'hwpx', mimeType: 'application/hwp+zip' };
      }
      if (files.has('word/document.xml')) {
        return { format: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      }
      if (files.has('content.xml') && mimeStr.includes('opendocument')) {
        return { format: 'odt', mimeType: mimeStr };
      }
    } catch {
      return { format: 'corrupt_zip', mimeType: 'application/zip' };
    }
  }
  return { format: 'unknown', mimeType: 'application/octet-stream' };
}

/**
 * SSRF protection: reject private, loopback, link-local, and cloud metadata hosts.
 */
export function assertSafeRemoteUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('INVALID_URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`DISALLOWED_URL_PROTOCOL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`SSRF_BLOCKED_HOST: ${host}`);
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      throw new Error(`SSRF_BLOCKED_IPV4: ${host}`);
    }
  } else if (ipVer === 6) {
    if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
      throw new Error(`SSRF_BLOCKED_IPV6: ${host}`);
    }
  }
  return parsed.toString();
}

async function resolveInputBuffer({ buffer, filePath, base64, url, sampleId, allowLocalFile = true }) {
  if (sampleId && !buffer && !filePath && !base64 && !url) {
    const sample = getSampleBuffer(sampleId);
    if (!sample) {
      const err = new Error(`UNKNOWN_SAMPLE_ID: ${sampleId}. Available: ${Object.keys(BUILTIN_SAMPLES).join(', ')}`);
      err.code = 'UNKNOWN_SAMPLE_ID';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
    return { buf: sample.buffer, isSample: true };
  }

  if (Buffer.isBuffer(buffer)) {
    return { buf: buffer, isSample: false };
  }

  if (typeof base64 === 'string' && base64.trim().length > 0) {
    const clean = base64.replace(/^data:[^;]+;base64,/i, '').trim();
    return { buf: Buffer.from(clean, 'base64'), isSample: false };
  }

  if (typeof filePath === 'string' && filePath.trim().length > 0) {
    if (!allowLocalFile) {
      const err = new Error('LOCAL_FILE_DISABLED_IN_REMOTE_MODE');
      err.code = 'LOCAL_FILE_DISABLED';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
    return { buf: fs.readFileSync(filePath), isSample: false };
  }

  if (typeof url === 'string' && url.trim().length > 0) {
    // DNS rebinding and redirects bypass the previous hostname-only check.
    // Disable URL fetching until all connections are pinned to validated public IPs.
    const err = new Error('REMOTE_URL_TEMPORARILY_DISABLED_USE_BASE64');
    err.code = 'REMOTE_URL_DISABLED';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }

  const err = new Error('NO_DOCUMENT_INPUT_PROVIDED (supply sampleId, base64, url, or filePath)');
  err.code = 'MISSING_INPUT';
  err.unsupportedStatus = 'needs_input';
  throw err;
}

export function calculatePpeEvents({ status, pageCount = 0, isSample = false }) {
  if (status !== 'ok' || isSample) {
    return {
      chargeable: false,
      document_parsed: 0,
      extra_pages: 0,
      estimated_usd: 0,
      billing_reason: isSample ? 'FREE_BUILTIN_SAMPLE' : 'ZERO_CHARGE_ON_FAILURE',
    };
  }
  const extraPages = 0; // Page count is estimated; do not charge a speculative surcharge.
  const estimatedUsd = PPE_BASE_PRICE_USD;
  return {
    chargeable: true,
    document_parsed: 1,
    extra_pages: extraPages,
    estimated_usd: estimatedUsd,
    billing_reason: 'SUCCESSFUL_EXTRACTION',
  };
}

/**
 * Extract a Korean HWP/HWPX (or fallback Office) document into deterministic Markdown, heading tree, tables, and metadata.
 * Privacy invariant: zero file persistence, never logs filename or raw content.
 * Billing invariant: chargeable=false ($0) on any error, empty output, or built-in sample.
 */
export async function extractDocument(input = {}) {
  const startedAt = performance.now();
  const engineMode = input.engine || 'auto'; // 'auto' | 'native' | 'libreoffice'
  const includeChunks = Boolean(input.includeChunks);
  let buf = null;
  let isSample = false;

  try {
    const resolved = await resolveInputBuffer(input);
    buf = resolved.buf;
    isSample = resolved.isSample;

    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      const err = new Error('EMPTY_DOCUMENT_BUFFER');
      err.code = 'EMPTY_DOCUMENT';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
    if (buf.length > MAX_DOCUMENT_BYTES) {
      const err = new Error(`DOCUMENT_TOO_LARGE: ${buf.length} > ${MAX_DOCUMENT_BYTES}`);
      err.code = 'FILE_TOO_LARGE';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const sourceFileHash = crypto.createHash('sha256').update(buf).digest('hex');
    const detected = detectDocumentFormat(buf);

    let parsed;
    if (engineMode === 'libreoffice') {
      parsed = parseWithLibreOfficeFallback(buf, { ext: detected.format === 'hwp5' ? 'hwp' : detected.format });
    } else if (detected.format === 'hwpx') {
      parsed = parseHwpxBuffer(buf);
    } else if (detected.format === 'hwp5') {
      parsed = parseHwp5Buffer(buf);
    } else if ((detected.format === 'hwp3' || detected.format === 'docx' || detected.format === 'odt') && engineMode === 'auto') {
      parsed = parseWithLibreOfficeFallback(buf, { ext: detected.format === 'hwp3' ? 'hwp' : detected.format });
    } else {
      const err = new Error(`UNSUPPORTED_OR_CORRUPT_FORMAT: detected=${detected.format}`);
      err.code = detected.format === 'corrupt_zip' ? 'CORRUPT_ARCHIVE' : 'UNSUPPORTED_FORMAT';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const { markdown, headingTree } = renderMarkdownAndTree(parsed.blocks, parsed.footnotes);
    if (!markdown || markdown.trim().length === 0) {
      const err = new Error('EXTRACTED_CONTENT_EMPTY');
      err.code = 'EMPTY_EXTRACTION';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const chunks = includeChunks
      ? buildRagChunks({
          blocks: parsed.blocks,
          sourceFileHash,
          maxChunkChars: input.maxChunkChars ?? 1200,
          overlapChars: input.overlapChars ?? 150,
          includeHeadingBreadcrumb: input.includeHeadingBreadcrumb !== false,
        })
      : undefined;

    const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
    const pricing = calculatePpeEvents({ status: 'ok', pageCount: parsed.pageCount, isSample });

    return {
      schema_version: SCHEMA_VERSION,
      status: 'ok',
      chargeable: pricing.chargeable,
      pricing_events: pricing,
      source_file_hash: sourceFileHash,
      format: parsed.format,
      mime_type: parsed.mimeType,
      bytes: buf.length,
      page_count: parsed.pageCount,
      elapsed_ms: elapsedMs,
      parser: parsed.parser,
      retention_policy: 'PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY',
      warnings: parsed.warnings || [],
      error: null,
      metadata: parsed.metadata,
      markdown,
      heading_tree: headingTree,
      tables: parsed.tables,
      footnotes: parsed.footnotes,
      ...(chunks ? { chunks } : {}),
    };
  } catch (err) {
    const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
    const hash = Buffer.isBuffer(buf) && buf.length > 0
      ? crypto.createHash('sha256').update(buf).digest('hex')
      : null;
    const pricing = calculatePpeEvents({ status: 'error', pageCount: 0, isSample });

    return {
      schema_version: SCHEMA_VERSION,
      status: 'error',
      chargeable: false,
      pricing_events: pricing,
      source_file_hash: hash,
      format: null,
      mime_type: null,
      bytes: Buffer.isBuffer(buf) ? buf.length : 0,
      page_count: 0,
      elapsed_ms: elapsedMs,
      parser: 'hangulparse@1.0.0',
      retention_policy: 'PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY',
      warnings: [],
      error: {
        code: err?.code || 'PARSE_FAILED',
        message: err?.message || String(err),
        unsupportedStatus: err?.unsupportedStatus || 'needs_input',
      },
      metadata: null,
      markdown: '',
      heading_tree: [],
      tables: [],
      footnotes: [],
      ...(includeChunks ? { chunks: [] } : {}),
    };
  }
}

/**
 * Convenience wrapper for RAG pipelines: always returns deterministic provenance chunks.
 */
export async function extractForRag(input = {}) {
  return extractDocument({ ...input, includeChunks: true });
}

export function getOutputSchema() {
  return {
    schema_version: SCHEMA_VERSION,
    description: 'HangulParse Deterministic Korean HWP/HWPX Document & RAG Extraction Output Schema',
    pricing: {
      model: 'PAY_PER_EVENT',
      note: 'Amounts describe document events only; platform start or usage charges may apply. Successfully parsed documents incur one event; estimated pages have no extra charge.',
      document_parsed_usd: PPE_BASE_PRICE_USD,
      included_pages: PPE_INCLUDED_PAGES,
      extra_page_usd: PPE_EXTRA_PAGE_USD,
      failed_document_usd: 0,
      builtin_sample_usd: 0,
    },
    builtin_samples: Object.values(BUILTIN_SAMPLES).map(({ id, format, description }) => ({ id, format, description })),
    properties: {
      schema_version: 'string',
      status: '"ok" | "error"',
      chargeable: 'boolean (false for document events on error or built-in sample)',
      pricing_events: '{ chargeable, document_parsed, extra_pages, estimated_usd, billing_reason }',
      source_file_hash: 'sha256 hex digest (no filename stored)',
      format: '"hwpx" | "hwp" | "docx" | "odt" | null',
      mime_type: 'string | null',
      bytes: 'integer',
      page_count: 'integer',
      elapsed_ms: 'integer',
      parser: 'string',
      retention_policy: '"PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY"',
      warnings: 'string[]',
      error: '{ code, message, unsupportedStatus } | null',
      metadata: '{ title, author, created, modified, hwpVersion, sectionCount, tableCount, paragraphCount, footnoteCount } | null',
      markdown: 'GFM Markdown string',
      heading_tree: 'Array<{ id, level, title, sectionIndex, pageEstimate, blockIndex }>',
      tables: 'Array<{ tableId, sectionIndex, pageEstimate, caption, rowCount, colCount, hasMergedCells, headers, rows, cells, markdown }>',
      footnotes: 'Array<{ id, kind, sectionIndex, pageEstimate, text }>',
      chunks: 'Array<{ chunkId, chunkIndex, totalChunks, headingPath, sectionIndex, pageStart, pageEnd, blockTypes, tableIds, charCount, estimatedTokens, content }>',
    },
  };
}
