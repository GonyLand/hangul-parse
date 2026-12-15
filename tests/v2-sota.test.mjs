// @summary: Comprehensive v2.0 SOTA test suite (ViewText AES-128-ECB decryption, nested tables, HwpSummaryInformation, HTML/CSV tables, independent table chunks, DOCX/XLSX/PDF, KVS export) | last-verified: 2026-12-15
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { buildCfbf } from '../src/cfbf.mjs';
import { writeZip } from '../src/zip.mjs';
const buildZip = (map) => writeZip(Object.entries(map).map(([name, data]) => ({ name, data })));
import {
  HWPTAG,
  parseHwp5Buffer,
  encryptViewTextSection,
  buildHwpSummaryInformation,
} from '../src/hwp5-parser.mjs';
import { parseHwpxBuffer } from '../src/hwpx-parser.mjs';
import { extractDocument, extractForRag } from '../src/extractor.mjs';
import { runActorMain } from '../src/actor-main.mjs';

function makeRecord(tagId, level, dataBuf) {
  const size = dataBuf.length;
  if (size < 0xfff) {
    const h = Buffer.alloc(4);
    h.writeUInt32LE(((tagId & 0x3ff) | ((level & 0x3ff) << 10) | ((size & 0xfff) << 20)) >>> 0, 0);
    return Buffer.concat([h, dataBuf]);
  }
  const h = Buffer.alloc(8);
  h.writeUInt32LE(((tagId & 0x3ff) | ((level & 0x3ff) << 10) | (0xfff << 20)) >>> 0, 0);
  h.writeUInt32LE(size >>> 0, 4);
  return Buffer.concat([h, dataBuf]);
}

function makeParaText(level, text) {
  return makeRecord(HWPTAG.PARA_TEXT, level, Buffer.from(`${text}\r`, 'utf16le'));
}

function makeCtrl(level, ctrlId4) {
  const b = Buffer.from([ctrlId4.charCodeAt(3), ctrlId4.charCodeAt(2), ctrlId4.charCodeAt(1), ctrlId4.charCodeAt(0)]);
  return makeRecord(HWPTAG.CTRL_HEADER, level, b);
}

function makeTableRec(level, rows, cols) {
  const b = Buffer.alloc(8, 0);
  b.writeUInt16LE(rows, 4);
  b.writeUInt16LE(cols, 6);
  return makeRecord(HWPTAG.TABLE, level, b);
}

function makeCellList(level, col, row, colSpan = 1, rowSpan = 1) {
  const b = Buffer.alloc(16, 0);
  b.writeUInt16LE(1, 0); // paraCount
  b.writeUInt16LE(col, 6);
  b.writeUInt16LE(row, 8);
  b.writeUInt16LE(colSpan, 10);
  b.writeUInt16LE(rowSpan, 12);
  return makeRecord(HWPTAG.LIST_HEADER, level, b);
}

function makeHwpFileHeader({ compressed = true, distributed = false } = {}) {
  const h = Buffer.alloc(256, 0);
  Buffer.from('HWP Document File', 'ascii').copy(h, 0);
  h.writeUInt32LE(0x05000300, 32);
  let flags = 0;
  if (compressed) flags |= 0x01;
  if (distributed) flags |= 0x04;
  h.writeUInt32LE(flags, 36);
  return h;
}

test('HWP 5.0 ViewText distribution document AES-128-ECB decryption + SummaryInformation metadata', async () => {
  const plainRecords = Buffer.concat([
    makeParaText(0, '제1장 조달청 배포용 공고문'),
    makeParaText(0, '본 문서는 배포용 ViewText 암호화 스트림에서 완전 복호화된 본문입니다.'),
    makeCtrl(0, 'head'),
    makeParaText(1, '대한민국 조달청 공식 머리말'),
  ]);

  const viewSec0 = encryptViewTextSection(plainRecords, { seed: 0x1a2b3c4d, compressed: true });
  const summaryStream = buildHwpSummaryInformation({
    title: '2026년 차세대 공공데이터 구축 제안요청서',
    author: '조달청 디지털혁신과',
    subject: '공공입찰',
    keywords: 'HWP,RAG,공공조달',
    created: '2026-12-01T09:00:00.000Z',
    modified: '2026-12-15T12:30:00.000Z',
  });

  const cfbf = buildCfbf({
    FileHeader: makeHwpFileHeader({ compressed: true, distributed: true }),
    'ViewText/Section0': viewSec0,
    '\u0005HwpSummaryInformation': summaryStream,
  });

  const res = await extractDocument({ buffer: cfbf });
  assert.equal(res.status, 'ok');
  assert.equal(res.format, 'hwp');
  assert.equal(res.metadata.distributed, true);
  assert.equal(res.metadata.title, '2026년 차세대 공공데이터 구축 제안요청서');
  assert.equal(res.metadata.author, '조달청 디지털혁신과');
  assert.equal(res.metadata.subject, '공공입찰');
  assert.equal(res.metadata.created, '2026-12-01T09:00:00.000Z');
  assert.match(res.markdown, /제1장 조달청 배포용 공고문/);
  assert.match(res.markdown, /ViewText 암호화 스트림에서 완전 복호화된 본문/);
  assert.ok(res.warnings.includes('DISTRIBUTION_DOCUMENT_MODE'));
  assert.deepEqual(res.headers_footers.headers, ['대한민국 조달청 공식 머리말']);
});

test('HWP 5.0 stack-based nested table preserves outer and inner tables without overwrite', () => {
  const plainRecords = Buffer.concat([
    makeCtrl(0, 'tbl '),
    makeTableRec(1, 2, 2),
    makeCellList(1, 0, 0, 1, 1),
    makeParaText(2, '구분'),
    makeCellList(1, 1, 0, 1, 1),
    makeParaText(2, '세부내역'),
    makeCellList(1, 0, 1, 1, 1),
    makeParaText(2, '사업비'),
    makeCellList(1, 1, 1, 1, 1),
    makeParaText(2, '총액 5억원'),
    // Nested table inside outer cell (1,1) at level 2
    makeCtrl(2, 'tbl '),
    makeTableRec(3, 2, 2),
    makeCellList(3, 0, 0, 1, 1),
    makeParaText(4, '항목'),
    makeCellList(3, 1, 0, 1, 1),
    makeParaText(4, '금액'),
    makeCellList(3, 0, 1, 1, 1),
    makeParaText(4, '인건비'),
    makeCellList(3, 1, 1, 1, 1),
    makeParaText(4, '3억원'),
    // Trailing paragraph at level 0
    makeParaText(0, '표 이후 본문 문단'),
  ]);

  const cfbf = buildCfbf({
    FileHeader: makeHwpFileHeader({ compressed: true, distributed: false }),
    'BodyText/Section0': zlib.deflateRawSync(plainRecords),
  });

  const parsed = parseHwp5Buffer(cfbf);
  assert.equal(parsed.tables.length, 2);
  const nested = parsed.tables.find((t) => t.isNested);
  const outer = parsed.tables.find((t) => !t.isNested);
  assert.ok(nested, 'nested table must be extracted');
  assert.ok(outer, 'outer table must remain intact');
  assert.equal(nested.parentTableId, outer.tableId);
  assert.deepEqual(nested.headers, ['항목', '금액']);
  assert.deepEqual(outer.headers, ['구분', '세부내역']);
  assert.match(outer.markdown, /사업비/);
  assert.match(outer.markdown, /Nested Table/);
  assert.match(outer.html, /<table>/);
  assert.match(outer.csv, /구분,세부내역/);
});

test('HWPX recursive nested tables, equations, hyperlinks, textboxes, and HTML/CSV/independent table chunks', async () => {
  const sectionXml = `<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p><hp:run><hp:t>제1장 수식 및 중첩표 테스트</hp:t></hp:run></hp:p>
  <hp:p>
    <hp:run>
      <hp:header><hp:subList><hp:p><hp:run><hp:t>공식문서 머리말</hp:t></hp:run></hp:p></hp:subList></hp:header>
      <hp:t>공식 포털: </hp:t>
      <hp:fieldBegin type="HYPERLINK"><hp:parameters><hp:stringParam name="Path">https://www.g2b.go.kr;1;0;0;</hp:stringParam></hp:parameters></hp:fieldBegin>
      <hp:t>나라장터</hp:t>
      <hp:fieldEnd/>
      <hp:t> 산식: </hp:t>
      <hp:equation><hp:script>E = mc^2</hp:script></hp:equation>
      <hp:drawText><hp:subList><hp:p><hp:run><hp:t>글상자 안내 문구</hp:t></hp:run></hp:p></hp:subList></hp:drawText>
    </hp:run>
  </hp:p>
  <hp:p>
    <hp:run>
      <hp:tbl rowCnt="2" colCnt="2">
        <hp:tr>
          <hp:tc><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="2" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>병합 헤더</hp:t></hp:run></hp:p></hp:subList></hp:tc>
        </hp:tr>
        <hp:tr>
          <hp:tc><hp:cellAddr colAddr="0" rowAddr="1"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>외부셀</hp:t></hp:run></hp:p></hp:subList></hp:tc>
          <hp:tc><hp:cellAddr colAddr="1" rowAddr="1"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>내부포함</hp:t><hp:tbl rowCnt="2" colCnt="2">
            <hp:tr>
              <hp:tc><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>내부키</hp:t></hp:run></hp:p></hp:subList></hp:tc>
              <hp:tc><hp:cellAddr colAddr="1" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>내부값</hp:t></hp:run></hp:p></hp:subList></hp:tc>
            </hp:tr>
            <hp:tr>
              <hp:tc><hp:cellAddr colAddr="0" rowAddr="1"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>A</hp:t></hp:run></hp:p></hp:subList></hp:tc>
              <hp:tc><hp:cellAddr colAddr="1" rowAddr="1"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:subList><hp:p><hp:run><hp:t>100</hp:t></hp:run></hp:p></hp:subList></hp:tc>
            </hp:tr>
          </hp:tbl></hp:run></hp:p></hp:subList></hp:tc>
        </hp:tr>
      </hp:tbl>
    </hp:run>
  </hp:p>
</hs:sec>`;

  const hwpx = buildZip({
    mimetype: 'application/hwp+zip',
    'Contents/section0.xml': sectionXml,
  });

  const parsed = parseHwpxBuffer(hwpx);
  assert.equal(parsed.tables.length, 2);
  assert.equal(parsed.equations.length, 1);
  assert.equal(parsed.equations[0].script, 'E = mc^2');
  assert.equal(parsed.links.length, 1);
  assert.equal(parsed.links[0].url, 'https://www.g2b.go.kr');
  assert.deepEqual(parsed.headersFooters.headers, ['공식문서 머리말']);

  const res = await extractForRag({
    buffer: hwpx,
    tableFormat: 'html',
    splitTablesAsChunks: true,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.table_format, 'html');
  assert.match(res.markdown, /\[나라장터\]\(https:\/\/www\.g2b\.go\.kr\)/);
  assert.match(res.markdown, /\$E = mc\^2\$/);
  assert.match(res.markdown, /글상자 안내 문구/);
  assert.match(res.markdown, /colspan="2"/);
  const tableChunks = res.chunks.filter((c) => c.chunkKind === 'table');
  assert.equal(tableChunks.length, 2);
  assert.deepEqual(tableChunks[0].headingPath, ['제1장 수식 및 중첩표 테스트']);
  assert.match(res.markdown, /내부키/);
  assert.match(res.markdown, /100/);
});

test('Native DOCX and XLSX parsers extract headings, merged tables, hyperlinks, and sheets', async () => {
  const docx = buildZip({
    'docProps/core.xml': `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>DOCX 테스트 보고서</dc:title><dc:creator>홍길동</dc:creator></cp:coreProperties>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="https://example.org/spec"/></Relationships>`,
    'word/document.xml': `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>DOCX 개요</w:t></w:r></w:p>
    <w:p><w:hyperlink r:id="rId1"><w:r><w:t>명세서 링크</w:t></w:r></w:hyperlink></w:p>
    <w:tbl>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>통합 헤더</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>항목1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>200</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
  });

  const docxRes = await extractDocument({ buffer: docx });
  assert.equal(docxRes.status, 'ok');
  assert.equal(docxRes.format, 'docx');
  assert.equal(docxRes.metadata.title, 'DOCX 테스트 보고서');
  assert.equal(docxRes.tables.length, 1);
  assert.equal(docxRes.tables[0].hasMergedCells, true);
  assert.match(docxRes.markdown, /# DOCX 개요/);
  assert.match(docxRes.markdown, /\[명세서 링크\]\(https:\/\/example\.org\/spec\)/);

  const xlsx = buildZip({
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="예산표" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst><si><t>부서</t></si><si><t>예산(백만원)</t></si><si><t>AI팀</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>450</v></c></row>
    </sheetData></worksheet>`,
  });

  const xlsxRes = await extractDocument({ buffer: xlsx });
  assert.equal(xlsxRes.status, 'ok');
  assert.equal(xlsxRes.format, 'xlsx');
  assert.equal(xlsxRes.tables.length, 1);
  assert.deepEqual(xlsxRes.tables[0].headers, ['부서', '예산(백만원)']);
  assert.match(xlsxRes.tables[0].csv, /AI팀,450/);
});

test('PDF parser extracts text from FlateDecode PDF streams and runActorMain exports KVS EXTRACTED.md & TABLES.json', async () => {
  const streamContent = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (1. Korean Public RFP Summary) Tj ET\n', 'latin1'));
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Title (Public Bid PDF) /Author (Kordata) >> endobj\n4 0 obj << /Filter /FlateDecode /Length ' + streamContent.length + ' >>\nstream\n', 'latin1'),
    streamContent,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);

  const pdfRes = await extractDocument({ buffer: pdf });
  assert.equal(pdfRes.status, 'ok');
  assert.equal(pdfRes.format, 'pdf');
  assert.match(pdfRes.markdown, /Korean Public RFP Summary/);

  // Verify KVS EXTRACTED.md & TABLES.json export in batch runActorMain
  const kvs = new Map();
  const pushed = [];
  const fakeActor = {
    async init() {},
    async getInput() {
      return { sampleId: 'gov-rfp-hwpx', mode: 'extract_for_rag', tableFormat: 'both', splitTablesAsChunks: true };
    },
    async charge() { return { chargedCount: 1 }; },
    async pushData(item) { pushed.push(item); },
    async setValue(key, value) { kvs.set(key, value); },
    async exit() {},
  };

  await runActorMain({ actor: fakeActor, registerProcessSignals: false });
  assert.equal(pushed.length, 1);
  assert.ok(kvs.has('EXTRACTED.md'));
  assert.ok(kvs.has('TABLES.json'));
  assert.ok(String(kvs.get('EXTRACTED.md')).includes('<table>'));
  assert.ok(Array.isArray(kvs.get('TABLES.json')) && kvs.get('TABLES.json').length > 0);
});

test('Codex review regressions: XLSX sparse OOM guard, DOCX w:sdt/nested IDs/headers, HWP5 eq tag 88, HTML rowspan & both-mode chunking', async () => {
  // 1. XLSX sparse far-cell guard (Z99999 must compact instead of allocating giant 2D grid)
  const sparseXlsx = buildZip({
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sparse" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Start</t></is></c></row><row r="99999"><c r="ZZ99999" t="inlineStr"><is><t>FarNote</t></is></c></row></sheetData></worksheet>`,
  });
  const sparseRes = await extractDocument({ buffer: sparseXlsx });
  assert.equal(sparseRes.status, 'ok');
  assert.ok(sparseRes.warnings.includes('XLSX_SHEET_0_SPARSE_COMPACTION'));
  assert.match(sparseRes.markdown, /FarNote/);

  // 2. DOCX w:sdtContent + nested table unique IDs + headers/footers
  const sdtDocx = buildZip({
    'word/header1.xml': `<?xml version="1.0"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>DOCX 공식 머리말</w:t></w:r></w:p></w:hdr>`,
    'word/footer1.xml': `<?xml version="1.0"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>DOCX 공식 꼬리말</w:t></w:r></w:p></w:ftr>`,
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:sdt><w:sdtContent><w:p><w:r><w:t>콘텐츠 컨트롤 본문</w:t></w:r></w:p></w:sdtContent></w:sdt>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>외부</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>내부</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
  });
  const sdtRes = await extractDocument({ buffer: sdtDocx, includeHeadersFooters: true });
  assert.equal(sdtRes.status, 'ok');
  assert.match(sdtRes.markdown, /콘텐츠 컨트롤 본문/);
  assert.deepEqual(sdtRes.headers_footers.headers, ['DOCX 공식 머리말']);
  assert.deepEqual(sdtRes.headers_footers.footers, ['DOCX 공식 꼬리말']);
  assert.equal(sdtRes.tables.length, 2);
  const [childTbl, parentTbl] = sdtRes.tables;
  assert.notEqual(childTbl.tableId, parentTbl.tableId);
  assert.equal(childTbl.parentTableId, parentTbl.tableId);

  // 3. HWP5 equation record using literal spec tag 88 (0x10 + 72)
  const eqScript = 'a^2 + b^2 = c^2';
  const eqBody = Buffer.alloc(6 + eqScript.length * 2, 0);
  eqBody.writeUInt16LE(eqScript.length, 4);
  Buffer.from(eqScript, 'utf16le').copy(eqBody, 6);
  const eqRecords = Buffer.concat([makeParaText(0, '수식 검증'), makeRecord(88, 1, eqBody)]);
  const eqHwp = buildCfbf({
    FileHeader: makeHwpFileHeader({ compressed: true }),
    'BodyText/Section0': zlib.deflateRawSync(eqRecords),
  });
  const eqRes = await extractDocument({ buffer: eqHwp });
  assert.equal(eqRes.equations.length, 1);
  assert.equal(eqRes.equations[0].script, eqScript);

  // 4. tableFormat='both' with small maxChunkChars never cuts <table>...</table> mid-tag
  const bothRes = await extractForRag({ sampleId: 'gov-rfp-hwpx', tableFormat: 'both', maxChunkChars: 300 });
  const htmlChunks = bothRes.chunks.filter((c) => c.content.includes('<table>'));
  assert.ok(htmlChunks.length >= 1);
  for (const hc of htmlChunks) {
    assert.ok(hc.content.includes('</table>'), 'HTML table must remain intact in a single chunk');
  }

  // 5. First-row rowspan stays in same HTML table section (no broken thead->tbody rowspan)
  const { buildStructuredTable } = await import('../src/markdown-utils.mjs');
  const spanned = buildStructuredTable({
    tableId: 't-span',
    sectionIndex: 0,
    pageEstimate: 1,
    rowCount: 3,
    colCount: 2,
    cells: [
      { row: 0, col: 0, rowSpan: 2, colSpan: 1, text: '그룹' },
      { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '상세1' },
      { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '상세2' },
      { row: 2, col: 0, rowSpan: 1, colSpan: 1, text: '합계' },
      { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '100' },
    ],
  });
  const theadMatch = spanned.html.match(/<thead>([\s\S]*?)<\/thead>/);
  assert.ok(theadMatch && theadMatch[1].includes('상세2'), 'rowspan from row 0 must keep spanned rows inside <thead>');

  // 6. Batch EXTRACTED.md preserves original document index when doc #1 fails
  const kvs2 = new Map();
  const batchActor = {
    async init() {},
    async getInput() {
      return { documents: [{ base64: Buffer.from('corrupt').toString('base64') }, { sampleId: 'gov-rfp-hwpx' }] };
    },
    async charge() { return { chargedCount: 1 }; },
    async pushData() {},
    async setValue(k, v) { kvs2.set(k, v); },
    async exit() {},
  };
  await runActorMain({ actor: batchActor, registerProcessSignals: false });
  assert.match(String(kvs2.get('EXTRACTED.md')), /Document #2/);
});
