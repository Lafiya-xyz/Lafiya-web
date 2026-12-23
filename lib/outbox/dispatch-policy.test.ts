/**
 * Tests for the outbox dispatch policy (issue #1153).
 *
 * Table-driven failure classification, backoff bounds and row-state
 * derivation. Database behaviour (claim SKIP LOCKED, dead-letter RPCs,
 * redelivery after a failed ack) is covered by integration tests against
 * a real Postgres; this file pins the pure decision logic.
 */

import { describe, expect, it } from "vitest";
import {
  BASE_BACKOFF_MS,
  MAX_BACKOFF_MS,
  PermanentDispatchError,
  backoffMs,
  classifyFailure,
  rowState,
} from "./dispatch-policy";

describe("classifyFailure", () => {
  it.each([
    ["unknown schema version", new PermanentDispatchError("unknown_version"), 1, "dead", "unknown_version"],
    ["invalid payload", new PermanentDispatchError("invalid_payload"), 1, "dead", "invalid_payload"],
    ["legacy dead-letter message", new Error("dead-letter: unknown_version"), 1, "dead", "unknown_version"],
    ["legacy dead-letter other", new Error("dead-letter: whatever"), 1, "dead", "permanent_error"],
    ["transient, attempts left", new Error("connection reset"), 1, "retry", undefined],
    ["transient, one attempt left", new Error("timeout"), 7, "retry", undefined],
    ["poison event exhausts attempts", new Error("always throws"), 8, "dead", "max_attempts_exceeded"],
    ["poison event past the cap", new Error("always throws"), 20, "dead", "max_attempts_exceeded"],
    ["non-Error throw, attempts left", "boom", 2, "retry", undefined],
  ])("%s", (_label, error, attempts, action, reason) => {
    const verdict = classifyFailure(error, attempts as number, 8);
    expect(verdict.action).toBe(action);
    if (verdict.action === "dead") expect(verdict.reason).toBe(reason);
  });
});

describe("backoffMs", () => {
  it("is bounded by the exponential ceiling with full jitter", () => {
    expect(backoffMs(1, () => 0)).toBe(0);
    expect(backoffMs(1, () => 0.999)).toBeLessThan(BASE_BACKOFF_MS);
    expect(backoffMs(2, () => 0.999)).toBeLessThan(BASE_BACKOFF_MS * 2);
    expect(backoffMs(100, () => 0.999)).toBeLessThanOrEqual(MAX_BACKOFF_MS);
  });

  it("grows with attempts at a fixed random draw", () => {
    const draw = () => 0.5;
    expect(backoffMs(3, draw)).toBeGreaterThan(backoffMs(2, draw));
    expect(backoffMs(2, draw)).toBeGreaterThan(backoffMs(1, draw));
  });
});

describe("rowState", () => {
  it.each([
    [{ dispatched_at: null, dead_at: null }, "pending"],
    [{ dispatched_at: "2026-12-23T00:00:00Z", dead_at: null }, "dispatched"],
    [{ dispatched_at: null, dead_at: "2026-12-23T00:00:00Z" }, "dead"],
    [{ dispatched_at: null }, "pending"],
  ])("%o -> %s", (row, expected) => {
    expect(rowState(row)).toBe(expected);
  });
});
