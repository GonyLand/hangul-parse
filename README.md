# HangulParse v2.0 — Korean HWP / HWPX / PDF / DOCX / XLSX to RAG Markdown, HTML/CSV Tables & Provenance JSON

> Successful document parsing costs $0.02 per document on Apify (with Bronze/Silver/Gold Store tier discounts); estimated pages have no extra charge. Built-in samples and failed parses have no document event. Supports direct file upload in Apify Console, public HTTPS URLs (DNS-pinned SSRF protection), Base64 payloads, and Remote MCP. Apify Actor runs store input and output in platform storage; consult Apify's retention settings before submitting sensitive documents. Requests can incur platform start or usage charges.

**Deterministic Korean public & business document parser (`.hwp` including ViewText distribution HWP, `.hwpx`, `.pdf`, `.docx`, `.xlsx`) for AI agents, RAG pipelines, MCP clients, and Apify Pay-Per-Event automation.**

> **Hosted API & Remote MCP**: [Apify Store](https://apify.com/kordata-labs/hangul-parse). Platform charges and deployment version are shown on Apify.

- **Native HWPX (KS X 6101 / OWPML) & HWP 5.0 (OLE2/CFBF + ViewText AES-128-ECB Distribution Decryption)**: Decrypts Korean government read-only distribution HWP (`ViewText/Section*`) natively, extracts `\x05HwpSummaryInformation` metadata (`title`, `author`, `subject`, `keywords`, `created`, `modified`), equations (`$...$`), hyperlinks, textboxes, and headers/footers at **1ms median / 3ms p95** speed.
- **Nested & Merged-Cell Table Preservation (`colSpan` / `rowSpan`)**: Stack-based HWP5 & recursive HWPX nested table handling; outputs every table in **GFM Markdown, lossless HTML `<table>` (`colspan`/`rowspan`), and RFC-4180 CSV** — plus downloadable `EXTRACTED.md` and `TABLES.json` Key-Value Store artifacts.
- **Multi-Format Korean Public Attachment Support**: Native zero-dependency `.docx` and `.xlsx` parsers + `poppler-utils` (`pdftotext -layout` / `pdfinfo`) & pure-Node PDF extraction + LibreOffice/H2Orestart fallback for legacy HWP 3.0 / ODT / PPTX.
- **Table-Safe RAG Chunks with Provenance & Independent Table Chunks**: Supports `splitTablesAsChunks: true` (dedicated `chunkKind: "table"` chunks with `[Chapter > Section]` breadcrumbs), deterministic `chunkId`, `pageStart`/`pageEnd`, `tableIds`, and Korean-aware token estimates.
- **Pay-Per-Event + Store Discounts**: Successful documents incur one $0.02 event (up to 30% off on Apify paid tiers); estimated pages have no extra charge. Samples and failed parses trigger $0 document events.

---

## Input → Output Preview (Real Korean HWPX RFP Sample)

Try a built-in Korean public RFP document without a document event. Apify start or usage charges may apply:

```bash
node src/cli.mjs sample gov-rfp-hwpx --markdown
```

**Extracted Markdown Output:**

```markdown
# 제1장 사업 개요

본 사업은 중앙행정기관 및 지방자치단체가 생산하는 HWP/HWPX 공문서와 복합 표 데이터를 검색증강생성(RAG) 표준 JSON으로 전환하기 위한 기반을 구축함을 목적으로 한다.[^1]

## 1.1 사업 예산 및 추진 일정

*표 1. 단계별 사업 예산 및 산출물 요약 (단위: 백만원)*
| 구분 | 예산 배정 (국비/지방비) | 예산 배정 (국비/지방비) | 핵심 산출물 |
| --- | --- | --- | --- |
| 1단계<br>파서 구축 | 국비 180 | 지방비 60 | HWP/HWPX 구조화 엔진 |
| 1단계<br>파서 구축 | 국비 90 | 지방비 30 | 병합셀 표 검증 벤치마크 |
| 합계 | 총 360 백만원 (VAT 포함) |  | 운영 매뉴얼 및 API 명세 |

# 제2장 기술 요구사항

모든 문서는 임시 처리 후 즉시 파기(Zero-Retention)되어야 하며, 응답 메타데이터에는 SHA-256 원문 해시, 파서 버전, 페이지 수 및 지연시간(ms)만 기록한다.

---

[^1]: 공공데이터의 제공 및 이용 활성화에 관한 법률 제3조 및 행정효율과 협업 촉진에 관한 규정 준용
```

**Structured JSON & RAG Chunk Provenance (`--rag`):**

```json
{
  "schema_version": "1.0.0",
  "status": "ok",
  "chargeable": true,
  "pricing_events": {
    "chargeable": true,
    "document_parsed": 1,
    "extra_pages": 0,
    "estimated_usd": 0.02,
    "billing_reason": "SUCCESSFUL_EXTRACTION"
  },
  "source_file_hash": "f681424d88711b4e8010343e900a09a8997c95a7bdc060a10d1bab89b2b74a44",
  "format": "hwpx",
  "page_count": 2,
  "elapsed_ms": 2,
  "parser": "hangulparse-native-hwpx@1.0.0",
  "retention_policy": "PROCESSING_EPHEMERAL_PLATFORM_STORAGE_MAY_APPLY",
  "tables": [
    {
      "tableId": "tbl-1",
      "rowCount": 4,
      "colCount": 4,
      "hasMergedCells": true,
      "cells": [
        { "row": 0, "col": 1, "rowSpan": 1, "colSpan": 2, "text": "예산 배정 (국비/지방비)" },
        { "row": 1, "col": 0, "rowSpan": 2, "colSpan": 1, "text": "1단계\n파서 구축" }
      ]
    }
  ],
  "chunks": [
    {
      "chunkId": "1f019bcaf7c0bc95",
      "chunkIndex": 0,
      "totalChunks": 1,
      "headingPath": ["제1장 사업 개요"],
      "pageStart": 1,
      "pageEnd": 2,
      "blockTypes": ["heading", "paragraph", "table"],
      "tableIds": ["tbl-1"],
      "estimatedTokens": 261
    }
  ]
}
```

---

## Reproducible 24-Document Benchmark

Reproduce locally with zero dependencies (`Node >= 20`):

```bash
npm test
npm run benchmark:generate
npm run benchmark
```

| Metric | Measured Result |
|---|---|
| **Total Fixtures Passed** | **24 / 24 (100%)** (12 `.hwpx`, 10 `.hwp` 5.0, 2 negative safety cases) |
| **Keyword & Numeric Recall** | **100%** |
| **Merged-Cell Table (`colSpan`/`rowSpan`) Preservation** | **100%** |
| **No document event on encrypted or corrupt inputs** | **100%** (`ENCRYPTED_DOCUMENT` & `UNSUPPORTED_FORMAT`); platform charges may apply |
| **Native Extraction Latency** | **1 ms median / 2 ms p95** (includes 55-page report & 30-row table split) |

Full per-document report: [`benchmarks/RESULTS.md`](./benchmarks/RESULTS.md).

---

## Usage

### 1. CLI

```bash
# Test built-in samples (no document event; platform charges may apply)
node src/cli.mjs sample gov-rfp-hwpx --rag
node src/cli.mjs sample budget-table-hwp5 --markdown
node src/cli.mjs sample statute-notice-hwpx --markdown

# Extract local .hwp / .hwpx file
node src/cli.mjs extract ./proposal.hwpx
node src/cli.mjs rag ./budget-2026.hwp --max-chars 1200

# Inspect output schema & pricing
node src/cli.mjs schema
```

### 2. Node.js Library

```js
import { extractDocument, extractForRag } from './src/extractor.mjs';

const doc = await extractDocument({ filePath: './notice.hwpx' });
const rag = await extractForRag({ filePath: './notice.hwpx', maxChunkChars: 1200 });
```

### 3. Remote MCP Server & REST API (Hosted on Apify Standby + Self-Host)

**Hosted Endpoints (Zero Setup via Apify Standby):**
- **Base URL**: `https://kordata-labs--hangul-parse.apify.actor` (`Authorization: Bearer <APIFY_API_TOKEN>`)
- **Remote MCP (Streamable HTTP)**: `https://kordata-labs--hangul-parse.apify.actor/mcp`

**One-Click Client Integrations** (full guide & copy-paste configs in [`docs/INTEGRATIONS.md`](./docs/INTEGRATIONS.md)):
- **Claude Desktop**: [`examples/claude-desktop-config.json`](./examples/claude-desktop-config.json)
- **Cursor**: [`examples/cursor-mcp.json`](./examples/cursor-mcp.json)
- **n8n Workflow**: [`examples/n8n-hangulparse-workflow.json`](./examples/n8n-hangulparse-workflow.json)
- **LangChain Python Loader**: [`examples/langchain_hangulparse.py`](./examples/langchain_hangulparse.py)
- **Official MCP Registry Manifest**: [`server.json`](./server.json)

**Self-Host Locally:**
```bash
npm run serve
# Listening on http://0.0.0.0:8787
```

**Endpoints:**
- `GET /health` — Health & Apify Standby readiness probe
- `GET /v1/schema` — Full JSON output schema & pricing contract
- `POST /v1/extract_document` — `{ fileUrl | url | base64 | sampleId }` → Markdown + tables + heading tree
- `POST /v1/extract_for_rag` — `{ fileUrl | url | base64 | sampleId, maxChunkChars?, overlapChars? }` → RAG provenance chunks
- `POST /mcp` — MCP JSON-RPC 2.0 Streamable HTTP (`extract_hwp`, `extract_document`, `extract_for_rag`, `get_schema`)

### 4. Apify Store Actor (Batch + Standby MCP · Pay-Per-Event)

- `.actor/actor.json` enables `usesStandbyMode: true` (`webServerMcpPath: "/mcp"`).
- `.actor/pay_per_event.json` defines the $0.02 successful document event; estimated pages have no extra charge. Failed and built-in sample documents do not trigger document events. Retrying a batch as a new run may charge successfully processed documents again.

---

## Security & Privacy Guarantees

- **Storage**: Apify stores Actor inputs and outputs according to its policies; optional LibreOffice processing uses temporary files.
- **Remote URLs**: Public HTTPS URLs only (`http://`, `file://`, credentials in URL, private/loopback/link-local/CGNAT/IPv4-mapped IPv6 ranges are blocked). DNS responses are validated across all resolved IPs, socket connections are pinned to the validated public IP, redirects are manually re-validated up to 3 hops, and downloads enforce a 50MB stream cap + 15s timeout.
- **Remote File Isolation**: HTTP & MCP servers enforce `allowLocalFile: false` so remote callers cannot access local filesystem paths.

---

## License

MIT License (see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).
