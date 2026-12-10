// @summary: Apify Pay-Per-Event Actor entrypoint supporting both Batch Run and Standby MCP/HTTP Server modes | last-verified: 2026-12-08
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

export async function chargePpeResult(Actor, result, { requestId, idempotencyKey, requireRequestId = false } = {}) {
  if (!result || result.status !== 'ok' || !result.chargeable) {
    return { charged: false, reason: result?.pricing_events?.billing_reason || 'NON_CHARGEABLE' };
  }
  if (!Actor || typeof Actor.charge !== 'function') throw new Error('BILLING_UNAVAILABLE');
  if (requireRequestId && (typeof requestId !== 'string' || !requestId)) throw new Error('BILLING_REQUEST_ID_REQUIRED');
  const pricing = Actor.getChargingManager?.().getPricingInfo();
  if (!pricing?.isPayPerEvent || !Object.hasOwn(pricing.perEventPrices ?? {}, 'document-parsed')) throw new Error('BILLING_EVENT_UNAVAILABLE');
  // One atomic event: page counts are estimates and two separate charges can leave
  // a customer partially charged without receiving a result.
  const charge = await Actor.charge({ eventName: 'document-parsed', count: 1, ...(requestId ? { requestId } : {}), ...((idempotencyKey || requestId) ? { idempotencyKey: idempotencyKey || `document-${requestId}` } : {}) });
  if (charge?.chargedCount !== 1) throw new Error('BILLING_NOT_CONFIRMED');
  return { charged: true, document_parsed: 1, extra_pages: 0 };
}

export async function runActorMain() {
  const Actor = await loadApifyActorSdk();
  if (!Actor && /^(1|true)$/i.test(process.env.APIFY_IS_AT_HOME || '')) throw new Error('APIFY_SDK_REQUIRED');
  if (Actor) {
    await Actor.init();
  }

  const isStandby = process.env.APIFY_META_ORIGIN === 'STANDBY' || process.env.HANGULPARSE_MODE === 'standby';

  if (isStandby) {
    const port = Number(
      process.env.ACTOR_STANDBY_PORT ||
      process.env.ACTOR_WEB_SERVER_PORT ||
      process.env.APIFY_CONTAINER_PORT ||
      8787
    );
    await startServer({
      port,
      onCharge: async (result, requestId) => {
        await chargePpeResult(Actor, result, { requestId, requireRequestId: true });
      },
    });
    console.log(JSON.stringify({ event: 'hangulparse_standby_ready', port }));
    return;
  }

  try {
    const input = Actor ? (await Actor.getInput()) || {} : { sampleId: 'gov-rfp-hwpx', includeChunks: true };
    const mode = input.mode === 'extract_for_rag' ? 'extract_for_rag' : 'extract_document';
    const includeChunks = mode === 'extract_for_rag' ? true : Boolean(input.includeChunks);

    const items = [];
    if (Array.isArray(input.documents) && input.documents.length > 0) {
      for (const doc of input.documents) {
        items.push({
          url: doc.url,
          base64: doc.base64,
          sampleId: doc.sampleId,
        });
      }
    } else if (input.url || input.base64 || input.sampleId) {
      // The console supplies a default sampleId even when a customer supplies a document.
      items.push({ url: input.url, base64: input.base64, sampleId: input.url || input.base64 ? undefined : input.sampleId });
    } else {
      // Zero-friction default: run built-in Korean RFP sample at $0
      items.push({ sampleId: 'gov-rfp-hwpx' });
    }

    const results = [];
    for (const [index, item] of items.entries()) {
      const req = {
        ...item,
        sampleId: item.url || item.base64 ? undefined : item.sampleId,
        engine: input.engine || 'auto',
        includeChunks,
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

    if (!Actor) {
      console.log(JSON.stringify({ mode, count: results.length, chargeableCount: results.filter((r) => r.chargeable).length, results }, null, 2));
    }
  } finally {
    if (Actor) {
      await Actor.exit();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runActorMain().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
