import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

// ---------------------------------------------------------------------------
// Issue #1066 — Risk-tiered payout approval queue (admin API)
// ---------------------------------------------------------------------------

export const dynamic = 'force-dynamic';

type RiskTier = 'auto' | 'single_review' | 'two_person';

interface TierConfig {
  version: string;
  // Deterministic mapping: score thresholds + amount caps + assurance floors
  scoreThresholds: { auto: number; single_review: number };
  amountCaps: { auto: number; single_review: number };
  assuranceFloor: { auto: string; single_review: string };
  anomalyFlagsForceTier: Record<string, RiskTier>;
  slas: Record<RiskTier, { reviewHours: number; escalateHours: number }>;
}

const TIER_CONFIG: TierConfig = {
  version: '2024-06-01',
  scoreThresholds: { auto: 20, single_review: 60 },
  amountCaps: { auto: 500, single_review: 5000 },
  assuranceFloor: { auto: 'verified', single_review: 'basic' },
  anomalyFlagsForceTier: {
    velocity_spike: 'two_person',
    duplicate_device: 'two_person',
    geo_mismatch: 'single_review',
    new_bank_account: 'single_review',
  },
  slas: {
    auto: { reviewHours: 0, escalateHours: 0 },
    single_review: { reviewHours: 24, escalateHours: 48 },
    two_person: { reviewHours: 12, escalateHours: 24 },
  },
};

const ASSURANCE_RANK: Record<string, number> = {
  unverified: 0,
  basic: 1,
  verified: 2,
  enhanced: 3,
};

const REASON_CODES = [
  'verified_legitimate',
  'suspected_fraud',
  'insufficient_evidence',
  'duplicate_payout',
  'policy_violation',
  'chw_dispute',
  'other',
] as const;

type ReasonCode = (typeof REASON_CODES)[number];

function getSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('Supabase environment variables are not configured');
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

function getOperatorId(req: NextRequest): string | null {
  return (
    req.headers.get('x-admin-operator-id') ||
    req.headers.get('x-user-id') ||
    null
  );
}

// Deterministic tier assignment (pure function, unit-testable)
export function assignRiskTier(input: {
  fraudScore: number;
  assuranceTier: string;
  amount: number;
  anomalyFlags: string[];
}): RiskTier {
  const { fraudScore, assuranceTier, amount, anomalyFlags } = input;

  // Anomaly flags can force a higher tier
  let forced: RiskTier | null = null;
  for (const flag of anomalyFlags) {
    const t = TIER_CONFIG.anomalyFlagsForceTier[flag];
    if (t === 'two_person') return 'two_person';
    if (t === 'single_review') forced = 'single_review';
  }

  const assuranceRank = ASSURANCE_RANK[assuranceTier] ?? 0;

  if (
    fraudScore <= TIER_CONFIG.scoreThresholds.auto &&
    amount <= TIER_CONFIG.amountCaps.auto &&
    assuranceRank >= ASSURANCE_RANK[TIER_CONFIG.assuranceFloor.auto]
  ) {
    return forced ?? 'auto';
  }

  if (
    fraudScore <= TIER_CONFIG.scoreThresholds.single_review &&
    amount <= TIER_CONFIG.amountCaps.single_review &&
    assuranceRank >= ASSURANCE_RANK[TIER_CONFIG.assuranceFloor.single_review]
  ) {
    return forced ?? 'single_review';
  }

  return 'two_person';
}

// ---------------------------------------------------------------------------
// GET — list queued payouts with tier + evidence panel data
// ---------------------------------------------------------------------------
export async function GET(req: NextRequest) {
  try {
    const supabase = getSupabase();
    const { searchParams } = new URL(req.url);
    const status = searchParams.get('status') ?? 'pending';
    const tier = searchParams.get('tier');
    const limit = Math.min(Number(searchParams.get('limit') ?? 50), 200);

    let query = supabase
      .from('payout_review_queue')
      .select(
        `
        id,
        payout_id,
        chw_id,
        amount,
        fraud_score,
        assurance_tier,
        anomaly_flags,
        risk_tier,
        status,
        created_at,
        sla_due_at,
        escalated_at,
        decisions:payout_review_decisions(
          id, operator_id, decision, reason_code, notes, created_at
        )
      `
      )
      .eq('status', status)
      .order('created_at', { ascending: true })
      .limit(limit);

    if (tier) query = query.eq('risk_tier', tier);

    const { data: rows, error } = await query;
    if (error) throw error;

    const now = Date.now();
    const items = (rows ?? []).map((row: any) => {
      const ageHours = (now - new Date(row.created_at).getTime()) / 3_600_000;
      const slaBreached =
        row.sla_due_at != null && new Date(row.sla_due_at).getTime() < now;
      return {
        ...row,
        age_hours: Number(ageHours.toFixed(2)),
        sla_breached: slaBreached,
        evidence: {
          visit_metadata: row.visit_metadata ?? null,
          spot_check_results: row.spot_check_results ?? null,
          velocity: row.velocity ?? null,
        },
      };
    });

    return NextResponse.json({
      tier_config_version: TIER_CONFIG.version,
      items,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message ?? 'Failed to load review queue' },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// POST — approve / reject with reason codes + four-eyes enforcement
// ---------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  try {
    const supabase = getSupabase();
    const operatorId = getOperatorId(req);
    if (!operatorId) {
      return NextResponse.json(
        { error: 'Missing operator identity' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const { queue_id, decision, reason_code, notes } = body as {
      queue_id: string;
      decision: 'approve' | 'reject';
      reason_code: ReasonCode;
      notes?: string;
    };

    if (!queue_id || !['approve', 'reject'].includes(decision)) {
      return NextResponse.json(
        { error: 'queue_id and valid decision are required' },
        { status: 400 }
      );
    }
    if (!REASON_CODES.includes(reason_code)) {
      return NextResponse.json(
        { error: 'Invalid reason_code', allowed: REASON_CODES },
        { status: 400 }
      );
    }

    const { data: item, error: itemErr } = await supabase
      .from('payout_review_queue')
      .select('*, decisions:payout_review_decisions(*)')
      .eq('id', queue_id)
      .single();

    if (itemErr || !item) {
      return NextResponse.json(
        { error: 'Queue item not found' },
        { status: 404 }
      );
    }

    if (item.status !== 'pending') {
      return NextResponse.json(
        { error: `Queue item already ${item.status}` },
        { status: 409 }
      );
    }

    const priorDecisions: any[] = item.decisions ?? [];

    // Four-eyes rule: top tier requires two distinct operators to approve
    if (item.risk_tier === 'two_person') {
      const sameOperator = priorDecisions.find(
        (d) => d.operator_id === operatorId
      );
      if (sameOperator) {
        return NextResponse.json(
          {
            error:
              'Four-eyes rule: a second decision from the same operator is not allowed for top-tier payouts',
          },
          { status: 403 }
        );
      }
    }

    // Record the decision
    const { error: decErr } = await supabase
      .from('payout_review_decisions')
      .insert({
        queue_id,
        operator_id: operatorId,
        decision,
        reason_code,
        notes: notes ?? null,
      });
    if (decErr) throw decErr;

    // Determine resulting queue status
    let newStatus: string;
    if (decision === 'reject') {
      newStatus = 'rejected';
    } else if (item.risk_tier === 'two_person') {
      const approvals = priorDecisions.filter(
        (d) => d.decision === 'approve'
      ).length;
      newStatus = approvals + 1 >= 2 ? 'approved' : 'pending';
    } else {
      newStatus = 'approved';
    }

    const { error: updErr } = await supabase
      .from('payout_review_queue')
      .update({
        status: newStatus,
        decided_at: newStatus === 'pending' ? null : new Date().toISOString(),
      })
      .eq('id', queue_id);
    if (updErr) throw updErr;

    // Route rejections into the dispute workflow
    if (decision === 'reject') {
      const { error: disputeErr } = await supabase
        .from('payout_disputes')
        .insert({
          payout_id: item.payout_id,
          chw_id: item.chw_id,
          queue_id,
          reason_code,
          opened_by: operatorId,
          status: 'open',
        });
      if (disputeErr) throw disputeErr;
    }

    return NextResponse.json({
      queue_id,
      status: newStatus,
      decision,
      reason_code,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message ?? 'Failed to record decision' },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// PATCH — escalate on SLA breach
// ---------------------------------------------------------------------------
export async function PATCH(req: NextRequest) {
  try {
    const supabase = getSupabase();
    const now = new Date().toISOString();

    const { data: breached, error: fetchErr } = await supabase
      .from('payout_review_queue')
      .select('id, risk_tier, sla_due_at')
      .eq('status', 'pending')
      .is('escalated_at', null)
      .lt('sla_due_at', now);

    if (fetchErr) throw fetchErr;

    const ids = (breached ?? []).map((r: any) => r.id);
    if (ids.length > 0) {
      const { error: escErr } = await supabase
        .from('payout_review_queue')
        .update({ escalated_at: now, status: 'escalated' })
        .in('id', ids);
      if (escErr) throw escErr;
    }

    return NextResponse.json({ escalated: ids.length, ids });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message ?? 'Failed to escalate breached items' },
      { status: 500 }
    );
  }
}