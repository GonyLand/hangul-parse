import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocument } from '../src/extractor.mjs';
import { getSampleBuffer } from '../src/samples.mjs';
import { chargePpeResult, runActorMain } from '../src/actor-main.mjs';
import { startServer } from '../src/mcp-server.mjs';

test('real input takes precedence over the console default sample', async () => {
  const sample = getSampleBuffer('gov-rfp-hwpx');
  const result = await extractDocument({ sampleId: 'gov-rfp-hwpx', base64: sample.buffer.toString('base64') });
  assert.equal(result.status, 'ok');
  assert.equal(result.chargeable, true);
});

test('batch fails before charging or publishing a paid result across restarts', async () => {
  const base64 = getSampleBuffer('gov-rfp-hwpx').buffer.toString('base64');
  let charges = 0, pushes = 0;
  const exits = [];
  const actor = { init: async () => {}, getInput: async () => ({ base64 }), charge: async () => { charges++; }, pushData: async () => { pushes++; }, exit: async (options) => { exits.push(options.exitCode); } };
  for (let i = 0; i < 2; i++) await assert.rejects(runActorMain({ actor }), /BILLING_TEMPORARILY_DISABLED/);
  assert.equal(charges, 0);
  assert.equal(pushes, 0);
  assert.deepEqual(exits, [1, 1]);
});

test('hosted REST and MCP fail before charging or returning paid results', async () => {
  let charges = 0;
  const actor = { charge: async () => { charges++; } };
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1', onCharge: (result, requestId) => chargePpeResult(actor, result, { requestId }) });
  const base64 = getSampleBuffer('gov-rfp-hwpx').buffer.toString('base64');
  try {
    for (const [path, body] of [['/v1/extract_document', { base64 }], ['/v1/extract_for_rag', { base64 }], ...['extract_hwp', 'extract_document', 'extract_for_rag'].map(name => ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { base64 } } }])]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-actor-request-id': 'same-request' }, body: JSON.stringify(body) });
      const payload = await response.json();
      if (path === '/mcp') {
        assert.equal(response.status, 200);
        assert.equal(payload.jsonrpc, '2.0');
        assert.equal(payload.error.message, 'BILLING_TEMPORARILY_DISABLED');
      } else {
        assert.equal(response.status, 500);
        assert.equal(payload.error, 'BILLING_TEMPORARILY_DISABLED');
      }
    }
    assert.equal(charges, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('paid operations never invoke billing even on retries and after failures', async () => {
  const result = { status: 'ok', chargeable: true };
  let charges = 0;
  const actor = { charge: async () => { charges++; throw new Error('ambiguous network failure'); } };
  for (const options of [{ idempotencyKey: 'batch-document-0' }, { idempotencyKey: 'batch-document-0' }, { requestId: 'r1', requireRequestId: true }, {}]) {
    await assert.rejects(chargePpeResult(actor, result, options), /BILLING_TEMPORARILY_DISABLED/);
  }
  assert.equal(charges, 0);
  assert.equal((await chargePpeResult(actor, { status: 'ok', chargeable: false })).charged, false);
});

test('REST and MCP pass their own Apify request ID to billing', async () => {
  const seen = [];
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1', onCharge: async (_, id) => { seen.push(id); } });
  const base64 = getSampleBuffer('gov-rfp-hwpx').buffer.toString('base64');
  try {
    const url = `http://127.0.0.1:${port}`;
    const rest = await fetch(`${url}/v1/extract_document`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-actor-request-id': 'rest-id' }, body: JSON.stringify({ base64 }) });
    assert.equal(rest.status, 200);
    const mcp = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-actor-request-id': 'mcp-id' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'extract_document', arguments: { base64 } } }) });
    assert.equal(mcp.status, 200);
    assert.deepEqual(seen, ['rest-id', 'mcp-id']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('URL input is blocked before resolving redirects or private DNS', async () => {
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'https://example.com/']) {
    const result = await extractDocument({ sampleId: 'gov-rfp-hwpx', url });
    assert.equal(result.status, 'error');
    assert.equal(result.chargeable, false);
  }
});
