// Optional, read-only protocol probe. Does not call parsing tools or change settings.
import assert from 'node:assert/strict';
const token = process.env.APIFY_API_TOKEN;
if (!token) throw new Error('Set APIFY_API_TOKEN locally before running this probe.');
const endpoint = 'https://kordata-labs--hangul-parse.apify.actor/mcp';
let session, version;
async function post(message) {
  const headers = {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (session) headers['Mcp-Session-Id'] = session;
  if (version) headers['MCP-Protocol-Version'] = version;
  const response = await fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    redirect: 'error', signal: AbortSignal.timeout(45_000),
  });
  const type = response.headers.get('content-type') || '';
  const body = await response.text();
  console.log(message.method + ': HTTP ' + response.status + ', ' + type);
  session ||= response.headers.get('mcp-session-id') || undefined;
  return { response, type, body };
}
function result({ response, type, body }, id) {
  assert.equal(response.status, 200, 'Unexpected HTTP status: check authorization');
  assert.ok(type.includes('application/json'), 'JSON-only probe; use MCP Inspector for SSE.');
  const rpc = JSON.parse(body);
  assert.equal(rpc.jsonrpc, '2.0');
  assert.equal(rpc.id, id);
  assert.ok(rpc.result, 'Missing result');
  return rpc.result;
}
try {
  const init = result(await post({ id: 1, method: 'initialize', params: {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'hangulparse-health-check', version: '1.0.0' },
  } }), 1);
  version = init.protocolVersion;
  const notification = await post({ method: 'notifications/initialized' });
  const valid = notification.response.status === 202 && notification.body.length === 0;
  if (!valid) console.error('FAIL notification: expected HTTP 202 with empty body');
  const tools = result(await post({ id: 2, method: 'tools/list', params: {} }), 2).tools;
  assert.deepEqual(tools.map(t => t.name).sort(), ['extract_document', 'extract_for_rag', 'extract_hwp', 'get_schema']);
  console.log('PASS remote tools/list');
  if (!valid) process.exitCode = 1;
} catch (err) {
  console.error('FAIL:', err.message);
  process.exitCode = 1;
}
