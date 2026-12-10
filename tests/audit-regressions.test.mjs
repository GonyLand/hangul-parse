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

test('batch charges successfully before publishing and stops on charge failure', async () => {
  const base64 = getSampleBuffer('gov-rfp-hwpx').buffer.toString('base64');
  const calls = [];
  const actor = { init: async () => {}, getInput: async () => ({ base64 }), charge: async (options) => { calls.push(options); return { chargedCount: 1 }; }, pushData: async () => calls.push('published'), exit: async ({ exitCode }) => calls.push(exitCode) };
  await runActorMain({ actor });
  assert.deepEqual(calls, [{ eventName: 'document-parsed', count: 1, idempotencyKey: 'batch-document-0' }, 'published', 0]);
  calls.length = 0;
  actor.charge = async () => ({ chargedCount: 0 });
  await assert.rejects(runActorMain({ actor }), /BILLING_CHARGE_NOT_COMPLETED/);
  assert.deepEqual(calls, [1]);
});

test('billing uses request identity and stops if unavailable or unsuccessful', async () => {
  const paid = { status: 'ok', chargeable: true };
  const calls = [];
  const actor = { charge: async options => { calls.push(options); return { chargedCount: 1 }; } };
  await chargePpeResult(actor, paid, { requestId: 'r1', requireRequestId: true });
  assert.deepEqual(calls, [{ eventName: 'document-parsed', count: 1, requestId: 'r1', idempotencyKey: 'request-r1' }]);
  await assert.rejects(chargePpeResult(actor, paid, { requireRequestId: true }), /BILLING_REQUEST_ID_REQUIRED/);
  actor.charge = async () => { throw new Error('network failure'); };
  await assert.rejects(chargePpeResult(actor, paid, { idempotencyKey: 'batch-document-0' }), /network failure/);
  assert.equal((await chargePpeResult(actor, { status: 'ok', chargeable: false })).charged, false);
});

test('hosted endpoints never return paid results on billing failure', async () => {
  const actor = { charge: async () => ({ chargedCount: 0 }) };
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1', onCharge: (result, requestId) => chargePpeResult(actor, result, { requestId, requireRequestId: true }) });
  const base64 = getSampleBuffer('gov-rfp-hwpx').buffer.toString('base64');
  try {
    const headers = { 'content-type': 'application/json', 'x-actor-request-id': 'r1' };
    const rest = await fetch(`http://127.0.0.1:${port}/v1/extract_document`, { method: 'POST', headers, body: JSON.stringify({ base64 }) });
    assert.equal(rest.status, 500);
    assert.equal((await rest.json()).error, 'BILLING_CHARGE_NOT_COMPLETED');
    const mcp = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'extract_document', arguments: { base64 } } }) });
    assert.equal((await mcp.json()).error.message, 'BILLING_CHARGE_NOT_COMPLETED');
    const missing = await fetch(`http://127.0.0.1:${port}/v1/extract_document`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ base64 }) });
    assert.equal((await missing.json()).error, 'BILLING_REQUEST_ID_REQUIRED');
  } finally { await new Promise(resolve => server.close(resolve)); }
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
