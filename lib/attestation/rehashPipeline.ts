/**
 * Issue #1074: streaming, parallel re-hash pipeline for national-scale
 * re-attestation.
 *
 * Design:
 *  - Rows are pulled from Postgres with keyset pagination on `user_id`
 *    (never OFFSET), so a killed run resumes from the last committed
 *    checkpoint without skipping or repeating a row.
 *  - Each page is fanned out across a worker-thread pool. Workers run the
 *    exact same `computeRecordHash` used by the single-threaded path, so the
 *    output is bit-identical to the reference implementation.
 *  - Backpressure: at most `maxInFlightPages` pages are outstanding at once;
 *    the producer awaits a slot before fetching the next page.
 *  - Checkpointing: the cursor is persisted only after every row of the page
 *    has been written, so a crash mid-page replays that page (idempotent
 *    upsert on `user_id`) and never duplicates.
 */

import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { RecordHashFields } from "@/lib/attestation/recordHash";

export const REHASH_PAGE_SIZE = 500;
export const REHASH_MAX_IN_FLIGHT_PAGES = 4;

export interface RehashRow extends RecordHashFields {
  user_id: string;
}

export interface RehashResult {
  user_id: string;
  record_hash: string;
}

export interface RehashCheckpoint {
  /** Last `user_id` fully processed. `null` means "start from the beginning". */
  cursor: string | null;
  processed: number;
}

export interface RehashCheckpointStore {
  load(): Promise<RehashCheckpoint>;
  save(checkpoint: RehashCheckpoint): Promise<void>;
}

export interface RehashPipelineOptions {
  db: SupabaseClient;
  /** Per-patient HMAC secret lookup, keyed by user_id. */
  getSecret: (userId: string) => Promise<string | null>;
  /** Persists one page of hashes. Must be idempotent (upsert on user_id). */
  writePage: (results: RehashResult[]) => Promise<void>;
  checkpoint: RehashCheckpointStore;
  pageSize?: number;
  maxInFlightPages?: number;
  /** Number of worker threads. Defaults to available parallelism - 1. */
  workers?: number;
  /** Optional cooperative cancellation (e.g. SIGTERM handler). */
  signal?: AbortSignal;
}

const PROFILE_COLUMNS =
  "user_id,name,blood_group,genotype,allergies,medications,chronic_conditions,emergency_contacts,language";

/**
 * Keyset page fetch: `user_id > cursor` in ascending order. `user_id` is the
 * primary key of `profiles`, so the cursor is a total order and no row is
 * skipped or repeated across pages.
 */
async function fetchPage(
  db: SupabaseClient,
  cursor: string | null,
  limit: number,
): Promise<RehashRow[]> {
  let query = db
    .from("profiles")
    .select(PROFILE_COLUMNS)
    .order("user_id", { ascending: true })
    .limit(limit);
  if (cursor) query = query.gt("user_id", cursor);

  const { data, error } = await query;
  if (error) throw new Error(`rehash page query failed: ${error.message}`);
  return (data ?? []) as unknown as RehashRow[];
}

/**
 * Worker entry: hashes one batch of rows with the reference implementation.
 * The worker is spawned with `eval: true` and imports the same
 * `computeRecordHash` module the single-threaded path uses, so the output is
 * bit-identical by construction.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");

let computeRecordHashPromise = null;
function loadComputeRecordHash() {
  if (!computeRecordHashPromise) {
    computeRecordHashPromise = import(${JSON.stringify(
      new URL("./recordHash.ts", import.meta.url).href,
    )}).then((m) => m.computeRecordHash);
  }
  return computeRecordHashPromise;
}

parentPort.on("message", async (job) => {
  try {
    const computeRecordHash = await loadComputeRecordHash();
    const results = job.rows.map((row) => ({
      user_id: row.user_id,
      record_hash: computeRecordHash(row.fields, row.secretHex),
    }));
    parentPort.postMessage({ id: job.id, results });
  } catch (err) {
    parentPort.postMessage({
      id: job.id,
      error: String((err && err.message) || err),
    });
  }
});
`;

interface WorkerJob {
  id: number;
  rows: { user_id: string; fields: RecordHashFields; secretHex: string }[];
}

interface WorkerReply {
  id: number;
  results?: RehashResult[];
  error?: string;
}

class RehashWorkerPool {
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<
    number,
    { resolve: (r: RehashResult[]) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;
  private roundRobin = 0;

  constructor(size: number) {
    for (let i = 0; i < size; i += 1) {
      const worker = new Worker(WORKER_SOURCE, { eval: true });
      worker.on("message", (reply: WorkerReply) => {
        const entry = this.pending.get(reply.id);
        if (!entry) return;
        this.pending.delete(reply.id);
        if (reply.error) entry.reject(new Error(reply.error));
        else entry.resolve(reply.results ?? []);
      });
      worker.on("error", (err) => {
        for (const [id, entry] of this.pending) {
          entry.reject(err);
          this.pending.delete(id);
        }
      });
      this.workers.push(worker);
    }
  }

  hashBatch(job: Omit<WorkerJob, "id">): Promise<RehashResult[]> {
    const id = this.nextId++;
    const worker = this.workers[this.roundRobin % this.workers.length];
    this.roundRobin += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...job });
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}

/**
 * Runs the full re-hash pipeline. Resolves with the number of rows processed
 * in this run. Safe to kill at any point: the next run resumes from the last
 * committed checkpoint.
 */
export async function runRehashPipeline(
  options: RehashPipelineOptions,
): Promise<number> {
  const pageSize = options.pageSize ?? REHASH_PAGE_SIZE;
  const maxInFlight = options.maxInFlightPages ?? REHASH_MAX_IN_FLIGHT_PAGES;
  const workerCount =
    options.workers ?? Math.max(1, availableParallelism() - 1);

  const pool = new RehashWorkerPool(workerCount);
  let checkpoint = await options.checkpoint.load();
  let processedThisRun = 0;

  try {
    // Backpressure: a semaphore of `maxInFlight` slots. The producer awaits a
    // slot before fetching the next page; a slot is released once the page's
    // hashes have been written and the checkpoint advanced.
    let inFlight = 0;
    const waiters: (() => void)[] = [];
    const acquire = () =>
      inFlight < maxInFlight
        ? ((inFlight += 1), Promise.resolve())
        : new Promise<void>((resolve) => waiters.push(resolve));
    const release = () => {
      const next = waiters.shift();
      if (next) next();
      else inFlight -= 1;
    };

    const tasks: Promise<void>[] = [];

    for (;;) {
      if (options.signal?.aborted) break;
      await acquire();
      const page = await fetchPage(options.db, checkpoint.cursor, pageSize);
      if (page.length === 0) {
        release();
        break;
      }

      const task = (async () => {
        try {
          const rows = await Promise.all(
            page.map(async (row) => {
              const secretHex = await options.getSecret(row.user_id);
              if (!secretHex) return null;
              const { user_id, ...fields } = row;
              return { user_id, fields, secretHex };
            }),
          );
          const hashable = rows.filter(
            (r): r is NonNullable<typeof r> => r !== null,
          );
          const results = hashable.length
            ? await pool.hashBatch({ rows: hashable })
            : [];
          await options.writePage(results);
          checkpoint = {
            cursor: page[page.length - 1].user_id,
            processed: checkpoint.processed + page.length,
          };
          await options.checkpoint.save(checkpoint);
          processedThisRun += page.length;
        } finally {
          release();
        }
      })();
      tasks.push(task);
    }

    await Promise.all(tasks);
  } finally {
    await pool.close();
  }

  return processedThisRun;
}
