/**
 * Payout risk-tier routing (issue #1066).
 *
 * Maps a payout's fraud score, CHW assurance tier, amount and anomaly flags
 * onto a deterministic review tier:
 *   - auto_release        : released without human review
 *   - single_review       : one reviewer decision required
 *   - two_person_review   : four-eyes rule, two distinct reviewers required
 *
 * The scoring model itself is out of scope; this module only consumes its
 * outputs. All thresholds live in a versioned config so that historical
 * decisions can be replayed against the config that produced them.
 */

export type RiskTier = 'auto_release' | 'single_review' | 'two_person_review';

/** CHW assurance tiers, ordered from least to most trusted. */
export type AssuranceTier = 'unverified' | 'basic' | 'verified' | 'trusted';

export const ASSURANCE_TIER_ORDER: readonly AssuranceTier[] = [
  'unverified',
  'basic',
  'verified',
  'trusted',
] as const;

/** Anomaly flags that can be raised by the fraud/anomaly pipeline. */
export type AnomalyFlag =
  | 'velocity_spike'
  | 'duplicate_visit'
  | 'gps_mismatch'
  | 'device_change'
  | 'new_payee_account'
  | 'challenge_window_failed'
  | 'manual_hold';

export const ANOMALY_FLAGS: readonly AnomalyFlag[] = [
  'velocity_spike',
  'duplicate_visit',
  'gps_mismatch',
  'device_change',
  'new_payee_account',
  'challenge_window_failed',
  'manual_hold',
] as const;

export interface PayoutRiskTierConfig {
  /** Config version, persisted alongside every tier decision. */
  readonly version: string;
  /** Fraud score (0-100, higher = riskier) at/above which review is required. */
  readonly fraudScoreSingleReviewMin: number;
  /** Fraud score at/above which two-person review is required. */
  readonly fraudScoreTwoPersonMin: number;
  /** Payout amount (minor units) at/above which review is required. */
  readonly amountSingleReviewMin: number;
  /** Payout amount (minor units) at/above which two-person review is required. */
  readonly amountTwoPersonMin: number;
  /** Assurance tiers at/below which review is required. */
  readonly assuranceSingleReviewMax: AssuranceTier;
  /** Assurance tiers at/below which two-person review is required. */
  readonly assuranceTwoPersonMax: AssuranceTier;
  /** Anomaly flags that force at least single review. */
  readonly singleReviewFlags: readonly AnomalyFlag[];
  /** Anomaly flags that force two-person review. */
  readonly twoPersonFlags: readonly AnomalyFlag[];
  /** Number of single-review flags that together escalate to two-person review. */
  readonly singleReviewFlagEscalationCount: number;
  /** Explicit SLAs, in minutes, per tier. */
  readonly slaMinutes: Readonly<Record<RiskTier, number>>;
}

/**
 * Versioned tier configuration. Bump `version` whenever any threshold changes
 * so that decisions remain auditable and replayable.
 */
export const PAYOUT_RISK_TIER_CONFIG: PayoutRiskTierConfig = Object.freeze({
  version: '2024-06-01.1',
  fraudScoreSingleReviewMin: 40,
  fraudScoreTwoPersonMin: 70,
  amountSingleReviewMin: 50_000, // 500.00 in minor units
  amountTwoPersonMin: 250_000, // 2500.00 in minor units
  assuranceSingleReviewMax: 'basic',
  assuranceTwoPersonMax: 'unverified',
  singleReviewFlags: [
    'velocity_spike',
    'duplicate_visit',
    'gps_mismatch',
    'device_change',
    'new_payee_account',
  ],
  twoPersonFlags: ['challenge_window_failed', 'manual_hold'],
  singleReviewFlagEscalationCount: 2,
  slaMinutes: {
    auto_release: 0,
    single_review: 240, // 4 hours
    two_person_review: 60, // 1 hour
  },
});

export interface PayoutRiskTierInput {
  /** Fraud score 0-100 (higher = riskier). Clamped if out of range. */
  fraudScore: number;
  /** CHW assurance tier. */
  assuranceTier: AssuranceTier;
  /** Payout amount in minor units. */
  amount: number;
  /** Anomaly flags raised for this payout. */
  anomalyFlags?: readonly AnomalyFlag[];
}

export interface PayoutRiskTierDecision {
  tier: RiskTier;
  configVersion: string;
  /** Human-readable reasons explaining the tier assignment. */
  reasons: string[];
  /** SLA deadline, in minutes from assignment, for the assigned tier. */
  slaMinutes: number;
}

const TIER_RANK: Readonly<Record<RiskTier, number>> = {
  auto_release: 0,
  single_review: 1,
  two_person_review: 2,
};

function maxTier(a: RiskTier, b: RiskTier): RiskTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

function assuranceRank(tier: AssuranceTier): number {
  const idx = ASSURANCE_TIER_ORDER.indexOf(tier);
  return idx === -1 ? 0 : idx;
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 100;
  return Math.min(100, Math.max(0, score));
}

/**
 * Deterministically assign a risk tier to a payout.
 *
 * The result is the highest tier triggered by any individual signal, so the
 * function is order-independent and stable for identical inputs.
 */
export function assignPayoutRiskTier(
  input: PayoutRiskTierInput,
  config: PayoutRiskTierConfig = PAYOUT_RISK_TIER_CONFIG,
): PayoutRiskTierDecision {
  const reasons: string[] = [];
  let tier: RiskTier = 'auto_release';

  const score = clampScore(input.fraudScore);
  if (score >= config.fraudScoreTwoPersonMin) {
    tier = maxTier(tier, 'two_person_review');
    reasons.push(`fraud_score>=${config.fraudScoreTwoPersonMin}`);
  } else if (score >= config.fraudScoreSingleReviewMin) {
    tier = maxTier(tier, 'single_review');
    reasons.push(`fraud_score>=${config.fraudScoreSingleReviewMin}`);
  }

  const amount = Number.isFinite(input.amount) ? Math.max(0, input.amount) : 0;
  if (amount >= config.amountTwoPersonMin) {
    tier = maxTier(tier, 'two_person_review');
    reasons.push(`amount>=${config.amountTwoPersonMin}`);
  } else if (amount >= config.amountSingleReviewMin) {
    tier = maxTier(tier, 'single_review');
    reasons.push(`amount>=${config.amountSingleReviewMin}`);
  }

  const assurance = assuranceRank(input.assuranceTier);
  if (assurance <= assuranceRank(config.assuranceTwoPersonMax)) {
    tier = maxTier(tier, 'two_person_review');
    reasons.push(`assurance<=${config.assuranceTwoPersonMax}`);
  } else if (assurance <= assuranceRank(config.assuranceSingleReviewMax)) {
    tier = maxTier(tier, 'single_review');
    reasons.push(`assurance<=${config.assuranceSingleReviewMax}`);
  }

  const flags = new Set(input.anomalyFlags ?? []);
  const twoPersonHits = config.twoPersonFlags.filter((f) => flags.has(f));
  if (twoPersonHits.length > 0) {
    tier = maxTier(tier, 'two_person_review');
    for (const flag of twoPersonHits) reasons.push(`flag:${flag}`);
  }

  const singleHits = config.singleReviewFlags.filter((f) => flags.has(f));
  if (singleHits.length > 0) {
    if (singleHits.length >= config.singleReviewFlagEscalationCount) {
      tier = maxTier(tier, 'two_person_review');
      reasons.push(`flags>=${config.singleReviewFlagEscalationCount}`);
    } else {
      tier = maxTier(tier, 'single_review');
    }
    for (const flag of singleHits) reasons.push(`flag:${flag}`);
  }

  return {
    tier,
    configVersion: config.version,
    reasons,
    slaMinutes: config.slaMinutes[tier],
  };
}

/**
 * Four-eyes guard: a top-tier payout cannot be released by a single operator.
 * Returns true only when two distinct reviewers have both approved.
 */
export function canReleasePayout(params: {
  tier: RiskTier;
  approvals: readonly { reviewerId: string; decision: 'approve' | 'reject' }[];
}): boolean {
  const { tier, approvals } = params;
  const rejects = approvals.filter((a) => a.decision === 'reject');
  if (rejects.length > 0) return false;

  const distinctApprovers = new Set(
    approvals.filter((a) => a.decision === 'approve').map((a) => a.reviewerId),
  );

  if (tier === 'auto_release') return true;
  if (tier === 'single_review') return distinctApprovers.size >= 1;
  return distinctApprovers.size >= 2;
}

/** Reason codes recorded with reviewer decisions. */
export type ReviewReasonCode =
  | 'verified_evidence'
  | 'spot_check_passed'
  | 'low_risk_profile'
  | 'insufficient_evidence'
  | 'spot_check_failed'
  | 'velocity_anomaly'
  | 'gps_inconsistency'
  | 'duplicate_suspected'
  | 'chw_identity_concern'
  | 'policy_violation'
  | 'sla_escalation'
  | 'other';

export const APPROVE_REASON_CODES: readonly ReviewReasonCode[] = [
  'verified_evidence',
  'spot_check_passed',
  'low_risk_profile',
] as const;

export const REJECT_REASON_CODES: readonly ReviewReasonCode[] = [
  'insufficient_evidence',
  'spot_check_failed',
  'velocity_anomaly',
  'gps_inconsistency',
  'duplicate_suspected',
  'chw_identity_concern',
  'policy_violation',
  'other',
] as const;

export interface ReviewerDecision {
  payoutId: string;
  reviewerId: string;
  decision: 'approve' | 'reject';
  reasonCode: ReviewReasonCode;
  decidedAt: string; // ISO-8601
}

/** Labelled outcome row exported for fraud-model calibration. */
export interface LabelledOutcome {
  payoutId: string;
  fraudScore: number;
  assuranceTier: AssuranceTier;
  amount: number;
  anomalyFlags: AnomalyFlag[];
  tier: RiskTier;
  configVersion: string;
  finalDecision: 'approve' | 'reject' | 'auto_release';
  reasonCodes: ReviewReasonCode[];
  /** Minutes from queue entry to final decision (0 for auto-release). */
  decisionMinutes: number;
  /** Whether the payout was later disputed. */
  disputed: boolean;
  decidedAt: string;
}

export interface LabelledOutcomeSource {
  payoutId: string;
  fraudScore: number;
  assuranceTier: AssuranceTier;
  amount: number;
  anomalyFlags?: readonly AnomalyFlag[];
  tier: RiskTier;
  configVersion: string;
  decisions: readonly ReviewerDecision[];
  queuedAt: string;
  disputed?: boolean;
}

/**
 * Build a labelled outcome row from a payout's routing and review history.
 * Rejected payouts are labelled `reject` so they can flow into the dispute
 * workflow and calibration set.
 */
export function buildLabelledOutcome(
  source: LabelledOutcomeSource,
): LabelledOutcome {
  const decisions = [...source.decisions].sort((a, b) =>
    a.decidedAt.localeCompare(b.decidedAt),
  );
  const last = decisions[decisions.length - 1];

  let finalDecision: LabelledOutcome['finalDecision'];
  if (source.tier === 'auto_release' && decisions.length === 0) {
    finalDecision = 'auto_release';
  } else if (last) {
    finalDecision = last.decision;
  } else {
    finalDecision = 'reject';
  }

  const decidedAt = last?.decidedAt ?? source.queuedAt;
  const decisionMinutes =
    source.tier === 'auto_release' && decisions.length === 0
      ? 0
      : Math.max(
          0,
          Math.round(
            (Date.parse(decidedAt) - Date.parse(source.queuedAt)) / 60_000,
          ),
        );

  return {
    payoutId: source.payoutId,
    fraudScore: clampScore(source.fraudScore),
    assuranceTier: source.assuranceTier,
    amount: source.amount,
    anomalyFlags: [...(source.anomalyFlags ?? [])],
    tier: source.tier,
    configVersion: source.configVersion,
    finalDecision,
    reasonCodes: decisions.map((d) => d.reasonCode),
    decisionMinutes: Number.isFinite(decisionMinutes) ? decisionMinutes : 0,
    disputed: Boolean(source.disputed),
    decidedAt,
  };
}

/** Serialise labelled outcomes to CSV for calibration export. */
export function exportLabelledOutcomesCsv(
  outcomes: readonly LabelledOutcome[],
): string {
  const header = [
    'payout_id',
    'fraud_score',
    'assurance_tier',
    'amount',
    'anomaly_flags',
    'tier',
    'config_version',
    'final_decision',
    'reason_codes',
    'decision_minutes',
    'disputed',
    'decided_at',
  ];

  const escape = (value: string): string =>
    /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

  const rows = outcomes.map((o) =>
    [
      o.payoutId,
      String(o.fraudScore),
      o.assuranceTier,
      String(o.amount),
      o.anomalyFlags.join('|'),
      o.tier,
      o.configVersion,
      o.finalDecision,
      o.reasonCodes.join('|'),
      String(o.decisionMinutes),
      o.disputed ? 'true' : 'false',
      o.decidedAt,
    ]
      .map(escape)
      .join(','),
  );

  return [header.join(','), ...rows].join('\n');
}

/** Queue metrics (age, decision time) exported for operational dashboards. */
export interface QueueMetrics {
  tier: RiskTier;
  count: number;
  /** Average minutes a payout has been waiting in the queue. */
  avgAgeMinutes: number;
  /** Average minutes from queue entry to decision. */
  avgDecisionMinutes: number;
  /** Number of payouts that breached their tier SLA. */
  slaBreaches: number;
}

export function computeQueueMetrics(
  items: readonly {
    tier: RiskTier;
    queuedAt: string;
    decidedAt?: string;
    slaMinutes: number;
  }[],
  now: Date = new Date(),
): QueueMetrics[] {
  const tiers: RiskTier[] = ['auto_release', 'single_review', 'two_person_review'];
  const nowMs = now.getTime();

  return tiers.map((tier) => {
    const group = items.filter((i) => i.tier === tier);
    if (group.length === 0) {
      return {
        tier,
        count: 0,
        avgAgeMinutes: 0,
        avgDecisionMinutes: 0,
        slaBreaches: 0,
      };
    }

    let ageSum = 0;
    let decisionSum = 0;
    let decidedCount = 0;
    let slaBreaches = 0;

    for (const item of group) {
      const queuedMs = Date.parse(item.queuedAt);
      const endMs = item.decidedAt ? Date.parse(item.decidedAt) : nowMs;
      const ageMinutes = Math.max(0, (endMs - queuedMs) / 60_000);
      ageSum += ageMinutes;
      if (item.decidedAt) {
        decisionSum += ageMinutes;
        decidedCount += 1;
      }
      if (ageMinutes > item.slaMinutes) slaBreaches += 1;
    }

    return {
      tier,
      count: group.length,
      avgAgeMinutes: Math.round(ageSum / group.length),
      avgDecisionMinutes:
        decidedCount > 0 ? Math.round(decisionSum / decidedCount) : 0,
      slaBreaches,
    };
  });
}