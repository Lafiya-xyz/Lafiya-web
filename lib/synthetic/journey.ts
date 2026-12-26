/**
 * Hourly synthetic CHW verification journey (issue #1081).
 *
 * Runs the full CHW flow against testnet/staging — sign in, open visit, sign
 * intent, submit attestation, indexer pickup, payout accrual — recording
 * per-step latency and reporting metrics. Two consecutive failures at the same
 * step raise an alert naming that step.
 *
 * Every record produced by the journey is tagged `synthetic: true` so that
 * metrics, payouts and reports can exclude it (see `isSyntheticRecord`).
 */

export const JOURNEY_STEPS = [
  "sign_in",
  "open_visit",
  "sign_intent",
  "submit_attestation",
  "indexer_pickup",
  "payout_accrual",
] as const;

export type JourneyStep = (typeof JOURNEY_STEPS)[number];

export const SYNTHETIC_TAG = "synthetic";

/** Marker carried on every record the synthetic journey creates. */
export interface SyntheticMarker {
  synthetic: true;
  journeyId: string;
}

export function isSyntheticRecord(
  record: { synthetic?: unknown } | null | undefined,
): boolean {
  return Boolean(record && record.synthetic === true);
}

export interface StepResult {
  step: JourneyStep;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface JourneyRun {
  journeyId: string;
  startedAt: string;
  ok: boolean;
  failedStep: JourneyStep | null;
  steps: StepResult[];
}

export interface JourneyAlert {
  step: JourneyStep;
  consecutiveFailures: number;
  message: string;
}

export interface JourneyDeps {
  /** Executes one step; throws on failure. */
  runStep: (step: JourneyStep, marker: SyntheticMarker) => Promise<void>;
  /** Emits per-step latency metrics. */
  reportMetric: (metric: {
    step: JourneyStep;
    durationMs: number;
    ok: boolean;
  }) => void;
  /** Raises an alert naming the failed step. */
  alert: (alert: JourneyAlert) => void;
  /** Consecutive failures required before alerting (default 2). */
  alertThreshold?: number;
  now?: () => number;
}

export interface JourneyState {
  consecutiveFailures: Partial<Record<JourneyStep, number>>;
}

export function createJourneyState(): JourneyState {
  return { consecutiveFailures: {} };
}

/**
 * Runs one journey pass. Never throws: step failures are captured, reported
 * and counted so the hourly schedule keeps running.
 */
export async function runSyntheticJourney(
  deps: JourneyDeps,
  state: JourneyState = createJourneyState(),
): Promise<JourneyRun> {
  const now = deps.now ?? Date.now;
  const threshold = deps.alertThreshold ?? 2;
  const journeyId = `synthetic-${now()}`;
  const marker: SyntheticMarker = { synthetic: true, journeyId };
  const startedAt = new Date(now()).toISOString();
  const steps: StepResult[] = [];
  let failedStep: JourneyStep | null = null;

  for (const step of JOURNEY_STEPS) {
    const stepStart = now();
    let ok = true;
    let error: string | undefined;
    try {
      await deps.runStep(step, marker);
    } catch (err) {
      ok = false;
      error = err instanceof Error ? err.message : String(err);
    }
    const durationMs = now() - stepStart;
    steps.push({ step, ok, durationMs, error });
    deps.reportMetric({ step, durationMs, ok });

    if (ok) {
      state.consecutiveFailures[step] = 0;
      continue;
    }

    failedStep = step;
    const consecutive = (state.consecutiveFailures[step] ?? 0) + 1;
    state.consecutiveFailures[step] = consecutive;
    if (consecutive >= threshold) {
      deps.alert({
        step,
        consecutiveFailures: consecutive,
        message: `Synthetic CHW journey failed at step "${step}" (${consecutive} consecutive failures)`,
      });
    }
    // Stop the pass at the first failing step: later steps depend on it.
    break;
  }

  return {
    journeyId,
    startedAt,
    ok: failedStep === null,
    failedStep,
    steps,
  };
}
