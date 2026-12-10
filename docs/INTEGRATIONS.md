# HangulParse Integration Guide (Claude Desktop · Cursor · n8n · LangChain)

Connect your AI agent, IDE, workflow automation, or RAG pipeline to **HangulParse** via the hosted Apify Standby API & Remote MCP server — or self-host locally with `npm run serve`.

- **Apify Store Listing**: https://apify.com/kordata-labs/hangul-parse
- **Hosted REST Base URL**: `https://kordata-labs--hangul-parse.apify.actor`
- **Hosted Remote MCP URL**: `https://kordata-labs--hangul-parse.apify.actor/mcp` (Streamable HTTP, JSON-RPC 2.0)
- **Pricing**: Successful Apify document parses cost $0.02 each; estimated pages have no extra charge. Samples and failed parses do not trigger document events. Platform usage or start charges may apply separately; the hosted version may differ.

---

## 1. Claude Desktop (Remote MCP)

Copy [`examples/claude-desktop-config.json`](../examples/claude-desktop-config.json) into your Claude Desktop `claude_desktop_config.json` and set `APIFY_API_TOKEN`:

```json
{
  "mcpServers": {
    "hangulparse": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://kordata-labs--hangul-parse.apify.actor/mcp",
        "--header",
        "Authorization: Bearer ${APIFY_API_TOKEN}"
      ],
      "env": {
        "APIFY_API_TOKEN": "apify_api_REPLACE_WITH_YOUR_TOKEN"
      }
    }
  }
}
```

Restart Claude Desktop and test with no document event; platform start or usage charges may apply:
> "Use HangulParse `extract_hwp` with `sampleId: "gov-rfp-hwpx"` and summarize the budget table."

---

## 2. Cursor (`.cursor/mcp.json`)

Copy [`examples/cursor-mcp.json`](../examples/cursor-mcp.json) to `.cursor/mcp.json` in your project root:

```json
{
  "mcpServers": {
    "hangulparse": {
      "url": "https://kordata-labs--hangul-parse.apify.actor/mcp",
      "headers": {
        "Authorization": "Bearer ${env:APIFY_API_TOKEN}"
      }
    }
  }
}
```

Available MCP tools:
- `extract_hwp` — Extract `.hwp` / `.hwpx` into Markdown, heading tree, merged-cell tables JSON
- `extract_document` — Full structured extraction with footnotes & SHA-256 provenance
- `extract_for_rag` — Table-safe, provenance-tagged RAG chunks (`chunkId`, `headingPath`, `pageStart`/`pageEnd`, `tableIds`)
- `get_schema` — Output JSON schema, document event pricing rules, and sample IDs

---

## 3. n8n (Importable Workflow)

Import [`examples/n8n-hangulparse-workflow.json`](../examples/n8n-hangulparse-workflow.json) directly into n8n (**Workflows → Import from File**):

1. Set the environment variable `APIFY_API_TOKEN` in n8n (or replace the `Authorization` header with your Apify token).
2. Click **Execute Workflow** — runs the built-in `gov-rfp-hwpx` sample without a document event and splits RAG chunks ready for Pinecone, Qdrant, pgvector, or OpenAI Embeddings. Platform start or usage charges may apply.
3. For `.hwp`/`.hwpx` files, replace `"sampleId"` with `"base64": "..."`. URL input is temporarily disabled. Apify storage retention policies may apply.

---

## 4. LangChain (Python Document Loader)

Use [`examples/langchain_hangulparse.py`](../examples/langchain_hangulparse.py):

```bash
pip install requests langchain-core
export APIFY_API_TOKEN="apify_api_..."
python examples/langchain_hangulparse.py
```

```python
from examples.langchain_hangulparse import HangulParseLoader

# Local .hwp / .hwpx file -> table-safe LangChain Documents
loader = HangulParseLoader(file_path="./2026-public-rfp.hwpx", max_chunk_chars=1200)
documents = loader.load()

# Or point at a self-hosted local server (npm run serve):
local_loader = HangulParseLoader(
    sample_id="gov-rfp-hwpx",
    endpoint="http://127.0.0.1:8787/v1/extract_for_rag",
)
```

---

## 5. Direct cURL / REST API

```bash
# 1. Health & readiness probe
curl -sS https://kordata-labs--hangul-parse.apify.actor/health \
  -H "Authorization: Bearer $APIFY_API_TOKEN"

# 2. Extract a built-in sample (no document event; platform charges may apply)
curl -sS -X POST https://kordata-labs--hangul-parse.apify.actor/v1/extract_for_rag \
  -H "Authorization: Bearer $APIFY_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sampleId":"gov-rfp-hwpx","maxChunkChars":1200}'

# 3. MCP JSON-RPC tools/list
curl -sS -X POST https://kordata-labs--hangul-parse.apify.actor/mcp \
  -H "Authorization: Bearer $APIFY_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```
