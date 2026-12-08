// @summary: Optional LibreOffice + H2Orestart (MPL-2.0) zero-retention fallback adapter for legacy HWP 3.0 / Office files | last-verified: 2026-12-08
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeText, buildStructuredTable } from './markdown-utils.mjs';

export function findSofficeBinary() {
  const candidates = [
    process.env.HANGULPARSE_SOFFICE_BIN,
    'soffice',
    '/usr/bin/soffice',
    '/usr/bin/libreoffice',
    'C:/Program Files/LibreOffice/program/soffice.exe',
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      const check = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (check.status === 0) return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function stripHtmlTags(html) {
  return normalizeText(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
  );
}

function extractBlocksFromHtml(htmlStr) {
  const blocks = [];
  const tables = [];
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(htmlStr);
  const body = bodyMatch ? bodyMatch[1] : htmlStr;

  // Match top-level headings, paragraphs, and tables in document order
  const tokenRe = /<(h[1-6]|p|table)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  let paragraphCount = 0;

  while ((m = tokenRe.exec(body)) !== null) {
    const tag = m[1].toLowerCase();
    const inner = m[2];
    if (tag.startsWith('h')) {
      const text = stripHtmlTags(inner);
      if (text) {
        paragraphCount++;
        blocks.push({ type: 'heading', level: Math.min(4, Number(tag[1]) || 1), text, sectionIndex: 0, pageEstimate: 1 });
      }
    } else if (tag === 'p') {
      const text = stripHtmlTags(inner);
      if (text) {
        paragraphCount++;
        blocks.push({ type: 'paragraph', text, sectionIndex: 0, pageEstimate: 1 });
      }
    } else if (tag === 'table') {
      const cells = [];
      const rowMatches = [...inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
      rowMatches.forEach((rm, rIdx) => {
        const cellMatches = [...rm[1].matchAll(/<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
        let cIdx = 0;
        for (const cm of cellMatches) {
          const attrs = cm[2] || '';
          const colSpan = Number(/colspan=["']?(\d+)/i.exec(attrs)?.[1] || 1);
          const rowSpan = Number(/rowspan=["']?(\d+)/i.exec(attrs)?.[1] || 1);
          cells.push({
            row: rIdx,
            col: cIdx,
            rowSpan,
            colSpan,
            text: stripHtmlTags(cm[3]),
          });
          cIdx += colSpan;
        }
      });
      const structured = buildStructuredTable({
        tableId: `tbl-${tables.length + 1}`,
        sectionIndex: 0,
        pageEstimate: 1,
        cells,
      });
      if (structured.rowCount > 0) {
        tables.push(structured);
        blocks.push({ type: 'table', tableId: structured.tableId, table: structured, sectionIndex: 0, pageEstimate: 1 });
      }
    }
  }

  return { blocks, tables, paragraphCount };
}

/**
 * Convert a binary buffer via LibreOffice (+ H2Orestart extension when installed in container)
 * inside an ephemeral /tmp directory that is unconditionally destroyed in `finally`.
 */
export function parseWithLibreOfficeFallback(buf, { ext = 'hwp', timeoutMs = 45_000 } = {}) {
  const sofficeBin = findSofficeBinary();
  if (!sofficeBin) {
    const err = new Error('LIBREOFFICE_FALLBACK_UNAVAILABLE');
    err.code = 'FALLBACK_ENGINE_UNAVAILABLE';
    err.unsupportedStatus = 'needs_data';
    throw err;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-ephemeral-'));
  const safeExt = String(ext || 'hwp').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'hwp';
  const inputPath = path.join(tmpDir, `doc.${safeExt}`);
  const profileDir = path.join(tmpDir, 'lo-profile');

  try {
    fs.writeFileSync(inputPath, buf);
    const res = spawnSync(
      sofficeBin,
      [
        '--headless',
        '--norestore',
        '--nolockcheck',
        `-env:UserInstallation=file://${profileDir.replace(/\\/g, '/')}`,
        '--convert-to',
        'html',
        '--outdir',
        tmpDir,
        inputPath,
      ],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }
    );

    if (res.status !== 0) {
      const err = new Error(`LIBREOFFICE_CONVERSION_FAILED: exit=${res.status}`);
      err.code = 'FALLBACK_CONVERSION_FAILED';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const htmlPath = path.join(tmpDir, 'doc.html');
    if (!fs.existsSync(htmlPath)) {
      const err = new Error('LIBREOFFICE_NO_HTML_OUTPUT');
      err.code = 'FALLBACK_NO_OUTPUT';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const htmlStr = fs.readFileSync(htmlPath, 'utf8');
    const { blocks, tables, paragraphCount } = extractBlocksFromHtml(htmlStr);
    const totalChars = blocks.reduce((acc, b) => acc + (b.type === 'table' ? b.table.markdown.length : (b.text?.length || 0)), 0);

    return {
      parser: 'hangulparse-libreoffice-h2orestart@1.0.0',
      format: safeExt,
      mimeType: safeExt === 'hwp' ? 'application/x-hwp' : 'application/octet-stream',
      pageCount: Math.max(1, Math.ceil(totalChars / 1800)),
      warnings: ['USED_LIBREOFFICE_H2ORESTART_FALLBACK'],
      metadata: {
        title: null,
        author: null,
        created: null,
        modified: null,
        hwpVersion: `${safeExt.toUpperCase()}-FALLBACK`,
        sectionCount: 1,
        tableCount: tables.length,
        paragraphCount,
        footnoteCount: 0,
      },
      blocks,
      tables,
      footnotes: [],
    };
  } finally {
    // Zero-retention guarantee: unconditionally wipe input and converted artifacts
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
