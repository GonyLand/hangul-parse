# HangulParse standalone Glama MCP

The existing Apify Dockerfile, Actor, package metadata, parser, HTTP server and
remote registration are unchanged. Glama uses a separate Dockerfile and stdio
entrypoint that imports the existing native parser and tool definitions directly.

## Scope

- Four tools; JSON-RPC stdio, MCP protocol 2025-03-26.
- Native HWP 5.0/HWPX via base64 or built-in sample IDs.
- No HTTP listener, npm dependencies, SDK, token, local file access or billing callback.
- Office/legacy HWP fallback and URL inputs intentionally excluded. The shared
  remote downloader follows redirects and does not pin validated DNS addresses;
  do not expose it to an untrusted shared Glama environment until separately audited.
- Shared pricing fields describe Apify pricing; this standalone process does not
  issue charges. Document payloads are not logged by the adapter.
- This is not certification of every MCP protocol version or parser security property.

## Verify locally (Node 22, Docker)

```sh
npm test
node glama/verify.mjs node glama/stdio.mjs
docker build -f Dockerfile.glama -t hangulparse-glama:local .
node glama/verify.mjs docker run --rm -i --network none hangulparse-glama:local
git diff --exit-code aecf949e610083350169e4aa944f061af1916419 -- Dockerfile package.json src .actor server.json
```

The optional CI workflow only tests and builds locally on a runner; it never
publishes images, uses Apify credentials, or deploys. The node image tag may
change; record its digest after a successful release for exact reproducibility.

## Glama release (not automatically applied)

Admin: https://glama.ai/mcp/servers/GonyLand/hangul-parse/admin/dockerfile

After approval/merge, use Dockerfile.glama with build context '.', or equivalent
Glama build specification (Node 22, command ["node","glama/stdio.mjs"]).
No environment variables. Verify the actual available fields in the dashboard;
build and release separately. Keep the root Dockerfile pointing to the Actor.

## Existing remote connector (independent from this release)

https://glama.ai/mcp/connectors/io.github.GonyLand/hangul-parse

With APIFY_API_TOKEN already present in your local environment, optionally run
`node glama/verify-remote.mjs`. The probe only checks initialize, initialized
notification and tools/list. It makes no document parsing calls, but remote
requests may start a standby instance. Never commit the token. The existing
HTTP notification response is not HTTP 202 with an empty body; investigate
authentication and protocol separately before changing production. No remote
settings, release or deployment are changed by this PR.
