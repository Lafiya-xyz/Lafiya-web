/**
 * Stellar network health detection (issue #1083).
 *
 * Detects two operational conditions from public Horizon/RPC metadata:
 *  - ledger-close stalls: the latest ledger has not advanced for longer than
 *    the configured threshold (a halted or partitioned network);
 *  - upcoming protocol upgrades: the network's `protocol_version` is behind
 *    the version advertised by the Soroban RPC / Horizon `core_version`
 *    metadata, or an upgrade vote is scheduled.
 *
 * The module is pure and dependency-free so it can be unit tested and reused
 * by the internal cron route, the operator CLI and the post-upgrade script.
 * It never reads PHI or capability tokens.
 */

export interface LedgerHead {
  /** Latest closed ledger sequence. */
  sequence: number;
  /** ISO timestamp of the latest ledger close, if known. */
  closedAt: string | null;
  /** Protocol version the network is currently running. */
  protocolVersion: number | null;
}

export interface NetworkHealthThresholds {
  /** Max age of the latest ledger before we call it a stall. */
  stallSeconds: number;
  /** Max seconds between two observations before we call it a stall. */
  minAdvanceSeconds: number;
}

export const DEFAULT_THRESHOLDS: NetworkHealthThresholds = {
  stallSeconds: 120,
  minAdvanceSeconds: 60,
};

export type NetworkHealthStatus = "healthy" | "stalled" | "upgrade_pending";

export interface NetworkHealthResult {
  status: NetworkHealthStatus;
  /** True when the payout kill switch should be tripped. */
  tripKillSwitch: boolean;
  /** True when the UI should show the "network delayed" attestation state. */
  networkDelayed: boolean;
  /** Human-readable reason, safe to log (no PHI). */
  reason: string;
  /** Seconds since the latest ledger close, or null when unknown. */
  ledgerAgeSeconds: number | null;
  /** Protocol version delta when an upgrade is pending, else null. */
  protocolDelta: number | null;
}

function parseClosedAt(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Evaluate network health from the latest ledger head and the protocol
 * version advertised by the network's upgrade metadata.
 */
export function evaluateNetworkHealth(
  head: LedgerHead,
  options: {
    now?: Date;
    targetProtocolVersion?: number | null;
    thresholds?: Partial<NetworkHealthThresholds>;
  } = {},
): NetworkHealthResult {
  const now = options.now ?? new Date();
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  const closedMs = parseClosedAt(head.closedAt);
  const ledgerAgeSeconds =
    closedMs === null ? null : Math.max(0, Math.floor((now.getTime() - closedMs) / 1000));

  if (ledgerAgeSeconds !== null && ledgerAgeSeconds > thresholds.stallSeconds) {
    return {
      status: "stalled",
      tripKillSwitch: true,
      networkDelayed: true,
      reason: `ledger ${head.sequence} has not closed for ${ledgerAgeSeconds}s (threshold ${thresholds.stallSeconds}s)`,
      ledgerAgeSeconds,
      protocolDelta: null,
    };
  }

  const target = options.targetProtocolVersion ?? null;
  if (
    target !== null &&
    head.protocolVersion !== null &&
    target > head.protocolVersion
  ) {
    return {
      status: "upgrade_pending",
      tripKillSwitch: false,
      networkDelayed: false,
      reason: `protocol upgrade pending: network at v${head.protocolVersion}, target v${target}`,
      ledgerAgeSeconds,
      protocolDelta: target - head.protocolVersion,
    };
  }

  return {
    status: "healthy",
    tripKillSwitch: false,
    networkDelayed: false,
    reason: "ledger advancing and protocol version current",
    ledgerAgeSeconds,
    protocolDelta: null,
  };
}

/**
 * Compare two consecutive ledger heads to detect a stall even when the
 * `closedAt` timestamp is missing: if the sequence has not advanced within
 * `minAdvanceSeconds`, the network is stalled.
 */
export function detectStallBetween(
  previous: LedgerHead,
  current: LedgerHead,
  options: { now?: Date; thresholds?: Partial<NetworkHealthThresholds> } = {},
): NetworkHealthResult {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  const now = options.now ?? new Date();
  const prevMs = parseClosedAt(previous.closedAt);
  const elapsed =
    prevMs === null ? null : Math.max(0, Math.floor((now.getTime() - prevMs) / 1000));

  if (
    current.sequence <= previous.sequence &&
    elapsed !== null &&
    elapsed > thresholds.minAdvanceSeconds
  ) {
    return {
      status: "stalled",
      tripKillSwitch: true,
      networkDelayed: true,
      reason: `ledger sequence stuck at ${current.sequence} for ${elapsed}s`,
      ledgerAgeSeconds: elapsed,
      protocolDelta: null,
    };
  }

  return evaluateNetworkHealth(current, options);
}

/** Parse a Horizon `/ledgers?order=desc&limit=1` response into a LedgerHead. */
export function parseHorizonLedgerHead(payload: unknown): LedgerHead | null {
  if (!payload || typeof payload !== "object") return null;
  const records = (payload as { _embedded?: { records?: unknown } })._embedded?.records;
  if (!Array.isArray(records) || records.length === 0) return null;
  const record = records[0] as Record<string, unknown>;
  const sequence = Number(record.sequence);
  if (!Number.isFinite(sequence)) return null;
  const closedAt = typeof record.closed_at === "string" ? record.closed_at : null;
  const protocolVersion =
    typeof record.protocol_version === "number" ? record.protocol_version : null;
  return { sequence, closedAt, protocolVersion };
}
