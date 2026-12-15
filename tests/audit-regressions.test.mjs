import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { extractDocument } from '../src/extractor.mjs';
import { buildPinnedHttpsRequestOptions, fetchSafeRemoteBuffer, isBlockedIp } from '../src/safe-fetch.mjs';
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

test('URL input blocks private/loopback/HTTP/DNS-rebind/redirect SSRF and allows pinned public HTTPS', async () => {
  // Literal private, loopback, IPv4-mapped IPv6, and plaintext HTTP are blocked
  for (const url of [
    'http://127.0.0.1/',
    'http://[::1]/',
    'https://[::ffff:127.0.0.1]/doc.hwp',
    'https://169.254.169.254/latest/meta-data',
    'http://example.com/doc.hwpx',
    'https://user:pass@example.com/doc.hwpx',
  ]) {
    const result = await extractDocument({ sampleId: 'gov-rfp-hwpx', url });
    assert.equal(result.status, 'error');
    assert.equal(result.chargeable, false);
  }

  assert.equal(isBlockedIp('::ffff:10.0.0.1'), true);
  assert.equal(isBlockedIp('0:0:0:0:0:0:0:1'), true);
  assert.equal(isBlockedIp('100.64.0.1'), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);

  // DNS response containing any private IP is rejected
  await assert.rejects(
    fetchSafeRemoteBuffer('https://docs.example.org/a.hwpx', {
      lookupFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.2', family: 4 },
      ],
    }),
    /SSRF_BLOCKED_RESOLVED_IP/
  );

  // Redirect to private host is blocked before requesting it
  await assert.rejects(
    fetchSafeRemoteBuffer('https://docs.example.org/redirect.hwpx', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => ({ redirectLocation: 'https://169.254.169.254/latest/meta-data', statusCode: 302 }),
    }),
    /SSRF_BLOCKED_IP/
  );

  // Too many redirects blocked
  await assert.rejects(
    fetchSafeRemoteBuffer('https://docs.example.org/loop.hwpx', {
      maxRedirects: 2,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => ({ redirectLocation: 'https://docs.example.org/next.hwpx', statusCode: 302 }),
    }),
    /REMOTE_TOO_MANY_REDIRECTS/
  );

  // Valid pinned public HTTPS redirect -> downloads buffer and parses as chargeable customer document
  const sampleBuf = getSampleBuffer('gov-rfp-hwpx').buffer;
  let hopCount = 0;
  const pinnedIps = [];
  const extracted = await extractDocument({
    sampleId: 'gov-rfp-hwpx',
    fileUrl: 'https://api.apify.com/v2/key-value-stores/abc/records/upload.hwpx',
    fetchRemote: (u, opts) =>
      fetchSafeRemoteBuffer(u, {
        ...opts,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        requestFn: async (_parsed, pinned) => {
          pinnedIps.push(pinned.address);
          hopCount += 1;
          if (hopCount === 1) {
            return { redirectLocation: 'https://cdn.apify.com/files/upload.hwpx', statusCode: 302 };
          }
          return { statusCode: 200, buffer: sampleBuf };
        },
      }),
  });
  assert.equal(extracted.status, 'ok');
  assert.equal(extracted.chargeable, true);
  assert.deepEqual(pinnedIps, ['93.184.216.34', '93.184.216.34']);
});

test('safe-fetch disables connection pooling, destroys error/redirect streams, and enforces wall-clock timeout', async () => {
  // 1. Pinned HTTPS options must disable agent pooling so sockets are never reused across DNS lookups
  const opts = buildPinnedHttpsRequestOptions(new URL('https://docs.example.org/a.hwpx'), { address: '93.184.216.34', family: 4 });
  assert.equal(opts.agent, false);
  assert.equal(opts.headers.connection, 'close');

  // 2. Redirect and HTTP error responses must immediately destroy the response stream
  let redirectDestroyed = false;
  let errorDestroyed = false;
  let hop = 0;
  await assert.rejects(
    fetchSafeRemoteBuffer('https://docs.example.org/start.hwpx', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsRequestFn: (_reqOpts, cb) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          hop += 1;
          const res = new EventEmitter();
          if (hop === 1) {
            res.statusCode = 302;
            res.headers = { location: 'https://docs.example.org/err.hwpx' };
            res.destroy = () => { redirectDestroyed = true; };
          } else {
            res.statusCode = 500;
            res.headers = {};
            res.destroy = () => { errorDestroyed = true; };
          }
          cb(res);
        };
        return req;
      },
    }),
    /REMOTE_HTTP_ERROR/
  );
  assert.equal(redirectDestroyed, true);
  assert.equal(errorDestroyed, true);

  // 3. DNS lookup exceeding wall-clock timeout is aborted
  await assert.rejects(
    fetchSafeRemoteBuffer('https://slow-dns.example.org/a.hwpx', {
      timeoutMs: 30,
      lookupFn: () => new Promise(() => {}),
    }),
    /REMOTE_FETCH_TIMEOUT/
  );

  // 4. Slow-trickle response body exceeding wall-clock timeout is destroyed
  let trickleResDestroyed = false;
  let trickleReqDestroyed = false;
  await assert.rejects(
    fetchSafeRemoteBuffer('https://trickle.example.org/a.hwpx', {
      timeoutMs: 60,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsRequestFn: (_reqOpts, cb) => {
        const req = new EventEmitter();
        let interval = null;
        req.destroy = () => {
          trickleReqDestroyed = true;
          if (interval) clearInterval(interval);
        };
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          res.destroy = () => {
            trickleResDestroyed = true;
            if (interval) clearInterval(interval);
          };
          cb(res);
          interval = setInterval(() => res.emit('data', Buffer.from('a')), 15);
          if (typeof interval.unref === 'function') interval.unref();
        };
        return req;
      },
    }),
    /REMOTE_FETCH_TIMEOUT/
  );
  assert.equal(trickleResDestroyed, true);
  assert.equal(trickleReqDestroyed, true);
});

test('Standby mode disables SDK auto-shutdown, exits 0 on aborting, and reboots on migrating', async () => {
  const prevOrigin = process.env.APIFY_META_ORIGIN;
  const prevPort = process.env.ACTOR_STANDBY_PORT;
  process.env.APIFY_META_ORIGIN = 'STANDBY';
  process.env.ACTOR_STANDBY_PORT = '0';

  const initCalls = [];
  const listeners = new Map();
  const exits = [];
  const reboots = [];
  const makeActor = () => ({
    init: async (opts) => initCalls.push(opts),
    on: (ev, fn) => listeners.set(ev, fn),
    exit: async (opts) => exits.push(opts),
    reboot: async () => reboots.push('reboot'),
  });

  try {
    // Case A: aborting -> exit(0) once, no reboot
    const handleA = await runActorMain({ actor: makeActor(), registerProcessSignals: false });
    assert.deepEqual(initCalls[0], { gracefulShutdown: false });
    assert.ok(listeners.has('aborting'));
    assert.ok(listeners.has('migrating'));
    listeners.get('aborting')();
    listeners.get('migrating')(); // duplicate signal must be idempotent
    await handleA.shutdown('aborting');
    assert.equal(exits.length, 1);
    assert.equal(exits[0].exitCode, 0);
    assert.equal(reboots.length, 0);

    // Case B: migrating -> reboot() once, no exit() collision
    listeners.clear();
    const handleB = await runActorMain({ actor: makeActor(), registerProcessSignals: false });
    listeners.get('migrating')();
    await handleB.shutdown('migrating', { action: 'reboot' });
    assert.equal(reboots.length, 1);
    assert.equal(exits.length, 1);
  } finally {
    if (prevOrigin === undefined) delete process.env.APIFY_META_ORIGIN;
    else process.env.APIFY_META_ORIGIN = prevOrigin;
    if (prevPort === undefined) delete process.env.ACTOR_STANDBY_PORT;
    else process.env.ACTOR_STANDBY_PORT = prevPort;
  }
});

test('Apify input schema exposes fileupload widget as primary field with sample prefill', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../.actor/input_schema.json', import.meta.url), 'utf8'));
  const keys = Object.keys(schema.properties);
  assert.equal(keys[0], 'fileUrl');
  assert.equal(schema.properties.fileUrl.editor, 'fileupload');
  assert.equal(schema.properties.sampleId.prefill, 'gov-rfp-hwpx');
});
