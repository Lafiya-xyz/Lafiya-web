import { beforeEach, describe, expect, it, vi } from "vitest";

const { getUserById, updateUserById } = vi.hoisted(() => ({
  getUserById: vi.fn(),
  updateUserById: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => ({
    auth: { admin: { getUserById, updateUserById } },
  })),
}));

import {
  bumpSessionEpoch,
  currentSessionEpoch,
  isSessionEpochStale,
  sessionEpochFromAccessToken,
} from "./epoch";

function tokenWith(claims: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `header.${body}.signature`;
}

describe("session epoch (#1031)", () => {
  beforeEach(() => {
    getUserById.mockReset();
    updateUserById.mockReset();
  });

  it("reads the epoch a token was issued under, defaulting to 0", () => {
    expect(
      sessionEpochFromAccessToken(
        tokenWith({ app_metadata: { session_epoch: 3 } }),
      ),
    ).toBe(3);
    expect(sessionEpochFromAccessToken(tokenWith({ sub: "u1" }))).toBe(0);
    expect(sessionEpochFromAccessToken(undefined)).toBe(0);
    expect(sessionEpochFromAccessToken("not-a-jwt")).toBe(0);
  });

  it("marks a session stale only when its token predates the user's epoch", () => {
    expect(isSessionEpochStale(2, 3)).toBe(true);
    expect(isSessionEpochStale(3, 3)).toBe(false);
    expect(isSessionEpochStale(0, 0)).toBe(false);
  });

  it("reads the live epoch from the verified user, ignoring bad values", () => {
    expect(currentSessionEpoch({ app_metadata: { session_epoch: 5 } })).toBe(5);
    expect(currentSessionEpoch({ app_metadata: { session_epoch: "5" } })).toBe(0);
    expect(currentSessionEpoch(null)).toBe(0);
  });

  it("bumps the epoch and keeps existing app_metadata such as roles", async () => {
    getUserById.mockResolvedValue({
      data: {
        user: {
          app_metadata: { roles: ["reviewer"], session_epoch: 4 },
        },
      },
      error: null,
    });
    updateUserById.mockResolvedValue({ data: {}, error: null });

    const next = await bumpSessionEpoch("user-1");

    expect(next).toBe(5);
    expect(updateUserById).toHaveBeenCalledWith("user-1", {
      app_metadata: { roles: ["reviewer"], session_epoch: 5 },
    });
  });

  it("throws when the user cannot be read, so no partial bump is reported", async () => {
    getUserById.mockResolvedValue({
      data: { user: null },
      error: new Error("not found"),
    });

    await expect(bumpSessionEpoch("missing")).rejects.toThrow("not found");
    expect(updateUserById).not.toHaveBeenCalled();
  });
});
