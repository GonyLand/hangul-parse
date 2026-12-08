// @summary: Spec-compliant HWPX & HWP 5.0 document builders and zero-cost built-in Korean public document samples | last-verified: 2026-12-08
import zlib from 'node:zlib';
import { writeZip } from './zip.mjs';
import { buildCfbf } from './cfbf.mjs';
import { HWPTAG } from './hwp5-parser.mjs';

function xmlEsc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Build a spec-compliant KS X 6101 (OWPML) .hwpx Buffer from a structured document spec.
 * Supports headings (styleIDRef), paragraphs, footnotes, page breaks, and tables with colspan/rowspan & captions.
 */
export function buildHwpxDocument({ title = '제목 없음', author = '작성기관', sections = [] }) {
  const headerXml = `<?xml version="1.0" encoding="UTF-8"?>
<hh:head xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" version="1.4" secCnt="${sections.length || 1}">
  <hh:refList>
    <hh:charProperties itemCnt="4">
      <hh:charPr id="0" height="1000" />
      <hh:charPr id="1" height="1800"><hh:bold /></hh:charPr>
      <hh:charPr id="2" height="1400"><hh:bold /></hh:charPr>
      <hh:charPr id="3" height="1250"><hh:bold /></hh:charPr>
    </hh:charProperties>
    <hh:paraProperties itemCnt="4">
      <hh:paraPr id="0" />
      <hh:paraPr id="1"><hh:heading type="OUTLINE" level="0" /></hh:paraPr>
      <hh:paraPr id="2"><hh:heading type="OUTLINE" level="1" /></hh:paraPr>
      <hh:paraPr id="3"><hh:heading type="OUTLINE" level="2" /></hh:paraPr>
    </hh:paraProperties>
    <hh:styles itemCnt="4">
      <hh:style id="0" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" />
      <hh:style id="1" name="개요 1" engName="Heading 1" paraPrIDRef="1" charPrIDRef="1" />
      <hh:style id="2" name="개요 2" engName="Heading 2" paraPrIDRef="2" charPrIDRef="2" />
      <hh:style id="3" name="개요 3" engName="Heading 3" paraPrIDRef="3" charPrIDRef="3" />
    </hh:styles>
  </hh:refList>
</hh:head>`;

  const hpfXml = `<?xml version="1.0" encoding="UTF-8"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" version="1.0">
  <opf:metadata>
    <opf:title>${xmlEsc(title)}</opf:title>
    <opf:meta name="creator">${xmlEsc(author)}</opf:meta>
    <opf:meta name="CreatedDate">2026-12-08T00:00:00Z</opf:meta>
  </opf:metadata>
</opf:package>`;

  const versionXml = `<?xml version="1.0" encoding="UTF-8"?>
<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" major="5" minor="1" micro="0" />`;

  const entries = [
    { name: 'mimetype', data: 'application/hwp+zip', compress: false },
    { name: 'version.xml', data: versionXml },
    { name: 'Contents/header.xml', data: headerXml },
    { name: 'Contents/content.hpf', data: hpfXml },
  ];

  const previewLines = [];

  (sections.length > 0 ? sections : [[]]).forEach((blocks, sIdx) => {
    const pXmls = [];
    for (const block of blocks) {
      const pbAttr = block.pageBreak ? ' pageBreak="1"' : '';
      if (block.type === 'heading') {
        const lvl = Math.max(1, Math.min(3, block.level || 1));
        previewLines.push(block.text);
        pXmls.push(
          `  <hp:p styleIDRef="${lvl}" paraPrIDRef="${lvl}"${pbAttr}><hp:run charPrIDRef="${lvl}"><hp:t>${xmlEsc(block.text)}</hp:t></hp:run></hp:p>`
        );
      } else if (block.type === 'paragraph') {
        previewLines.push(block.text);
        const fnXml = block.footnote
          ? `<hp:ctrl><hp:footNote><hp:subList><hp:p><hp:run><hp:t>${xmlEsc(block.footnote)}</hp:t></hp:run></hp:p></hp:subList></hp:footNote></hp:ctrl>`
          : '';
        pXmls.push(
          `  <hp:p styleIDRef="0" paraPrIDRef="0"${pbAttr}><hp:run charPrIDRef="0"><hp:t>${xmlEsc(block.text)}</hp:t>${fnXml}</hp:run></hp:p>`
        );
      } else if (block.type === 'table') {
        const capXml = block.caption
          ? `<hp:caption><hp:subList><hp:p><hp:run><hp:t>${xmlEsc(block.caption)}</hp:t></hp:run></hp:p></hp:subList></hp:caption>`
          : '';
        // Group cells by row for hp:tr
        const rowsMap = new Map();
        for (const c of block.cells) {
          if (!rowsMap.has(c.row)) rowsMap.set(c.row, []);
          rowsMap.get(c.row).push(c);
        }
        const trXmls = [...rowsMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, rowCells]) => {
            const tcXmls = rowCells
              .sort((a, b) => a.col - b.col)
              .map((c) => {
                const lines = String(c.text || '').split('\n');
                const subPs = lines
                  .map((l) => `<hp:p><hp:run><hp:t>${xmlEsc(l)}</hp:t></hp:run></hp:p>`)
                  .join('');
                return `<hp:tc><hp:cellAddr colAddr="${c.col}" rowAddr="${c.row}" /><hp:cellSpan colSpan="${c.colSpan || 1}" rowSpan="${c.rowSpan || 1}" /><hp:subList>${subPs}</hp:subList></hp:tc>`;
              })
              .join('');
            return `<hp:tr>${tcXmls}</hp:tr>`;
          })
          .join('');
        pXmls.push(
          `  <hp:p styleIDRef="0"${pbAttr}><hp:run charPrIDRef="0"><hp:tbl rowCnt="${block.rowCount}" colCnt="${block.colCount}">${capXml}${trXmls}</hp:tbl></hp:run></hp:p>`
        );
      }
    }

    const secXml = `<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
${pXmls.join('\n')}
</hs:sec>`;
    entries.push({ name: `Contents/section${sIdx}.xml`, data: secXml });
  });

  entries.push({ name: 'Preview/PrvText.txt', data: previewLines.join('\n') });
  return writeZip(entries);
}

function encodeHwpRecord(tagId, level, dataBuf) {
  const len = dataBuf.length;
  const headerLen = len >= 0xfff ? 8 : 4;
  const hdr = Buffer.alloc(headerLen);
  const packed = (tagId & 0x3ff) | ((level & 0x3ff) << 10) | ((len >= 0xfff ? 0xfff : len) << 20);
  hdr.writeUInt32LE(packed >>> 0, 0);
  if (len >= 0xfff) hdr.writeUInt32LE(len >>> 0, 4);
  return Buffer.concat([hdr, dataBuf]);
}

function encodeParaHeader(styleId = 0, pageBreak = false) {
  const b = Buffer.alloc(22, 0);
  b.writeUInt8(styleId, 10);
  b.writeUInt8(pageBreak ? 0x04 : 0x00, 11);
  return b;
}

function encodeParaText(text, { withTableControl = false } = {}) {
  const parts = [];
  if (withTableControl) {
    // Extended control code 11 (GSO/TABLE) takes 8 uint16 units (16 bytes)
    const ctrl = Buffer.alloc(16, 0);
    ctrl.writeUInt16LE(11, 0);
    parts.push(ctrl);
  }
  if (text) {
    parts.push(Buffer.from(text, 'utf16le'));
  }
  const end = Buffer.alloc(2);
  end.writeUInt16LE(13, 0); // PARA_BREAK
  parts.push(end);
  return Buffer.concat(parts);
}

/**
 * Build a spec-compliant HWP 5.0 binary (OLE2/CFBF + deflated BodyText) Buffer.
 */
export function buildHwp5Document({ sections = [], compressed = true, encrypted = false, drm = false }) {
  const fileHeader = Buffer.alloc(256, 0);
  Buffer.from('HWP Document File', 'ascii').copy(fileHeader, 0);
  // Version 5.1.0.1
  fileHeader.writeUInt32LE((5 << 24) | (1 << 16) | (0 << 8) | 1, 32);
  let flags = 0;
  if (compressed) flags |= 0x01;
  if (encrypted) flags |= 0x02;
  if (drm) flags |= 0x10;
  fileHeader.writeUInt32LE(flags, 36);

  // Build DocInfo with 4 styles: 0=Normal, 1=Heading 1, 2=Heading 2, 3=Heading 3
  const docInfoRecs = [];
  for (const name of ['바탕글', '개요 1', '개요 2', '개요 3']) {
    const u16 = Buffer.from(name, 'utf16le');
    const buf = Buffer.alloc(4 + u16.length);
    buf.writeUInt16LE(name.length, 0);
    u16.copy(buf, 2);
    docInfoRecs.push(encodeHwpRecord(HWPTAG.STYLE, 0, buf));
  }
  const docInfoRaw = Buffer.concat(docInfoRecs);
  const streams = {
    FileHeader: fileHeader,
    DocInfo: compressed ? zlib.deflateRawSync(docInfoRaw) : docInfoRaw,
  };

  const previewLines = [];
  (sections.length > 0 ? sections : [[]]).forEach((blocks, sIdx) => {
    const recs = [];
    for (const block of blocks) {
      if (block.type === 'heading') {
        const styleId = Math.max(1, Math.min(3, block.level || 1));
        previewLines.push(block.text);
        recs.push(encodeHwpRecord(HWPTAG.PARA_HEADER, 0, encodeParaHeader(styleId, Boolean(block.pageBreak))));
        recs.push(encodeHwpRecord(HWPTAG.PARA_TEXT, 1, encodeParaText(block.text)));
      } else if (block.type === 'paragraph') {
        previewLines.push(block.text);
        recs.push(encodeHwpRecord(HWPTAG.PARA_HEADER, 0, encodeParaHeader(0, Boolean(block.pageBreak))));
        recs.push(encodeHwpRecord(HWPTAG.PARA_TEXT, 1, encodeParaText(block.text)));
      } else if (block.type === 'table') {
        recs.push(encodeHwpRecord(HWPTAG.PARA_HEADER, 0, encodeParaHeader(0, Boolean(block.pageBreak))));
        recs.push(encodeHwpRecord(HWPTAG.PARA_TEXT, 1, encodeParaText('', { withTableControl: true })));
        // CTRL_HEADER for 'tbl ' (stored reversed as ' lbt')
        const ctrlBuf = Buffer.from([0x20, 0x6c, 0x62, 0x74]);
        recs.push(encodeHwpRecord(HWPTAG.CTRL_HEADER, 1, ctrlBuf));

        // HWPTAG_TABLE header: flags(4), rowCount(2), colCount(2), spacing(2), margins(8)
        const tblBuf = Buffer.alloc(18, 0);
        tblBuf.writeUInt16LE(block.rowCount, 4);
        tblBuf.writeUInt16LE(block.colCount, 6);
        recs.push(encodeHwpRecord(HWPTAG.TABLE, 2, tblBuf));

        for (const c of block.cells) {
          const lines = String(c.text || '').split('\n');
          const lh = Buffer.alloc(18, 0);
          lh.writeUInt16LE(lines.length, 0); // paraCount
          lh.writeUInt16LE(c.col, 6);
          lh.writeUInt16LE(c.row, 8);
          lh.writeUInt16LE(c.colSpan || 1, 10);
          lh.writeUInt16LE(c.rowSpan || 1, 12);
          recs.push(encodeHwpRecord(HWPTAG.LIST_HEADER, 2, lh));

          for (const line of lines) {
            recs.push(encodeHwpRecord(HWPTAG.PARA_HEADER, 3, encodeParaHeader(0, false)));
            recs.push(encodeHwpRecord(HWPTAG.PARA_TEXT, 4, encodeParaText(line)));
          }
        }
      }
    }
    const secRaw = Buffer.concat(recs);
    streams[`BodyText/Section${sIdx}`] = compressed ? zlib.deflateRawSync(secRaw) : secRaw;
  });

  streams.PrvText = Buffer.from(previewLines.join('\n') + '\0', 'utf16le');
  return buildCfbf(streams);
}

/**
 * Built-in zero-cost public Korean document samples (always $0 non-chargeable for trial/demo).
 */
export const BUILTIN_SAMPLES = Object.freeze({
  'gov-rfp-hwpx': {
    id: 'gov-rfp-hwpx',
    format: 'hwpx',
    description: '2026 공공 AI 문서지능화 제안요청서(RFP) 샘플 — 계층 제목, 병합셀 예산표, 각주 포함 (.hwpx)',
    build: () =>
      buildHwpxDocument({
        title: '2026년 공공행정 문서지능화 플랫폼 구축 제안요청서(RFP)',
        author: '디지털행정혁신단',
        sections: [
          [
            { type: 'heading', level: 1, text: '제1장 사업 개요' },
            {
              type: 'paragraph',
              text: '본 사업은 중앙행정기관 및 지방자치단체가 생산하는 HWP/HWPX 공문서와 복합 표 데이터를 검색증강생성(RAG) 표준 JSON으로 전환하기 위한 기반을 구축함을 목적으로 한다.',
              footnote: '공공데이터의 제공 및 이용 활성화에 관한 법률 제3조 및 행정효율과 협업 촉진에 관한 규정 준용',
            },
            { type: 'heading', level: 2, text: '1.1 사업 예산 및 추진 일정' },
            {
              type: 'table',
              caption: '표 1. 단계별 사업 예산 및 산출물 요약 (단위: 백만원)',
              rowCount: 4,
              colCount: 4,
              cells: [
                { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '구분' },
                { row: 0, col: 1, rowSpan: 1, colSpan: 2, text: '예산 배정 (국비/지방비)' },
                { row: 0, col: 3, rowSpan: 1, colSpan: 1, text: '핵심 산출물' },
                { row: 1, col: 0, rowSpan: 2, colSpan: 1, text: '1단계\n파서 구축' },
                { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '국비 180' },
                { row: 1, col: 2, rowSpan: 1, colSpan: 1, text: '지방비 60' },
                { row: 1, col: 3, rowSpan: 1, colSpan: 1, text: 'HWP/HWPX 구조화 엔진' },
                { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '국비 90' },
                { row: 2, col: 2, rowSpan: 1, colSpan: 1, text: '지방비 30' },
                { row: 2, col: 3, rowSpan: 1, colSpan: 1, text: '병합셀 표 검증 벤치마크' },
                { row: 3, col: 0, rowSpan: 1, colSpan: 1, text: '합계' },
                { row: 3, col: 1, rowSpan: 1, colSpan: 2, text: '총 360 백만원 (VAT 포함)' },
                { row: 3, col: 3, rowSpan: 1, colSpan: 1, text: '운영 매뉴얼 및 API 명세' },
              ],
            },
            { type: 'heading', level: 1, text: '제2장 기술 요구사항', pageBreak: true },
            {
              type: 'paragraph',
              text: '모든 문서는 임시 처리 후 즉시 파기(Zero-Retention)되어야 하며, 응답 메타데이터에는 SHA-256 원문 해시, 파서 버전, 페이지 수 및 지연시간(ms)만 기록한다.',
            },
          ],
        ],
      }),
  },

  'budget-table-hwp5': {
    id: 'budget-table-hwp5',
    format: 'hwp',
    description: '지방재정 분기별 집행실적 보고서 바이너리 HWP 5.0 샘플 — 압축 스트림 + 병합셀 표 (.hwp)',
    build: () =>
      buildHwp5Document({
        compressed: true,
        sections: [
          [
            { type: 'heading', level: 1, text: 'Ⅰ. 2026년 4분기 예산 집행 실적 보고' },
            {
              type: 'paragraph',
              text: '본 보고서는 2026년 4분기 주요 공공 인프라 사업의 예산 현액 대비 실제 집행률과 잔액 사유를 정리한 표준 HWP 5.0 바이너리 문서이다.',
            },
            { type: 'heading', level: 2, text: '1. 부서별 예산 집행 총괄표' },
            {
              type: 'table',
              rowCount: 4,
              colCount: 4,
              cells: [
                { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '부서명' },
                { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '예산현액(억원)' },
                { row: 0, col: 2, rowSpan: 1, colSpan: 1, text: '집행액(억원)' },
                { row: 0, col: 3, rowSpan: 1, colSpan: 1, text: '집행률(%)' },
                { row: 1, col: 0, rowSpan: 2, colSpan: 1, text: '도시교통국' },
                { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '42.5' },
                { row: 1, col: 2, rowSpan: 1, colSpan: 1, text: '39.1' },
                { row: 1, col: 3, rowSpan: 1, colSpan: 1, text: '92.0%' },
                { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '18.0' },
                { row: 2, col: 2, rowSpan: 1, colSpan: 1, text: '17.1' },
                { row: 2, col: 3, rowSpan: 1, colSpan: 1, text: '95.0%' },
                { row: 3, col: 0, rowSpan: 1, colSpan: 1, text: '총계' },
                { row: 3, col: 1, rowSpan: 1, colSpan: 1, text: '60.5' },
                { row: 3, col: 2, rowSpan: 1, colSpan: 1, text: '56.2' },
                { row: 3, col: 3, rowSpan: 1, colSpan: 1, text: '92.9%' },
              ],
            },
          ],
        ],
      }),
  },

  'statute-notice-hwpx': {
    id: 'statute-notice-hwpx',
    format: 'hwpx',
    description: '행정 입법예고 및 조문 개정안 대비표 샘플 (.hwpx)',
    build: () =>
      buildHwpxDocument({
        title: '전자문서 유통 표준 고시 일부개정안 입법예고',
        author: '표준정책과',
        sections: [
          [
            { type: 'heading', level: 1, text: '전자문서 유통 표준 고시 일부개정안' },
            { type: 'heading', level: 2, text: '제1조(목적)' },
            {
              type: 'paragraph',
              text: '이 고시는 행정기관 간 유통되는 전자문서의 개방형 포맷(KS X 6101) 준수 및 기계판독성 확보에 필요한 세부 기준을 정함을 목적으로 한다.',
            },
            { type: 'heading', level: 2, text: '신·구조문대비표' },
            {
              type: 'table',
              caption: '표 1. 개정 전후 조문 대비표',
              rowCount: 3,
              colCount: 2,
              cells: [
                { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '현행' },
                { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '개정안' },
                { row: 1, col: 0, rowSpan: 1, colSpan: 1, text: '제4조(문서형식) 문서는 한글 바이너리 형식으로 보관한다.' },
                { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '제4조(문서형식) 문서는 개방형 HWPX(KS X 6101) 형식으로 작성·보관함을 원칙으로 한다.' },
                { row: 2, col: 0, rowSpan: 1, colSpan: 1, text: '부칙: 2025년 1월 1일부터 시행한다.' },
                { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '부칙: 2027년 1월 1일부터 시행한다.' },
              ],
            },
          ],
        ],
      }),
  },
});

export function getSampleBuffer(sampleId) {
  const sample = BUILTIN_SAMPLES[sampleId];
  if (!sample) return null;
  return { ...sample, buffer: sample.build() };
}
