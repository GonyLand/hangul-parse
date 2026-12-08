#!/usr/bin/env node
// @summary: Standalone CLI for HangulParse (extract, rag, sample, schema) | last-verified: 2026-12-08
import { extractDocument, extractForRag, getOutputSchema } from './extractor.mjs';

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts[k] = next;
        i++;
      } else {
        opts[k] = true;
      }
    } else {
      opts._.push(a);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0] || 'help';

  if (cmd === 'schema') {
    console.log(JSON.stringify(getOutputSchema(), null, 2));
    process.exit(0);
  }

  if (cmd === 'sample') {
    const sampleId = opts._[1] || 'gov-rfp-hwpx';
    const res = opts.rag
      ? await extractForRag({ sampleId, maxChunkChars: Number(opts['max-chars'] || 1200) })
      : await extractDocument({ sampleId });
    console.log(opts.markdown ? res.markdown : JSON.stringify(res, null, 2));
    process.exit(res.status === 'ok' ? 0 : 1);
  }

  if (cmd === 'extract' || cmd === 'rag') {
    const target = opts._[1];
    if (!target) {
      console.error('Usage: hangulparse <extract|rag> <filePath|httpsUrl> [--markdown] [--max-chars 1200]');
      process.exit(2);
    }
    const isUrl = /^https?:\/\//i.test(target);
    const input = isUrl ? { url: target } : { filePath: target };
    if (opts['max-chars']) input.maxChunkChars = Number(opts['max-chars']);
    const res = cmd === 'rag' ? await extractForRag(input) : await extractDocument(input);
    console.log(opts.markdown ? res.markdown : JSON.stringify(res, null, 2));
    process.exit(res.status === 'ok' ? 0 : 1);
  }

  console.log([
    'HangulParse CLI v1.0.0 — Korean HWP/HWPX to RAG Markdown/JSON Engine',
    'Commands:',
    '  hangulparse extract <filePath|url> [--markdown]',
    '  hangulparse rag <filePath|url> [--max-chars 1200]',
    '  hangulparse sample [gov-rfp-hwpx|budget-table-hwp5|statute-notice-hwpx] [--rag] [--markdown]',
    '  hangulparse schema',
  ].join('\n'));
  process.exit(0);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
