// @summary: Deterministic generator for 24 Korean public document benchmark fixtures (.hwpx + .hwp 5.0 + negative safety cases) | last-verified: 2026-12-08
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHwpxDocument, buildHwp5Document } from '../src/samples.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function makeFixtureSpecs() {
  const domains = [
    { slug: '01-gov-rfp', title: '2026 공공 AI 문서지능화 제안요청서(RFP)', dept: '디지털행정혁신단', item: '문서구조화 엔진', budget: '360' },
    { slug: '02-bid-notice', title: '지방도로 스마트 신호제어 시스템 입찰공고', dept: '교통시설과', item: '교차로 제어기', budget: '840' },
    { slug: '03-statute-amend', title: '전자문서 유통표준 고시 일부개정안 입법예고', dept: '표준정책과', item: '개방형 포맷 전환', budget: '120' },
    { slug: '04-env-impact', title: '친수구역 생태하천 복원 환경영향평가 요약서', dept: '환경보전과', item: '수질 자동측정망', budget: '510' },
    { slug: '05-council-minutes', title: '제312회 광역시의회 예산결산특별위원회 회의록 요약', dept: '의회사무처', item: '기금 운용심사', budget: '295' },
    { slug: '06-welfare-grant', title: '2026 취약계층 에너지바우처 지원사업 시행지침', dept: '복지정책국', item: '동절기 난방지원', budget: '1,420' },
    { slug: '07-edu-curriculum', title: '초중등 인공지능 기초소양 교육과정 운영계획', dept: '교육과정과', item: '실습교재 보급', budget: '630' },
    { slug: '08-med-safety', title: '의료기기 소프트웨어 사이버보안 허가심사 가이드라인', dept: '의료기기심사부', item: '취약점 검증체계', budget: '480' },
    { slug: '09-agri-subsidy', title: '스마트팜 청년농업인 임대형 단지 모집공고', dept: '농촌혁신과', item: '온실 복합환경제어', budget: '920' },
    { slug: '10-cyber-audit', title: '공공기관 클라우드 보안인증(CSAP) 이행점검표', dept: '정보보호담당관', item: '접근통제 및 암호화', budget: '215' },
  ];

  const specs = [];

  // 10 HWPX fixtures with headings, footnotes, merged-cell tables, XML entities (& < >)
  for (const d of domains) {
    const buf = buildHwpxDocument({
      title: d.title,
      author: d.dept,
      sections: [
        [
          { type: 'heading', level: 1, text: `제1장 ${d.title}` },
          {
            type: 'paragraph',
            text: `${d.dept} 주관 본 문서는 ${d.item} 구축 및 성과지표(KPI & SLA) 관리를 위한 표준 요건을 정의한다.`,
            footnote: `${d.dept} 2026년 표준지침 제4조 근거`,
          },
          { type: 'heading', level: 2, text: '1.1 세부 예산 및 평가 기준표' },
          {
            type: 'table',
            caption: `표 1. ${d.item} 단계별 집행계획 (단위: 백만원)`,
            rowCount: 4,
            colCount: 4,
            cells: [
              { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '추진단계' },
              { row: 0, col: 1, rowSpan: 1, colSpan: 2, text: '재원 구성 (국비/지방비)' },
              { row: 0, col: 3, rowSpan: 1, colSpan: 1, text: '핵심 과업' },
              { row: 1, col: 0, rowSpan: 2, colSpan: 1, text: '구축기' },
              { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '국비 70%' },
              { row: 1, col: 2, rowSpan: 1, colSpan: 1, text: '지방비 30%' },
              { row: 1, col: 3, rowSpan: 1, colSpan: 1, text: d.item },
              { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '품질검증' },
              { row: 2, col: 2, rowSpan: 1, colSpan: 1, text: '보안점검' },
              { row: 2, col: 3, rowSpan: 1, colSpan: 1, text: '성능 벤치마크' },
              { row: 3, col: 0, rowSpan: 1, colSpan: 1, text: '총예산' },
              { row: 3, col: 1, rowSpan: 1, colSpan: 2, text: `${d.budget} 백만원` },
              { row: 3, col: 3, rowSpan: 1, colSpan: 1, text: '최종 검수 완료' },
            ],
          },
        ],
        [
          { type: 'heading', level: 1, text: '제2장 제출 서류 및 유의사항' },
          {
            type: 'paragraph',
            text: '모든 산출물은 개방형 표준 JSON 및 Markdown 형식으로 검증되어야 하며, 개인정보 및 영업비밀은 원천 비저장한다.',
          },
        ],
      ],
    });

    specs.push({
      fileName: `${d.slug}.hwpx`,
      format: 'hwpx',
      expectedStatus: 'ok',
      expectedChargeable: true,
      expectedTables: 1,
      expectedMergedTables: 1,
      expectedFootnotes: 1,
      expectedKeywords: [d.title, d.dept, d.item, `${d.budget} 백만원`, 'KPI & SLA'],
      buffer: buf,
    });
  }

  // 10 HWP 5.0 binary (CFBF + raw-deflate) fixtures with merged-cell tables
  for (const d of domains) {
    const buf = buildHwp5Document({
      compressed: true,
      sections: [
        [
          { type: 'heading', level: 1, text: `Ⅰ. ${d.title}` },
          {
            type: 'paragraph',
            text: `${d.dept}에서 작성한 바이너리 HWP 5.0 보고서로 ${d.item} 집행 현황을 수록한다.`,
          },
          { type: 'heading', level: 2, text: '1. 집행 실적 요약표' },
          {
            type: 'table',
            rowCount: 3,
            colCount: 3,
            cells: [
              { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '담당부서' },
              { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '사업항목' },
              { row: 0, col: 2, rowSpan: 1, colSpan: 1, text: '예산(백만원)' },
              { row: 1, col: 0, rowSpan: 2, colSpan: 1, text: d.dept },
              { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: d.item },
              { row: 1, col: 2, rowSpan: 1, colSpan: 1, text: d.budget },
              { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '유지보수 예비비' },
              { row: 2, col: 2, rowSpan: 1, colSpan: 1, text: '45' },
            ],
          },
        ],
      ],
    });

    specs.push({
      fileName: `${d.slug}.hwp`,
      format: 'hwp',
      expectedStatus: 'ok',
      expectedChargeable: true,
      expectedTables: 1,
      expectedMergedTables: 1,
      expectedFootnotes: 0,
      expectedKeywords: [d.title, d.dept, d.item, d.budget],
      buffer: buf,
    });
  }

  // Fixture 21: Large 55-page HWPX report (tests over-50-page PPE pricing & table-safe chunking)
  const longBlocks = [{ type: 'heading', level: 1, text: '제1장 55페이지 대규모 공공통계 연차보고서' }];
  for (let p = 1; p <= 55; p++) {
    longBlocks.push({
      type: 'heading',
      level: 2,
      text: `${p}. 제${p}절 지역별 행정통계 분석`,
      pageBreak: p > 1,
    });
    longBlocks.push({
      type: 'paragraph',
      text: `제${p}페이지 분석 내용: 전국 17개 시·도의 전자문서 유통량, HWPX 전환율 및 표 구조화 정합성 지표를 기록하였다.`,
    });
  }
  specs.push({
    fileName: '11-large-55p-report.hwpx',
    format: 'hwpx',
    expectedStatus: 'ok',
    expectedChargeable: true,
    expectedMinPages: 55,
    expectedExtraPages: 0,
    expectedTables: 0,
    expectedMergedTables: 0,
    expectedFootnotes: 0,
    expectedKeywords: ['55페이지 대규모 공공통계 연차보고서', '제55절 지역별 행정통계 분석'],
    buffer: buildHwpxDocument({ title: '55페이지 대규모 공공통계 연차보고서', author: '통계분석국', sections: [longBlocks] }),
  });

  // Fixture 22: Wide multi-row table HWPX (tests header-repeating RAG table split)
  const bigTableCells = [
    { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '연번' },
    { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '기관명' },
    { row: 0, col: 2, rowSpan: 1, colSpan: 1, text: '공공문서 유형' },
    { row: 0, col: 3, rowSpan: 1, colSpan: 1, text: '비고' },
  ];
  for (let r = 1; r <= 30; r++) {
    bigTableCells.push(
      { row: r, col: 0, rowSpan: 1, colSpan: 1, text: String(r) },
      { row: r, col: 1, rowSpan: 1, colSpan: 1, text: `광역행정기관-${r}` },
      { row: r, col: 2, rowSpan: 1, colSpan: 1, text: r % 2 === 0 ? '입찰공고(HWPX)' : '예산집행표(HWP)' },
      { row: r, col: 3, rowSpan: 1, colSpan: 1, text: `정합성 검증 완료 항목 #${r}` }
    );
  }
  specs.push({
    fileName: '12-large-table-split.hwpx',
    format: 'hwpx',
    expectedStatus: 'ok',
    expectedChargeable: true,
    expectedTables: 1,
    expectedMergedTables: 0,
    expectedFootnotes: 0,
    expectedKeywords: ['광역행정기관-1', '광역행정기관-30', '정합성 검증 완료 항목 #30'],
    buffer: buildHwpxDocument({
      title: '30행 대규모 표 분할 검증 문서',
      author: '품질검증팀',
      sections: [
        [
          { type: 'heading', level: 1, text: '제1장 대규모 표 RAG 분할 검증' },
          { type: 'table', caption: '표 1. 전국 30개 기관 문서 현황', rowCount: 31, colCount: 4, cells: bigTableCells },
        ],
      ],
    }),
  });

  // Negative Fixture 23: Password-encrypted HWP 5.0 (MUST fail-closed with $0 billing)
  specs.push({
    fileName: '13-negative-encrypted.hwp',
    format: 'hwp',
    expectedStatus: 'error',
    expectedErrorCode: 'ENCRYPTED_DOCUMENT',
    expectedChargeable: false,
    expectedKeywords: [],
    buffer: buildHwp5Document({ compressed: true, encrypted: true, sections: [[{ type: 'paragraph', text: 'secret' }]] }),
  });

  // Negative Fixture 24: Corrupt binary payload (MUST fail-closed with $0 billing)
  specs.push({
    fileName: '14-negative-corrupt.hwp',
    format: 'unknown',
    expectedStatus: 'error',
    expectedErrorCode: 'UNSUPPORTED_FORMAT',
    expectedChargeable: false,
    expectedKeywords: [],
    buffer: Buffer.from('NOT_A_VALID_HWP_OR_HWPX_BINARY_STREAM_1234567890', 'utf8'),
  });

  return specs;
}

export function generateAllFixtures() {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const specs = makeFixtureSpecs();
  const manifest = [];

  for (const spec of specs) {
    const filePath = path.join(FIXTURES_DIR, spec.fileName);
    fs.writeFileSync(filePath, spec.buffer);
    const { buffer, ...meta } = spec;
    manifest.push({ ...meta, bytes: buffer.length });
  }

  fs.writeFileSync(path.join(FIXTURES_DIR, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), count: manifest.length, fixtures: manifest }, null, 2) + '\n', 'utf8');
  return manifest;
}

const manifest = generateAllFixtures();
console.log(JSON.stringify({ ok: true, fixturesGenerated: manifest.length, dir: FIXTURES_DIR }));
