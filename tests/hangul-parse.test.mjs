// @summary: End-to-end invariant & integration tests for HangulParse (HWPX, HWP5, RAG chunks, SSRF guard, MCP HTTP, Apify PPE) | last-verified: 2026-12-08
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocument, extractForRag, assertSafeRemoteUrl, calculatePpeEvents } from '../src/extractor.mjs';
import { buildHwpxDocument, buildHwp5Document } from '../src/samples.mjs';
import { startServer } from '../src/mcp-server.mjs';
import { chargePpeResult } from '../src/actor-main.mjs';

test('HWPX native parser extracts headings, merged-cell tables (colSpan/rowSpan), captions, and footnotes', async () => {
  const res = await extractForRag({ sampleId: 'gov-rfp-hwpx', maxChunkChars: 1200 });
  assert.equal(res.status, 'ok');
  assert.equal(res.format, 'hwpx');
  assert.equal(res.parser, 'hangulparse-native-hwpx@1.0.0');
  assert.equal(res.chargeable, false); // Built-in sample is always $0
  assert.equal(res.pricing_events.estimated_usd, 0);
  assert.equal(res.retention_policy, 'PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY');
  assert.match(res.source_file_hash, /^[0-9a-f]{64}$/);

  assert.equal(res.heading_tree.length, 3);
  assert.equal(res.heading_tree[0].title, '제1장 사업 개요');
  assert.equal(res.tables.length, 1);
  assert.equal(res.tables[0].hasMergedCells, true);
  assert.equal(res.tables[0].rowCount, 4);
  assert.equal(res.tables[0].colCount, 4);
  assert.ok(res.tables[0].cells.some((c) => c.colSpan === 2));
  assert.ok(res.tables[0].cells.some((c) => c.rowSpan === 2));
  assert.equal(res.footnotes.length, 1);
  assert.ok(res.markdown.includes('총 360 백만원'));
  assert.ok(res.chunks.length >= 1);
  assert.ok(res.chunks.some((c) => c.tableIds.includes('tbl-1')));
});

test('HWP 5.0 binary (OLE2/CFBF + raw deflate) parser extracts Korean paragraphs and merged-cell tables', async () => {
  const buf = buildHwp5Document({
    compressed: true,
    sections: [
      [
        { type: 'heading', level: 1, text: 'Ⅰ. 분기 예산 보고' },
        { type: 'paragraph', text: '한글 바이너리 HWP 5.0 압축 스트림 테스트 문단입니다.' },
        {
          type: 'table',
          rowCount: 3,
          colCount: 3,
          cells: [
            { row: 0, col: 0, rowSpan: 1, colSpan: 1, text: '부서' },
            { row: 0, col: 1, rowSpan: 1, colSpan: 1, text: '항목' },
            { row: 0, col: 2, rowSpan: 1, colSpan: 1, text: '금액' },
            { row: 1, col: 0, rowSpan: 2, colSpan: 1, text: '기획조정실' },
            { row: 1, col: 1, rowSpan: 1, colSpan: 1, text: '인프라' },
            { row: 1, col: 2, rowSpan: 1, colSpan: 1, text: '120억' },
            { row: 2, col: 1, rowSpan: 1, colSpan: 1, text: '운영비' },
            { row: 2, col: 2, rowSpan: 1, colSpan: 1, text: '35억' },
          ],
        },
      ],
    ],
  });

  const res = await extractForRag({ buffer: buf });
  assert.equal(res.status, 'ok');
  assert.equal(res.format, 'hwp');
  assert.equal(res.parser, 'hangulparse-native-hwp5@1.0.0');
  assert.equal(res.chargeable, true);
  assert.equal(res.pricing_events.document_parsed, 1);
  assert.equal(res.pricing_events.estimated_usd, 0.02);
  assert.equal(res.tables.length, 1);
  assert.equal(res.tables[0].hasMergedCells, true);
  assert.ok(res.markdown.includes('기획조정실'));
  assert.ok(res.markdown.includes('120억'));
  assert.ok(res.chunks.length >= 1);
});

test('Encrypted HWP 5.0 and corrupt binaries fail closed with $0 billing and 3-way unsupportedStatus', async () => {
  const encBuf = buildHwp5Document({ compressed: true, encrypted: true, sections: [[{ type: 'paragraph', text: 'locked' }]] });
  const encRes = await extractDocument({ buffer: encBuf });
  assert.equal(encRes.status, 'error');
  assert.equal(encRes.chargeable, false);
  assert.equal(encRes.pricing_events.estimated_usd, 0);
  assert.equal(encRes.error.code, 'ENCRYPTED_DOCUMENT');
  assert.equal(encRes.error.unsupportedStatus, 'needs_input');

  const badRes = await extractDocument({ buffer: Buffer.from('corrupt-random-bytes') });
  assert.equal(badRes.status, 'error');
  assert.equal(badRes.chargeable, false);
  assert.equal(badRes.pricing_events.estimated_usd, 0);
});

test('Pay-Per-Event bills a flat $0.02 and $0 on error/sample', async () => {
  assert.deepEqual(calculatePpeEvents({ status: 'ok', pageCount: 10, isSample: false }), {
    chargeable: true,
    document_parsed: 1,
    extra_pages: 0,
    estimated_usd: 0.02,
    billing_reason: 'SUCCESSFUL_EXTRACTION',
  });
  assert.deepEqual(calculatePpeEvents({ status: 'ok', pageCount: 65, isSample: false }), {
    chargeable: true,
    document_parsed: 1,
    extra_pages: 0,
    estimated_usd: 0.02,
    billing_reason: 'SUCCESSFUL_EXTRACTION',
  });

  // Verify Apify Actor.charge adapter never charges on error or sample
  const calls = [];
  const mockActor = { getChargingManager: () => ({ getPricingInfo: () => ({ isPayPerEvent: true, perEventPrices: { 'document-parsed': 0.02 } }) }), charge: async (ev) => { calls.push(ev); return { chargedCount: 1 }; } };
  await chargePpeResult(mockActor, { status: 'error', chargeable: false, pricing_events: { document_parsed: 0, extra_pages: 0 } });
  await chargePpeResult(mockActor, { status: 'ok', chargeable: false, pricing_events: { document_parsed: 0, extra_pages: 0, billing_reason: 'FREE_BUILTIN_SAMPLE' } });
  assert.equal(calls.length, 0);

  await chargePpeResult(mockActor, { status: 'ok', chargeable: true, pricing_events: { document_parsed: 1, extra_pages: 5 } }, { requestId: 'request-1', requireRequestId: true });
  assert.deepEqual(calls, [
    { eventName: 'document-parsed', count: 1, requestId: 'request-1', idempotencyKey: 'document-request-1' },
  ]);
});

test('SSRF URL guard blocks private IPs, localhost, cloud metadata, and file:// scheme', () => {
  assert.throws(() => assertSafeRemoteUrl('http://127.0.0.1:8080/a.hwp'), /SSRF_BLOCKED_IPV4/);
  assert.throws(() => assertSafeRemoteUrl('http://169.254.169.254/latest/meta-data'), /SSRF_BLOCKED_IPV4/);
  assert.throws(() => assertSafeRemoteUrl('http://10.0.0.5/secret.hwpx'), /SSRF_BLOCKED_IPV4/);
  assert.throws(() => assertSafeRemoteUrl('http://localhost/test.hwp'), /SSRF_BLOCKED_HOST/);
  assert.throws(() => assertSafeRemoteUrl('file:///etc/passwd'), /DISALLOWED_URL_PROTOCOL/);
  assert.equal(assertSafeRemoteUrl('https://example.org/doc.hwpx'), 'https://example.org/doc.hwpx');
});

test('Remote MCP JSON-RPC 2.0 & REST HTTP server handles readiness probe, tools/list, tools/call, and blocks local filePath', async () => {
  const charged = [];
  const { server, port } = await startServer({
    port: 0,
    host: '127.0.0.1',
    onCharge: async (r) => charged.push(r.pricing_events),
  });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Apify Standby readiness probe
    const health = await fetch(`${baseUrl}/health`, { headers: { 'x-apify-container-server-readiness-probe': '1' } });
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.ok, true);
    assert.equal(hJson.standby_probe, true);

    // 2. MCP tools/list
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 4);

    // 3. MCP tools/call with free sample ($0 -> must NOT call onCharge)
    const sampleRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'extract_for_rag', arguments: { sampleId: 'statute-notice-hwpx' } },
      }),
    });
    const sampleRpc = await sampleRes.json();
    const sampleParsed = JSON.parse(sampleRpc.result.content[0].text);
    assert.equal(sampleParsed.status, 'ok');
    assert.equal(sampleParsed.chargeable, false);
    assert.equal(charged.length, 0);

    // 4. REST /v1/extract_document with base64 HWPX (chargeable -> MUST call onCharge once)
    const hwpxBuf = buildHwpxDocument({
      title: '원격 API 검증',
      sections: [[{ type: 'heading', level: 1, text: '원격 추출 테스트' }, { type: 'paragraph', text: '정상 추출 확인' }]],
    });
    const apiRes = await fetch(`${baseUrl}/v1/extract_document`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base64: hwpxBuf.toString('base64') }),
    });
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.status, 'ok');
    assert.equal(apiJson.chargeable, true);
    assert.equal(charged.length, 1);

    // 5. Security check: remote REST call attempting filePath MUST be rejected
    const localTry = await fetch(`${baseUrl}/v1/extract_document`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: 'package.json' }),
    });
    assert.equal(localTry.status, 422);
    const localJson = await localTry.json();
    assert.equal(localJson.status, 'error');
    assert.equal(localJson.chargeable, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
