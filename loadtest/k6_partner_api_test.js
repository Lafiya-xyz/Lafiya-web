// ---------------------------------------------------------------------------
// Issue #1097: k6 load-test harness for partner API traffic.
//
// Scenarios (run sequentially, each with its own thresholds):
//
//   steady_lookup   — constant VUs doing attestation lookups with a valid
//                     partner key. Measures steady-state latency and asserts
//                     the quota/rate-limit headers are present and coherent.
//
//   quota_burst     — ramping VUs that deliberately exceed the key's
//                     rate_per_minute. Asserts 429s carry `Retry-After` and
//                     `RateLimit-*` headers, and that rejected requests are
//                     not charged (remaining stays at 0).
//
//   bulk_export     — creates bulk export jobs and polls their status until
//                     terminal, measuring kick-off latency and poll latency.
//
// Usage:
//   BASE_URL=http://localhost:3000 \
//   PARTNER_API_KEY=lfy_... \
//   k6 run loadtest/k6_partner_api_test.js
//
// Environment variables:
//   BASE_URL          — origin of the running Next.js app        (required)
//   PARTNER_API_KEY   — partner key with attestation:read scope  (required)
//   RECORD_HASH       — 64-hex record hash to look up            (required)
//   CONCURRENCY       — steady-state VUs                         (default: 20)
//   DURATION          — steady-state duration                    (default: "1m")
//   BURST_VUS         — peak VUs for the quota burst             (default: 60)
//   EXPORT_VUS        — concurrent bulk export jobs              (default: 5)
//   EXPORT_POLL_MS    — poll interval for export status          (default: 2000)
// ---------------------------------------------------------------------------

import http from "k6/http";
import { check, sleep } from "k6";
import { Rate, Trend, Counter } from "k6/metrics";

// ── Custom metrics ──────────────────────────────────────────────────────────

const lookupDuration = new Trend("partner_lookup_duration", true);
const lookupErrors = new Rate("partner_lookup_errors");
const headerViolations = new Rate("partner_header_violations");

const burstDuration = new Trend("partner_burst_duration", true);
const burstThrottled = new Rate("partner_burst_throttled");
const burstHeaderViolations = new Rate("partner_burst_header_violations");

const exportKickoffDuration = new Trend("partner_export_kickoff_duration", true);
const exportPollDuration = new Trend("partner_export_poll_duration", true);
const exportErrors = new Rate("partner_export_errors");
const exportJobsCompleted = new Counter("partner_export_jobs_completed");

// ── Config ──────────────────────────────────────────────────────────────────

const BASE_URL = __ENV.BASE_URL;
const PARTNER_API_KEY = __ENV.PARTNER_API_KEY;
const RECORD_HASH = __ENV.RECORD_HASH;

if (!BASE_URL) throw new Error("BASE_URL is required");
if (!PARTNER_API_KEY) throw new Error("PARTNER_API_KEY is required");
if (!RECORD_HASH) throw new Error("RECORD_HASH is required");

const vus = Number(__ENV.CONCURRENCY || 20);
const duration = __ENV.DURATION || "1m";
const burstVus = Number(__ENV.BURST_VUS || 60);
const exportVus = Number(__ENV.EXPORT_VUS || 5);
const exportPollMs = Number(__ENV.EXPORT_POLL_MS || 2000);

const AUTH_HEADERS = {
  Authorization: `Bearer ${PARTNER_API_KEY}`,
  Accept: "application/json",
};

function parseDurationSeconds(dur) {
  let total = 0;
  const minMatch = dur.match(/(\d+)m/);
  const secMatch = dur.match(/(\d+)s/);
  if (minMatch) total += Number(minMatch[1]) * 60;
  if (secMatch) total += Number(secMatch[1]);
  return total || 60;
}

const steadySeconds = parseDurationSeconds(duration);
const burstSeconds = 30;
const exportSeconds = 60;
const steadyStart = 0;
const burstStart = steadySeconds + 30;
const exportStart = burstStart + burstSeconds + 30;
const totalRunSeconds = exportStart + exportSeconds + 30;

// ── Scenarios ───────────────────────────────────────────────────────────────

export const options = {
  scenarios: {
    steady_lookup: {
      executor: "ramping-vus",
      exec: "steadyLookupScenario",
      startVUs: 0,
      stages: [
        { duration: "15s", target: vus },
        { duration: duration, target: vus },
        { duration: "15s", target: 0 },
      ],
      startTime: `${steadyStart}s`,
      tags: { scenario: "steady_lookup" },
    },

    quota_burst: {
      executor: "ramping-vus",
      exec: "quotaBurstScenario",
      startVUs: 0,
      stages: [
        { duration: "5s", target: burstVus },
        { duration: "20s", target: burstVus },
        { duration: "5s", target: 0 },
      ],
      startTime: `${burstStart}s`,
      tags: { scenario: "quota_burst" },
    },

    bulk_export: {
      executor: "constant-vus",
      exec: "bulkExportScenario",
      vus: exportVus,
      duration: `${exportSeconds}s`,
      startTime: `${exportStart}s`,
      tags: { scenario: "bulk_export" },
    },
  },

  thresholds: {
    // Steady lookups: partner API should be fast and error-free.
    partner_lookup_duration: ["p(50)<300", "p(95)<800", "p(99)<1500"],
    partner_lookup_errors: ["rate<0.01"],
    // Every metered response must carry coherent quota headers.
    partner_header_violations: ["rate<0.01"],

    // Burst: throttling must kick in, and 429s must be well-formed.
    partner_burst_throttled: ["rate>0.05"],
    partner_burst_header_violations: ["rate<0.01"],

    // Bulk export: kick-off and polling stay responsive.
    partner_export_kickoff_duration: ["p(95)<2000"],
    partner_export_poll_duration: ["p(95)<1000"],
    partner_export_errors: ["rate<0.05"],
  },
};

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Validate the quota/rate-limit headers on a metered partner response.
 * Returns true when the headers are present and internally coherent.
 */
function quotaHeadersValid(res) {
  const limit = res.headers["Ratelimit-Limit"] ?? res.headers["RateLimit-Limit"];
  const remaining =
    res.headers["Ratelimit-Remaining"] ?? res.headers["RateLimit-Remaining"];
  const reset = res.headers["Ratelimit-Reset"] ?? res.headers["RateLimit-Reset"];
  if (limit === undefined || remaining === undefined || reset === undefined) {
    return false;
  }
  const limitNum = Number(limit);
  const remainingNum = Number(remaining);
  const resetNum = Number(reset);
  if (!Number.isFinite(limitNum) || limitNum <= 0) return false;
  if (!Number.isFinite(remainingNum) || remainingNum < 0) return false;
  if (remainingNum > limitNum) return false;
  if (!Number.isFinite(resetNum) || resetNum < 0) return false;
  return true;
}

function lookupUrl() {
  return `${BASE_URL}/api/attestation/${RECORD_HASH}`;
}

// ── Scenario executors ──────────────────────────────────────────────────────

export function steadyLookupScenario() {
  const res = http.get(lookupUrl(), {
    headers: AUTH_HEADERS,
    tags: { scenario: "steady_lookup" },
  });

  lookupDuration.add(res.timings.duration);
  const ok = check(res, {
    "steady lookup is 200 or 304": (r) => r.status === 200 || r.status === 304,
  });
  lookupErrors.add(!ok);

  // 429s are legitimate under quota pressure but still must be well-formed.
  const headersOk = quotaHeadersValid(res);
  headerViolations.add(!headersOk);
  check(res, { "steady lookup has quota headers": () => headersOk });

  sleep(0.2);
}

export function quotaBurstScenario() {
  const res = http.get(lookupUrl(), {
    headers: AUTH_HEADERS,
    tags: { scenario: "quota_burst" },
  });

  burstDuration.add(res.timings.duration);
  const throttled = res.status === 429;
  burstThrottled.add(throttled);

  const headersOk = quotaHeadersValid(res);
  if (throttled) {
    const retryAfter = res.headers["Retry-After"];
    check(res, {
      "429 carries Retry-After": () => retryAfter !== undefined && Number(retryAfter) >= 1,
      "429 remaining is zero": () => {
        const remaining =
          res.headers["Ratelimit-Remaining"] ?? res.headers["RateLimit-Remaining"];
        return Number(remaining) === 0;
      },
    });
  }
  burstHeaderViolations.add(!headersOk);
  check(res, { "burst response has quota headers": () => headersOk });

  // No sleep: the point is to saturate the per-minute window.
}

export function bulkExportScenario() {
  // Kick off a bulk export job.
  const kickoff = http.post(
    `${BASE_URL}/api/partner/bulk-export`,
    JSON.stringify({ resourceTypes: ["Patient"] }),
    {
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      tags: { scenario: "bulk_export", phase: "kickoff" },
    },
  );
  exportKickoffDuration.add(kickoff.timings.duration);

  const kickoffOk = check(kickoff, {
    "export kickoff accepted": (r) => r.status === 202 || r.status === 200,
  });
  exportErrors.add(!kickoffOk);
  if (!kickoffOk) {
    sleep(1);
    return;
  }

  let jobId;
  try {
    const body = kickoff.json();
    jobId = body && (body.id || body.jobId);
  } catch (_e) {
    jobId = undefined;
  }
  if (!jobId) {
    exportErrors.add(true);
    sleep(1);
    return;
  }

  // Poll until the job reaches a terminal state or the scenario budget ends.
  const deadline = Date.now() + exportSeconds * 1000;
  while (Date.now() < deadline) {
    const poll = http.get(`${BASE_URL}/api/partner/bulk-export/${jobId}`, {
      headers: AUTH_HEADERS,
      tags: { scenario: "bulk_export", phase: "poll" },
    });
    exportPollDuration.add(poll.timings.duration);

    const pollOk = check(poll, {
      "export poll is 200": (r) => r.status === 200,
    });
    exportErrors.add(!pollOk);
    if (!pollOk) break;

    let status;
    try {
      status = poll.json().status;
    } catch (_e) {
      status = undefined;
    }
    if (status === "completed" || status === "failed" || status === "cancelled") {
      exportJobsCompleted.add(1);
      break;
    }
    sleep(exportPollMs / 1000);
  }
}

export default function () {
  // Scenarios above are driven by their own executors; this default is only
  // used if the script is run without scenario selection.
  steadyLookupScenario();
}
