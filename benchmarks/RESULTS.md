# HangulParse Reproducible Benchmark Results

- **Run timestamp**: `2026-12-15T09:25:05.904Z`
- **Pass rate**: **24/24** (100% PASS)
- **Keyword & numeric recall**: **100%**
- **Merged-cell table (`colSpan`/`rowSpan`) preservation**: **100%**
- **Fail-closed `$0` billing on encrypted/corrupt docs**: **100%**
- **Native extraction latency**: median **1 ms**, p95 **3 ms**

| Fixture | Format | Status | Pages | Tables | RAG Chunks | Latency | PPE Cost | Recall | Pass |
|---|---|---|---:|---:|---:|---:|---:|---:|:---:|
| `01-gov-rfp.hwpx` | hwpx | ok | 2 | 1 | 1 | 10ms | $0.020 | 5/5 | PASS |
| `02-bid-notice.hwpx` | hwpx | ok | 2 | 1 | 1 | 2ms | $0.020 | 5/5 | PASS |
| `03-statute-amend.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `04-env-impact.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `05-council-minutes.hwpx` | hwpx | ok | 2 | 1 | 1 | 2ms | $0.020 | 5/5 | PASS |
| `06-welfare-grant.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `07-edu-curriculum.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `08-med-safety.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `09-agri-subsidy.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `10-cyber-audit.hwpx` | hwpx | ok | 2 | 1 | 1 | 1ms | $0.020 | 5/5 | PASS |
| `01-gov-rfp.hwp` | hwp | ok | 1 | 1 | 1 | 3ms | $0.020 | 4/4 | PASS |
| `02-bid-notice.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `03-statute-amend.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `04-env-impact.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `05-council-minutes.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `06-welfare-grant.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `07-edu-curriculum.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `08-med-safety.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `09-agri-subsidy.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `10-cyber-audit.hwp` | hwp | ok | 1 | 1 | 1 | 1ms | $0.020 | 4/4 | PASS |
| `11-large-55p-report.hwpx` | hwpx | ok | 55 | 0 | 11 | 2ms | $0.020 | 2/2 | PASS |
| `12-large-table-split.hwpx` | hwpx | ok | 1 | 1 | 2 | 3ms | $0.020 | 3/3 | PASS |
| `13-negative-encrypted.hwp` | hwp | error | 0 | 0 | 0 | 1ms | $0.000 | N/A | PASS |
| `14-negative-corrupt.hwp` | unknown | error | 0 | 0 | 0 | 1ms | $0.000 | N/A | PASS |
