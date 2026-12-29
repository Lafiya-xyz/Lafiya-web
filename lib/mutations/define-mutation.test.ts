import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/logging/logger", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { defineMutation, type MutationSpec } from "./define-mutation";

type Result = { error?: string; ok?: boolean; errors?: Record<string, string> };

const USER = { id: "11111111-1111-4111-8111-111111111111" };

/** Mock RPC that records every domain call and returns `data`. */
function domainClient(data: unknown = { ok: true }, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  vi.mocked(createClient).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: USER } }) },
    rpc,
  } as never);
  return rpc;
}

/**
 * Replays `withIdempotency` against an in-memory idempotency_keys table: the
 * first reservation proceeds, the recorded response makes duplicates replay.
 */
function idempotencyStore() {
  let stored: unknown = undefined;
  const rpc = vi.fn(async (_name: string, args: { p_response: unknown }) => {
    if (args.p_response === null) {
      if (stored !== undefined) {
        return { data: { duplicate: true, response: stored }, error: null };
      }
      return { data: { duplicate: false, response: null }, error: null };
    }
    stored = args.p_response;
    return { data: { duplicate: false, response: args.p_response }, error: null };
  });
  vi.mocked(createAdminClient).mockReturnValue({ rpc } as never);
  return rpc;
}

function spec(
  overrides: Partial<MutationSpec<{ name: string }, null, Result>> = {},
): MutationSpec<{ name: string }, null, Result> {
  return {
    name: "testMutation",
    schema: z.object({ name: z.string().min(1, "Name is required") }),
    readInput: ({ formData }) => ({ name: formData.get("name") }),
    idempotency: { skip: "covered by the replay test where enabled" },
    outbox: { skip: "no event in these tests" },
    write: {
      rpc: "do_thing",
      args: ({ input }) => ({ p_name: input.name }),
    },
    fail: ({ error, errors }) => ({ error, errors }),
    onError: ({ message }) => ({ error: `db:${message}` }),
    onCommitted: () => ({ ok: true }),
    ...overrides,
  };
}

function form(entries: Record<string, string> = { name: "Ada" }) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(entries)) fd.set(key, value);
  return fd;
}

describe("defineMutation pipeline (issue #1022)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects an unauthenticated caller before any RPC runs", async () => {
    const rpc = vi.fn();
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
      rpc,
    } as never);

    const action = defineMutation(spec());
    await expect(action(undefined, form())).resolves.toEqual({
      error: "You must be signed in.",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("stops at authorize without validating or committing", async () => {
    const rpc = domainClient();
    const action = defineMutation(
      spec({
        authorize: async () => ({ error: "Not allowed." }),
      }),
    );

    await expect(action(undefined, form())).resolves.toEqual({
      error: "Not allowed.",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("returns field errors from validation and does not commit", async () => {
    const rpc = domainClient();
    const action = defineMutation(spec());

    const result = await action(undefined, form({ name: "" }));

    expect(result).toEqual({
      error: "Name is required",
      errors: { name: "Name is required" },
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("sends the domain write, audit and outbox as one RPC call", async () => {
    const rpc = domainClient({ id: "row-1" });
    const onCommitted = vi.fn().mockResolvedValue({ ok: true });
    const action = defineMutation(
      spec({
        audit: () => ({ kind: "rename" }),
        outbox: ({ input }) => ({
          aggregate: "record_revision",
          eventType: "record_saved",
          payload: { commitment: "a".repeat(64), name: input.name },
        }),
        onCommitted,
      }),
    );

    await expect(action(undefined, form())).resolves.toEqual({ ok: true });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("do_thing", {
      p_name: "Ada",
      p_audit: { action: "testMutation", meta: { kind: "rename" } },
      p_outbox: {
        aggregate: "record_revision",
        event_type: "record_saved",
        payload: { commitment: "a".repeat(64), name: "Ada" },
      },
    });
    expect(onCommitted).toHaveBeenCalledWith(
      { id: "row-1" },
      expect.objectContaining({ input: { name: "Ada" } }),
    );
  });

  it("sends no outbox event when the stage is skipped", async () => {
    const rpc = domainClient();
    await defineMutation(spec())(undefined, form());
    expect(rpc).toHaveBeenCalledWith(
      "do_thing",
      expect.objectContaining({ p_outbox: null, p_audit: expect.any(Object) }),
    );
  });

  it("maps a commit failure through onError and skips onCommitted", async () => {
    domainClient(null, { code: "40001", message: "STALE_REVISION" });
    const onCommitted = vi.fn();
    const onError = vi.fn(() => ({ error: "conflict" }));

    const result = await defineMutation(
      spec({ onCommitted, onError }),
    )(undefined, form());

    expect(result).toEqual({ error: "conflict" });
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "commit",
        code: "40001",
        message: "STALE_REVISION",
      }),
      expect.anything(),
    );
  });

  it("reports a prepare failure without calling the RPC", async () => {
    const rpc = domainClient();
    const onError = vi.fn(() => ({ error: "prepare failed" }));

    const result = await defineMutation(
      spec({
        write: {
          rpc: "do_thing",
          args: () => {
            throw new Error("secret unavailable");
          },
        },
        onError,
      }),
    )(undefined, form());

    expect(result).toEqual({ error: "prepare failed" });
    expect(rpc).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "prepare" }),
      expect.anything(),
    );
  });

  it("replays a repeated idempotency key without a second commit or audit row", async () => {
    const rpc = domainClient({ id: "row-1" });
    idempotencyStore();
    const onCommitted = vi.fn().mockResolvedValue({ ok: true, ref: "first" });
    const action = defineMutation(
      spec({ idempotency: true, onCommitted }),
    );
    const key = crypto.randomUUID();
    const fd = form();
    fd.set("idempotencyKey", key);

    const first = await action(undefined, fd);
    const second = await action(undefined, fd);

    expect(second).toEqual(first);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledTimes(1);
  });

  it("rejects a skip with no written reason when the spec is defined", () => {
    expect(() =>
      defineMutation(spec({ idempotency: { skip: "   " } })),
    ).toThrow(/written reason/);
    expect(() =>
      defineMutation(spec({ outbox: { skip: "" } })),
    ).toThrow(/written reason/);
  });
});
