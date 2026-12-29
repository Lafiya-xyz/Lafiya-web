import { describe, expect, it, vi } from "vitest";

import {
  type RetentionPurgeStore,
  SupabaseRetentionPurgeStore,
  runRetentionPurge,
} from "@/lib/jobs/retention-purge";

vi.mock("@/lib/jobs/lease", () => ({
  leasedRunner: (_name: string, work: () => Promise<unknown>) => work(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/logging/logger", () => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

const RULE = {
  table: "public.emergency_contact_notification_events",
  keyColumn: "user_id",
  ageColumn: "sent_at",
  retainDays: 90,
};
const NOW = new Date("2026-12-01T00:00:00.000Z");

function fakeStore(counts: number[]) {
  const calls: Array<{ cutoff: Date; batchSize: number }> = [];
  const store: RetentionPurgeStore = {
    deleteBatch: async (_rule, cutoff, batchSize) => {
      calls.push({ cutoff, batchSize });
      return counts.shift() ?? 0;
    },
  };
  return { store, calls };
}

const options = (store: RetentionPurgeStore, extra = {}) => ({
  store,
  rules: [RULE],
  now: () => NOW,
  batchSize: 10,
  pauseMs: 5,
  sleep: vi.fn(async () => {}),
  ...extra,
});

describe("runRetentionPurge", () => {
  it("deletes in bounded batches until a short batch ends the table", async () => {
    const { store, calls } = fakeStore([10, 10, 3]);
    const sleep = vi.fn(async () => {});

    const [result] = await runRetentionPurge(
      options(store, { sleep, maxBatchesPerTable: 5 }),
    );

    expect(result).toEqual({
      table: RULE.table,
      deleted: 23,
      batches: 3,
      hasMore: false,
    });
    expect(calls.every((c) => c.batchSize === 10)).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it("uses the retention window as the cutoff", async () => {
    const { store, calls } = fakeStore([0]);

    await runRetentionPurge(options(store));

    expect(calls[0].cutoff.toISOString()).toBe("2026-09-02T00:00:00.000Z");
  });

  it("stops at the batch cap and leaves the rest for the next run", async () => {
    const { store } = fakeStore([10, 10, 10, 10]);

    const [first] = await runRetentionPurge(
      options(store, { maxBatchesPerTable: 2 }),
    );
    expect(first).toMatchObject({ deleted: 20, batches: 2, hasMore: true });

    const { store: resumed } = fakeStore([4]);
    const [second] = await runRetentionPurge(options(resumed));
    expect(second).toMatchObject({ deleted: 4, batches: 1, hasMore: false });
  });

  it("is idempotent: a run over already-purged data deletes nothing", async () => {
    const { store } = fakeStore([0, 0]);

    const [result] = await runRetentionPurge(options(store));

    expect(result).toEqual({
      table: RULE.table,
      deleted: 0,
      batches: 1,
      hasMore: false,
    });
  });
});

describe("SupabaseRetentionPurgeStore", () => {
  it("calls the batched SQL function with an unqualified table name", async () => {
    const rpc = vi.fn(async () => ({ data: 7, error: null }));
    const store = new SupabaseRetentionPurgeStore({ rpc });

    const deleted = await store.deleteBatch(RULE, NOW, 25);

    expect(deleted).toBe(7);
    expect(rpc).toHaveBeenCalledWith("retention_purge_batch", {
      p_table: "emergency_contact_notification_events",
      p_key_column: "user_id",
      p_age_column: "sent_at",
      p_cutoff: NOW.toISOString(),
      p_batch_size: 25,
    });
  });

  it("surfaces RPC errors", async () => {
    const store = new SupabaseRetentionPurgeStore({
      rpc: async () => ({ data: null, error: { message: "boom" } }),
    });

    await expect(store.deleteBatch(RULE, NOW, 1)).rejects.toThrow(
      "retention_purge_batch failed for public.emergency_contact_notification_events: boom",
    );
  });
});
