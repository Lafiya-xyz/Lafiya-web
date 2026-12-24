/**
 * Issue #1050: PHI-stripping transform for the de-identified analytics replica.
 *
 * Rows streamed from logical replication pass through `transformRow` before
 * they are written to the analytics database. The per-column transform is
 * derived from the field classification (see `lib/outbox/types.ts`):
 *
 *   public / internal -> pass
 *   pii               -> hash (keyed HMAC, rotate by changing the key)
 *   phi / secret      -> drop
 *
 * A column with no catalogue entry is not replicated: `planTableTransform`
 * throws `UnclassifiedColumnError` so the consumer stops for that table rather
 * than copying an unknown field.
 *
 * Privacy: this module never logs and never returns the untransformed value of
 * a column that is not `pass`. `age_band` is available for generalising ages.
 */

import { createHmac } from "node:crypto";
import type { DataClassification } from "../outbox/types";

export type ReplicaTransform = "drop" | "pass" | "hash" | "age_band";

export interface ReplicaColumnSpec {
  classification: DataClassification;
  /** Overrides the default transform for the classification. */
  transform?: ReplicaTransform;
}

/** table -> column -> spec. */
export type ReplicaCatalogue = Record<string, Record<string, ReplicaColumnSpec>>;

export type ReplicaRow = Record<string, unknown>;

const DEFAULT_TRANSFORM: Record<DataClassification, ReplicaTransform> = {
  public: "pass",
  internal: "pass",
  pii: "hash",
  phi: "drop",
  secret: "drop",
};

/** `pass` is only ever allowed for non-identifying classifications. */
const PASS_ALLOWED: ReadonlySet<DataClassification> = new Set(["public", "internal"]);

export class UnclassifiedColumnError extends Error {
  constructor(
    readonly table: string,
    readonly column: string,
  ) {
    super(`UNCLASSIFIED_COLUMN: ${table}.${column} has no replica classification`);
    this.name = "UnclassifiedColumnError";
  }
}

export class UnsafeReplicaTransformError extends Error {
  constructor(table: string, column: string, transform: ReplicaTransform) {
    super(`UNSAFE_REPLICA_TRANSFORM: ${table}.${column} cannot use ${transform}`);
    this.name = "UnsafeReplicaTransformError";
  }
}

/**
 * Resolve the transform for every column of `table`. Throws when a column is
 * unclassified, or when a transform would pass an identifying value through.
 */
export function planTableTransform(
  table: string,
  columns: readonly string[],
  catalogue: ReplicaCatalogue,
): Record<string, ReplicaTransform> {
  const specs = catalogue[table] ?? {};
  const plan: Record<string, ReplicaTransform> = {};
  for (const column of columns) {
    const spec = specs[column];
    if (!spec) throw new UnclassifiedColumnError(table, column);
    const transform = spec.transform ?? DEFAULT_TRANSFORM[spec.classification];
    if (transform === "pass" && !PASS_ALLOWED.has(spec.classification)) {
      throw new UnsafeReplicaTransformError(table, column, transform);
    }
    plan[column] = transform;
  }
  return plan;
}

/** Age in years -> coarse band. Non-finite or negative input yields null. */
export function ageBand(age: unknown): string | null {
  if (typeof age !== "number" || !Number.isFinite(age) || age < 0) return null;
  if (age < 5) return "0-4";
  if (age < 18) return "5-17";
  if (age < 25) return "18-24";
  if (age < 35) return "25-34";
  if (age < 45) return "35-44";
  if (age < 55) return "45-54";
  if (age < 65) return "55-64";
  return "65+";
}

/**
 * Keyed, domain-separated hash of a value. Rotating `key` rotates every hash
 * in the replica; the table/column prefix keeps equal values in different
 * columns from linking.
 */
export function keyedHash(key: Buffer, table: string, column: string, value: unknown): string {
  return createHmac("sha256", key)
    .update(`${table}.${column}\u0000${String(value)}`)
    .digest("hex");
}

/**
 * Apply a plan to one replicated row. Columns not in the plan are dropped, so
 * a row can never carry a field the catalogue did not classify.
 */
export function transformRow(
  table: string,
  row: ReplicaRow,
  plan: Record<string, ReplicaTransform>,
  hashKey: Buffer,
): ReplicaRow {
  const out: ReplicaRow = {};
  for (const [column, transform] of Object.entries(plan)) {
    if (!(column in row)) continue;
    const value = row[column];
    switch (transform) {
      case "pass":
        out[column] = value;
        break;
      case "hash":
        out[column] = value == null ? null : keyedHash(hashKey, table, column, value);
        break;
      case "age_band":
        out[column] = ageBand(value);
        break;
      case "drop":
        break;
    }
  }
  return out;
}

export interface KAnonymityViolation {
  quasiIdentifiers: Record<string, unknown>;
  count: number;
}

/**
 * Quasi-identifier combinations shared by fewer than `k` rows. Each violation
 * is a re-identification risk and should raise an alert, not be published.
 */
export function kAnonymityViolations(
  rows: readonly ReplicaRow[],
  quasiColumns: readonly string[],
  k: number,
): KAnonymityViolation[] {
  if (!Number.isInteger(k) || k < 1) throw new RangeError("k must be a positive integer");
  const groups = new Map<string, { quasiIdentifiers: Record<string, unknown>; count: number }>();
  for (const row of rows) {
    const quasiIdentifiers: Record<string, unknown> = {};
    for (const column of quasiColumns) quasiIdentifiers[column] = row[column] ?? null;
    const id = JSON.stringify(quasiIdentifiers);
    const group = groups.get(id);
    if (group) group.count += 1;
    else groups.set(id, { quasiIdentifiers, count: 1 });
  }
  return [...groups.values()].filter((group) => group.count < k);
}
