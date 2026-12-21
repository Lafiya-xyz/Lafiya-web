import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { logError } from "@/lib/logging/logger";
import { getEventCatalogEntry, validateOutboxPayload } from "@/lib/outbox/types";

import {
  acknowledgeErasureNotice,
  enqueueErasureNotices,
  ERASURE_ACK_SLA_DAYS,
  escalateOverdueErasureNotices,
  pairwiseSubjectRef,
  subjectLookupKey,
} from "./erasure";

vi.mock("@/lib/logging/logger", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

const SECRET = "s".repeat(32);
const USER = "11111111-2222-3333-4444-555555555555";

type Result = { data: unknown; error: { message: string } | null };

/**
 * Minimal chainable stand-in for the Supabase client. Each `from(table)` call
 * consumes the next scripted result for that table; calls are recorded so the
 * tests can assert on the operations performed.
 */
function fakeAdmin(script: Record<string, Result[]> = {}, rpcResult: Result = { data: true, error: null }) {
  const calls: Array<{ target: string; op: string; args: unknown[] }> = [];
  const builder = (target: string, result: Result) => {
    const chain: unknown = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === "then") {
            return (resolve: (v: Result) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(result).then(resolve, reject);
          }
          return (...args: unknown[]) => {
            calls.push({ target, op: String(prop), args });
            return chain;
          };
        },
      },
    );
    return chain;
  };
  const admin = {
    from(table: string) {
      const next = script[table]?.shift() ?? { data: null, error: null };
      return builder(table, next);
    },
    rpc(name: string, args: unknown) {
      calls.push({ target: `rpc:${name}`, op: "rpc", args: [args] });
      return Promise.resolve(rpcResult);
    },
  };
  return { admin: admin as unknown as SupabaseClient, calls };
}

describe("pairwise subject ids", () => {
  it("are stable per partner and differ across partners", () => {
    const a = pairwiseSubjectRef(SECRET, "partner-a", USER);
    expect(a).toBe(pairwiseSubjectRef(SECRET, "partner-a", USER));
    expect(a).not.toBe(pairwiseSubjectRef(SECRET, "partner-b", USER));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never contain the raw user id and depend on the secret", () => {
    const ref = pairwiseSubjectRef(SECRET, "partner-a", USER);
    expect(ref).not.toContain(USER);
    expect(ref).not.toBe(pairwiseSubjectRef("t".repeat(32), "partner-a", USER));
  });

  it("use a lookup key distinct from every pairwise id", () => {
    expect(subjectLookupKey(SECRET, USER)).not.toBe(pairwiseSubjectRef(SECRET, "partner-a", USER));
  });
});

describe("enqueueErasureNotices", () => {
  beforeEach(() => vi.clearAllMocks());

  it("queues one notice per partner and clears the ledger", async () => {
    const ref = pairwiseSubjectRef(SECRET, "partner-a", USER);
    const { admin, calls } = fakeAdmin({
      partner_subject_disclosures: [
        {
          data: [
            { partner_id: "partner-a", subject_ref: ref },
            { partner_id: "partner-a", subject_ref: ref },
            { partner_id: "partner-b", subject_ref: pairwiseSubjectRef(SECRET, "partner-b", USER) },
          ],
          error: null,
        },
      ],
    });
    const now = new Date("2026-12-21T00:00:00.000Z");

    const count = await enqueueErasureNotices({ admin, secret: SECRET, userId: USER, now });

    expect(count).toBe(2);
    const rpcs = calls.filter((c) => c.target === "rpc:partner_enqueue_erasure");
    expect(rpcs).toHaveLength(2);
    const payload = (rpcs[0].args[0] as { p_payload: Record<string, unknown> }).p_payload;
    expect(Object.keys(payload).sort()).toEqual(
      ["notice_id", "partner_id", "requested_at", "schema_version", "subject_ref"],
    );
    expect(JSON.stringify(rpcs)).not.toContain(USER);
    const dueAt = (rpcs[0].args[0] as { p_due_at: string }).p_due_at;
    expect(new Date(dueAt).getTime() - now.getTime()).toBe(ERASURE_ACK_SLA_DAYS * 24 * 60 * 60 * 1000);

    expect(calls.some((c) => c.target === "partner_subject_disclosures" && c.op === "delete")).toBe(true);
  });

  it("does not clear the ledger when an enqueue fails", async () => {
    const { admin, calls } = fakeAdmin(
      {
        partner_subject_disclosures: [
          {
            data: [{ partner_id: "partner-a", subject_ref: pairwiseSubjectRef(SECRET, "partner-a", USER) }],
            error: null,
          },
        ],
      },
      { data: null, error: { message: "db down" } },
    );

    await expect(
      enqueueErasureNotices({ admin, secret: SECRET, userId: USER, now: new Date() }),
    ).rejects.toMatchObject({ message: "db down" });
    expect(calls.some((c) => c.op === "delete")).toBe(false);
  });
});

describe("acknowledgeErasureNotice", () => {
  const noticeRow = (overrides: Record<string, unknown> = {}) => ({
    id: "n1",
    partner_id: "partner-a",
    subject_ref: pairwiseSubjectRef(SECRET, "partner-a", USER),
    requested_at: "2026-12-21T00:00:00.000Z",
    due_at: "2027-01-20T00:00:00.000Z",
    acknowledged_at: null,
    ack_status: null,
    escalated_at: null,
    ...overrides,
  });

  it("returns not_found for another partner's notice", async () => {
    const { admin } = fakeAdmin({ partner_erasure_notices: [{ data: null, error: null }] });
    const result = await acknowledgeErasureNotice({
      admin,
      partnerId: "partner-b",
      noticeId: "n1",
      status: "erased",
      now: new Date(),
    });
    expect(result.outcome).toBe("not_found");
  });

  it("acknowledges an open notice", async () => {
    const { admin } = fakeAdmin({
      partner_erasure_notices: [
        { data: noticeRow(), error: null },
        { data: noticeRow({ acknowledged_at: "2026-12-22T00:00:00.000Z", ack_status: "erased" }), error: null },
      ],
    });
    const result = await acknowledgeErasureNotice({
      admin,
      partnerId: "partner-a",
      noticeId: "n1",
      status: "erased",
      now: new Date("2026-12-22T00:00:00.000Z"),
    });
    expect(result.outcome).toBe("acknowledged");
  });

  it("treats a repeat with the same status as idempotent", async () => {
    const { admin } = fakeAdmin({
      partner_erasure_notices: [
        { data: noticeRow({ acknowledged_at: "2026-12-22T00:00:00.000Z", ack_status: "erased" }), error: null },
      ],
    });
    const result = await acknowledgeErasureNotice({
      admin,
      partnerId: "partner-a",
      noticeId: "n1",
      status: "erased",
      now: new Date(),
    });
    expect(result.outcome).toBe("already_acknowledged");
  });

  it("rejects a different status for an acknowledged notice", async () => {
    const { admin } = fakeAdmin({
      partner_erasure_notices: [
        { data: noticeRow({ acknowledged_at: "2026-12-22T00:00:00.000Z", ack_status: "erased" }), error: null },
      ],
    });
    const result = await acknowledgeErasureNotice({
      admin,
      partnerId: "partner-a",
      noticeId: "n1",
      status: "retained",
      now: new Date(),
    });
    expect(result.outcome).toBe("conflict");
  });
});

describe("escalateOverdueErasureNotices", () => {
  beforeEach(() => vi.clearAllMocks());

  it("alerts once per overdue notice", async () => {
    const overdue = { id: "n1", partner_id: "partner-a", due_at: "2027-01-01T00:00:00.000Z" };
    const { admin } = fakeAdmin({
      partner_erasure_notices: [
        { data: [overdue], error: null },
        { data: { id: "n1" }, error: null },
      ],
    });

    const escalated = await escalateOverdueErasureNotices({ admin, now: new Date("2027-02-01T00:00:00.000Z") });

    expect(escalated).toBe(1);
    expect(logError).toHaveBeenCalledWith(
      "partner erasure acknowledgement overdue",
      undefined,
      expect.objectContaining({ notice_id: "n1", partner_id: "partner-a" }),
    );
  });

  it("does not alert again when another run already escalated the notice", async () => {
    const overdue = { id: "n1", partner_id: "partner-a", due_at: "2027-01-01T00:00:00.000Z" };
    const { admin } = fakeAdmin({
      partner_erasure_notices: [
        { data: [overdue], error: null },
        { data: null, error: null },
      ],
    });

    const escalated = await escalateOverdueErasureNotices({ admin, now: new Date("2027-02-01T00:00:00.000Z") });

    expect(escalated).toBe(0);
    expect(logError).not.toHaveBeenCalled();
  });
});

describe("subject:erasure_requested contract", () => {
  it("is registered in the event catalog with field classifications", () => {
    const entry = getEventCatalogEntry("subject:erasure_requested");
    expect(entry?.channel).toBe("subject/erasure_requested");
    expect(Object.keys(entry?.classification ?? {}).sort()).toEqual(
      ["notice_id", "partner_id", "requested_at", "schema_version", "subject_ref"],
    );
  });

  it("drops any field beyond the pairwise id from the payload", () => {
    const result = validateOutboxPayload("subject:erasure_requested", {
      schema_version: 1,
      partner_id: "partner-a",
      subject_ref: pairwiseSubjectRef(SECRET, "partner-a", USER),
      notice_id: "11111111-2222-4333-8444-555555555555",
      requested_at: "2026-12-21T00:00:00.000Z",
      user_id: USER,
      name: "Ada",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).not.toHaveProperty("user_id");
      expect(result.payload).not.toHaveProperty("name");
    }
  });

  it("is documented in the AsyncAPI catalog", () => {
    const doc = readFileSync(join(process.cwd(), "docs/api/asyncapi.yaml"), "utf8");
    expect(doc).toMatch(/^  subject\.erasure_requested:$/m);
    expect(doc).toMatch(/^    SubjectErasureRequested:$/m);
    expect(doc).toMatch(/^    SubjectErasureRequestedPayload:$/m);
  });
});
