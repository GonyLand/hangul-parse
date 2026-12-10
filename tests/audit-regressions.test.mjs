import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocument } from '../src/extractor.mjs';
import { getSampleBuffer } from '../src/samples.mjs';
import { chargePpeResult } from '../src/actor-main.mjs';
import { startServer } from '../src/mcp-server.mjs';

test('real input takes precedence over the console default sample', async () => {
  const sample = getSampleBuffer('gov-rfp-hwpx');
  const result = await extractDocument({ sampleId: 'gov-rfp-hwpx', base64: sample.buffer.toString('base64') });
  assert.equal(result.status, 'ok');
  assert.equal(result.chargeable, true);
});

test('billing fails closed on missing request ID and unconfirmed charge', async () => {
  const result = { status: 'ok', chargeable: true };
  await assert.rejects(chargePpeResult({ charge: async () => ({ chargedCount: 1 }) }, result, { requireRequestId: true }), /BILLING_REQUEST_ID_REQUIRED/);
  const actor = { getChargingManager: () => ({ getPricingInfo: () => ({ isPayPerEvent: true, perEventPrices: { 'document-parsed': 0.02 } }) }), charge: async () => ({ chargedCount: 0 }) };
  await assert.rejects(chargePpeResult(actor, result, { requestId: 'r1', requireRequestId: true }), /BILLING_NOT_CONFIRMED/);
  actor.getChargingManager = () => ({ getPricingInfo: () => ({ isPayPerEvent: true, perEventPrices: {} }) });
  await assert.rejects(chargePpeResult(actor, result, { idempotencyKey: 'batch-document-0' }), /BILLING_EVENT_UNAVAILABLE/);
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
