import { createHash } from 'crypto';
import { canonicalizeRecord, computeCanonicalHash } from '@/lib/records/canonicalization';
import { runWithLease } from '@/lib/jobs/lease-runner';
import { getTrustState } from '@/lib/stellar/verification-indexer/trust-state';
import { readAttestationOnChain } from '@/lib/stellar/attestation';
import { metrics } from '@/lib/observability/metrics';
import { logger } from '@/lib/observability/logger';
import { db } from '@/lib/db';

export const ATTESTATION_DRIFT_AUDIT_LEASE = 'attestation-drift-audit';

export type DriftCategory =
  | 'stale_stored_hash'
  | 'missing_index_entry'
  | 'on-chain_mismatch'
  | 'expected_edited_since_attestation';

export const UNEXPECTED_DRIFT_CATEGORIES: ReadonlySet<DriftCategory> = new Set<DriftCategory>([
  'stale_stored_hash',
  'missing_index_entry',
  'on-chain_mismatch',
]);

export const SAFE_REPAIR_CATEGORIES: ReadonlySet<DriftCategory> = new Set<DriftCategory>([
  'stale_stored_hash',
  'missing_index_entry',
]);

export interface DriftFinding {
  recordId: string;
  category: DriftCategory;
}

export interface DriftAuditReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  totalRecords: number;
  sampledOnChain: number;
  findings: DriftFinding[];
  countsByCategory: Record<DriftCategory, number>;
}

export interface DriftAuditOptions {
  /** Maximum number of records to process in this run (for testing / partial runs). */
  limit?: number;
  /** Number of records to verify with a direct on-chain read. */
  onChainSampleSize?: number;
  /** Batch size for streaming records from the source of truth. */
  batchSize?: number;
  /** Lease TTL in milliseconds. */
  leaseTtlMs?: number;
  /** Optional run identifier; generated when omitted. */
  runId?: string;
}

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_ONCHAIN_SAMPLE_SIZE = 50;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;

function emptyCounts(): Record<DriftCategory, number> {
  return {
    stale_stored_hash: 0,
    missing_index_entry: 0,
    on-chain_mismatch: 0,
    expected_edited_since_attestation: 0,
  };
}

function generateRunId(): string {
  return `drift-${Date.now()}-${createHash('sha256')
    .update(`${process.pid}:${Math.random()}`)
    .digest('hex')
    .slice(0, 12)}`;
}

interface SourceRecordRow {
  id: string;
  stored_hash: string | null;
  updated_at: string | Date | null;
  payload: unknown;
}

interface IndexedAttestationRow {
  record_id: string;
  attestation_hash: string | null;
  attested_at: string | Date | null;
}

/**
 * Recompute the canonical hash for a record from the source of truth.
 * This is the authoritative value that all other hashes are compared against.
 */
export function recomputeCanonicalHash(record: SourceRecordRow): string {
  const canonical = canonicalizeRecord(record.payload);
  return computeCanonicalHash(canonical);
}

function toMillis(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Classify a single record's drift state.
 *
 * Ordering matters: an on-chain mismatch is the most severe and is reported
 * first; a missing index entry is reported before a stale stored hash because
 * the index is what drives the "verified" card state.
 */
export function classifyDrift(params: {
  canonicalHash: string;
  storedHash: string | null;
  indexedHash: string | null;
  onChainHash?: string | null;
  recordUpdatedAt: string | Date | null;
  attestedAt: string | Date | null;
}): DriftCategory | null {
  const {
    canonicalHash,
    storedHash,
    indexedHash,
    onChainHash,
    recordUpdatedAt,
    attestedAt,
  } = params;

  const updatedMs = toMillis(recordUpdatedAt);
  const attestedMs = toMillis(attestedAt);

  // Expected: the record was edited after the latest attestation, so the
  // canonical hash legitimately differs from the attested hash.
  const editedSinceAttestation =
    updatedMs != null && attestedMs != null && updatedMs > attestedMs;

  if (onChainHash !== undefined && onChainHash !== null) {
    if (onChainHash !== canonicalHash) {
      // If the record was edited after attestation, the on-chain hash is the
      // pre-edit hash and the difference is expected.
      if (editedSinceAttestation && onChainHash === indexedHash) {
        return 'expected_edited_since_attestation';
      }
      return 'on-chain_mismatch';
    }
  }

  if (indexedHash == null) {
    return 'missing_index_entry';
  }

  if (storedHash == null || storedHash !== canonicalHash) {
    if (editedSinceAttestation && storedHash === indexedHash) {
      return 'expected_edited_since_attestation';
    }
    return 'stale_stored_hash';
  }

  if (indexedHash !== canonicalHash) {
    if (editedSinceAttestation) {
      return 'expected_edited_since_attestation';
    }
    return 'stale_stored_hash';
  }

  return null;
}

async function fetchSourceBatch(
  afterId: string | null,
  batchSize: number,
): Promise<SourceRecordRow[]> {
  const query = db('records')
    .select('id', 'stored_hash', 'updated_at', 'payload')
    .orderBy('id', 'asc')
    .limit(batchSize);

  if (afterId != null) {
    query.where('id', '>', afterId);
  }

  return (await query) as SourceRecordRow[];
}

async function fetchIndexedAttestations(
  recordIds: string[],
): Promise<Map<string, IndexedAttestationRow>> {
  if (recordIds.length === 0) return new Map();

  const rows = (await db('attestation_index')
    .select('record_id', 'attestation_hash', 'attested_at')
    .whereIn('record_id', recordIds)
    .orderBy('attested_at', 'desc')) as IndexedAttestationRow[];

  const latest = new Map<string, IndexedAttestationRow>();
  for (const row of rows) {
    if (!latest.has(row.record_id)) {
      latest.set(row.record_id, row);
    }
  }
  return latest;
}

/**
 * Run the nightly attestation drift audit.
 *
 * Recomputes canonical hashes from the source of truth and compares them with
 * the stored hash, the indexed attestation hash, and (for a sample) a direct
 * on-chain read. Emits metrics and returns a PHI-free report containing only
 * record IDs and drift categories.
 */
export async function runAttestationDriftAudit(
  options: DriftAuditOptions = {},
): Promise<DriftAuditReport> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const onChainSampleSize = options.onChainSampleSize ?? DEFAULT_ONCHAIN_SAMPLE_SIZE;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const runId = options.runId ?? generateRunId();

  return runWithLease(
    {
      name: ATTESTATION_DRIFT_AUDIT_LEASE,
      ttlMs: leaseTtlMs,
      owner: runId,
    },
    async () => {
      const startedAt = new Date().toISOString();
      const findings: DriftFinding[] = [];
      const countsByCategory = emptyCounts();

      let totalRecords = 0;
      let sampledOnChain = 0;
      let afterId: string | null = null;

      logger.info('attestation_drift_audit.started', { runId });

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const remaining =
          options.limit != null ? options.limit - totalRecords : batchSize;
        if (remaining <= 0) break;

        const batch = await fetchSourceBatch(afterId, Math.min(batchSize, remaining));
        if (batch.length === 0) break;

        totalRecords += batch.length;
        afterId = batch[batch.length - 1].id;

        const recordIds = batch.map((r) => r.id);
        const indexed = await fetchIndexedAttestations(recordIds);

        // Deterministic sampling for the on-chain read: take every Nth record
        // so repeated runs cover the same slice and are reproducible.
        const sampleStride =
          onChainSampleSize > 0
            ? Math.max(1, Math.ceil(batch.length / onChainSampleSize))
            : Number.POSITIVE_INFINITY;

        for (let i = 0; i < batch.length; i += 1) {
          const record = batch[i];
          const canonicalHash = recomputeCanonicalHash(record);
          const indexedRow = indexed.get(record.id) ?? null;

          let onChainHash: string | null | undefined;
          if (i % sampleStride === 0 && sampledOnChain < onChainSampleSize) {
            try {
              const onChain = await readAttestationOnChain(record.id);
              onChainHash = onChain?.hash ?? null;
              sampledOnChain += 1;
            } catch (err) {
              logger.warn('attestation_drift_audit.onchain_read_failed', {
                runId,
                recordId: record.id,
                error: err instanceof Error ? err.message : String(err),
              });
              onChainHash = undefined;
            }
          }

          const category = classifyDrift({
            canonicalHash,
            storedHash: record.stored_hash,
            indexedHash: indexedRow?.attestation_hash ?? null,
            onChainHash,
            recordUpdatedAt: record.updated_at,
            attestedAt: indexedRow?.attested_at ?? null,
          });

          if (category != null) {
            findings.push({ recordId: record.id, category });
            countsByCategory[category] += 1;
          }
        }
      }

      const finishedAt = new Date().toISOString();

      // Emit metrics (PHI-free: only counts and categories).
      metrics.increment('attestation_drift_audit.records_scanned', totalRecords);
      metrics.increment('attestation_drift_audit.onchain_sampled', sampledOnChain);
      for (const category of Object.keys(countsByCategory) as DriftCategory[]) {
        const count = countsByCategory[category];
        metrics.increment(`attestation_drift_audit.findings.${category}`, count);
      }

      // Alert on unexpected categories.
      const unexpected = findings.filter((f) => UNEXPECTED_DRIFT_CATEGORIES.has(f.category));
      if (unexpected.length > 0) {
        metrics.increment('attestation_drift_audit.unexpected_findings', unexpected.length);
        logger.error('attestation_drift_audit.unexpected_drift', {
          runId,
          unexpectedCount: unexpected.length,
          countsByCategory,
        });
      }

      logger.info('attestation_drift_audit.finished', {
        runId,
        totalRecords,
        sampledOnChain,
        countsByCategory,
      });

      // PHI-free report: record IDs and categories only.
      return {
        runId,
        startedAt,
        finishedAt,
        totalRecords,
        sampledOnChain,
        findings,
        countsByCategory,
      };
    },
  );
}

export interface RepairResult {
  recordId: string;
  category: DriftCategory;
  repaired: boolean;
  action?: 'recompute' | 'reindex';
  reason?: string;
}

/**
 * Repair the safe drift categories (stale stored hash, missing index entry).
 *
 * On-chain mismatches and expected drift are never repaired automatically.
 */
export async function repairDriftFindings(
  findings: DriftFinding[],
): Promise<RepairResult[]> {
  const results: RepairResult[] = [];

  for (const finding of findings) {
    if (!SAFE_REPAIR_CATEGORIES.has(finding.category)) {
      results.push({
        recordId: finding.recordId,
        category: finding.category,
        repaired: false,
        reason: 'category_not_safely_repairable',
      });
      continue;
    }

    try {
      if (finding.category === 'stale_stored_hash') {
        const [record] = (await db('records')
          .select('id', 'stored_hash', 'updated_at', 'payload')
          .where('id', finding.recordId)
          .limit(1)) as SourceRecordRow[];

        if (!record) {
          results.push({
            recordId: finding.recordId,
            category: finding.category,
            repaired: false,
            reason: 'record_not_found',
          });
          continue;
        }

        const canonicalHash = recomputeCanonicalHash(record);
        await db('records')
          .where('id', finding.recordId)
          .update({ stored_hash: canonicalHash });

        results.push({
          recordId: finding.recordId,
          category: finding.category,
          repaired: true,
          action: 'recompute',
        });
      } else if (finding.category === 'missing_index_entry') {
        const [record] = (await db('records')
          .select('id', 'stored_hash', 'updated_at', 'payload')
          .where('id', finding.recordId)
          .limit(1)) as SourceRecordRow[];

        if (!record) {
          results.push({
            recordId: finding.recordId,
            category: finding.category,
            repaired: false,
            reason: 'record_not_found',
          });
          continue;
        }

        const canonicalHash = recomputeCanonicalHash(record);
        const trustState = await getTrustState(finding.recordId);

        await db('attestation_index')
          .insert({
            record_id: finding.recordId,
            attestation_hash: trustState?.attestationHash ?? canonicalHash,
            attested_at: trustState?.attestedAt ?? new Date().toISOString(),
          })
          .onConflict('record_id')
          .merge();

        results.push({
          recordId: finding.recordId,
          category: finding.category,
          repaired: true,
          action: 'reindex',
        });
      }
    } catch (err) {
      results.push({
        recordId: finding.recordId,
        category: finding.category,
        repaired: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  metrics.increment(
    'attestation_drift_audit.repaired',
    results.filter((r) => r.repaired).length,
  );

  return results;
}