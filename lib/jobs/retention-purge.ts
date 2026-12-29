import {
  RETENTION_PURGE_RULES,
  type RetentionPurgeRule,
} from "@/lib/compliance/retention-rules.generated";
import { leasedRunner } from "@/lib/jobs/lease";
import type { LeaseRunner } from "@/lib/jobs/lease-runner";
import { logInfo } from "@/lib/logging/logger";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Generic retention purge (Issue #1045).
 *
 * Enforces the `purge_job` rules generated from compliance/retention.yaml.
 * Each run deletes expired rows in bounded batches, pauses between batches
 * (rate limit), and stops after `maxBatchesPerTable` per table. Because the
 * work is selected from the data itself, a run that stops early leaves the
 * remainder for the next run (resumable), and re-running after completion
 * deletes nothing (idempotent). Legal holds are enforced in the SQL function
 * `public.retention_purge_batch`.
 */
export const RETENTION_PURGE_JOB = "retention-purge";

export interface RetentionPurgeStore {
  /** Delete up to `batchSize` expired rows for `rule`; returns rows deleted. */
  deleteBatch(
    rule: RetentionPurgeRule,
    cutoff: Date,
    batchSize: number,
  ): Promise<number>;
}

export interface RetentionPurgeOptions {
  store?: RetentionPurgeStore;
  rules?: readonly RetentionPurgeRule[];
  now?: () => Date;
  batchSize?: number;
  maxBatchesPerTable?: number;
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  runner?: LeaseRunner;
}

export interface RetentionPurgeTableResult {
  table: string;
  deleted: number;
  batches: number;
  /** True when the batch cap was hit, so the next run continues this table. */
  hasMore: boolean;
}

/** Process-local metrics, mirroring jobLeaseMetrics. */
export const retentionPurgeMetrics = {
  deleted: 0,
  batches: 0,
};

const DAY_MS = 24 * 60 * 60 * 1000;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

type PurgeRpcClient = {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export class SupabaseRetentionPurgeStore implements RetentionPurgeStore {
  constructor(
    private readonly client: PurgeRpcClient = createAdminClient({
      purpose: "retention-purge",
    }) as unknown as PurgeRpcClient,
  ) {}

  async deleteBatch(rule: RetentionPurgeRule, cutoff: Date, batchSize: number) {
    const { data, error } = await this.client.rpc("retention_purge_batch", {
      p_table: rule.table.replace(/^public\./, ""),
      p_key_column: rule.keyColumn,
      p_age_column: rule.ageColumn,
      p_cutoff: cutoff.toISOString(),
      p_batch_size: batchSize,
    });
    if (error) {
      throw new Error(
        `retention_purge_batch failed for ${rule.table}: ${error.message}`,
      );
    }
    return Number(data ?? 0);
  }
}

export async function runRetentionPurge({
  store = new SupabaseRetentionPurgeStore(),
  rules = RETENTION_PURGE_RULES,
  now = () => new Date(),
  batchSize = 1000,
  maxBatchesPerTable = 50,
  pauseMs = 100,
  sleep = defaultSleep,
  runner = leasedRunner,
}: RetentionPurgeOptions = {}): Promise<RetentionPurgeTableResult[]> {
  return runner(RETENTION_PURGE_JOB, async () => {
    const results: RetentionPurgeTableResult[] = [];

    for (const rule of rules) {
      const cutoff = new Date(now().getTime() - rule.retainDays * DAY_MS);
      let deleted = 0;
      let batches = 0;
      let hasMore = true;

      while (batches < maxBatchesPerTable) {
        const count = await store.deleteBatch(rule, cutoff, batchSize);
        batches++;
        deleted += count;
        retentionPurgeMetrics.batches++;
        retentionPurgeMetrics.deleted += count;
        logInfo("retention.purge.batch", { table: rule.table, deleted: count });

        if (count < batchSize) {
          hasMore = false;
          break;
        }
        await sleep(pauseMs);
      }

      results.push({ table: rule.table, deleted, batches, hasMore });
    }

    logInfo("retention.purge.completed", {
      tables: results.length,
      deleted: results.reduce((sum, r) => sum + r.deleted, 0),
      pending: results.some((r) => r.hasMore),
    });
    return results;
  });
}
