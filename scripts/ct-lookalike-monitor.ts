/**
 * Daily certificate-transparency look-alike monitor.
 *
 * Queries crt.sh for certificates issued to homoglyph, typo and brand-token
 * variants of the Lafiya domains, and reports any look-alike names. A run
 * exits non-zero on findings or failed queries so the scheduled workflow
 * shows up as failed. If SECURITY_ALERT_WEBHOOK_URL is set, a summary is
 * also posted there. Runbook: docs/operations/ct-lookalike-triage.md.
 *
 * Run: node scripts/ct-lookalike-monitor.ts
 */

import {
  buildCtQueries,
  crtShUrl,
  extractCtNames,
  findLookalikeNames,
  type CtLogEntry,
} from "../lib/qr/ctLookalikeMonitor.ts";

/** Pause between crt.sh requests to stay polite to the public service. */
const REQUEST_INTERVAL_MS = 1000;
const REQUEST_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function queryCrtSh(query: string): Promise<CtLogEntry[]> {
  const res = await fetch(crtShUrl(query), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`crt.sh responded ${res.status}`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error("crt.sh returned a non-array body");
  return body as CtLogEntry[];
}

async function notify(text: string): Promise<void> {
  const url = process.env.SECURITY_ALERT_WEBHOOK_URL;
  if (!url) {
    console.warn("SECURITY_ALERT_WEBHOOK_URL is not set; alert printed to log only.");
    return;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`alert webhook responded ${res.status}`);
}

async function main(): Promise<void> {
  const queries = buildCtQueries();
  const names = new Set<string>();
  const failedQueries: string[] = [];

  for (const query of queries) {
    try {
      for (const name of extractCtNames(await queryCrtSh(query))) names.add(name);
    } catch (err) {
      failedQueries.push(query);
      console.error(`query failed: ${query}: ${(err as Error).message}`);
    }
    await sleep(REQUEST_INTERVAL_MS);
  }

  const lookalikes = findLookalikeNames([...names]);
  const report = {
    generatedAt: new Date().toISOString(),
    queries: queries.length,
    failedQueries,
    lookalikes,
  };
  console.log(JSON.stringify(report, null, 2));

  if (lookalikes.length === 0 && failedQueries.length === 0) return;

  const lines = [
    `CT look-alike monitor: ${lookalikes.length} look-alike name(s), ${failedQueries.length} failed crt.sh quer(y/ies).`,
    ...lookalikes.map((name) => `- ${name}`),
    "Triage: docs/operations/ct-lookalike-triage.md",
  ];
  await notify(lines.join("\n"));
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
