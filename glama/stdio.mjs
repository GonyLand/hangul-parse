import { createInterface } from 'node:readline';
import { MCP_TOOLS } from '../src/mcp-server.mjs';
import { extractDocument, extractForRag, getOutputSchema } from '../src/extractor.mjs';

// Reuse the native parser and tool definitions, without starting HTTP or Apify.
const PROTOCOL = '2025-03-26';
const MAX_LINE_BYTES = 68 * 1024 * 1024;
const tools = MCP_TOOLS.map((original) => {
  const tool = structuredClone(original);
  delete tool.inputSchema.properties.url;
  const props = tool.inputSchema.properties;
  if (tool.name === 'get_schema') {
    tool.description = 'Return the HangulParse schema, Apify pricing metadata (informational only), and free sample IDs.';
  } else {
    tool.description = 'Native Korean HWP 5.0/HWPX extraction via Base64 or built-in sample ID; no URL, local file, or Office fallback. ' +
      (tool.name === 'extract_for_rag' ? 'Returns provenance-tagged RAG chunks.' : 'Returns Markdown, structured tables and provenance metadata.');
    tool.inputSchema.anyOf = [{ required: ['base64'] }, { required: ['sampleId'] }];
    tool.inputSchema.additionalProperties = false;
  }
  return tool;
});
const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
function write(message) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(message) + '\n', (err) => err ? reject(err) : resolve());
  });
}
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
const toolResult = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], isError,
});

async function dispatch(request) {
  if (!request || Array.isArray(request) || request.jsonrpc !== '2.0' ||
      typeof request.method !== 'string') {
    return fail(null, -32600, 'Invalid request');
  }
  // Notifications are one-way. The server is stateless.
  if (!Object.hasOwn(request, 'id')) return;
  const { id, method } = request;
  if (typeof id !== 'string' && typeof id !== 'number') {
    return fail(null, -32600, 'Invalid request ID');
  }
  const params = request.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    return fail(id, -32602, 'Invalid params');
  }
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'hangulparse-mcp', version: '1.0.0' },
      instructions: 'Native HWP 5.0/HWPX via Base64 or built-in samples. No network fetching or Apify billing.',
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools });
  if (method !== 'tools/call') return fail(id, -32601, 'Method not found');
  const tool = tools.find((candidate) => candidate.name === params.name);
  if (!tool) return fail(id, -32602, 'Unknown tool');
  const args = params.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return fail(id, -32602, 'Invalid tool arguments');
  }
  // Explicitly reject URLs/local paths/unknown args rather than invoking the
  // shared fetch path (redirect and DNS-rebinding protections need a separate audit).
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.inputSchema.properties, key)) {
      return reply(id, toolResult({ status: 'error', code: 'UNSUPPORTED_ARGUMENT', chargeable: false }, true));
    }
  }
  if (tool.name === 'get_schema') return reply(id, toolResult(getOutputSchema()));
  if (typeof args.base64 !== 'string' && typeof args.sampleId !== 'string') {
    return reply(id, toolResult({ status: 'error', code: 'MISSING_INPUT', chargeable: false }, true));
  }
  const opts = {
    base64: args.base64,
    sampleId: args.sampleId,
    includeChunks: Boolean(args.includeChunks),
    maxChunkChars: args.maxChunkChars,
    overlapChars: args.overlapChars,
    includeHeadingBreadcrumb: args.includeHeadingBreadcrumb,
    engine: 'native',
    allowLocalFile: false,
  };
  // No Actor SDK or charge callback. Output pricing fields are shared metadata.
  const result = tool.name === 'extract_for_rag' ? await extractForRag(opts) : await extractDocument(opts);
  return reply(id, toolResult(result, result.status !== 'ok'));
}

for await (const line of input) {
  if (!line.trim()) continue;
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
    await fail(null, -32600, 'Request too large');
    continue;
  }
  let request;
  try { request = JSON.parse(line); }
  catch { await fail(null, -32700, 'Parse error'); continue; }
  try { await dispatch(request); }
  catch {
    // Never log request/document data, tokens, URLs or paths.
    if (request && Object.hasOwn(request, 'id')) {
      await fail(request.id, -32603, 'Internal MCP error');
    }
  }
}
