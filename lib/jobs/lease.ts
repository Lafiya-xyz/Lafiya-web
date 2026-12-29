import { randomUUID } from "node:crypto";

import type { LeaseRunner } from "@/lib/jobs/lease-runner";
import { logInfo, logWarn } from "@/lib/logging/logger";
import { createAdminClient } from "@/lib/supabase/admin";

import { scheduleReverificationVisits } from "./reverification-scheduler";

/**
 * Durable workflow activity executor (Issue #970).
 *
 * The durable engine (see `lib/chw-protocol/workflow.ts`) drives long-running
 * workflows step by step. Each step is executed as an *activity* under the
 * same lease that gates the legacy cron jobs, so a function restart mid-flight
 * releases the lease (or lets it expire) and the next invocation takes it over
 * and resumes the workflow from its last checkpoint.
 */
export interface WorkflowActivityExecutor {
  /**
   * Execute the next activity of `workflowId` and return its result. The
   * executor must be idempotent: the engine may re-run an activity after a
   * takeover if the previous attempt did not checkpoint.
   */
  runActivity<T>(workflowId: string, activity: () => Promise<T>): Promise<T>;
}

/**
 * Leased job runner (Issue #694).
 *
 * Long-running jobs (payout indexing, verification indexing) acquire a
 * time-bound lease in `public.job_leases` before touching their cursor, renew
 * it with heartbeats while working, and release it when done. A crashed
 * runner's lease expires after its TTL and the next invocation takes it over
 * (logged as `job_lease.takeover`). The lease only gates *who* may run; cursor
 * semantics are owned entirely by the job itself.
 */
export interface JobLeaseStore {
  acquire(
    jobName: string,
    holder: string,
    ttlSeconds: number,
  ): Promise<{ acquired: boolean; tookOver: boolean }>;
  heartbeat(
    jobName: string,
    holder: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  release(jobName: string, holder: string, succeeded: boolean): Promise<void>;
  reapExpired(): Promise<string[]>;
}

/** Untyped view of the RPCs added in 20261028120000_job_leases.sql. */
type LeaseRpcClient = {
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export class SupabaseJobLeaseStore implements JobLeaseStore {
  constructor(
    private readonly client: LeaseRpcClient = createAdminClient({
      purpose: "job-lease",
    }) as unknown as LeaseRpcClient,
  ) {}

  private async call<T>(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<T> {
    const { data, error } = await this.client.rpc(fn, args);
    if (error) throw new Error(`${fn} failed: ${error.message}`);
    return data as T;
  }

  async acquire(jobName: string, holder: string, ttlSeconds: number) {
    const rows = await this.call<
      Array<{ acquired: boolean; took_over: boolean }>
    >("acquire_job_lease", {
      p_job_name: jobName,
      p_holder: holder,
      p_ttl_seconds: ttlSeconds,
    });
    const row = rows?.[0];
    return {
      acquired: Boolean(row?.acquired),
      tookOver: Boolean(row?.took_over),
    };
  }

  heartbeat(jobName: string, holder: string, ttlSeconds: number) {
    return this.call<boolean>("heartbeat_job_lease", {
      p_job_name: jobName,
      p_holder: holder,
      p_ttl_seconds: ttlSeconds,
    });
  }

  async release(jobName: string, holder: string, succeeded: boolean) {
    await this.call("release_job_lease", {
      p_job_name: jobName,
      p_holder: holder,
      p_succeeded: succeeded,
    });
  }

  async reapExpired() {
    return (await this.call<string[] | null>("reap_expired_job_leases")) ?? [];
  }
}

/** Lease metrics: lease-held duration and takeover count. */
export const jobLeaseMetrics = {
  takeovers: 0,
  lastHeldMs: {} as Record<string, number>,
};

export class JobLeaseHeldError extends Error {
  constructor(jobName: string) {
    super(`Job lease for ${jobName} is held by another runner`);
    this.name = "JobLeaseHeldError";
  }
}

export interface RunWithLeaseOptions {
  ttlSeconds?: number;
  store?: JobLeaseStore;
  holder?: string;
}

/**
 * Run `work` while holding the lease for `jobName`. Throws `JobLeaseHeldError`
 * when another live runner holds it, so two invocations never process the
 * same job window concurrently.
 */
export async function runWithLease<T>(
  jobName: string,
  work: () => Promise<T>,
  {
    ttlSeconds = 120,
    store = new SupabaseJobLeaseStore(),
    holder = randomUUID(),
  }: RunWithLeaseOptions = {},
): Promise<T> {
  for (const reaped of await store.reapExpired()) {
    jobLeaseMetrics.takeovers++;
    logWarn("job_lease.takeover", {
      jobName: reaped,
      reason: "reaped_expired",
    });
  }

  const { acquired, tookOver } = await store.acquire(
    jobName,
    holder,
    ttlSeconds,
  );
  if (!acquired) throw new JobLeaseHeldError(jobName);
  if (tookOver) {
    jobLeaseMetrics.takeovers++;
    logWarn("job_lease.takeover", { jobName, reason: "expired_lease" });
  }

  const startedAt = Date.now();
  const heartbeat = setInterval(
    () => {
      void store.heartbeat(jobName, holder, ttlSeconds).then((renewed) => {
        if (!renewed) logWarn("job_lease.heartbeat_lost", { jobName });
      });
    },
    Math.max(1000, (ttlSeconds * 1000) / 3),
  );

  let succeeded = false;
  try {
    const result = await work();
    succeeded = true;
    return result;
  } finally {
    clearInterval(heartbeat);
    const heldMs = Date.now() - startedAt;
    jobLeaseMetrics.lastHeldMs[jobName] = heldMs;
    logInfo("job_lease.released", { jobName, heldMs, succeeded });
    await store.release(jobName, holder, succeeded);
  }
}

/** Production runner backed by `public.job_leases`. */
export const leasedRunner: LeaseRunner = (jobName, work) =>
  runWithLease(jobName, work);

/**
 * Daily re-verification scheduling job (Issue #1054).
 *
 * Runs under the shared job lease so only one runner schedules at a time.
 * The underlying scheduler is idempotent (unique idempotency key per
 * attestation + expiry window), so re-running the job never creates
 * duplicate visit requests.
 */
export const REVERIFICATION_SCHEDULER_JOB = "reverification-scheduler";

export function runReverificationSchedulerJob(
  options: RunWithLeaseOptions = {},
): Promise<ReturnType<typeof scheduleReverificationVisits>> {
  return runWithLease(
    REVERIFICATION_SCHEDULER_JOB,
    () => scheduleReverificationVisits(),
    options,
  );
}

export interface RunWorkflowWithLeaseOptions extends RunWithLeaseOptions {
  /** Durable engine activity executor; defaults to running the activity inline. */
  executor?: WorkflowActivityExecutor;
}

/**
 * Drive a durable workflow activity under the job lease (Issue #970).
 *
 * Acquires the lease for `jobName`, delegates the activity to the workflow
 * engine's executor, and releases the lease on completion or crash. If the
 * function restarts mid-flight the lease is either released by the `finally`
 * block or expires after its TTL; the next invocation logs a
 * `job_lease.takeover` and resumes the workflow from its last checkpoint.
 */
export function runWorkflowWithLease<T>(
  jobName: string,
  workflowId: string,
  activity: () => Promise<T>,
  { executor, ...leaseOptions }: RunWorkflowWithLeaseOptions = {},
): Promise<T> {
  return runWithLease(
    jobName,
    () =>
      executor
        ? executor.runActivity(workflowId, activity)
        : activity(),
    leaseOptions,
  );
}

/**
 * Range-chunk leasing (Issue #1060).
 *
 * Catch-up / backfill work is split into disjoint ledger-range chunks. Each
 * chunk is leased through the same `job_leases` table as the legacy jobs (the
 * lease name is derived from the job and the chunk's ledger range), so a
 * crashed worker's chunk lease expires after its TTL and another worker can
 * take it over. Chunks are applied out of order but the commit cursor only
 * advances over contiguous completed chunks, keeping downstream state
 * deterministic.
 */
export interface LedgerRangeChunk {
  /** Stable identifier of the chunk (e.g. `${jobName}:${fromLedger}:${toLedger}`). */
  id: string;
  /** Inclusive start ledger of the chunk. */
  fromLedger: number;
  /** Inclusive end ledger of the chunk. */
  toLedger: number;
  /** Chunk lifecycle state. */
  status: "pending" | "leased" | "completed" | "failed";
  /** Holder currently leasing the chunk, if any. */
  holder?: string | null;
  /** ISO timestamp at which the current lease expires, if any. */
  leaseExpiresAt?: string | null;
}

/** Persistence for range chunks and the ordered commit cursor. */
export interface LedgerRangeChunkStore {
  /** List chunks for `jobName`, ordered by `fromLedger` ascending. */
  listChunks(jobName: string): Promise<LedgerRangeChunk[]>;
  /** Mark a chunk as leased by `holder` until `expiresAt`. */
  markLeased(
    jobName: string,
    chunkId: string,
    holder: string,
    expiresAt: Date,
  ): Promise<void>;
  /** Mark a chunk as completed (idempotent). */
  markCompleted(jobName: string, chunkId: string): Promise<void>;
  /** Mark a chunk as failed so it can be retried. */
  markFailed(jobName: string, chunkId: string, reason?: string): Promise<void>;
  /** Read the current ordered commit cursor (last committed ledger). */
  getCommitCursor(jobName: string): Promise<number | null>;
  /** Persist the ordered commit cursor. */
  setCommitCursor(jobName: string, ledger: number): Promise<void>;
}

/** Lease name used for a chunk; keeps chunk leases namespaced per job. */
export function chunkLeaseName(jobName: string, chunkId: string): string {
  return `${jobName}:chunk:${chunkId}`;
}

export interface ClaimChunkOptions extends RunWithLeaseOptions {
  /** Lease TTL for the chunk, in seconds. */
  ttlSeconds?: number;
}

export interface ClaimedChunk {
  chunk: LedgerRangeChunk;
  /** Release the chunk lease, marking it completed or failed. */
  release(succeeded: boolean, reason?: string): Promise<void>;
}

/**
 * Claim a single chunk for `jobName` under a lease and run `work` while the
 * lease is held (with heartbeats via `runWithLease`). Returns `null` when the
 * chunk is already leased by another live worker.
 *
 * The chunk is marked completed on success and failed on error, so a crashed
 * worker's chunk is retried once its lease expires.
 */
export async function claimLedgerRangeChunk<T>(
  jobName: string,
  chunk: LedgerRangeChunk,
  work: (chunk: LedgerRangeChunk) => Promise<T>,
  {
    ttlSeconds = 120,
    store = new SupabaseJobLeaseStore(),
    holder = randomUUID(),
    chunkStore,
  }: ClaimChunkOptions & { chunkStore: LedgerRangeChunkStore },
): Promise<T | null> {
  const leaseName = chunkLeaseName(jobName, chunk.id);
  try {
    return await runWithLease(
      leaseName,
      async () => {
        await chunkStore.markLeased(
          jobName,
          chunk.id,
          holder,
          new Date(Date.now() + ttlSeconds * 1000),
        );
        try {
          const result = await work(chunk);
          await chunkStore.markCompleted(jobName, chunk.id);
          return result;
        } catch (error) {
          await chunkStore.markFailed(
            jobName,
            chunk.id,
            error instanceof Error ? error.message : String(error),
          );
          throw error;
        }
      },
      { ttlSeconds, store, holder },
    );
  } catch (error) {
    if (error instanceof JobLeaseHeldError) return null;
    throw error;
  }
}

/**
 * Advance the ordered commit cursor over contiguous completed chunks.
 *
 * Chunks are sorted by `fromLedger`; the cursor only moves forward while the
 * next chunk starts at or before `cursor + 1` and is completed. Returns the
 * new cursor (or the previous value when nothing advanced).
 */
export async function advanceCommitCursor(
  jobName: string,
  chunkStore: LedgerRangeChunkStore,
): Promise<number | null> {
  const chunks = [...(await chunkStore.listChunks(jobName))].sort(
    (a, b) => a.fromLedger - b.fromLedger,
  );
  let cursor = await chunkStore.getCommitCursor(jobName);
  let advanced = false;

  for (const chunk of chunks) {
    if (chunk.status !== "completed") break;
    if (cursor !== null && chunk.fromLedger > cursor + 1) break;
    if (cursor === null || chunk.toLedger > cursor) {
      cursor = chunk.toLedger;
      advanced = true;
    }
  }

  if (advanced && cursor !== null) {
    await chunkStore.setCommitCursor(jobName, cursor);
  }
  return cursor;
}

/**
 * Reap expired chunk leases for `jobName`, returning the chunk ids whose
 * leases were expired so they can be retried. Uses the shared lease reaper.
 */
export async function reapExpiredChunkLeases(
  jobName: string,
  chunks: LedgerRangeChunk[],
  store: JobLeaseStore = new SupabaseJobLeaseStore(),
): Promise<string[]> {
  const reaped = await store.reapExpired();
  const prefix = `${jobName}:chunk:`;
  const reapedIds = new Set(
    reaped
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length)),
  );
  return chunks
    .filter((chunk) => reapedIds.has(chunk.id))
    .map((chunk) => chunk.id);
}
