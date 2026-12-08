// @summary: Native HWP 5.0 binary (OLE2/CFBF) parser supporting deflated sections, UTF-16LE control codes, and merged-cell tables | last-verified: 2026-12-08
import zlib from 'node:zlib';
import { readCfbf } from './cfbf.mjs';
import { normalizeText, detectHeadingLevel, buildStructuredTable } from './markdown-utils.mjs';

const HWP_SIGNATURE = 'HWP Document File';

// HWP 5.0 Tag IDs (HWPTAG_BEGIN = 16; BodyText starts at 66)
export const HWPTAG = Object.freeze({
  CHAR_SHAPE: 21,
  PARA_SHAPE: 25,
  STYLE: 26,
  PARA_HEADER: 66,
  PARA_TEXT: 67,
  PARA_CHAR_SHAPE: 68,
  CTRL_HEADER: 71,
  LIST_HEADER: 72,
  TABLE: 77,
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
      // Unusable / paragraph end
      i += 1;
    } else if (code === 10) {
      out.push('\n');
      i += 1;
    } else if (code === 9) {
      out.push('\t');
      i += 8; // TAB is an inline control (8 uint16s) in HWP 5.0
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
    // Some writers use standard zlib wrapper instead of raw deflate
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
        // Base size is int32 at offset 42 (in HWPUNIT: 100 = 1pt)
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
    // Non-fatal: continue with body extraction even if DocInfo has custom extensions
  }
  return { charShapes, styles };
}

/**
 * Parse a binary HWP 5.0 (OLE2/CFBF) buffer into deterministic blocks, tables, footnotes, and metadata.
 */
export function parseHwp5Buffer(buf) {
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

  const docInfo = parseDocInfoMetadata(streams.get('DocInfo'), headerInfo.compressed);

  const sectionNames = [...streams.keys()]
    .filter((k) => /^BodyText\/Section\d+$/i.test(k))
    .sort((a, b) => {
      const na = Number(/Section(\d+)$/i.exec(a)?.[1] || 0);
      const nb = Number(/Section(\d+)$/i.exec(b)?.[1] || 0);
      return na - nb;
    });

  const blocks = [];
  const tables = [];
  const footnotes = [];
  let pageEstimate = 1;
  let paragraphCount = 0;

  for (let sIdx = 0; sIdx < sectionNames.length; sIdx++) {
    if (sIdx > 0) pageEstimate++;
    let secBuf;
    try {
      secBuf = inflateSectionIfNeeded(streams.get(sectionNames[sIdx]), headerInfo.compressed);
    } catch {
      warnings.push(`SECTION_${sIdx}_INFLATE_FAILED`);
      continue;
    }

    const records = parseHwpRecords(secBuf);

    // State machine for top-level paragraphs, tables, and footnotes
    let activeTable = null; // { ctrlLevel, rowCount, colCount, cells: [], currentCell: null }
    let activeFootnote = null; // { ctrlLevel, kind, texts: [] }
    let lastParaMeta = { styleId: null, charShapeId: null };

    const flushTableIfDone = (nextLevel) => {
      if (activeTable && nextLevel <= activeTable.ctrlLevel) {
        if (activeTable.currentCell) {
          activeTable.cells.push({
            ...activeTable.currentCell,
            text: activeTable.currentCell.texts.join('\n'),
          });
          activeTable.currentCell = null;
        }
        const structured = buildStructuredTable({
          tableId: `tbl-${tables.length + 1}`,
          sectionIndex: sIdx,
          pageEstimate,
          rowCount: activeTable.rowCount,
          colCount: activeTable.colCount,
          cells: activeTable.cells,
        });
        if (structured.rowCount > 0) {
          tables.push(structured);
          blocks.push({
            type: 'table',
            tableId: structured.tableId,
            table: structured,
            sectionIndex: sIdx,
            pageEstimate,
          });
        }
        activeTable = null;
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

    for (const rec of records) {
      flushTableIfDone(rec.level);
      flushFootnoteIfDone(rec.level);

      if (rec.tagId === HWPTAG.CTRL_HEADER && rec.data.length >= 4) {
        // CtrlId is stored as 4-byte little-endian ASCII (reversed order: ' lbt' -> 'tbl ')
        const ctrlId = Buffer.from([rec.data[3], rec.data[2], rec.data[1], rec.data[0]]).toString('ascii');
        if (ctrlId === 'tbl ') {
          activeTable = {
            ctrlLevel: rec.level,
            rowCount: 0,
            colCount: 0,
            cells: [],
            currentCell: null,
          };
        } else if (ctrlId === 'fn  ' || ctrlId === 'en  ') {
          activeFootnote = {
            ctrlLevel: rec.level,
            kind: ctrlId === 'en  ' ? 'endnote' : 'footnote',
            texts: [],
          };
        }
        continue;
      }

      if (rec.tagId === HWPTAG.TABLE && activeTable && rec.data.length >= 8) {
        activeTable.rowCount = rec.data.readUInt16LE(4);
        activeTable.colCount = rec.data.readUInt16LE(6);
        continue;
      }

      if (rec.tagId === HWPTAG.LIST_HEADER && activeTable && rec.data.length >= 16) {
        // Flush previous cell
        if (activeTable.currentCell) {
          activeTable.cells.push({
            ...activeTable.currentCell,
            text: activeTable.currentCell.texts.join('\n'),
          });
        }
        // Standard HWP 5.0 cell LIST_HEADER layout:
        // [0..5] paraCount(2) + listAttr(4) = 6 bytes, then cell properties:
        // [6..7] colAddr (uint16), [8..9] rowAddr (uint16), [10..11] colSpan (uint16), [12..13] rowSpan (uint16)
        // Some variants use 8-byte header prefix (4-byte paraCount + 4-byte attr). Detect cleanly:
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
        activeTable.currentCell = {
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
        if (!activeTable && !activeFootnote && (pageBreakFlags & 0x04)) {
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

        if (activeTable && activeTable.currentCell && rec.level > activeTable.ctrlLevel) {
          activeTable.currentCell.texts.push(text);
          continue;
        }
        if (activeFootnote && rec.level > activeFootnote.ctrlLevel) {
          activeFootnote.texts.push(text);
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

    flushTableIfDone(-1);
    flushFootnoteIfDone(-1);
  }

  // Fallback to PrvText if body sections yielded empty text (e.g. view-only distribution HWP)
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
    parser: 'hangulparse-native-hwp5@1.0.0',
    format: 'hwp',
    mimeType: 'application/x-hwp',
    pageCount: finalPageCount,
    warnings,
    metadata: {
      title: null,
      author: null,
      created: null,
      modified: null,
      hwpVersion: `HWP-${headerInfo.version}`,
      sectionCount: sectionNames.length,
      tableCount: tables.length,
      paragraphCount,
      footnoteCount: footnotes.length,
    },
    blocks,
    tables,
    footnotes,
  };
}
