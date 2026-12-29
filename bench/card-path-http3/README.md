# Card-path HTTP/2 vs HTTP/3 + TLS 0-RTT benchmark

Field harness for spike #1077: measure time-to-first-byte for the public
emergency card path (`/card/[id]`, `/card/c/[token]`) over HTTP/2 and HTTP/3
with cold TLS connections, per Nigerian mobile carrier, so the CDN/edge
configuration is chosen from data.

## What it measures

| Leg | Transport | Connection | TTFB source |
| --- | --- | --- | --- |
| `h2-cold` | HTTP/2 (`node:http2`) | fresh session per sample | response headers |
| `h3-cold` | HTTP/3 (`curl --http3-only`) | fresh connection per sample | `%{time_starttransfer}` |

Probes hit a **synthetic, non-existent card id** (`/card/00000000-…`), so the
edge/CDN path is exercised and the origin returns its normal 404. No patient
data, no real capability token, nothing written to the database.

## Run it

```bash
# From a device on the carrier under test (record the carrier):
node bench/card-path-http3/harness.mjs --carrier mtn --samples 60 \
  --out bench/card-path-http3/results/2026-12-20-mtn.json
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--base` | `https://lafiya.xyz` | origin/CDN base URL |
| `--carrier` | `unknown` | carrier label recorded in the report |
| `--samples` | `60` | samples per leg |
| `--timeout` | `10000` | per-request timeout, ms |
| `--path` | synthetic card id | path probed |
| `--out` | stdout JSON | write JSON report to a file |

Requires Node 22+ (`node:http2`). The HTTP/3 leg needs a `curl` built with
HTTP/3 (`curl --version` lists `HTTP3`); if it is missing the leg is reported
as `unavailable` rather than faked.

## Report

Findings, the CDN/edge recommendation, the 0-RTT security analysis, and the
follow-up implementation issue (if the benefit is ≥ 15%) live in
[`docs/card-path-http3.md`](../../docs/card-path-http3.md).
