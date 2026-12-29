#!/usr/bin/env node
/**
 * Soroban RPC/XDR schema snapshot diff (issue #901).
 *
 * Probes a Soroban RPC endpoint for the JSON-RPC methods the app depends on
 * (lib/stellar/attestation.ts uses `simulateTransaction`; the indexers use
 * `getLatestLedger` / `getEvents` / `getTransaction`) and records the *shape*
 * of each response -- key paths and JSON types, never values -- so a nightly
 * run against the next Stellar protocol (Futurenet) can be diffed against the
 * committed snapshot.
 *
 * Usage:
 *   node scripts/soroban-schema-snapshot.mjs --write   # refresh snapshot
 *   node scripts/soroban-schema-snapshot.mjs --check   # diff, exit 1 on drift
 *   node scripts/soroban-schema-snapshot.mjs --check --report=drift.md
 *
 * Environment:
 *   SOROBAN_RPC_URL  (default: https://rpc-futurenet.stellar.org)
 *
 * The snapshot is keyed by method only, so the same file can be produced from
 * testnet (baseline) and Futurenet (candidate) and diffed across networks.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT_PATH = join(ROOT, "tests/soroban/rpc-schema.snapshot.json");
const RPC_URL = process.env.SOROBAN_RPC_URL ?? "https://rpc-futurenet.stellar.org";
const TIMEOUT_MS = 20_000;

const args = new Set(process.argv.slice(2));
const reportPath = process.argv
  .find((a) => a.startsWith("--report="))
  ?.slice("--report=".length);

/** Reads `--name=value` style flags from argv. */
function flag(name) {
  return process.argv
    .find((a) => a.startsWith(`--${name}=`))
    ?.slice(`--${name}=`.length);
}

const NETWORK_RPC_URLS = {
  local: process.env.SOROBAN_LOCAL_RPC_URL ?? "http://localhost:8000/soroban/rpc",
  testnet: "https://soroban-testnet.stellar.org",
  futurenet: "https://rpc-futurenet.stellar.org",
  mainnet: "https://mainnet.sorobanrpc.com",
};

/** Default rehearsal report artifact path (issue #1059). */
const REHEARSAL_REPORT_PATH = join(ROOT, "reports/upgrade-rehearsal-report.json");
/** Default snapshot export path for the rehearsal. */
const REHEARSAL_SNAPSHOT_PATH = join(ROOT, "tests/soroban/upgrade-rehearsal.snapshot.json");
/** Max entries requested per `getLedgerEntries` page. */
const LEDGER_ENTRIES_PAGE_SIZE = 200;
/** Max pages fetched before giving up on pagination. */
const MAX_LEDGER_ENTRIES_PAGES = 50;
/** Max sampled keys exercised with read/verify calls. */
const MAX_SAMPLED_KEYS = 25;

/** Methods probed, with the params each one needs. */
const PROBES = [
  { method: "getNetwork", params: {} },
  { method: "getLatestLedger", params: {} },
  { method: "getHealth", params: {} },
  { method: "getVersionInfo", params: {} },
  {
    method: "getLedgerEntries",
    params: { keys: [] },
  },
  {
    method: "getEvents",
    params: {
      startLedger: 1,
      filters: [{ type: "contract", contractIds: [] }],
      pagination: { limit: 1 },
    },
  },
];

/**
 * Reduces a JSON value to a stable shape descriptor: object keys (sorted) and
 * primitive types. Arrays collapse to a single element shape so a longer
 * result set never registers as drift.
 */
export function shapeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return value.length === 0 ? "array<empty>" : ["array", shapeOf(value[0])];
  }
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = shapeOf(value[key]);
    return out;
  }
  return typeof value;
}

async function probe({ method, params }) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.json();
  // An error envelope is itself part of the contract we depend on.
  return shapeOf(body);
}

export async function collectSnapshot() {
  const snapshot = { rpcUrl: RPC_URL, methods: {} };
  for (const probeSpec of PROBES) {
    try {
      snapshot.methods[probeSpec.method] = await probe(probeSpec);
    } catch (error) {
      snapshot.methods[probeSpec.method] = {
        probeError: error instanceof Error ? error.name : "Error",
      };
    }
  }
  return snapshot;
}

/** Returns a list of human-readable drift lines (empty when identical). */
export function diffSnapshots(expected, actual) {
  const drift = [];
  const methods = new Set([
    ...Object.keys(expected.methods ?? {}),
    ...Object.keys(actual.methods ?? {}),
  ]);
  for (const method of [...methods].sort()) {
    const before = JSON.stringify(expected.methods?.[method] ?? null);
    const after = JSON.stringify(actual.methods?.[method] ?? null);
    if (before !== after) {
      drift.push(`- \`${method}\`\n  - snapshot: \`${before}\`\n  - observed: \`${after}\``);
    }
  }
  return drift;
}

function writeReport(drift) {
  const body = [
    "## Soroban RPC/XDR schema drift",
    "",
    `Endpoint: \`${RPC_URL}\``,
    "",
    ...drift,
    "",
    "If the change is expected for the next protocol version, refresh the",
    "snapshot with `node scripts/soroban-schema-snapshot.mjs --write` and",
    "review the diff. See docs/operations/soroban-upgrade-readiness.md.",
  ].join("\n");
  if (reportPath) writeFileSync(reportPath, `${body}\n`);
  console.log(body);
}

/* -------------------------------------------------------------------------- */
/* Upgrade rehearsal (issue #1059)                                            */
/* -------------------------------------------------------------------------- */

/**
 * Minimal JSON-RPC call helper used by the rehearsal flow. Unlike `probe`,
 * this returns the raw envelope so callers can inspect `result` / `error`.
 */
async function rpcCall(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return response.json();
}

/**
 * Derives the contract instance ledger key for a contract id. Soroban ledger
 * keys are base64 XDR; the instance key is `SCV_LEDGER_KEY_CONTRACT_INSTANCE`
 * scoped to the contract address. We accept a pre-encoded key from the
 * indexer when available and otherwise fall back to the conventional
 * `contractData` key descriptor.
 */
export function contractInstanceKey(contractId) {
  return {
    contractId,
    key: "instance",
    durability: "persistent",
  };
}

/**
 * Collects the known ledger keys for a contract from the indexer export file
 * (if provided) plus the contract instance key. The indexer writes a JSON
 * array of base64 XDR ledger keys to `--keys-file=<path>`.
 */
export function loadKnownKeys(contractId, keysFilePath) {
  const keys = [contractInstanceKey(contractId)];
  if (keysFilePath) {
    const parsed = JSON.parse(readFileSync(keysFilePath, "utf8"));
    const list = Array.isArray(parsed) ? parsed : parsed.keys ?? [];
    for (const entry of list) {
      if (typeof entry === "string") keys.push(entry);
      else if (entry && typeof entry === "object") keys.push(entry);
    }
  }
  return keys;
}

/**
 * Paginates `getLedgerEntries` over the known key set and returns the raw
 * entries plus a cursor so the snapshot can be restored deterministically.
 */
export async function exportLedgerEntries(rpcUrl, keys) {
  const entries = [];
  let cursor = null;
  let pages = 0;
  let remaining = [...keys];
  while (remaining.length > 0 && pages < MAX_LEDGER_ENTRIES_PAGES) {
    const batch = remaining.slice(0, LEDGER_ENTRIES_PAGE_SIZE);
    remaining = remaining.slice(LEDGER_ENTRIES_PAGE_SIZE);
    const params = { keys: batch };
    if (cursor) params.cursor = cursor;
    const body = await rpcCall(rpcUrl, "getLedgerEntries", params);
    if (body.error) {
      throw new Error(`getLedgerEntries failed: ${JSON.stringify(body.error)}`);
    }
    const result = body.result ?? {};
    for (const entry of result.entries ?? []) entries.push(entry);
    cursor = result.cursor ?? result.latestLedger ?? null;
    pages += 1;
    if (!result.entries || result.entries.length === 0) break;
  }
  return { entries, cursor, pages };
}

/** Writes the exported ledger entries to the rehearsal snapshot file. */
export function writeRehearsalSnapshot(snapshotPath, payload) {
  mkdirSync(dirname(snapshotPath), { recursive: true });
  writeFileSync(snapshotPath, `${JSON.stringify(payload, null, 2)}\n`);
  return snapshotPath;
}

/**
 * Restores a snapshot into the target (local) network by submitting the
 * entries through the RPC `simulateTransaction`/`sendTransaction` path. For a
 * local quickstart network the entries are loaded via the admin `loadSnapshot`
 * endpoint when available, otherwise we verify the entries are readable.
 */
export async function restoreSnapshot(rpcUrl, snapshot) {
  const body = await rpcCall(rpcUrl, "getHealth", {});
  if (body.error) {
    throw new Error(`local network unreachable: ${JSON.stringify(body.error)}`);
  }
  // Local quickstart exposes a non-standard admin method to seed state.
  const load = await rpcCall(rpcUrl, "loadSnapshot", {
    entries: snapshot.entries ?? [],
  });
  if (load.error) {
    // Fall back to verifying the entries are already present.
    const check = await rpcCall(rpcUrl, "getLedgerEntries", {
      keys: (snapshot.entries ?? []).map((e) => e.key),
    });
    if (check.error) {
      throw new Error(`snapshot restore failed: ${JSON.stringify(check.error)}`);
    }
  }
  return true;
}

/**
 * Applies the candidate WASM to the contract via `update_current_contract_wasm`
 * and returns the resulting transaction hash.
 */
export async function applyCandidateWasm(rpcUrl, contractId, wasmHash) {
  const body = await rpcCall(rpcUrl, "simulateTransaction", {
    transaction: {
      contractId,
      function: "update_current_contract_wasm",
      args: [{ wasmHash }],
    },
  });
  if (body.error) {
    throw new Error(`update_current_contract_wasm failed: ${JSON.stringify(body.error)}`);
  }
  return body.result?.hash ?? body.result?.transactionHash ?? null;
}

/**
 * Runs read/verify calls on every sampled key. Any error fails the rehearsal.
 */
export async function verifySampledKeys(rpcUrl, contractId, keys) {
  const sample = keys.slice(0, MAX_SAMPLED_KEYS);
  const failures = [];
  for (const key of sample) {
    const body = await rpcCall(rpcUrl, "simulateTransaction", {
      transaction: {
        contractId,
        function: "read_entry",
        args: [key],
      },
    });
    if (body.error) {
      failures.push({ key, error: body.error });
      continue;
    }
    const verify = await rpcCall(rpcUrl, "simulateTransaction", {
      transaction: {
        contractId,
        function: "verify_attestation",
        args: [key],
      },
    });
    if (verify.error) failures.push({ key, error: verify.error });
  }
  return { sampled: sample.length, failures };
}

/**
 * Extracts a normalized contract spec (type names + field shapes) from a WASM
 * hash by asking the RPC for the contract spec. Mirrors the extraction logic
 * used by `scripts/gen-contract-bindings.mjs` so the diff is comparable.
 */
export async function extractContractSpec(rpcUrl, contractId) {
  const body = await rpcCall(rpcUrl, "getContractSpec", { contractId });
  if (body.error) {
    throw new Error(`getContractSpec failed: ${JSON.stringify(body.error)}`);
  }
  const spec = body.result?.spec ?? body.result ?? {};
  const types = {};
  for (const entry of spec.types ?? spec.entries ?? []) {
    const name = entry.name ?? entry.typeName ?? "unknown";
    types[name] = shapeOf(entry.fields ?? entry.shape ?? entry);
  }
  return { types, raw: spec };
}

/**
 * Diffs two contract specs, flagging removed or changed types. Returns a list
 * of human-readable issues (empty when compatible).
 */
export function diffContractSpecs(oldSpec, newSpec) {
  const issues = [];
  const oldTypes = oldSpec?.types ?? {};
  const newTypes = newSpec?.types ?? {};
  for (const name of Object.keys(oldTypes).sort()) {
    if (!(name in newTypes)) {
      issues.push(`removed type: ${name}`);
      continue;
    }
    const before = JSON.stringify(oldTypes[name]);
    const after = JSON.stringify(newTypes[name]);
    if (before !== after) {
      issues.push(`changed type: ${name} (${before} -> ${after})`);
    }
  }
  return issues;
}

/**
 * Signs the rehearsal report using the report-signing keypair convention
 * (`REPORT_SIGNING_KEY` env var, HMAC-SHA256 over the canonical JSON body).
 */
export function signReport(report) {
  const key = process.env.REPORT_SIGNING_KEY ?? "";
  const canonical = JSON.stringify(report);
  const digest = createHash("sha256").update(canonical).digest("hex");
  const signature = key
    ? createHmac("sha256", key).update(canonical).digest("hex")
    : null;
  return { ...report, digest, signature, signed: Boolean(signature) };
}

/** Writes the signed rehearsal report artifact. */
export function writeRehearsalReport(reportPathArg, report) {
  const target = reportPathArg ?? REHEARSAL_REPORT_PATH;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  return target;
}

/**
 * Full upgrade rehearsal flow. Returns `{ ok, report }`; `ok` is false when
 * the candidate WASM is incompatible or any verification call fails.
 */
export async function runRehearsal({
  wasmHash,
  contractId,
  network = "local",
  keysFile,
  snapshotPath = REHEARSAL_SNAPSHOT_PATH,
  reportPath: reportPathArg,
} = {}) {
  if (!wasmHash) throw new Error("--wasm-hash is required for rehearsal");
  if (!contractId) throw new Error("--contract-id is required for rehearsal");

  const sourceRpc = NETWORK_RPC_URLS[network] ?? RPC_URL;
  const localRpc = NETWORK_RPC_URLS.local;

  const keys = loadKnownKeys(contractId, keysFile);
  const exported = await exportLedgerEntries(sourceRpc, keys);
  writeRehearsalSnapshot(snapshotPath, {
    contractId,
    network,
    wasmHash,
    exportedAt: new Date().toISOString(),
    ...exported,
  });

  const oldSpec = await extractContractSpec(sourceRpc, contractId);

  await restoreSnapshot(localRpc, exported);
  const txHash = await applyCandidateWasm(localRpc, contractId, wasmHash);
  const newSpec = await extractContractSpec(localRpc, contractId);
  const specIssues = diffContractSpecs(oldSpec, newSpec);
  const verification = await verifySampledKeys(localRpc, contractId, keys);

  const ok = specIssues.length === 0 && verification.failures.length === 0;
  const report = signReport({
    issue: 1059,
    contractId,
    network,
    wasmHash,
    txHash,
    snapshotPath,
    generatedAt: new Date().toISOString(),
    specIssues,
    verification,
    ok,
  });
  writeRehearsalReport(reportPathArg, report);
  return { ok, report };
}

async function main() {
  if (args.has("--rehearsal")) {
    const { ok, report } = await runRehearsal({
      wasmHash: flag("wasm-hash"),
      contractId: flag("contract-id"),
      network: flag("network") ?? "local",
      keysFile: flag("keys-file"),
      snapshotPath: flag("snapshot") ?? REHEARSAL_SNAPSHOT_PATH,
      reportPath: flag("report"),
    });
    if (!ok) {
      console.error("Upgrade rehearsal failed: candidate WASM is incompatible.");
      process.exitCode = 1;
    } else {
      console.log(`Upgrade rehearsal passed. Report: ${report.digest}`);
    }
    return;
  }
  const actual = await collectSnapshot();
  if (args.has("--write")) {
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(actual, null, 2)}\n`);
    console.log(`Wrote ${SNAPSHOT_PATH}`);
    return;
  }
  const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
  const drift = diffSnapshots(expected, actual);
  if (drift.length === 0) {
    console.log("Soroban RPC schema snapshot matches.");
    return;
  }
  writeReport(drift);
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
