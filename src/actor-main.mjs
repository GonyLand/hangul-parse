// @summary: Apify Pay-Per-Event Actor entrypoint supporting Batch Run (with KVS EXTRACTED.md & TABLES.json exports) and Standby MCP/HTTP Server modes | last-verified: 2026-12-15
import { pathToFileURL } from 'node:url';
import { extractDocument, extractForRag } from './extractor.mjs';
import { startServer } from './mcp-server.mjs';

/**
 * Load Apify SDK dynamically when running inside Apify Cloud (or when installed),
 * falling back cleanly to a local dry-run harness so tests run with zero external deps.
 */
async function loadApifyActorSdk() {
  try {
    const mod = await import('apify');
    return mod.Actor || mod.default?.Actor || null;
  } catch {
    return null;
  }
}

export async function chargePpeResult(Actor, result, { idempotencyKey, requestId, requireRequestId = false } = {}) {
  if (!result || result.status !== 'ok' || !result.chargeable) {
    return { charged: false, reason: result?.pricing_events?.billing_reason || 'NON_CHARGEABLE' };
  }
  if (requireRequestId && (typeof requestId !== 'string' || !requestId.trim())) {
    throw new Error('BILLING_REQUEST_ID_REQUIRED');
  }
  if (!Actor || typeof Actor.charge !== 'function') throw new Error('BILLING_UNAVAILABLE');
  const charge = await Actor.charge({ eventName: 'document-parsed', count: 1,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(requestId ? { requestId, idempotencyKey: `request-${requestId}` } : {}),
  });
  if (charge?.chargedCount !== 1) throw new Error('BILLING_CHARGE_NOT_COMPLETED');
  return { charged: true };
}

export async function runActorMain({ actor, registerProcessSignals = true, shutdownTimeoutMs = 20_000 } = {}) {
  const Actor = actor === undefined ? await loadApifyActorSdk() : actor;
  if (!Actor && /^(1|true)$/i.test(process.env.APIFY_IS_AT_HOME || '')) throw new Error('APIFY_SDK_REQUIRED');
  const isStandby = process.env.APIFY_META_ORIGIN === 'STANDBY' || process.env.HANGULPARSE_MODE === 'standby';

  if (Actor) {
    await Actor.init(isStandby ? { gracefulShutdown: false } : {});
  }

  if (isStandby) {
    const port = Number(
      process.env.ACTOR_STANDBY_PORT ||
      process.env.ACTOR_WEB_SERVER_PORT ||
      process.env.APIFY_CONTAINER_PORT ||
      8787
    );
    const { server } = await startServer({
      port,
      onCharge: async (result, requestId) => {
        await chargePpeResult(Actor, result, { requestId, requireRequestId: true });
      },
    });

    let shutdownPromise = null;
    const shutdown = (reason, { action = 'exit' } = {}) => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        console.log(JSON.stringify({ event: 'hangulparse_standby_shutting_down', reason, action }));
        try {
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
              resolve();
            }, shutdownTimeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            server.close(() => {
              clearTimeout(timer);
              resolve();
            });
            if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
          });
        } finally {
          if (Actor) {
            if (action === 'reboot' && typeof Actor.reboot === 'function') {
              await Actor.reboot();
            } else if (typeof Actor.exit === 'function') {
              await Actor.exit({ exitCode: 0, statusMessage: `Standby clean shutdown (${reason})` });
            }
          }
        }
      })();
      return shutdownPromise;
    };

    if (Actor && typeof Actor.on === 'function') {
      Actor.on('aborting', () => { void shutdown('aborting', { action: 'exit' }); });
      Actor.on('migrating', () => { void shutdown('migrating', { action: 'reboot' }); });
    }
    if (registerProcessSignals) {
      process.once('SIGTERM', () => { void shutdown('SIGTERM', { action: 'exit' }); });
      process.once('SIGINT', () => { void shutdown('SIGINT', { action: 'exit' }); });
    }
    console.log(JSON.stringify({ event: 'hangulparse_standby_ready', port }));
    return { server, shutdown };
  }

  let failed = false;
  try {
    const input = Actor ? (await Actor.getInput()) || {} : { sampleId: 'gov-rfp-hwpx', includeChunks: true };
    const mode = input.mode === 'extract_for_rag' ? 'extract_for_rag' : 'extract_document';
    const includeChunks = mode === 'extract_for_rag' ? true : Boolean(input.includeChunks);

    const items = [];
    if (Array.isArray(input.documents) && input.documents.length > 0) {
      for (const doc of input.documents) {
        items.push({
          fileUrl: doc.fileUrl,
          url: doc.url,
          base64: doc.base64,
          sampleId: doc.sampleId,
        });
      }
    } else if (input.fileUrl || input.url || input.base64 || input.sampleId) {
      const hasCustomerDoc = Boolean(input.fileUrl || input.url || input.base64);
      items.push({
        fileUrl: input.fileUrl,
        url: input.url,
        base64: input.base64,
        sampleId: hasCustomerDoc ? undefined : input.sampleId,
      });
    } else {
      items.push({ sampleId: 'gov-rfp-hwpx' });
    }

    const results = [];
    for (const [index, item] of items.entries()) {
      const hasCustomerDoc = Boolean(item.fileUrl || item.url || item.base64);
      const req = {
        ...item,
        sampleId: hasCustomerDoc ? undefined : item.sampleId,
        engine: input.engine || 'auto',
        includeChunks,
        tableFormat: input.tableFormat || 'markdown',
        splitTablesAsChunks: Boolean(input.splitTablesAsChunks),
        includeHeadersFooters: Boolean(input.includeHeadersFooters),
        maxChunkChars: input.maxChunkChars ?? 1200,
        overlapChars: input.overlapChars ?? 150,
        includeHeadingBreadcrumb: input.includeHeadingBreadcrumb !== false,
        allowLocalFile: false,
      };
      const res = mode === 'extract_for_rag' ? await extractForRag(req) : await extractDocument(req);
      if (Actor) await chargePpeResult(Actor, res, { idempotencyKey: `batch-document-${index}` });
      results.push(res);
      if (Actor) {
        await Actor.pushData(res);
      }
    }

    // Export downloadable KVS artifacts (EXTRACTED.md & TABLES.json) with original batch indices & safe size sharding
    if (Actor && typeof Actor.setValue === 'function' && results.length > 0) {
      const MAX_KVS_RECORD_BYTES = 6 * 1024 * 1024; // stay safely below Apify PUT limit
      try {
        const mdSections = results
          .map((r, origIdx) => ({ r, origIdx }))
          .filter(({ r }) => r.status === 'ok' && r.markdown)
          .map(({ r, origIdx }) => (results.length > 1 ? `<!-- Document #${origIdx + 1} (${r.format}) -->\n\n${r.markdown}` : r.markdown));
        if (mdSections.length > 0) {
          const fullMd = mdSections.join('\n\n---\n\n');
          if (Buffer.byteLength(fullMd, 'utf8') <= MAX_KVS_RECORD_BYTES) {
            await Actor.setValue('EXTRACTED.md', fullMd, { contentType: 'text/markdown; charset=utf-8' });
          } else {
            await Actor.setValue('EXTRACTED.md', fullMd.slice(0, MAX_KVS_RECORD_BYTES - 128) + '\n\n<!-- TRUNCATED: see dataset items for complete text -->', { contentType: 'text/markdown; charset=utf-8' });
          }
        }
        const allTables = results.flatMap((r, docIdx) =>
          (r.tables || []).map((t) => ({ documentIndex: docIdx, format: r.format, sourceFileHash: r.source_file_hash, ...t }))
        );
        const tablesJson = JSON.stringify(allTables);
        if (Buffer.byteLength(tablesJson, 'utf8') <= MAX_KVS_RECORD_BYTES) {
          await Actor.setValue('TABLES.json', allTables);
        } else {
          // Shard tables into bounded parts and write index in TABLES.json
          const parts = [];
          let chunk = [];
          let chunkBytes = 2;
          for (const tbl of allTables) {
            const tb = Buffer.byteLength(JSON.stringify(tbl), 'utf8') + 1;
            if (chunk.length > 0 && chunkBytes + tb > MAX_KVS_RECORD_BYTES) {
              const partKey = `TABLES_PART_${parts.length + 1}.json`;
              await Actor.setValue(partKey, chunk);
              parts.push({ key: partKey, count: chunk.length });
              chunk = [];
              chunkBytes = 2;
            }
            chunk.push(tbl);
            chunkBytes += tb;
          }
          if (chunk.length > 0) {
            const partKey = `TABLES_PART_${parts.length + 1}.json`;
            await Actor.setValue(partKey, chunk);
            parts.push({ key: partKey, count: chunk.length });
          }
          await Actor.setValue('TABLES.json', { sharded: true, totalTables: allTables.length, parts });
        }
      } catch (artifactErr) {
        // Never fail an already-billed extraction run due to optional KVS export limits
        console.warn(JSON.stringify({ event: 'hangulparse_kvs_export_warning', message: artifactErr?.message || String(artifactErr) }));
      }
    }

    if (!Actor) {
      console.log(JSON.stringify({ mode, count: results.length, chargeableCount: results.filter((r) => r.chargeable).length, results }, null, 2));
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (Actor) {
      await Actor.exit({ exitCode: failed ? 1 : 0 });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runActorMain().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
