// @summary: SSRF-hardened HTTPS remote document downloader with DNS public-IP pinning, redirect re-validation, and byte/timeout caps | last-verified: 2026-12-15
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_REDIRECTS = 3;

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isBlockedIpv4(ip) {
  const nums = parseIpv4(ip);
  if (!nums) return true;
  const [a, b, c] = nums;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local & cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 TEST-NET-1
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  );
}

function expandIpv6MappedIpv4(lower) {
  // Handle ::ffff:127.0.0.1
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  // Handle ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:0001
  const hex = lower.match(/^(?:::(?:ffff:)?|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isBlockedIp(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return true;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(cleaned);
  if (ver === 4) return isBlockedIpv4(cleaned);
  if (ver === 6) {
    let normalized = cleaned;
    try {
      normalized = new URL(`https://[${cleaned}]/`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
      return true;
    }
    if (normalized === '::' || normalized === '::1') return true;
    const mappedV4 = expandIpv6MappedIpv4(normalized);
    if (mappedV4) return isBlockedIpv4(mappedV4);
    const firstHextet = normalized.split(':')[0];
    if (/^f[cd][0-9a-f]{2}$/.test(firstHextet)) return true; // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}$/.test(firstHextet)) return true; // ff00::/8 multicast
    if (normalized.startsWith('2001:db8:') || normalized.startsWith('2001:0db8:')) return true; // documentation
    if (normalized.startsWith('64:ff9b:')) return true; // NAT64 prefix
    if (normalized.startsWith('::ffff:')) return true; // any other IPv4-mapped form
    return false;
  }
  return true;
}

function parseSafeRemoteUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const err = new Error('INVALID_URL');
    err.code = 'INVALID_URL';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error(`DISALLOWED_URL_PROTOCOL: ${parsed.protocol}`);
    err.code = 'DISALLOWED_URL_PROTOCOL';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('SSRF_BLOCKED_CREDENTIALS');
    err.code = 'SSRF_BLOCKED_CREDENTIALS';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    const err = new Error(`SSRF_BLOCKED_HOST: ${host}`);
    err.code = 'SSRF_BLOCKED_HOST';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  const ipVer = net.isIP(host);
  if (ipVer !== 0 && isBlockedIp(host)) {
    const code = ipVer === 4 ? 'SSRF_BLOCKED_IPV4' : 'SSRF_BLOCKED_IPV6';
    const err = new Error(`${code}: ${host}`);
    err.code = code;
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  if (parsed.protocol !== 'https:') {
    const err = new Error(`DISALLOWED_URL_PROTOCOL: ${parsed.protocol} (HTTPS required)`);
    err.code = 'DISALLOWED_URL_PROTOCOL';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  return parsed;
}

/**
 * Validate URL syntax, HTTPS-only protocol, and non-private literal hostname/IP.
 */
export function assertSafeRemoteUrl(rawUrl) {
  return parseSafeRemoteUrl(rawUrl).toString();
}

async function resolveAndPinPublicIp(hostname, lookupFn = dns.lookup, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  const literalVer = net.isIP(cleanHost);
  if (literalVer !== 0) {
    if (isBlockedIp(cleanHost)) {
      const err = new Error(`SSRF_BLOCKED_IP: ${cleanHost}`);
      err.code = 'SSRF_BLOCKED_IP';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
    return { address: cleanHost, family: literalVer };
  }

  let records;
  let dnsTimer;
  try {
    records = await Promise.race([
      lookupFn(cleanHost, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        dnsTimer = setTimeout(() => {
          const err = new Error(`REMOTE_FETCH_TIMEOUT: DNS exceeded ${timeoutMs}ms`);
          err.code = 'REMOTE_FETCH_TIMEOUT';
          err.unsupportedStatus = 'needs_input';
          reject(err);
        }, timeoutMs);
        if (typeof dnsTimer.unref === 'function') dnsTimer.unref();
      }),
    ]);
  } catch (cause) {
    if (cause?.code === 'REMOTE_FETCH_TIMEOUT') throw cause;
    const err = new Error(`REMOTE_DNS_LOOKUP_FAILED: ${cause?.code || cause?.message || 'unknown'}`);
    err.code = 'REMOTE_DNS_LOOKUP_FAILED';
    err.unsupportedStatus = 'needs_input';
    throw err;
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error('REMOTE_DNS_EMPTY');
    err.code = 'REMOTE_DNS_EMPTY';
    err.unsupportedStatus = 'needs_input';
    throw err;
  }
  for (const rec of records) {
    if (!rec?.address || isBlockedIp(rec.address)) {
      const err = new Error(`SSRF_BLOCKED_RESOLVED_IP: ${rec?.address || 'unknown'}`);
      err.code = 'SSRF_BLOCKED_IP';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
  }
  const preferred = records.find((r) => r.family === 4) || records[0];
  return { address: preferred.address, family: preferred.family || net.isIP(preferred.address) };
}

export function buildPinnedHttpsRequestOptions(parsedUrl, pinned) {
  return {
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : 443,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    method: 'GET',
    agent: false, // Disable connection pooling so every request uses its freshly validated pinned IP.
    servername: parsedUrl.hostname,
    headers: {
      'user-agent': 'HangulParse/1.0 (+https://apify.com/kordata-labs/hangul-parse)',
      accept: 'application/octet-stream, application/hwp+zip, application/x-hwp, */*',
      connection: 'close',
    },
    lookup: (_host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      const all = typeof opts === 'object' && opts !== null && Boolean(opts.all);
      if (all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    },
  };
}

function defaultHttpsRequest(parsedUrl, pinned, { timeoutMs, maxBytes, httpsRequestFn = https.request }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    let wallTimer = null;

    const cleanup = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = httpsRequestFn(
      buildPinnedHttpsRequestOptions(parsedUrl, pinned),
      (res) => {
        activeRes = res;
        const statusCode = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          res.destroy();
          finishResolve({ redirectLocation: res.headers.location || null, statusCode });
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          const err = new Error(`REMOTE_HTTP_ERROR: HTTP ${statusCode}`);
          err.code = 'REMOTE_HTTP_ERROR';
          err.unsupportedStatus = 'needs_input';
          return finishError(err);
        }

        const contentLength = Number(res.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          res.destroy();
          const err = new Error(`DOCUMENT_TOO_LARGE: ${contentLength} > ${maxBytes}`);
          err.code = 'FILE_TOO_LARGE';
          err.unsupportedStatus = 'needs_input';
          return finishError(err);
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            const err = new Error(`DOCUMENT_TOO_LARGE: ${total} > ${maxBytes}`);
            err.code = 'FILE_TOO_LARGE';
            err.unsupportedStatus = 'needs_input';
            finishError(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finishResolve({ statusCode, buffer: Buffer.concat(chunks) });
        });
        res.on('error', (cause) => {
          const err = new Error(`REMOTE_STREAM_ERROR: ${cause?.message || 'unknown'}`);
          err.code = 'REMOTE_FETCH_FAILED';
          err.unsupportedStatus = 'needs_input';
          finishError(err);
        });
      }
    );

    // Enforce total wall-clock timeout across connection, headers, and body streaming.
    wallTimer = setTimeout(() => {
      if (activeRes) activeRes.destroy();
      req.destroy();
      const err = new Error(`REMOTE_FETCH_TIMEOUT: exceeded ${timeoutMs}ms`);
      err.code = 'REMOTE_FETCH_TIMEOUT';
      err.unsupportedStatus = 'needs_input';
      finishError(err);
    }, timeoutMs);
    if (typeof wallTimer.unref === 'function') wallTimer.unref();

    req.on('error', (cause) => {
      const err = new Error(`REMOTE_FETCH_FAILED: ${cause?.code || cause?.message || 'unknown'}`);
      err.code = 'REMOTE_FETCH_FAILED';
      err.unsupportedStatus = 'needs_input';
      finishError(err);
    });

    req.end();
  });
}

/**
 * Download a remote HTTPS document with DNS public-IP pinning and per-hop redirect validation.
 */
export async function fetchSafeRemoteBuffer(
  rawUrl,
  {
    maxBytes = 50 * 1024 * 1024,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    lookupFn = dns.lookup,
    requestFn = defaultHttpsRequest,
    httpsRequestFn = https.request,
  } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const err = new Error(`REMOTE_FETCH_TIMEOUT: exceeded ${timeoutMs}ms`);
      err.code = 'REMOTE_FETCH_TIMEOUT';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }

    const parsedUrl = parseSafeRemoteUrl(currentUrl);
    const pinned = await resolveAndPinPublicIp(parsedUrl.hostname, lookupFn, remainingMs);
    const afterDnsMs = deadline - Date.now();
    if (afterDnsMs <= 0) {
      const err = new Error(`REMOTE_FETCH_TIMEOUT: exceeded ${timeoutMs}ms`);
      err.code = 'REMOTE_FETCH_TIMEOUT';
      err.unsupportedStatus = 'needs_input';
      throw err;
    }
    const res = await requestFn(parsedUrl, pinned, { timeoutMs: afterDnsMs, maxBytes, httpsRequestFn });

    if (res.redirectLocation !== undefined) {
      if (!res.redirectLocation) {
        const err = new Error('REMOTE_REDIRECT_MISSING_LOCATION');
        err.code = 'REMOTE_REDIRECT_INVALID';
        err.unsupportedStatus = 'needs_input';
        throw err;
      }
      if (hop === maxRedirects) {
        const err = new Error(`REMOTE_TOO_MANY_REDIRECTS: max ${maxRedirects}`);
        err.code = 'REMOTE_TOO_MANY_REDIRECTS';
        err.unsupportedStatus = 'needs_input';
        throw err;
      }
      try {
        currentUrl = new URL(res.redirectLocation, parsedUrl).toString();
      } catch {
        const err = new Error('REMOTE_REDIRECT_INVALID_URL');
        err.code = 'REMOTE_REDIRECT_INVALID';
        err.unsupportedStatus = 'needs_input';
        throw err;
      }
      continue;
    }

    return res.buffer;
  }

  const err = new Error(`REMOTE_TOO_MANY_REDIRECTS: max ${maxRedirects}`);
  err.code = 'REMOTE_TOO_MANY_REDIRECTS';
  err.unsupportedStatus = 'needs_input';
  throw err;
}
