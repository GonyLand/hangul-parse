// @summary: Zero-dependency Remote MCP (JSON-RPC 2.0 Streamable HTTP) + REST API + Apify Standby Server for HangulParse v2.0 | last-verified: 2026-12-15
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { extractDocument, extractForRag, getOutputSchema, SCHEMA_VERSION } from './extractor.mjs';

const MAX_JSON_BODY_BYTES = 68 * 1024 * 1024; // allows ~50MB base64 payload

export const MCP_TOOLS = Object.freeze([
  {
    name: 'extract_hwp',
    description:
      'Extract a Korean HWP/HWPX (including ViewText distribution HWP), PDF, DOCX, or XLSX document. Platform retention rules may apply. Built-in samples incur no document event; platform charges may apply.',
    inputSchema: {
      type: 'object',
      properties: {
        fileUrl: { type: 'string', description: 'Uploaded HTTPS file URL (e.g. Apify Key-Value Store URL) for a .hwp, .hwpx, .pdf, .docx, or .xlsx document.' },
        url: { type: 'string', description: 'Public HTTPS URL of a document (DNS-pinned SSRF protection enforced).' },
        base64: { type: 'string', description: 'Base64-encoded binary contents of the document' },
        sampleId: {
          type: 'string',
          enum: ['gov-rfp-hwpx', 'budget-table-hwp5', 'statute-notice-hwpx'],
          description: 'Built-in Korean sample; no document event. Platform start or usage charges may apply.',
        },
        tableFormat: { type: 'string', enum: ['markdown', 'html', 'both'], default: 'markdown', description: 'Table output format in markdown field (tables[] always includes markdown, html, and csv).' },
        includeChunks: { type: 'boolean', description: 'Also return RAG-ready provenance chunks', default: false },
        splitTablesAsChunks: { type: 'boolean', description: 'Emit each table as its own atomic RAG chunk with heading breadcrumb', default: false },
        includeHeadersFooters: { type: 'boolean', description: 'Include extracted headers/footers in body text (always present in headers_footers)', default: false },
        maxChunkChars: { type: 'integer', description: 'Max characters per RAG chunk (default 1200)', default: 1200 },
      },
    },
  },
  {
    name: 'extract_document',
    description:
      'Extract HWP/HWPX (ViewText decrypted, nested tables), PDF, DOCX, or XLSX into deterministic Markdown, HTML/CSV tables (colSpan/rowSpan preserved), equations, links, footnotes, and metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        fileUrl: { type: 'string', description: 'Uploaded HTTPS file URL for a .hwp, .hwpx, .pdf, .docx, or .xlsx document.' },
        url: { type: 'string', description: 'Public HTTPS URL of a document.' },
        base64: { type: 'string' },
        sampleId: { type: 'string', enum: ['gov-rfp-hwpx', 'budget-table-hwp5', 'statute-notice-hwpx'] },
        tableFormat: { type: 'string', enum: ['markdown', 'html', 'both'], default: 'markdown' },
        includeChunks: { type: 'boolean', default: false },
        splitTablesAsChunks: { type: 'boolean', default: false },
        includeHeadersFooters: { type: 'boolean', default: false },
        maxChunkChars: { type: 'integer', default: 1200 },
        overlapChars: { type: 'integer', default: 150 },
      },
    },
  },
  {
    name: 'extract_for_rag',
    description:
      'Extract Korean HWP/HWPX/PDF/DOCX/XLSX documents directly into table-safe, provenance-tagged RAG chunks (chunkId, chunkKind, headingPath, pageStart/End, tableIds, Korean-aware token count) alongside full Markdown and structured Markdown/HTML/CSV tables.',
    inputSchema: {
      type: 'object',
      properties: {
        fileUrl: { type: 'string', description: 'Uploaded HTTPS file URL for a document.' },
        url: { type: 'string', description: 'Public HTTPS URL of a document.' },
        base64: { type: 'string' },
        sampleId: { type: 'string', enum: ['gov-rfp-hwpx', 'budget-table-hwp5', 'statute-notice-hwpx'] },
        tableFormat: { type: 'string', enum: ['markdown', 'html', 'both'], default: 'markdown' },
        splitTablesAsChunks: { type: 'boolean', default: true },
        includeHeadersFooters: { type: 'boolean', default: false },
        maxChunkChars: { type: 'integer', default: 1200 },
        overlapChars: { type: 'integer', default: 150 },
        includeHeadingBreadcrumb: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'get_schema',
    description: 'Return the output schema, document event pricing rules, and sample IDs. Platform charges may apply.',
    inputSchema: { type: 'object', properties: {} },
  },
]);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('INVALID_JSON_BODY');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-hangulparse-schema': SCHEMA_VERSION,
    'x-retention-policy': 'platform-storage-may-apply',
  });
  res.end(body);
}

async function handleMcpRpc(rpcReq, { onCharge, requestId }) {
  const id = rpcReq?.id ?? null;
  const method = rpcReq?.method;
  const params = rpcReq?.params || {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'hangulparse-mcp', version: '2.0.0' },
      },
    };
  }

  if (method === 'notifications/initialized' || method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const args = params.arguments || {};
    if (toolName === 'get_schema') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(getOutputSchema(), null, 2) }],
          isError: false,
        },
      };
    }

    if (toolName === 'extract_hwp' || toolName === 'extract_document' || toolName === 'extract_for_rag') {
      const safeInput = {
        fileUrl: args.fileUrl,
        url: args.url,
        base64: args.base64,
        sampleId: args.sampleId,
        tableFormat: args.tableFormat,
        includeChunks: toolName === 'extract_for_rag' ? true : Boolean(args.includeChunks),
        splitTablesAsChunks: args.splitTablesAsChunks !== undefined ? Boolean(args.splitTablesAsChunks) : (toolName === 'extract_for_rag'),
        includeHeadersFooters: Boolean(args.includeHeadersFooters),
        maxChunkChars: args.maxChunkChars,
        overlapChars: args.overlapChars,
        includeHeadingBreadcrumb: args.includeHeadingBreadcrumb,
        allowLocalFile: false,
      };
      const result = toolName === 'extract_for_rag' ? await extractForRag(safeInput) : await extractDocument(safeInput);
      if (result.chargeable && typeof onCharge === 'function') {
        try {
          await onCharge(result, requestId);
        } catch (err) {
          return { jsonrpc: '2.0', id, error: { code: -32000, message: err?.message?.startsWith('BILLING_') ? err.message : 'BILLING_CHARGE_FAILED' } };
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: result.status !== 'ok',
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unsupported MCP method: ${method}` },
  };
}

export function createHangulParseServer({ onCharge = null } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'hangulparse',
          version: '2.0.0',
          schema_version: SCHEMA_VERSION,
          retention_policy: 'PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY',
          endpoints: ['/health', '/v1/schema', '/v1/extract_document', '/v1/extract_for_rag', '/mcp'],
          standby_probe: Boolean(req.headers['x-apify-container-server-readiness-probe']),
        });
      }

      if (req.method === 'GET' && pathname === '/v1/schema') {
        return sendJson(res, 200, getOutputSchema());
      }

      if (req.method === 'POST' && (pathname === '/v1/extract_document' || pathname === '/v1/extract_for_rag')) {
        const body = await readJsonBody(req);
        const safeInput = {
          fileUrl: body.fileUrl,
          url: body.url,
          base64: body.base64,
          sampleId: body.sampleId,
          engine: body.engine || 'auto',
          tableFormat: body.tableFormat,
          includeChunks: pathname === '/v1/extract_for_rag' ? true : Boolean(body.includeChunks),
          splitTablesAsChunks: Boolean(body.splitTablesAsChunks),
          includeHeadersFooters: Boolean(body.includeHeadersFooters),
          maxChunkChars: body.maxChunkChars,
          overlapChars: body.overlapChars,
          includeHeadingBreadcrumb: body.includeHeadingBreadcrumb,
          allowLocalFile: false,
        };
        const result = pathname === '/v1/extract_for_rag'
          ? await extractForRag(safeInput)
          : await extractDocument(safeInput);
        if (result.chargeable && typeof onCharge === 'function') {
          try {
            await onCharge(result, req.headers['x-actor-request-id']);
          } catch (err) {
            throw new Error(err?.message?.startsWith('BILLING_') ? err.message : 'BILLING_CHARGE_FAILED');
          }
        }
        return sendJson(res, result.status === 'ok' ? 200 : 422, result);
      }

      if (req.method === 'POST' && pathname === '/mcp') {
        const rpc = await readJsonBody(req);
        const response = await handleMcpRpc(rpc, { onCharge, requestId: req.headers['x-actor-request-id'] });
        return sendJson(res, 200, response);
      }

      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: pathname });
    } catch (err) {
      const code = err?.statusCode || 500;
      return sendJson(res, code, { ok: false, error: err?.message || 'INTERNAL_SERVER_ERROR' });
    }
  });
}

export function startServer({ port = Number(process.env.APIFY_CONTAINER_PORT || process.env.PORT || 8787), host = '0.0.0.0', onCharge = null } = {}) {
  const server = createHangulParseServer({ onCharge });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      resolve({ server, port: server.address().port, host });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().then(({ port, host }) => {
    console.log(JSON.stringify({ event: 'hangulparse_server_listening', host, port, schema: SCHEMA_VERSION }));
  });
}
