import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Usage: node glama/verify.mjs <command> [args...]');
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const exited = once(child, 'close');
exited.catch(() => {});
child.stdin.on('error', () => {});
const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
const lines = output[Symbol.asyncIterator]();
let id = 0;
async function timed(promise, label, ms = 30_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout: ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function send(message) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
async function rpc(method, params = {}) {
  const requestId = ++id;
  send({ id: requestId, method, params });
  const line = await timed(lines.next(), method);
  assert.equal(line.done, false, 'MCP exited before ' + method);
  const response = JSON.parse(line.value);
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, requestId, 'Unexpected response or notification');
  return response;
}
async function call(name, args = {}, expectedError = false) {
  const response = await rpc('tools/call', { name, arguments: args });
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, expectedError);
  return JSON.parse(response.result.content.find((v) => v.type === 'text').text);
}
function checkSample(doc) {
  assert.equal(doc.status, 'ok');
  assert.equal(doc.chargeable, false);
  assert.equal(doc.pricing_events.estimated_usd, 0);
  assert.equal(doc.retention_policy, 'ZERO_RETENTION_IN_MEMORY_ONLY');
  assert.match(doc.source_file_hash, /^[a-f0-9]{64}$/);
  assert.ok(doc.markdown?.trim());
}
try {
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'hangulparse-glama-smoke', version: '1.0.0' },
  });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'hangulparse-mcp');
  assert.ok(init.result.capabilities.tools);
  send({ method: 'notifications/initialized' });
  assert.deepEqual((await rpc('ping')).result, {});
  console.log('PASS initialize / notification / ping');

  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'extract_document', 'extract_for_rag', 'extract_hwp', 'get_schema',
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.properties.url, undefined);
  }
  const schema = await call('get_schema');
  assert.equal(schema.schema_version, '1.0.0');
  assert.ok(schema.builtin_samples.some((v) => v.id === 'gov-rfp-hwpx'));
  console.log('PASS tools/list and schema');

  const hwpx = await call('extract_hwp', { sampleId: 'gov-rfp-hwpx' });
  checkSample(hwpx);
  assert.ok(hwpx.tables.some((t) => t.hasMergedCells === true));
  const hwp = await call('extract_document', { sampleId: 'budget-table-hwp5' });
  checkSample(hwp);
  const rag = await call('extract_for_rag', { sampleId: 'statute-notice-hwpx' });
  checkSample(rag);
  assert.ok(rag.chunks.length > 0 && rag.chunks.every((c) => c.chunkId));
  console.log('PASS HWP/HWPX / merged tables / RAG / free samples');

  const bad = await call('extract_document', { base64: 'aGVsbG8=' }, true);
  assert.equal(bad.status, 'error');
  assert.equal(bad.chargeable, false);
  assert.equal(bad.pricing_events.estimated_usd, 0);
  for (const unsafe of [{ url: 'https://example.com/document.hwp' }, { filePath: '/etc/passwd' }]) {
    const rejected = await call('extract_document', unsafe, true);
    assert.equal(rejected.code, 'UNSUPPORTED_ARGUMENT');
    assert.equal(rejected.chargeable, false);
  }
  assert.equal((await rpc('unknown/method')).error.code, -32601);
  child.stdin.write('not-json\n');
  const invalid = JSON.parse((await timed(lines.next(), 'parse error')).value);
  assert.equal(invalid.error.code, -32700);
  assert.equal(invalid.id, null);
  console.log('PASS invalid input / blocked URL and file / JSON-RPC errors');

  child.stdin.end();
  const [code, signal] = await timed(exited, 'process exit');
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal((await timed(lines.next(), 'stdout EOF')).done, true);
  console.log('PASS clean shutdown; all smoke tests passed');
} catch (err) {
  console.error('FAIL:', err.message);
  child.stdin.end();
  child.kill('SIGTERM');
  process.exitCode = 1;
} finally { output.close(); }
