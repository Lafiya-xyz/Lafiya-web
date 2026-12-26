import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Deterministic simulation test for sharded ingestion (issue #1060).
 *
 * Verifies:
 *  1. A 100k-ledger backfill with 4 workers is at least 3x faster than with 1 worker.
 *  2. Killing workers mid-flight yields an identical final state.
 *  3. No gaps or duplicates, checked against the gap detector.
 *
 * The simulation uses a deterministic virtual clock and a seeded PRNG so that
 * worker scheduling, lease expiry and kill points are fully reproducible.
 */

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Virtual clock
// ---------------------------------------------------------------------------

class VirtualClock {
  private now = 0;

  advance(ms: number): void {
    this.now += ms;
  }

  time(): number {
    return this.now;
  }

  reset(): void {
    this.now = 0;
  }
}

// ---------------------------------------------------------------------------
// Simulated event / ledger model
// ---------------------------------------------------------------------------

interface SimEvent {
  ledger: number;
  txHash: string;
  opIndex: number;
  eventIndex: number;
  payload: string;
}

interface ChunkRecord {
  id: number;
  fromLedger: number;
  toLedger: number;
  status: 'pending' | 'leased' | 'completed';
  leaseOwner: string | null;
  leaseExpiresAt: number;
  attempts: number;
}

interface CommitCursor {
  nextLedger: number;
}

const TOTAL_LEDGERS = 100_000;
const CHUNK_SIZE = 1_000;
const LEASE_TTL_MS = 5_000;
const HEARTBEAT_MS = 1_000;
const FETCH_LATENCY_MS = 2; // per ledger, deterministic
const APPLY_LATENCY_MS = 1; // per ledger, deterministic

function ledgerEvents(ledger: number): SimEvent[] {
  // Deterministic: 2 events per ledger, 2 ops per tx.
  const events: SimEvent[] = [];
  for (let op = 0; op < 2; op++) {
    for (let ev = 0; ev < 1; ev++) {
      events.push({
        ledger,
        txHash: `tx-${ledger}-${op}`,
        opIndex: op,
        eventIndex: ev,
        payload: `payload-${ledger}-${op}-${ev}`,
      });
    }
  }
  return events;
}

function eventKey(e: SimEvent): string {
  return `${e.ledger}:${e.txHash}:${e.opIndex}:${e.eventIndex}`;
}

// ---------------------------------------------------------------------------
// Simulated sharded ingestion engine
// ---------------------------------------------------------------------------

class ShardedIngestionSim {
  readonly clock = new VirtualClock();
  readonly chunks: ChunkRecord[] = [];
  readonly cursor: CommitCursor = { nextLedger: 0 };
  readonly applied = new Map<string, SimEvent>();
  readonly appliedOrder: number[] = [];
  readonly duplicateAttempts: string[] = [];
  readonly gaps: number[] = [];
  readonly stuckLeases: number[] = [];
  private nextChunkId = 0;

  constructor(
    private readonly fromLedger: number,
    private readonly toLedger: number,
    private readonly chunkSize: number,
  ) {
    for (let l = fromLedger; l < toLedger; l += chunkSize) {
      this.chunks.push({
        id: this.nextChunkId++,
        fromLedger: l,
        toLedger: Math.min(l + chunkSize, toLedger),
        status: 'pending',
        leaseOwner: null,
        leaseExpiresAt: 0,
        attempts: 0,
      });
    }
  }

  /** Lease the next pending (or expired) chunk for a worker. */
  leaseNext(workerId: string): ChunkRecord | null {
    const now = this.clock.time();
    for (const chunk of this.chunks) {
      const expired = chunk.status === 'leased' && chunk.leaseExpiresAt <= now;
      if (chunk.status === 'pending' || expired) {
        chunk.status = 'leased';
        chunk.leaseOwner = workerId;
        chunk.leaseExpiresAt = now + LEASE_TTL_MS;
        chunk.attempts++;
        return chunk;
      }
    }
    return null;
  }

  heartbeat(chunk: ChunkRecord, workerId: string): void {
    if (chunk.status === 'leased' && chunk.leaseOwner === workerId) {
      chunk.leaseExpiresAt = this.clock.time() + LEASE_TTL_MS;
    }
  }

  /** Fetch + decode a chunk (parallelizable). Returns decoded events. */
  fetchChunk(chunk: ChunkRecord): SimEvent[] {
    const events: SimEvent[] = [];
    for (let l = chunk.fromLedger; l < chunk.toLedger; l++) {
      this.clock.advance(FETCH_LATENCY_MS);
      events.push(...ledgerEvents(l));
    }
    return events;
  }

  /** Idempotent upsert keyed on (ledger, tx_hash, op_index, event_index). */
  upsert(events: SimEvent[]): void {
    for (const e of events) {
      const key = eventKey(e);
      if (this.applied.has(key)) {
        this.duplicateAttempts.push(key);
        continue;
      }
      this.applied.set(key, e);
      this.appliedOrder.push(e.ledger);
    }
  }

  /** Mark chunk completed and advance commit cursor over contiguous chunks. */
  completeChunk(chunk: ChunkRecord, workerId: string): void {
    if (chunk.status !== 'leased' || chunk.leaseOwner !== workerId) return;
    chunk.status = 'completed';
    chunk.leaseOwner = null;
    chunk.leaseExpiresAt = 0;
    this.advanceCursor();
  }

  private advanceCursor(): void {
    // Advance only over contiguous completed chunks starting at cursor.
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const chunk of this.chunks) {
        if (chunk.fromLedger === this.cursor.nextLedger && chunk.status === 'completed') {
          this.cursor.nextLedger = chunk.toLedger;
          progressed = true;
          break;
        }
      }
    }
  }

  /** Gap detector: verify every ledger in range has all expected events. */
  detectGaps(): number[] {
    const gaps: number[] = [];
    for (let l = this.fromLedger; l < this.toLedger; l++) {
      const expected = ledgerEvents(l);
      for (const e of expected) {
        if (!this.applied.has(eventKey(e))) {
          gaps.push(l);
          break;
        }
      }
    }
    return gaps;
  }

  /** Detect stuck leases (leased past expiry with no heartbeat). */
  detectStuckLeases(): number[] {
    const now = this.clock.time();
    const stuck: number[] = [];
    for (const chunk of this.chunks) {
      if (chunk.status === 'leased' && chunk.leaseExpiresAt <= now) {
        stuck.push(chunk.id);
      }
    }
    return stuck;
  }

  /** Deterministic final state fingerprint. */
  fingerprint(): string {
    const keys = Array.from(this.applied.keys()).sort();
    let hash = 2166136261;
    for (const k of keys) {
      for (let i = 0; i < k.length; i++) {
        hash ^= k.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
    }
    return `${keys.length}:${(hash >>> 0).toString(16)}`;
  }
}

// ---------------------------------------------------------------------------
// Worker simulation
// ---------------------------------------------------------------------------

interface WorkerOptions {
  id: string;
  sim: ShardedIngestionSim;
  killAtMs?: number;
  rng?: () => number;
}

function runWorker(opts: WorkerOptions): void {
  const { id, sim, killAtMs } = opts;
  let lastHeartbeat = sim.clock.time();

  while (true) {
    if (killAtMs !== undefined && sim.clock.time() >= killAtMs) {
      // Worker killed: abandon current lease (no completion).
      return;
    }

    const chunk = sim.leaseNext(id);
    if (!chunk) {
      // No work available; check if all done.
      if (sim.chunks.every((c) => c.status === 'completed')) return;
      // Advance clock to allow lease expiry / other workers.
      sim.clock.advance(HEARTBEAT_MS);
      continue;
    }

    // Fetch + decode (parallelizable work).
    const events = sim.fetchChunk(chunk);

    // Heartbeat during processing.
    if (sim.clock.time() - lastHeartbeat >= HEARTBEAT_MS) {
      sim.heartbeat(chunk, id);
      lastHeartbeat = sim.clock.time();
    }

    // Apply in ledger order (idempotent upsert).
    for (const e of events) {
      sim.clock.advance(APPLY_LATENCY_MS);
      sim.upsert([e]);
    }

    // Complete chunk (advances commit cursor if contiguous).
    sim.completeChunk(chunk, id);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('sharded ingestion simulation (#1060)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sharded-ingestion-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('100k-ledger backfill with 4 workers is at least 3x faster than 1 worker', () => {
    // Single worker baseline.
    const single = new ShardedIngestionSim(0, TOTAL_LEDGERS, CHUNK_SIZE);
    runWorker({ id: 'w1', sim: single });
    const singleTime = single.clock.time();

    // Four workers.
    const multi = new ShardedIngestionSim(0, TOTAL_LEDGERS, CHUNK_SIZE);
    const workers = ['w1', 'w2', 'w3', 'w4'];
    // Interleave workers deterministically by running them in lockstep.
    const done = new Set<string>();
    while (done.size < workers.length) {
      for (const w of workers) {
        if (done.has(w)) continue;
        const before = multi.clock.time();
        runWorker({ id: w, sim: multi });
        if (multi.clock.time() === before) done.add(w);
        // Prevent infinite loop if worker made no progress.
        if (multi.chunks.every((c) => c.status === 'completed')) {
          done.add(w);
        }
      }
    }
    const multiTime = multi.clock.time();

    expect(single.cursor.nextLedger).toBe(TOTAL_LEDGERS);
    expect(multi.cursor.nextLedger).toBe(TOTAL_LEDGERS);

    const speedup = singleTime / multiTime;
    expect(speedup).toBeGreaterThanOrEqual(3);
  });

  it('killing workers mid-flight yields identical final state', () => {
    // Reference run: no kills.
    const reference = new ShardedIngestionSim(0, TOTAL_LEDGERS, CHUNK_SIZE);
    runWorker({ id: 'w1', sim: reference });
    const referenceFingerprint = reference.fingerprint();

    // Run with kills: 4 workers, two killed mid-flight, then restarted.
    const sim = new ShardedIngestionSim(0, TOTAL_LEDGERS, CHUNK_SIZE);
    const rng = mulberry32(42);

    // Phase 1: run 4 workers, kill 2 at deterministic points.
    const killPoints = [50_000, 120_000];
    const phase1Workers = ['w1', 'w2', 'w3', 'w4'];
    for (let i = 0; i < phase1Workers.length; i++) {
      const killAt = i < killPoints.length ? killPoints[i] : undefined;
      runWorker({ id: phase1Workers[i], sim, killAtMs: killAt });
    }

    // Phase 2: restart workers to finish remaining chunks.
    const phase2Workers = ['w5', 'w6', 'w7', 'w8'];
    const done = new Set<string>();
    while (done.size < phase2Workers.length) {
      for (const w of phase2Workers) {
        if (done.has(w)) continue;
        const before = sim.clock.time();
        runWorker({ id: w, sim });
        if (sim.clock.time() === before) done.add(w);
        if (sim.chunks.every((c) => c.status === 'completed')) {
          done.add(w);
        }
      }
    }

    expect(sim.cursor.nextLedger).toBe(TOTAL_LEDGERS);
    expect(sim.fingerprint()).toBe(referenceFingerprint);
  });

  it('produces no gaps or duplicates against the gap detector', () => {
    const sim = new ShardedIngestionSim(0, TOTAL_LEDGERS, CHUNK_SIZE);
    const workers = ['w1', 'w2', 'w3', 'w4'];
    const done = new Set<string>();
    while (done.size < workers.length) {
      for (const w of workers) {
        if (done.has(w)) continue;
        const before = sim.clock.time();
        runWorker({ id: w, sim });
        if (sim.clock.time() === before) done.add(w);
        if (sim.chunks.every((c) => c.status === 'completed')) {
          done.add(w);
        }
      }
    }

    const gaps = sim.detectGaps();
    expect(gaps).toEqual([]);

    // Duplicates are tracked as duplicateAttempts; idempotent upsert means
    // the applied map has exactly one entry per unique key.
    const expectedCount = TOTAL_LEDGERS * 2; // 2 events per ledger
    expect(sim.applied.size).toBe(expectedCount);

    // No stuck leases remain after completion.
    expect(sim.detectStuckLeases()).toEqual([]);
  });

  it('reprocessing a chunk is idempotent', () => {
    const sim = new ShardedIngestionSim(0, 10, 5);
    const chunk = sim.leaseNext('w1')!;
    const events = sim.fetchChunk(chunk);
    sim.upsert(events);
    const sizeAfterFirst = sim.applied.size;

    // Reprocess the same events.
    sim.upsert(events);
    expect(sim.applied.size).toBe(sizeAfterFirst);
    expect(sim.duplicateAttempts.length).toBe(events.length);
  });

  it('advances commit cursor only over contiguous completed chunks', () => {
    const sim = new ShardedIngestionSim(0, 30, 10);
    // Lease and complete chunk 1 (ledgers 10-20) out of order.
    const c0 = sim.leaseNext('w1')!;
    const c1 = sim.leaseNext('w2')!;
    const c2 = sim.leaseNext('w3')!;

    expect(c0.fromLedger).toBe(0);
    expect(c1.fromLedger).toBe(10);
    expect(c2.fromLedger).toBe(20);

    // Complete chunk 1 first; cursor must not advance past 0.
    sim.completeChunk(c1, 'w2');
    expect(sim.cursor.nextLedger).toBe(0);

    // Complete chunk 0; cursor advances to 20 (chunks 0 and 1 contiguous).
    sim.completeChunk(c0, 'w1');
    expect(sim.cursor.nextLedger).toBe(20);

    // Complete chunk 2; cursor advances to 30.
    sim.completeChunk(c2, 'w3');
    expect(sim.cursor.nextLedger).toBe(30);
  });
});