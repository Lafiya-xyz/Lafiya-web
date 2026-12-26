import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("@/lib/logging/logger", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
}));

import { rotateSession } from "./rotate";

function clientWithRefresh(result: unknown) {
  return {
    auth: { refreshSession: vi.fn().mockResolvedValue(result) },
  } as unknown as SupabaseClient & {
    auth: { refreshSession: ReturnType<typeof vi.fn> };
  };
}

describe("rotateSession (#1031)", () => {
  it("exchanges the current refresh token for a new session", async () => {
    const supabase = clientWithRefresh({
      data: { session: { access_token: "new" }, user: { id: "u1" } },
      error: null,
    });

    const result = await rotateSession(supabase, "mfa_step_up");

    expect(result).toEqual({ rotated: true });
    expect(supabase.auth.refreshSession).toHaveBeenCalledTimes(1);
  });

  it("reports failure without a session so callers can fail closed", async () => {
    const supabase = clientWithRefresh({
      data: { session: null, user: null },
      error: new Error("refresh_token_not_found"),
    });

    const result = await rotateSession(supabase, "role_change");

    expect(result).toEqual({ rotated: false });
  });

  it("treats a missing session with no error as a failure", async () => {
    const supabase = clientWithRefresh({
      data: { session: null, user: null },
      error: null,
    });

    expect(await rotateSession(supabase, "mfa_enrolled")).toEqual({
      rotated: false,
    });
  });
});
