/**
 * Model-based property tests for guardian authorization (issue #1035).
 *
 * Random operation sequences are run through the real handover state machine
 * and the invariants in docs/guardian-authorization-invariants.md are checked
 * after every step. Sequences come from a seeded PRNG, so a failure prints a
 * seed and step index that reproduce it exactly. Set GUARDIAN_PROPERTY_RUNS to
 * raise the run count (the nightly job uses 1000+).
 *
 * Database-backed invariants (G1, G8-G10) are not covered here; see the doc.
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_HANDOVER_POLICY,
  hasReachedMajority,
  initialHandover,
  majorityHandoverRequiresReconfirm,
  transitionHandover,
  type GuardianAccess,
  type Handover,
  type HandoverPolicy,
  type HandoverState,
} from "@/lib/account/guardianHandover";

type Op =
  | { type: "tick"; now: Date }
  | { type: "claim"; now: Date; keepGuardian: "read_only" | "none" }
  | { type: "decline"; now: Date };

type Sequence = { dateOfBirth: string; policy: HandoverPolicy; ops: Op[] };

type Transition = typeof transitionHandover;

const RUNS = Number(process.env.GUARDIAN_PROPERTY_RUNS ?? 1000);
const RANK: Record<GuardianAccess, number> = { none: 0, read_only: 1, full: 2 };
const TERMINAL: HandoverState[] = ["claimed", "declined", "timed_out"];

/** mulberry32: small deterministic PRNG so every sequence is reproducible. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generate(seed: number): Sequence {
  const rand = prng(seed);
  const year = 2000 + Math.floor(rand() * 13);
  const month = String(1 + Math.floor(rand() * 12)).padStart(2, "0");
  const day = String(1 + Math.floor(rand() * 28)).padStart(2, "0");
  const dateOfBirth = `${year}-${month}-${day}`;
  // Start 16-20 years after birth so majority is crossed early in most
  // sequences. Gaps of up to 40 days cross the 30-day claim window.
  const birthMs = Date.parse(`${dateOfBirth}T00:00:00Z`);
  let now = birthMs + (16 * 365 + Math.floor(rand() * 4 * 365)) * 86_400_000;
  const ops: Op[] = [];
  const length = 1 + Math.floor(rand() * 30);
  for (let i = 0; i < length; i++) {
    now += Math.floor(rand() * 40) * 86_400_000 + Math.floor(rand() * 86_400_000);
    const at = new Date(now);
    const roll = rand();
    if (roll < 0.5) ops.push({ type: "tick", now: at });
    else if (roll < 0.75)
      ops.push({
        type: "claim",
        now: at,
        keepGuardian: rand() < 0.5 ? "read_only" : "none",
      });
    else ops.push({ type: "decline", now: at });
  }
  return { dateOfBirth, policy: DEFAULT_HANDOVER_POLICY, ops };
}

/** Applies one operation the way the app does, tracking when notify happened. */
function apply(
  transition: Transition,
  current: Handover,
  seq: Sequence,
  op: Op,
  notifiedAt: Date | undefined,
): Handover {
  const event =
    op.type === "tick"
      ? { type: "tick" as const, dateOfBirth: seq.dateOfBirth, now: op.now }
      : op;
  return transition(current, event, seq.policy, notifiedAt);
}

/** Returns the names of every invariant broken by this step (empty = ok). */
function violatedInvariants(
  prev: Handover,
  next: Handover,
  seq: Sequence,
  op: Op,
): string[] {
  const broken: string[] = [];
  const handedOver = next.state !== "not_eligible";

  // G2: a handed-over guardian never holds full access.
  if (handedOver && next.guardianAccess === "full") broken.push("G2");

  // G3: terminal states are absorbing; nothing returns to not_eligible.
  if (TERMINAL.includes(prev.state) && next.state !== prev.state)
    broken.push("G3");
  if (prev.state !== "not_eligible" && next.state === "not_eligible")
    broken.push("G3");

  // G4: access never widens.
  if (RANK[next.guardianAccess] > RANK[prev.guardianAccess]) broken.push("G4");

  // G5: handover only begins once the dependant is of age in the policy zone.
  if (
    prev.state === "not_eligible" &&
    handedOver &&
    !hasReachedMajority(seq.dateOfBirth, op.now, seq.policy)
  )
    broken.push("G5");

  // G6: the ledger only grows by at most one record per step, keeps its
  // prefix, and the newest record matches the resulting access.
  const grew = next.consent.length - prev.consent.length;
  const prefixKept = prev.consent.every((r, i) => next.consent[i] === r);
  if (grew < 0 || grew > 1 || !prefixKept) broken.push("G6");
  if (grew === 1) {
    const last = next.consent[next.consent.length - 1];
    if (last.guardianAccess !== next.guardianAccess || last.event !== next.state)
      broken.push("G6");
  }

  // G7: declined or timed-out handover leaves no guardian access.
  if (
    (next.state === "declined" || next.state === "timed_out") &&
    next.guardianAccess !== "none"
  )
    broken.push("G7");

  return broken;
}

type RunResult =
  | { finalState: HandoverState }
  | { violation: string; step: number; finalState: HandoverState };

/** Runs one sequence and reports the first violation, if any. */
function runSequence(transition: Transition, seq: Sequence): RunResult {
  let state = initialHandover();
  let notifiedAt: Date | undefined;
  for (let step = 0; step < seq.ops.length; step++) {
    const op = seq.ops[step];
    const next = apply(transition, state, seq, op, notifiedAt);
    if (state.state === "not_eligible" && next.state === "notified")
      notifiedAt = op.now;
    const broken = violatedInvariants(state, next, seq, op);
    if (broken.length > 0)
      return { violation: broken.join(","), step, finalState: next.state };
    // The reconfirm helper must agree with the state machine (issue #871).
    expect(majorityHandoverRequiresReconfirm(next)).toBe(
      next.state !== "not_eligible",
    );
    state = next;
  }
  return { finalState: state.state };
}

describe("guardian authorization invariants (issue #1035)", () => {
  it(`holds G2-G7 over ${RUNS} random handover sequences`, () => {
    const reached = new Set<HandoverState>();
    for (let seed = 1; seed <= RUNS; seed++) {
      const result = runSequence(transitionHandover, generate(seed));
      reached.add(result.finalState);
      if ("violation" in result)
        throw new Error(
          `seed=${seed} step=${result.step} violated ${result.violation}`,
        );
    }
    // Guard against a vacuous pass: every outcome must be reachable.
    expect([...reached]).toEqual(
      expect.arrayContaining([
        "not_eligible",
        "notified",
        "claimed",
        "declined",
        "timed_out",
      ]),
    );
  });

  it("detects a broken transition, so the property is not vacuous", () => {
    // Mutant: a timed-out handover keeps read-only access (violates G7).
    const mutant: Transition = (...args) => {
      const next = transitionHandover(...args);
      return next.state === "timed_out"
        ? { ...next, guardianAccess: "read_only" }
        : next;
    };
    let caught = false;
    for (let seed = 1; seed <= RUNS && !caught; seed++) {
      const result = runSequence(mutant, generate(seed));
      caught = "violation" in result && result.violation.includes("G7");
    }
    expect(caught).toBe(true);
  });
});
