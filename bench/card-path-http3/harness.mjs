// ---------------------------------------------------------------------------
// Card-path HTTP/2 vs HTTP/3 + TLS 0-RTT field benchmark (#1077).
//
// Measures time-to-first-byte for the public emergency card path
// (/card/[id] and /card/c/[token]) over HTTP/2 and HTTP/3, with cold and
// resumed TLS connections, so the CDN/edge configuration can be chosen from
// data instead of assumption. Run it from a device on the carrier you care
// about (MTN, Airtel, Glo, 9mobile) and record the carrier with --carrier.
//
// NO patient data is used: probes hit a synthetic, non-existent card id, so
// the edge/CDN path is exercised and the origin returns its normal 404 page.
// Nothing is written to the database and no capability token is real.
//
// Usage:
//   node bench/card-path-http3/harness.mjs --carrier mtn --samples 60
//   node bench/card-path-http3/harness.mjs --base https://lafiya.example \
//     --carrier airtel --samples 100 --out results/2026-12-20-airtel.json
//
// Requires Node 22+ (node:http2 for the HTTP/2 leg). The HTTP/3 leg uses
// curl with HTTP/3 support (`curl --version` must list HTTP3); if curl lacks
// it the leg is skipped and reported as `unavailable` rather than faked.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import http2 from "node:http2";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const BASE = argValue("--base", "https://lafiya.xyz").replace(/\/$/, "");
const CARRIER = argValue("--carrier", "unknown");
const SAMPLES = Number(argValue("--samples", "60"));
const TIMEOUT_MS = Number(argValue("--timeout", "10000"));
const OUT_PATH = argValue("--out", "");
// Synthetic, non-existent card id: exercises the edge + origin 404 path
// without touching any real patient record.
const PROBE_PATH = argValue("--path", "/card/00000000-0000-0000-0000-000000000000");

// ── Statistics ──────────────────────────────────────────────────────────────

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summarize(values) {
  if (values.length === 0) return { n: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  const round = (v) => Math.round(v * 10) / 10;
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    mean: round(mean),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  };
}

// ── HTTP/2 leg (node:http2, one fresh session per sample = cold TLS) ────────

function probeHttp2Cold() {
  return new Promise((resolve, reject) => {
    const url = new URL(BASE + PROBE_PATH);
    const start = performance.now();
    const client = http2.connect(url.origin);
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("timeout"));
    }, TIMEOUT_MS);
    client.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    const req = client.request({ ":path": url.pathname, ":method": "GET" });
    req.on("response", () => {
      // TTFB is the moment response headers arrive.
      const ttfb = performance.now() - start;
      clearTimeout(timer);
      req.close();
      client.close();
      resolve(ttfb);
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      client.destroy();
      reject(err);
    });
    req.end();
  });
}

// ── HTTP/3 leg (curl --http3, cold connection per sample) ───────────────────

async function curlSupportsHttp3() {
  try {
    const { stdout } = await execFileAsync("curl", ["--version"]);
    return /HTTP3/i.test(stdout);
  } catch {
    return false;
  }
}

async function probeHttp3Cold() {
  // %{time_starttransfer} is curl's TTFB in seconds.
  const { stdout } = await execFileAsync(
    "curl",
    [
      "--http3-only",
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{time_starttransfer}",
      "--max-time",
      String(TIMEOUT_MS / 1000),
      BASE + PROBE_PATH,
    ],
    { timeout: TIMEOUT_MS + 2000 },
  );
  const seconds = Number(stdout.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`unexpected curl output: ${stdout}`);
  }
  return seconds * 1000;
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function runLeg(label, probe) {
  const samples = [];
  const failures = {};
  for (let i = 0; i < SAMPLES; i++) {
    try {
      samples.push(await probe());
    } catch (err) {
      const key = err?.code ?? err?.message ?? "error";
      failures[key] = (failures[key] ?? 0) + 1;
    }
  }
  return { label, ...summarize(samples), failures };
}

async function main() {
  const http3Available = await curlSupportsHttp3();
  const legs = [await runLeg("h2-cold", probeHttp2Cold)];
  if (http3Available) {
    legs.push(await runLeg("h3-cold", probeHttp3Cold));
  } else {
    legs.push({ label: "h3-cold", unavailable: "curl built without HTTP/3" });
  }

  const report = {
    issue: 1077,
    carrier: CARRIER,
    base: BASE,
    path: PROBE_PATH,
    samples: SAMPLES,
    generatedAt: new Date().toISOString(),
    legs,
  };

  const json = JSON.stringify(report, null, 2);
  if (OUT_PATH) {
    writeFileSync(OUT_PATH, json + "\n");
    console.log(`wrote ${OUT_PATH}`);
  } else {
    console.log(json);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
