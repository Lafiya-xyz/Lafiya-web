import { describe, expect, it } from "vitest";

import {
  effectiveSessionLifetime,
  evaluateSessionLifetime,
  resolveSessionTiers,
  SESSION_LIFETIME_POLICY,
  type SessionTier,
} from "./policy";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ISSUED_AT = 1_000_000_000_000;

/** Evaluates a tier's policy at `elapsed` ms after issue, idle since `idle` ms. */
function decide(tier: SessionTier, { elapsed, idle }: { elapsed: number; idle: number }) {
  return evaluateSessionLifetime({
    lifetime: SESSION_LIFETIME_POLICY[tier],
    issuedAt: ISSUED_AT,
    lastSeenAt: ISSUED_AT + elapsed - idle,
    now: ISSUED_AT + elapsed,
  });
}

describe("SESSION_LIFETIME_POLICY", () => {
  it("matches the per-role values in the issue", () => {
    expect(SESSION_LIFETIME_POLICY.patient).toEqual({ idleMs: 30 * DAY, absoluteMs: 90 * DAY });
    expect(SESSION_LIFETIME_POLICY.chw).toEqual({ idleMs: 12 * HOUR, absoluteMs: 7 * DAY });
    expect(SESSION_LIFETIME_POLICY.admin).toEqual({ idleMs: 15 * MINUTE, absoluteMs: 8 * HOUR });
    expect(SESSION_LIFETIME_POLICY.break_glass).toEqual({ idleMs: 30 * MINUTE, absoluteMs: 30 * MINUTE });
  });
});

describe("evaluateSessionLifetime with an injected clock", () => {
  it.each([
    ["patient", 30 * DAY, 90 * DAY],
    ["chw", 12 * HOUR, 7 * DAY],
    ["admin", 15 * MINUTE, 8 * HOUR],
    ["break_glass", 30 * MINUTE, 30 * MINUTE],
  ] as const)("%s: idle expiry at the limit, not before", (tier, idleMs) => {
    // Active right up to just before the idle limit.
    expect(decide(tier, { elapsed: idleMs - 1, idle: 0 })).toMatchObject({ status: "active" });
    expect(decide(tier, { elapsed: idleMs, idle: idleMs })).toEqual({
      status: "expired",
      reason: "idle_timeout",
    });
  });

  it.each([
    ["patient", 90 * DAY],
    ["chw", 7 * DAY],
    ["admin", 8 * HOUR],
    ["break_glass", 30 * MINUTE],
  ] as const)("%s: absolute expiry even while active", (tier, absoluteMs) => {
    expect(decide(tier, { elapsed: absoluteMs - 1, idle: 0 })).toMatchObject({ status: "active" });
    expect(decide(tier, { elapsed: absoluteMs, idle: 0 })).toEqual({
      status: "expired",
      reason: "absolute_timeout",
    });
  });

  it("stays active when recently used, well into the absolute lifetime", () => {
    // Patient: 60 days in, but used a day ago -- idle is fine, absolute is not yet.
    expect(decide("patient", { elapsed: 60 * DAY, idle: DAY })).toMatchObject({ status: "active" });
  });

  it("reports absolute_timeout when both limits are exceeded", () => {
    expect(decide("admin", { elapsed: 9 * HOUR, idle: 10 * HOUR })).toEqual({
      status: "expired",
      reason: "absolute_timeout",
    });
  });

  it("reports the earliest deadline as expiresAt for a warning UI", () => {
    const decision = decide("admin", { elapsed: 5 * MINUTE, idle: 0 });
    expect(decision).toEqual({
      status: "active",
      expiresAt: ISSUED_AT + 5 * MINUTE + 15 * MINUTE,
    });
  });
});

describe("resolveSessionTiers and effectiveSessionLifetime", () => {
  it("gives a plain user only the patient tier", () => {
    const tiers = resolveSessionTiers({ isAdmin: false, isChw: false });
    expect(tiers).toEqual(["patient"]);
    expect(effectiveSessionLifetime(tiers)).toEqual(SESSION_LIFETIME_POLICY.patient);
  });

  it("applies the most restrictive limit when an operator is also a CHW", () => {
    const tiers = resolveSessionTiers({ isAdmin: true, isChw: true });
    expect(effectiveSessionLifetime(tiers)).toEqual({
      idleMs: 15 * MINUTE,
      absoluteMs: 8 * HOUR,
    });
  });

  it("applies the break-glass limits when the session is break-glass", () => {
    const tiers = resolveSessionTiers({ isAdmin: false, isChw: true, isBreakGlass: true });
    expect(effectiveSessionLifetime(tiers)).toEqual({
      idleMs: 30 * MINUTE,
      absoluteMs: 30 * MINUTE,
    });
  });

  it("uses the CHW limits for a CHW who is not an operator", () => {
    // Patient (30d / 90d) and CHW (12h / 7d): CHW is stricter on both axes.
    const tiers = resolveSessionTiers({ isAdmin: false, isChw: true });
    expect(effectiveSessionLifetime(tiers)).toEqual(SESSION_LIFETIME_POLICY.chw);
  });
});
