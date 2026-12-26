/**
 * Issue #1101: responder glanceability study instrumentation.
 *
 * A repeatable usability study measures how fast a responder finds a critical
 * fact on the emergency card and how often they get it wrong, across card
 * layouts. This module owns the metric definitions and the pure aggregation so
 * the same numbers can be recomputed for any future layout change.
 *
 * Privacy: the study runs on synthetic cards only. Nothing here reads, logs or
 * transmits PHI or capability tokens — a trial carries only a synthetic card
 * id, the layout under test, the target fact key, the responder's answer and
 * the elapsed milliseconds.
 */

export const GLANCE_LAYOUTS = ["baseline", "role_tailored"] as const;

export type GlanceLayout = (typeof GLANCE_LAYOUTS)[number];

/** Critical facts a responder can be asked to locate on the card. */
export const GLANCE_TARGETS = [
  "allergy",
  "medication",
  "condition",
  "blood_group",
  "emergency_contact",
] as const;

export type GlanceTarget = (typeof GLANCE_TARGETS)[number];

export interface GlanceTrial {
  /** Synthetic card identifier — never a real patient. */
  cardId: string;
  layout: GlanceLayout;
  target: GlanceTarget;
  /** Elapsed time from card shown to answer submitted, in milliseconds. */
  elapsedMs: number;
  /** Whether the responder's answer matched the card's ground truth. */
  correct: boolean;
}

export interface GlanceLayoutMetrics {
  layout: GlanceLayout;
  trials: number;
  /** Share of trials answered correctly, 0..1. */
  errorRate: number;
  /** Median time-to-critical-fact in milliseconds. */
  medianMs: number;
  /** 90th percentile time-to-critical-fact in milliseconds. */
  p90Ms: number;
}

export function isGlanceLayout(value: unknown): value is GlanceLayout {
  return (
    typeof value === "string" &&
    (GLANCE_LAYOUTS as readonly string[]).includes(value)
  );
}

export function isGlanceTarget(value: unknown): value is GlanceTarget {
  return (
    typeof value === "string" &&
    (GLANCE_TARGETS as readonly string[]).includes(value)
  );
}

/** Nearest-rank percentile over an ascending-sorted numeric array. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

/**
 * Aggregate trials into per-layout metrics. Trials with a non-finite or
 * negative elapsed time are ignored so a broken timer cannot skew a study.
 */
export function summarizeGlanceTrials(
  trials: readonly GlanceTrial[],
): GlanceLayoutMetrics[] {
  return GLANCE_LAYOUTS.map((layout) => {
    const valid = trials.filter(
      (t) => t.layout === layout && Number.isFinite(t.elapsedMs) && t.elapsedMs >= 0,
    );
    const times = valid.map((t) => t.elapsedMs).sort((a, b) => a - b);
    const errors = valid.filter((t) => !t.correct).length;
    return {
      layout,
      trials: valid.length,
      errorRate: valid.length === 0 ? 0 : errors / valid.length,
      medianMs: percentile(times, 50),
      p90Ms: percentile(times, 90),
    };
  });
}
