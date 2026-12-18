import { describe, it, expect } from 'vitest';
import {
  assignPayoutRiskTier,
  requiresTwoPersonReview,
  canSingleOperatorRelease,
  computeQueueMetrics,
  exportLabelledOutcomes,
  PAYOUT_RISK_TIER_CONFIG_VERSION,
  type PayoutRiskInput,
  type PayoutRiskTier,
  type PayoutReviewRecord,
} from './payout-risk-tier';

const baseInput: PayoutRiskInput = {
  payoutId: 'payout-1',
  fraudScore: 0.05,
  chwAssuranceTier: 'verified',
  amount: 100,
  anomalyFlags: [],
};

describe('payout risk tier assignment (#1066)', () => {
  it('exposes a versioned config', () => {
    expect(PAYOUT_RISK_TIER_CONFIG_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('assigns the same tier for identical inputs (deterministic)', () => {
    const first = assignPayoutRiskTier(baseInput);
    const second = assignPayoutRiskTier({ ...baseInput });
    expect(first).toBe(second);
  });

  it('is deterministic across repeated evaluations of a matrix of inputs', () => {
    const inputs: PayoutRiskInput[] = [
      baseInput,
      { ...baseInput, fraudScore: 0.35 },
      { ...baseInput, fraudScore: 0.85 },
      { ...baseInput, chwAssuranceTier: 'unverified' },
      { ...baseInput, amount: 25_000 },
      { ...baseInput, anomalyFlags: ['velocity_spike'] },
      { ...baseInput, anomalyFlags: ['velocity_spike', 'geo_mismatch'] },
      { ...baseInput, fraudScore: 0.9, amount: 50_000, anomalyFlags: ['velocity_spike'] },
    ];

    for (const input of inputs) {
      const results = new Set<PayoutRiskTier>();
      for (let i = 0; i < 5; i += 1) {
        results.add(assignPayoutRiskTier(input));
      }
      expect(results.size).toBe(1);
    }
  });

  it('assigns low-risk payouts to auto-release', () => {
    expect(assignPayoutRiskTier(baseInput)).toBe('auto_release');
  });

  it('assigns elevated-risk payouts to single reviewer', () => {
    const tier = assignPayoutRiskTier({ ...baseInput, fraudScore: 0.45 });
    expect(tier).toBe('single_review');
  });

  it('assigns high-risk payouts to two-person review', () => {
    const tier = assignPayoutRiskTier({
      ...baseInput,
      fraudScore: 0.9,
      amount: 50_000,
      anomalyFlags: ['velocity_spike'],
    });
    expect(tier).toBe('two_person_review');
  });

  it('escalates tier as risk signals increase monotonically', () => {
    const order: PayoutRiskTier[] = ['auto_release', 'single_review', 'two_person_review'];
    const low = assignPayoutRiskTier({ ...baseInput, fraudScore: 0.05 });
    const mid = assignPayoutRiskTier({ ...baseInput, fraudScore: 0.45 });
    const high = assignPayoutRiskTier({ ...baseInput, fraudScore: 0.95 });

    expect(order.indexOf(low)).toBeLessThanOrEqual(order.indexOf(mid));
    expect(order.indexOf(mid)).toBeLessThanOrEqual(order.indexOf(high));
  });
});

describe('two-person review enforcement (#1066)', () => {
  it('requires two-person review for the top tier', () => {
    const topTier = assignPayoutRiskTier({
      ...baseInput,
      fraudScore: 0.95,
      amount: 50_000,
      anomalyFlags: ['velocity_spike'],
    });
    expect(topTier).toBe('two_person_review');
    expect(requiresTwoPersonReview(topTier)).toBe(true);
  });

  it('does not require two-person review for lower tiers', () => {
    expect(requiresTwoPersonReview('auto_release')).toBe(false);
    expect(requiresTwoPersonReview('single_review')).toBe(false);
  });

  it('prevents a single operator from releasing a top-tier payout', () => {
    const topTier = assignPayoutRiskTier({
      ...baseInput,
      fraudScore: 0.95,
      amount: 50_000,
      anomalyFlags: ['velocity_spike'],
    });

    const singleApproval: PayoutReviewRecord[] = [
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-1',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T00:00:00Z'),
      },
    ];

    expect(canSingleOperatorRelease(topTier, singleApproval)).toBe(false);
  });

  it('allows release of a top-tier payout only after two distinct reviewers approve', () => {
    const topTier = assignPayoutRiskTier({
      ...baseInput,
      fraudScore: 0.95,
      amount: 50_000,
      anomalyFlags: ['velocity_spike'],
    });

    const duplicateReviewer: PayoutReviewRecord[] = [
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-1',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T00:00:00Z'),
      },
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-1',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T01:00:00Z'),
      },
    ];
    expect(canSingleOperatorRelease(topTier, duplicateReviewer)).toBe(false);

    const twoDistinctReviewers: PayoutReviewRecord[] = [
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-1',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T00:00:00Z'),
      },
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-2',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T01:00:00Z'),
      },
    ];
    expect(canSingleOperatorRelease(topTier, twoDistinctReviewers)).toBe(true);
  });

  it('allows a single operator to release a single-review payout', () => {
    const tier = assignPayoutRiskTier({ ...baseInput, fraudScore: 0.45 });
    const approvals: PayoutReviewRecord[] = [
      {
        payoutId: baseInput.payoutId,
        reviewerId: 'operator-1',
        decision: 'approve',
        reasonCode: 'evidence_sufficient',
        decidedAt: new Date('2024-01-01T00:00:00Z'),
      },
    ];
    expect(canSingleOperatorRelease(tier, approvals)).toBe(true);
  });
});

describe('queue metrics and labelled outcome export (#1066)', () => {
  const now = new Date('2024-01-02T00:00:00Z');

  const records: PayoutReviewRecord[] = [
    {
      payoutId: 'payout-1',
      reviewerId: 'operator-1',
      decision: 'approve',
      reasonCode: 'evidence_sufficient',
      decidedAt: new Date('2024-01-01T12:00:00Z'),
    },
    {
      payoutId: 'payout-2',
      reviewerId: 'operator-2',
      decision: 'reject',
      reasonCode: 'suspected_fraud',
      decidedAt: new Date('2024-01-01T18:00:00Z'),
    },
  ];

  const queuedAt = new Map<string, Date>([
    ['payout-1', new Date('2024-01-01T00:00:00Z')],
    ['payout-2', new Date('2024-01-01T06:00:00Z')],
  ]);

  it('exports queue metrics including age and decision time', () => {
    const metrics = computeQueueMetrics(records, queuedAt, now);

    expect(metrics).toBeDefined();
    expect(metrics.totalReviewed).toBe(2);
    expect(metrics.averageDecisionTimeMs).toBeGreaterThan(0);
    expect(metrics.maxAgeMs).toBeGreaterThanOrEqual(metrics.averageDecisionTimeMs);
    expect(metrics.perPayout).toHaveLength(2);

    for (const entry of metrics.perPayout) {
      expect(typeof entry.ageMs).toBe('number');
      expect(typeof entry.decisionTimeMs).toBe('number');
      expect(entry.ageMs).toBeGreaterThanOrEqual(0);
      expect(entry.decisionTimeMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('computes decision time as decidedAt minus queuedAt', () => {
    const metrics = computeQueueMetrics(records, queuedAt, now);
    const payout1 = metrics.perPayout.find((p) => p.payoutId === 'payout-1');
    expect(payout1).toBeDefined();
    expect(payout1!.decisionTimeMs).toBe(12 * 60 * 60 * 1000);
  });

  it('exports labelled outcomes for fraud-model calibration', () => {
    const outcomes = exportLabelledOutcomes(records, queuedAt);

    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) {
      expect(outcome.payoutId).toBeTruthy();
      expect(['approve', 'reject']).toContain(outcome.decision);
      expect(outcome.reasonCode).toBeTruthy();
      expect(outcome.label).toBeDefined();
      expect(typeof outcome.label).toBe('string');
    }

    const rejected = outcomes.find((o) => o.payoutId === 'payout-2');
    expect(rejected?.decision).toBe('reject');
    expect(rejected?.reasonCode).toBe('suspected_fraud');
  });
});