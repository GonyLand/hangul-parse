// @summary: Native HWP 5.0 binary (OLE2/CFBF) parser supporting ViewText AES-128-ECB distribution decryption, nested table stack, SummaryInformation metadata, equations, hyperlinks, and headers/footers | last-verified: 2026-12-15
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { readCfbf } from './cfbf.mjs';
import { normalizeText, detectHeadingLevel, buildStructuredTable } from './markdown-utils.mjs';

const HWP_SIGNATURE = 'HWP Document File';

// HWP 5.0 Tag IDs (HWPTAG_BEGIN = 16; BodyText starts at 66)
export const HWPTAG = Object.freeze({
  CHAR_SHAPE: 21,
  PARA_SHAPE: 25,
  STYLE: 26,
  DISTRIBUTE_DOC_DATA: 28,
  PARA_HEADER: 66,
  PARA_TEXT: 67,
  PARA_CHAR_SHAPE: 68,
  CTRL_HEADER: 71,
  LIST_HEADER: 72,
  TABLE: 77,
  EQEDIT: 88,
});

// HWP 5.0 control characters that occupy 8 uint16 units (16 bytes) instead of 1 uint16
const EXTENDED_OR_INLINE_CONTROLS = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
]);

export function parseHwpFileHeader(buf) {
  if (!buf || buf.length < 40) {
    throw new Error('HWP5_INVALID_FILE_HEADER');
  }
  const sig = buf.subarray(0, 17).toString('ascii');
  if (sig !== HWP_SIGNATURE) {
    throw new Error(`HWP5_SIGNATURE_MISMATCH: ${sig}`);
  }
  const ver = buf.readUInt32LE(32);
  const major = (ver >>> 24) & 0xff;
  const minor = (ver >>> 16) & 0xff;
  const build = (ver >>> 8) & 0xff;
  const rev = ver & 0xff;

  const flags = buf.readUInt32LE(36);
  return {
    version: `${major}.${minor}.${build}.${rev}`,
    compressed: Boolean(flags & 0x01),
    encrypted: Boolean(flags & 0x02),
    distributed: Boolean(flags & 0x04),
    hasScript: Boolean(flags & 0x08),
    drm: Boolean(flags & 0x10),
    xmlTemplate: Boolean(flags & 0x20),
    history: Boolean(flags & 0x40),
    certSigned: Boolean(flags & 0x80),
    certEncrypted: Boolean(flags & 0x100),
  };
}

/**
 * Derive 16-byte AES-128-ECB key from 256-byte HWPTAG_DISTRIBUTE_DOC_DATA payload
 * per Hancom HWP 5.0 Specification §5.2 (MSVC srand/rand LCG XOR mask + offset 4 + (seed & 0x0f)).
 */
export function deriveDistributionAesKey(distData256) {
  if (!Buffer.isBuffer(distData256) || distData256.length < 256) {
    throw new Error('HWP5_INVALID_DISTRIBUTION_DATA');
  }
  const seed = distData256.readUInt32LE(0);
  let state = seed >>> 0;
  const msvcRand = () => {
    state = (Math.imul(state, 214013) + 2531011) >>> 0;
    return (state >>> 16) & 0x7fff;
  };

  const mask = Buffer.alloc(256);
  let i = 0;
  while (i < 256) {
    const val = msvcRand() & 0xff;
    const cnt = (msvcRand() & 0x0f) + 1;
    const end = Math.min(256, i + cnt);
    for (let k = i; k < end; k++) {
      mask[k] = val;
    }
    i = end;
  }

  const decoded = Buffer.alloc(256);
  distData256.copy(decoded, 0, 0, 4);
  for (let k = 4; k < 256; k++) {
    decoded[k] = distData256[k] ^ mask[k];
  }

  const keyOffset = 4 + (seed & 0x0f);
  return Buffer.from(decoded.subarray(keyOffset, keyOffset + 16));
}

/**
 * Decrypt a ViewText/Section* stream from a distribution HWP 5.0 document.
 */
export function decryptViewTextSection(rawBuf, compressed = true) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length < 260) {
    throw new Error('HWP5_VIEWTEXT_TOO_SHORT');
  }
  const header = rawBuf.readUInt32LE(0);
  const tagId = header & 0x3ff;
  const size = (header >>> 20) & 0xfff;
  if (tagId !== HWPTAG.DISTRIBUTE_DOC_DATA || size !== 256) {
    throw new Error(`HWP5_VIEWTEXT_INVALID_HEADER: tag=${tagId}, size=${size}`);
  }

  const distData = rawBuf.subarray(4, 260);
  const aesKey = deriveDistributionAesKey(distData);
  const encryptedBody = rawBuf.subarray(260);
  const alignedLen = Math.floor(encryptedBody.length / 16) * 16;
  if (alignedLen === 0) return Buffer.alloc(0);

  const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encryptedBody.subarray(0, alignedLen)), decipher.final()]);

  return inflateSectionIfNeeded(decrypted, compressed);
}

/**
 * Spec-compliant ViewText/Section* builder (for testing distribution HWP 5.0 decryption round-trips).
 */
export function encryptViewTextSection(plainRecordsBuf, { seed = 0x20261215, compressed = true } = {}) {
  const distData = Buffer.alloc(256, 0x42);
  distData.writeUInt32LE(seed >>> 0, 0);
  const aesKey = deriveDistributionAesKey(distData);

  const payload = compressed ? zlib.deflateRawSync(plainRecordsBuf) : plainRecordsBuf;
  const padLen = (16 - (payload.length % 16)) % 16;
  const padded = padLen > 0 ? Buffer.concat([payload, Buffer.alloc(padLen, 0)]) : payload;

  const cipher = crypto.createCipheriv('aes-128-ecb', aesKey, null);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);

  const recHeader = Buffer.alloc(4);
  const headerWord = (HWPTAG.DISTRIBUTE_DOC_DATA & 0x3ff) | (0 << 10) | ((256 & 0xfff) << 20);
  recHeader.writeUInt32LE(headerWord >>> 0, 0);
  return Buffer.concat([recHeader, distData, encrypted]);
}

function decodeSummaryBytes(bytes) {
  // Trim trailing nulls
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const slice = bytes.subarray(0, end);
  if (slice.length === 0) return null;
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    return normalizeText(utf8) || null;
  } catch {
    try {
      const euckr = new TextDecoder('euc-kr').decode(slice);
      return normalizeText(euckr) || null;
    } catch {
      return normalizeText(slice.toString('latin1')) || null;
    }
  }
}

function filetimeToIso(low, high) {
  const ft = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
  const EPOCH_DIFF_100NS = 116444736000000000n;
  if (ft <= EPOCH_DIFF_100NS) return null;
  const unixMs = Number((ft - EPOCH_DIFF_100NS) / 10000n);
  if (!Number.isFinite(unixMs) || unixMs <= 0) return null;
  const d = new Date(unixMs);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Parse OLE2 Property Set Stream (`\x05HwpSummaryInformation`) for HWP 5.0 document metadata.
 */
export function parseHwpSummaryInformation(buf) {
  const meta = { title: null, subject: null, author: null, keywords: null, created: null, modified: null };
  if (!Buffer.isBuffer(buf) || buf.length < 48) return meta;
  try {
    const byteOrder = buf.readUInt16LE(0);
    if (byteOrder !== 0xfffe) return meta;
    const sectionCount = buf.readUInt32LE(24);
    if (sectionCount < 1) return meta;

    const sectionOffset = buf.readUInt32LE(44);
    if (sectionOffset + 8 > buf.length) return meta;

    const propCount = buf.readUInt32LE(sectionOffset + 4);
    for (let i = 0; i < propCount; i++) {
      const entryOff = sectionOffset + 8 + i * 8;
      if (entryOff + 8 > buf.length) break;
      const propId = buf.readUInt32LE(entryOff);
      const propRelOff = buf.readUInt32LE(entryOff + 4);
      const valOff = sectionOffset + propRelOff;
      if (valOff + 8 > buf.length) continue;

      const vt = buf.readUInt32LE(valOff);
      let val = null;

      if (vt === 31) {
        // VT_LPWSTR: uint32 charCount (UTF-16LE)
        const charCount = buf.readUInt32LE(valOff + 4);
        const byteLen = Math.min(charCount * 2, buf.length - (valOff + 8));
        if (byteLen > 0) {
          val = normalizeText(buf.subarray(valOff + 8, valOff + 8 + byteLen).toString('utf16le').replace(/\0+$/g, '')) || null;
        }
      } else if (vt === 30) {
        // VT_LPSTR: uint32 byteLen
        const byteLen = Math.min(buf.readUInt32LE(valOff + 4), buf.length - (valOff + 8));
        if (byteLen > 0) {
          val = decodeSummaryBytes(buf.subarray(valOff + 8, valOff + 8 + byteLen));
        }
      } else if (vt === 64 && valOff + 12 <= buf.length) {
        // VT_FILETIME: 8 bytes (low, high)
        val = filetimeToIso(buf.readUInt32LE(valOff + 4), buf.readUInt32LE(valOff + 8));
      }

      if (!val) continue;
      if (propId === 2) meta.title = val;
      else if (propId === 3) meta.subject = val;
      else if (propId === 4) meta.author = val;
      else if (propId === 5) meta.keywords = val;
      else if (propId === 12) meta.created = val;
      else if (propId === 13) meta.modified = val;
    }
  } catch {
    // Non-fatal metadata parsing error
  }
  return meta;
}

/**
 * Build a minimal OLE2 Property Set Stream (`\x05HwpSummaryInformation`) for testing.
 */
export function buildHwpSummaryInformation({ title, subject, author, keywords, created, modified } = {}) {
  const props = [];
  const addWStr = (id, str) => {
    if (!str) return;
    const u16 = Buffer.from(`${str}\0`, 'utf16le');
    const pad = (4 - (u16.length % 4)) % 4;
    const val = Buffer.alloc(8 + u16.length + pad, 0);
    val.writeUInt32LE(31, 0); // VT_LPWSTR
    val.writeUInt32LE(str.length + 1, 4);
    u16.copy(val, 8);
    props.push({ id, val });
  };
  const addFileTime = (id, iso) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return;
    const ft = BigInt(ms) * 10000n + 116444736000000000n;
    const val = Buffer.alloc(12, 0);
    val.writeUInt32LE(64, 0); // VT_FILETIME
    val.writeUInt32LE(Number(ft & 0xffffffffn), 4);
    val.writeUInt32LE(Number((ft >> 32n) & 0xffffffffn), 8);
    props.push({ id, val });
  };

  addWStr(2, title);
  addWStr(3, subject);
  addWStr(4, author);
  addWStr(5, keywords);
  addFileTime(12, created);
  addFileTime(13, modified);

  const header = Buffer.alloc(48, 0);
  header.writeUInt16LE(0xfffe, 0);
  header.writeUInt32LE(1, 24); // sectionCount = 1
  header.writeUInt32LE(48, 44); // sectionOffset = 48

  const tableSize = 8 + props.length * 8;
  let curOff = tableSize;
  const indexBuf = Buffer.alloc(tableSize, 0);
  indexBuf.writeUInt32LE(props.length, 4);

  const valBufs = [];
  props.forEach((p, idx) => {
    indexBuf.writeUInt32LE(p.id, 8 + idx * 8);
    indexBuf.writeUInt32LE(curOff, 12 + idx * 8);
    valBufs.push(p.val);
    curOff += p.val.length;
  });
  indexBuf.writeUInt32LE(curOff, 0); // sectionSize

  return Buffer.concat([header, indexBuf, ...valBufs]);
}

/**
 * Iterate over HWP 5.0 TLV records in a decompressed stream buffer.
 */
export function parseHwpRecords(streamBuf) {
  const records = [];
  let offset = 0;
  while (offset + 4 <= streamBuf.length) {
    const header = streamBuf.readUInt32LE(offset);
    offset += 4;
    const tagId = header & 0x3ff;
    const level = (header >>> 10) & 0x3ff;
    let size = (header >>> 20) & 0xfff;
    if (size === 0xfff) {
      if (offset + 4 > streamBuf.length) break;
      size = streamBuf.readUInt32LE(offset);
      offset += 4;
    }
    if (offset + size > streamBuf.length) {
      records.push({ tagId, level, data: streamBuf.subarray(offset) });
      break;
    }
    records.push({ tagId, level, data: streamBuf.subarray(offset, offset + size) });
    offset += size;
  }
  return records;
}

/**
 * Decode HWPTAG_PARA_TEXT (UTF-16LE with HWP inline/extended 16-byte control tokens).
 */
export function decodeParaText(data) {
  const out = [];
  const totalChars = Math.floor(data.length / 2);
  let i = 0;
  while (i < totalChars) {
    const code = data.readUInt16LE(i * 2);
    if (code === 0 || code === 13) {
      i += 1;
    } else if (code === 10) {
      out.push('\n');
      i += 1;
    } else if (code === 9) {
      out.push('\t');
      i += 8;
    } else if (code === 24) {
      out.push('-');
      i += 1;
    } else if (code === 30 || code === 31) {
      out.push(' ');
      i += 1;
    } else if (EXTENDED_OR_INLINE_CONTROLS.has(code)) {
      i += 8;
    } else if (code < 32) {
      i += 1;
    } else {
      out.push(String.fromCharCode(code));
      i += 1;
    }
  }
  return normalizeText(out.join(''));
}

function inflateSectionIfNeeded(rawBuf, compressed) {
  if (!compressed) return rawBuf;
  try {
    return zlib.inflateRawSync(rawBuf);
  } catch {
    return zlib.inflateSync(rawBuf);
  }
}

function parseDocInfoMetadata(docInfoBuf, compressed) {
  const charShapes = [];
  const styles = [];
  if (!docInfoBuf || docInfoBuf.length === 0) return { charShapes, styles };
  try {
    const raw = inflateSectionIfNeeded(docInfoBuf, compressed);
    const records = parseHwpRecords(raw);
    for (const rec of records) {
      if (rec.tagId === HWPTAG.CHAR_SHAPE && rec.data.length >= 52) {
        const baseSize = rec.data.readInt32LE(42);
        const attr = rec.data.readUInt32LE(46);
        charShapes.push({
          fontSizePt: baseSize > 0 ? baseSize / 100 : null,
          isBold: Boolean(attr & 0x02),
        });
      } else if (rec.tagId === HWPTAG.STYLE && rec.data.length >= 4) {
        const localLen = rec.data.readUInt16LE(0);
        if (2 + localLen * 2 <= rec.data.length) {
          const name = rec.data.subarray(2, 2 + localLen * 2).toString('utf16le');
          styles.push({ name });
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return { charShapes, styles };
}

function extractUrlFromHyperlinkCtrl(data) {
  // Hyperlink CTRL_HEADER carries UTF-16LE command string containing URL (e.g. "https://...;1;0;0;")
  if (!data || data.length < 12) return null;
  const text = data.subarray(4).toString('utf16le').replace(/\0/g, ' ');
  const m = /https?:\/\/[^\s;"'<>|]+/i.exec(text);
  return m ? m[0].replace(/\\;.*$/, '') : null;
}

function decodeEqEditScript(data) {
  // HWPTAG_EQEDIT: [0..3] property uint32, [4..5] scriptLen (uint16 chars), [6..] UTF-16LE script
  if (!data || data.length < 8) return null;
  const charLen = data.readUInt16LE(4);
  const byteLen = Math.min(charLen * 2, data.length - 6);
  if (byteLen <= 0) return null;
  return normalizeText(data.subarray(6, 6 + byteLen).toString('utf16le').replace(/\0/g, '')) || null;
}

/**
 * Parse a binary HWP 5.0 (OLE2/CFBF) buffer into deterministic blocks, tables (including nested), footnotes, equations, links, and metadata.
 */
export function parseHwp5Buffer(buf, { includeHeadersFooters = false } = {}) {
  const streams = readCfbf(buf);
  const fileHeaderBuf = streams.get('FileHeader');
  if (!fileHeaderBuf) {
    throw new Error('HWP5_MISSING_FILE_HEADER_STREAM');
  }

  const headerInfo = parseHwpFileHeader(fileHeaderBuf);
  if (headerInfo.encrypted || headerInfo.certEncrypted) {
    const err = new Error('HWP5_ENCRYPTED_DOCUMENT');
    err.code = 'ENCRYPTED_DOCUMENT';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  if (headerInfo.drm) {
    const err = new Error('HWP5_DRM_PROTECTED');
    err.code = 'DRM_PROTECTED';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }

  const warnings = [];
  if (headerInfo.distributed) {
    warnings.push('DISTRIBUTION_DOCUMENT_MODE');
  }

  // Parse \x05HwpSummaryInformation metadata
  const summaryBuf =
    streams.get('\u0005HwpSummaryInformation') ||
    streams.get('HwpSummaryInformation') ||
    [...streams.entries()].find(([k]) => /HwpSummaryInformation$/i.test(k))?.[1] ||
    null;
  const summaryMeta = parseHwpSummaryInformation(summaryBuf);

  const docInfo = parseDocInfoMetadata(streams.get('DocInfo'), headerInfo.compressed);

  const bodySectionNames = [...streams.keys()]
    .filter((k) => /^BodyText\/Section\d+$/i.test(k))
    .sort((a, b) => Number(/Section(\d+)$/i.exec(a)?.[1] || 0) - Number(/Section(\d+)$/i.exec(b)?.[1] || 0));

  const viewSectionNames = [...streams.keys()]
    .filter((k) => /^ViewText\/Section\d+$/i.test(k))
    .sort((a, b) => Number(/Section(\d+)$/i.exec(a)?.[1] || 0) - Number(/Section(\d+)$/i.exec(b)?.[1] || 0));

  // Prefer ViewText when distributed flag is set (or when BodyText is absent)
  const useViewText = (headerInfo.distributed && viewSectionNames.length > 0) || (bodySectionNames.length === 0 && viewSectionNames.length > 0);
  const sectionNames = useViewText ? viewSectionNames : bodySectionNames;

  const blocks = [];
  const tables = [];
  const footnotes = [];
  const equations = [];
  const links = [];
  const headersFooters = { headers: [], footers: [] };
  let pageEstimate = 1;
  let paragraphCount = 0;

  for (let sIdx = 0; sIdx < sectionNames.length; sIdx++) {
    if (sIdx > 0) pageEstimate++;
    let secBuf;
    try {
      const rawSec = streams.get(sectionNames[sIdx]);
      secBuf = useViewText
        ? decryptViewTextSection(rawSec, headerInfo.compressed)
        : inflateSectionIfNeeded(rawSec, headerInfo.compressed);
    } catch (e) {
      warnings.push(useViewText ? `VIEWTEXT_SECTION_${sIdx}_DECRYPT_FAILED` : `SECTION_${sIdx}_INFLATE_FAILED`);
      continue;
    }

    const records = parseHwpRecords(secBuf);

    // Stack-based table state machine (supports arbitrarily nested tables!)
    const tableStack = [];
    let activeFootnote = null;
    let activeHeaderFooter = null; // { ctrlLevel, kind: 'header'|'footer', texts: [] }
    let lastParaMeta = { styleId: null, charShapeId: null };

    const flushTablesIfDone = (nextLevel) => {
      while (tableStack.length > 0 && nextLevel <= tableStack[tableStack.length - 1].ctrlLevel) {
        const finished = tableStack.pop();
        if (finished.currentCell) {
          finished.cells.push({
            ...finished.currentCell,
            text: finished.currentCell.texts.join('\n'),
          });
          finished.currentCell = null;
        }
        const parentTbl = tableStack.length > 0 ? tableStack[tableStack.length - 1] : null;
        const structured = buildStructuredTable({
          tableId: finished.tableId,
          sectionIndex: sIdx,
          pageEstimate,
          rowCount: finished.rowCount,
          colCount: finished.colCount,
          cells: finished.cells,
          parentTableId: parentTbl ? parentTbl.tableId : null,
          isNested: Boolean(parentTbl),
        });
        if (structured.rowCount > 0) {
          tables.push(structured);
          if (parentTbl && parentTbl.currentCell) {
            const summary = structured.headers.filter(Boolean).slice(0, 4).join(' | ');
            parentTbl.currentCell.texts.push(`[Nested Table ${structured.tableId}: ${summary || `${structured.rowCount}x${structured.colCount}`}]`);
            parentTbl.nestedStructured.push(structured);
          } else {
            blocks.push({
              type: 'table',
              tableId: structured.tableId,
              table: structured,
              sectionIndex: sIdx,
              pageEstimate,
            });
            for (const nestedTbl of finished.nestedStructured || []) {
              blocks.push({
                type: 'table',
                tableId: nestedTbl.tableId,
                table: nestedTbl,
                sectionIndex: sIdx,
                pageEstimate,
              });
            }
          }
        }
      }
    };

    const flushFootnoteIfDone = (nextLevel) => {
      if (activeFootnote && nextLevel <= activeFootnote.ctrlLevel) {
        const text = normalizeText(activeFootnote.texts.join(' '));
        if (text) {
          footnotes.push({
            id: `fn-${footnotes.length + 1}`,
            kind: activeFootnote.kind,
            sectionIndex: sIdx,
            pageEstimate,
            text,
          });
        }
        activeFootnote = null;
      }
    };

    const flushHeaderFooterIfDone = (nextLevel) => {
      if (activeHeaderFooter && nextLevel <= activeHeaderFooter.ctrlLevel) {
        const text = normalizeText(activeHeaderFooter.texts.join(' '));
        if (text) {
          if (activeHeaderFooter.kind === 'header') headersFooters.headers.push(text);
          else headersFooters.footers.push(text);
          if (includeHeadersFooters) {
            blocks.push({
              type: 'paragraph',
              text: `[${activeHeaderFooter.kind.toUpperCase()}] ${text}`,
              sectionIndex: sIdx,
              pageEstimate,
            });
          }
        }
        activeHeaderFooter = null;
      }
    };

    let tableSeq = tables.length;

    for (const rec of records) {
      flushTablesIfDone(rec.level);
      flushFootnoteIfDone(rec.level);
      flushHeaderFooterIfDone(rec.level);

      const topTable = tableStack.length > 0 ? tableStack[tableStack.length - 1] : null;

      if (rec.tagId === HWPTAG.CTRL_HEADER && rec.data.length >= 4) {
        const ctrlId = Buffer.from([rec.data[3], rec.data[2], rec.data[1], rec.data[0]]).toString('ascii');
        if (ctrlId === 'tbl ') {
          tableSeq += 1;
          tableStack.push({
            tableId: `tbl-${tableSeq}`,
            ctrlLevel: rec.level,
            rowCount: 0,
            colCount: 0,
            cells: [],
            currentCell: null,
            nestedStructured: [],
          });
        } else if (ctrlId === 'fn  ' || ctrlId === 'en  ') {
          activeFootnote = {
            ctrlLevel: rec.level,
            kind: ctrlId === 'en  ' ? 'endnote' : 'footnote',
            texts: [],
          };
        } else if (ctrlId === 'head' || ctrlId === 'foot') {
          activeHeaderFooter = {
            ctrlLevel: rec.level,
            kind: ctrlId === 'head' ? 'header' : 'footer',
            texts: [],
          };
        } else if (ctrlId === '%hlk') {
          const url = extractUrlFromHyperlinkCtrl(rec.data);
          if (url) links.push({ text: url, url, sectionIndex: sIdx, pageEstimate });
        }
        continue;
      }

      if (rec.tagId === HWPTAG.EQEDIT) {
        const script = decodeEqEditScript(rec.data);
        if (script) {
          equations.push({ id: `eq-${equations.length + 1}`, script, sectionIndex: sIdx, pageEstimate });
          if (topTable && topTable.currentCell && rec.level > topTable.ctrlLevel) {
            topTable.currentCell.texts.push(`$${script}$`);
          } else {
            blocks.push({ type: 'paragraph', text: `$$${script}$$`, sectionIndex: sIdx, pageEstimate });
          }
        }
        continue;
      }

      if (rec.tagId === HWPTAG.TABLE && topTable && rec.data.length >= 8) {
        topTable.rowCount = rec.data.readUInt16LE(4);
        topTable.colCount = rec.data.readUInt16LE(6);
        continue;
      }

      if (rec.tagId === HWPTAG.LIST_HEADER && topTable && rec.level === topTable.ctrlLevel + 1 && rec.data.length >= 16) {
        if (topTable.currentCell) {
          topTable.cells.push({
            ...topTable.currentCell,
            text: topTable.currentCell.texts.join('\n'),
          });
        }
        let col = rec.data.readUInt16LE(6);
        let row = rec.data.readUInt16LE(8);
        let colSpan = rec.data.readUInt16LE(10);
        let rowSpan = rec.data.readUInt16LE(12);
        if ((colSpan === 0 || colSpan > 200 || rowSpan === 0 || rowSpan > 200) && rec.data.length >= 16) {
          col = rec.data.readUInt16LE(8);
          row = rec.data.readUInt16LE(10);
          colSpan = rec.data.readUInt16LE(12);
          rowSpan = rec.data.readUInt16LE(14);
        }
        topTable.currentCell = {
          col: col < 200 ? col : 0,
          row: row < 5000 ? row : 0,
          colSpan: colSpan >= 1 && colSpan <= 200 ? colSpan : 1,
          rowSpan: rowSpan >= 1 && rowSpan <= 200 ? rowSpan : 1,
          texts: [],
        };
        continue;
      }

      if (rec.tagId === HWPTAG.PARA_HEADER) {
        const styleId = rec.data.length >= 11 ? rec.data.readUInt8(10) : null;
        const pageBreakFlags = rec.data.length >= 12 ? rec.data.readUInt8(11) : 0;
        if (tableStack.length === 0 && !activeFootnote && !activeHeaderFooter && (pageBreakFlags & 0x04)) {
          pageEstimate++;
        }
        lastParaMeta = { styleId, charShapeId: null };
        continue;
      }

      if (rec.tagId === HWPTAG.PARA_CHAR_SHAPE && rec.data.length >= 8) {
        lastParaMeta.charShapeId = rec.data.readUInt32LE(4);
        continue;
      }

      if (rec.tagId === HWPTAG.PARA_TEXT) {
        const text = decodeParaText(rec.data);
        if (!text) continue;

        if (topTable && topTable.currentCell && rec.level > topTable.ctrlLevel) {
          topTable.currentCell.texts.push(text);
          continue;
        }
        if (activeFootnote && rec.level > activeFootnote.ctrlLevel) {
          activeFootnote.texts.push(text);
          continue;
        }
        if (activeHeaderFooter && rec.level > activeHeaderFooter.ctrlLevel) {
          activeHeaderFooter.texts.push(text);
          continue;
        }

        paragraphCount++;
        const styleObj = lastParaMeta.styleId !== null ? docInfo.styles[lastParaMeta.styleId] : null;
        const charObj = lastParaMeta.charShapeId !== null ? docInfo.charShapes[lastParaMeta.charShapeId] : null;

        const level = detectHeadingLevel({
          text,
          styleName: styleObj?.name || '',
          fontSizePt: charObj?.fontSizePt ?? null,
          isBold: Boolean(charObj?.isBold),
        });

        if (level) {
          blocks.push({ type: 'heading', level, text, sectionIndex: sIdx, pageEstimate });
        } else {
          blocks.push({ type: 'paragraph', text, sectionIndex: sIdx, pageEstimate });
        }
      }
    }

    flushTablesIfDone(-1);
    flushFootnoteIfDone(-1);
    flushHeaderFooterIfDone(-1);
  }

  // Fallback to PrvText if body/view sections yielded empty text
  if (blocks.length === 0 && streams.has('PrvText')) {
    const prv = normalizeText(streams.get('PrvText').toString('utf16le').replace(/\0/g, ''));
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
    parser: 'hangulparse-native-hwp5@2.0.0',
    format: 'hwp',
    mimeType: 'application/x-hwp',
    pageCount: finalPageCount,
    warnings,
    metadata: {
      ...summaryMeta,
      hwpVersion: `HWP-${headerInfo.version}`,
      distributed: headerInfo.distributed,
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
