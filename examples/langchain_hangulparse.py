"""HangulParse LangChain Document Loader example (Korean HWP/HWPX -> RAG Documents).

Hosted API via Apify Standby (platform storage policies may apply):
  https://kordata-labs--hangul-parse.apify.actor/v1/extract_for_rag
Pricing: $0 for built-in samples & failed parses, $0.02 per successfully parsed doc (<=50p).

Usage:
  pip install requests langchain-core
  export APIFY_API_TOKEN="apify_api_..."
  python examples/langchain_hangulparse.py
"""

from __future__ import annotations

import base64
import os
from pathlib import Path
from typing import Iterator, Optional

import requests

try:
    from langchain_core.documents import Document
except ImportError:  # Lightweight fallback if langchain-core is not installed
    from dataclasses import dataclass, field

    @dataclass
    class Document:  # type: ignore[no-redef]
        page_content: str
        metadata: dict = field(default_factory=dict)


DEFAULT_ENDPOINT = "https://kordata-labs--hangul-parse.apify.actor/v1/extract_for_rag"


class HangulParseLoader:
    """Load Korean .hwp / .hwpx files into provenance-tagged LangChain Documents."""

    def __init__(
        self,
        *,
        file_path: Optional[str] = None,
        url: Optional[str] = None,
        sample_id: Optional[str] = None,
        api_token: Optional[str] = None,
        endpoint: str = DEFAULT_ENDPOINT,
        max_chunk_chars: int = 1200,
        overlap_chars: int = 150,
    ) -> None:
        self.file_path = file_path
        self.url = url
        self.sample_id = sample_id
        self.api_token = api_token or os.environ.get("APIFY_API_TOKEN", "")
        self.endpoint = endpoint
        self.max_chunk_chars = max_chunk_chars
        self.overlap_chars = overlap_chars

    def lazy_load(self) -> Iterator[Document]:
        payload: dict = {
            "maxChunkChars": self.max_chunk_chars,
            "overlapChars": self.overlap_chars,
            "includeHeadingBreadcrumb": True,
        }
        if self.file_path:
            raw = Path(self.file_path).read_bytes()
            payload["base64"] = base64.b64encode(raw).decode("ascii")
        elif self.url:
            payload["url"] = self.url
        else:
            payload["sampleId"] = self.sample_id or "gov-rfp-hwpx"

        headers = {"Content-Type": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"

        resp = requests.post(self.endpoint, json=payload, headers=headers, timeout=60)
        resp.raise_for_status()
        data = resp.json()

        if data.get("status") != "ok":
            raise RuntimeError(f"HangulParse failed (non-chargeable $0): {data.get('error')}")

        for chunk in data.get("chunks", []):
            yield Document(
                page_content=chunk["text"],
                metadata={
                    "chunk_id": chunk["chunkId"],
                    "chunk_index": chunk["chunkIndex"],
                    "total_chunks": chunk["totalChunks"],
                    "heading_path": chunk.get("headingPath", []),
                    "page_start": chunk.get("pageStart"),
                    "page_end": chunk.get("pageEnd"),
                    "table_ids": chunk.get("tableIds", []),
                    "estimated_tokens": chunk.get("estimatedTokens"),
                    "source_file_hash": data.get("source_file_hash"),
                    "format": data.get("format"),
                    "parser": data.get("parser"),
                },
            )

    def load(self) -> list[Document]:
        return list(self.lazy_load())


if __name__ == "__main__":
    loader = HangulParseLoader(sample_id="gov-rfp-hwpx")
    docs = loader.load()
    print(f"Loaded {len(docs)} RAG chunks from HangulParse:")
    for doc in docs:
        print(f"- [{doc.metadata['chunk_id']}] pages {doc.metadata['page_start']}-{doc.metadata['page_end']} | headings={doc.metadata['heading_path']}")
