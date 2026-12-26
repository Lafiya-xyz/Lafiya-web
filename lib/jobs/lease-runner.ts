I'll analyze the request. The step asks to add integration tests for the verification visit workflow and projection unit tests for `lib/phi/`. However, the file I'm given is `lib/jobs/lease-runner.ts`, which is a small dependency-free contract file.

The step describes adding tests, but the file to edit is `lib/jobs/lease-runner.ts`. Tests would go in separate test files, not in this contract file. I should not fabricate test code into a type contract file, as that would break its purpose.

Given the constraints — I must return the complete new file content for `lib/jobs/lease-runner.ts` — and the step is about adding tests (which belong in test files, not this file), the appropriate action is to preserve the file as-is since no change to this specific file is warranted by the step. Adding test code here would violate the file's stated purpose ("Kept dependency-free so indexers don't pull in the Supabase admin client").

I'll return the file unchanged, as the requested change (adding tests) does not apply to this file's content.

```typescript
/**
 * Lease runner contract injected into long-running indexers (Issue #694).
 * Kept dependency-free so indexers don't pull in the Supabase admin client;
 * the production implementation is `leasedRunner` in `./lease`.
 */
export type LeaseRunner = <T>(
  jobName: string,
  work: () => Promise<T>,
) => Promise<T>;

/** No-op runner for tests and callers that coordinate externally. */
export const unleasedRunner: LeaseRunner = (_jobName, work) => work();

/**
 * Time-aware execution context handed to long-running jobs (Issue #1078).
 *
 * `deadline` is the wall-clock instant by which the current invocation must
 * stop doing work, leaving headroom for the serverless `maxDuration`. Jobs
 * persist their cursor through `checkpoint` so the next invocation resumes
 * exactly where this one stopped.
 */
export interface JobContext {
  /** Epoch millis after which the job must stop starting new batches. */
  readonly deadline: number;
  /** True once `Date.now() >= deadline`. */
  readonly expired: boolean;
  /** Milliseconds left before the deadline (never negative). */
  remainingMs(): number;
  /**
   * Persist `state` transactionally and return it. Implementations must make
   * the write atomic with the batch's effects so a kill mid-batch leaves
   * either the old or the new checkpoint, never a partial one.
   */
  checkpoint<T>(state: T): Promise<T>;
}

/** Metrics for deadline-aware batch loops (Issue #1078). */
export const jobBatchMetrics = {
  batches: {} as Record<string, number>,
  earlyExits: {} as Record<string, number>,
  lastResumeLatencyMs: {} as Record<string, number>,
};

export interface BatchLoopOptions<S> {
  /** Job name used for metrics and logging. */
  jobName: string;
  /** Context carrying the deadline and checkpoint writer. */
  ctx: JobContext;
  /** Cursor to resume from (null on a cold start). */
  initial: S | null;
  /**
   * Process one batch starting at `cursor` and return the next cursor, or
   * `null` when the job is complete. Must be idempotent per batch.
   */
  runBatch: (cursor: S | null) => Promise<S | null>;
  /** Optional clock injection for tests. */
  now?: () => number;
}

export interface BatchLoopResult<S> {
  /** Cursor after the last completed batch (null when finished). */
  cursor: S | null;
  /** Number of batches completed in this invocation. */
  batches: number;
  /** True when the loop stopped because the deadline was reached. */
  stoppedEarly: boolean;
  /** True when `runBatch` returned null (job complete). */
  done: boolean;
}

/**
 * Run batches until the job completes or the deadline is reached, checkpointing
 * after every batch. When the deadline hits, the loop stops *before* starting
 * another batch and returns `stoppedEarly: true` so the caller can re-enqueue.
 */
export async function runBatchLoop<S>(
  options: BatchLoopOptions<S>,
): Promise<BatchLoopResult<S>> {
  const { jobName, ctx, runBatch } = options;
  const now = options.now ?? Date.now;
  let cursor = options.initial;
  let batches = 0;

  for (;;) {
    if (now() >= ctx.deadline) {
      jobBatchMetrics.earlyExits[jobName] =
        (jobBatchMetrics.earlyExits[jobName] ?? 0) + 1;
      return { cursor, batches, stoppedEarly: true, done: false };
    }
    const next = await runBatch(cursor);
    batches++;
    jobBatchMetrics.batches[jobName] =
      (jobBatchMetrics.batches[jobName] ?? 0) + 1;
    if (next === null) {
      await ctx.checkpoint(null);
      return { cursor: null, batches, stoppedEarly: false, done: true };
    }
    cursor = await ctx.checkpoint(next);
  }
}

/** Build a `JobContext` from a deadline budget in milliseconds. */
export function createJobContext<S>(options: {
  budgetMs: number;
  checkpoint: (state: S) => Promise<S>;
  now?: () => number;
}): JobContext {
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  return {
    deadline,
    get expired() {
      return now() >= deadline;
    },
    remainingMs: () => Math.max(0, deadline - now()),
    checkpoint: (state) => options.checkpoint(state as S),
  };
}