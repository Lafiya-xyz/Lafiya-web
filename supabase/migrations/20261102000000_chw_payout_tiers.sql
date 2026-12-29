-- Migration: CHW payout risk-tiered approval queue (issue #1066)
-- Adds tier assignment, review decisions with reason codes and reviewer identity,
-- a four-eyes constraint for top-tier payouts, SLA deadlines/escalation state,
-- and linkage into the dispute workflow.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payout_risk_tier') THEN
    CREATE TYPE payout_risk_tier AS ENUM ('auto_release', 'single_review', 'two_person_review');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payout_review_decision') THEN
    CREATE TYPE payout_review_decision AS ENUM ('approve', 'reject', 'escalate');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payout_review_reason_code') THEN
    CREATE TYPE payout_review_reason_code AS ENUM (
      'verified_visit',
      'spot_check_passed',
      'velocity_within_norm',
      'chw_assurance_verified',
      'suspected_fraud',
      'failed_spot_check',
      'velocity_anomaly',
      'duplicate_claim',
      'insufficient_evidence',
      'chw_assurance_lapsed',
      'sla_breach_escalation',
      'other'
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payout_escalation_state') THEN
    CREATE TYPE payout_escalation_state AS ENUM ('none', 'sla_breached', 'escalated', 'resolved');
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Tier assignment columns on the payout queue
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS public.chw_payouts
  ADD COLUMN IF NOT EXISTS risk_tier payout_risk_tier,
  ADD COLUMN IF NOT EXISTS risk_tier_config_version text,
  ADD COLUMN IF NOT EXISTS risk_score numeric(6, 3),
  ADD COLUMN IF NOT EXISTS risk_tier_assigned_at timestamptz,
  ADD COLUMN IF NOT EXISTS risk_tier_factors jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Fallback: create the queue table if the base payouts table does not exist yet.
CREATE TABLE IF NOT EXISTS public.chw_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chw_id uuid,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.chw_payouts
  ADD COLUMN IF NOT EXISTS risk_tier payout_risk_tier,
  ADD COLUMN IF NOT EXISTS risk_tier_config_version text,
  ADD COLUMN IF NOT EXISTS risk_score numeric(6, 3),
  ADD COLUMN IF NOT EXISTS risk_tier_assigned_at timestamptz,
  ADD COLUMN IF NOT EXISTS risk_tier_factors jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ---------------------------------------------------------------------------
-- SLA + escalation state
-- ---------------------------------------------------------------------------

ALTER TABLE public.chw_payouts
  ADD COLUMN IF NOT EXISTS sla_deadline timestamptz,
  ADD COLUMN IF NOT EXISTS sla_breached_at timestamptz,
  ADD COLUMN IF NOT EXISTS escalation_state payout_escalation_state NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS escalated_at timestamptz,
  ADD COLUMN IF NOT EXISTS escalated_to uuid,
  ADD COLUMN IF NOT EXISTS escalation_note text;

-- ---------------------------------------------------------------------------
-- Release / four-eyes tracking
-- ---------------------------------------------------------------------------

ALTER TABLE public.chw_payouts
  ADD COLUMN IF NOT EXISTS released_at timestamptz,
  ADD COLUMN IF NOT EXISTS released_by uuid,
  ADD COLUMN IF NOT EXISTS first_approver_id uuid,
  ADD COLUMN IF NOT EXISTS second_approver_id uuid,
  ADD COLUMN IF NOT EXISTS required_approvals smallint NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------------
-- Dispute linkage
-- ---------------------------------------------------------------------------

ALTER TABLE public.chw_payouts
  ADD COLUMN IF NOT EXISTS dispute_id uuid,
  ADD COLUMN IF NOT EXISTS dispute_opened_at timestamptz;

-- ---------------------------------------------------------------------------
-- Review decisions table
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.chw_payout_review_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL REFERENCES public.chw_payouts (id) ON DELETE CASCADE,
  reviewer_id uuid NOT NULL,
  decision payout_review_decision NOT NULL,
  reason_code payout_review_reason_code NOT NULL,
  reason_note text,
  risk_tier payout_risk_tier NOT NULL,
  risk_tier_config_version text,
  evidence_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  decided_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chw_payout_review_decisions_payout_idx
  ON public.chw_payout_review_decisions (payout_id, decided_at DESC);

CREATE INDEX IF NOT EXISTS chw_payout_review_decisions_reviewer_idx
  ON public.chw_payout_review_decisions (reviewer_id, decided_at DESC);

-- A reviewer may only record one decision per payout.
CREATE UNIQUE INDEX IF NOT EXISTS chw_payout_review_decisions_unique_reviewer
  ON public.chw_payout_review_decisions (payout_id, reviewer_id);

-- ---------------------------------------------------------------------------
-- Queue indexes
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS chw_payouts_risk_tier_idx
  ON public.chw_payouts (risk_tier, status);

CREATE INDEX IF NOT EXISTS chw_payouts_sla_deadline_idx
  ON public.chw_payouts (sla_deadline)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS chw_payouts_escalation_state_idx
  ON public.chw_payouts (escalation_state)
  WHERE escalation_state <> 'none';

CREATE INDEX IF NOT EXISTS chw_payouts_dispute_idx
  ON public.chw_payouts (dispute_id)
  WHERE dispute_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Four-eyes constraint: a top-tier payout cannot be released by a single operator
-- ---------------------------------------------------------------------------

ALTER TABLE public.chw_payouts
  DROP CONSTRAINT IF EXISTS chw_payouts_four_eyes_two_person_review;

ALTER TABLE public.chw_payouts
  ADD CONSTRAINT chw_payouts_four_eyes_two_person_review
  CHECK (
    risk_tier IS DISTINCT FROM 'two_person_review'
    OR released_at IS NULL
    OR (
      first_approver_id IS NOT NULL
      AND second_approver_id IS NOT NULL
      AND first_approver_id <> second_approver_id
    )
  );

-- A single operator must never be recorded as both approvers on any payout.
ALTER TABLE public.chw_payouts
  DROP CONSTRAINT IF EXISTS chw_payouts_distinct_approvers;

ALTER TABLE public.chw_payouts
  ADD CONSTRAINT chw_payouts_distinct_approvers
  CHECK (
    first_approver_id IS NULL
    OR second_approver_id IS NULL
    OR first_approver_id <> second_approver_id
  );

-- ---------------------------------------------------------------------------
-- Trigger: enforce four-eyes at decision time and keep approver columns in sync
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.chw_payout_review_decisions_enforce_four_eyes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_tier payout_risk_tier;
  v_first uuid;
  v_second uuid;
BEGIN
  SELECT risk_tier, first_approver_id, second_approver_id
    INTO v_tier, v_first, v_second
    FROM public.chw_payouts
   WHERE id = NEW.payout_id
   FOR UPDATE;

  IF v_tier IS NULL THEN
    RAISE EXCEPTION 'Payout % has no risk tier assigned', NEW.payout_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.decision = 'approve' THEN
    IF v_tier = 'two_person_review' THEN
      IF v_first IS NOT NULL AND v_first = NEW.reviewer_id THEN
        RAISE EXCEPTION 'Four-eyes violation: reviewer % already approved payout %',
          NEW.reviewer_id, NEW.payout_id
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_first IS NULL THEN
        UPDATE public.chw_payouts
           SET first_approver_id = NEW.reviewer_id,
               updated_at = now()
         WHERE id = NEW.payout_id;
      ELSE
        UPDATE public.chw_payouts
           SET second_approver_id = NEW.reviewer_id,
               updated_at = now()
         WHERE id = NEW.payout_id;
      END IF;
    ELSE
      UPDATE public.chw_payouts
         SET first_approver_id = COALESCE(first_approver_id, NEW.reviewer_id),
             updated_at = now()
       WHERE id = NEW.payout_id;
    END IF;
  ELSIF NEW.decision = 'reject' THEN
    UPDATE public.chw_payouts
       SET status = 'rejected',
           updated_at = now()
     WHERE id = NEW.payout_id;
  ELSIF NEW.decision = 'escalate' THEN
    UPDATE public.chw_payouts
       SET escalation_state = 'escalated',
           escalated_at = COALESCE(escalated_at, now()),
           updated_at = now()
     WHERE id = NEW.payout_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chw_payout_review_decisions_four_eyes ON public.chw_payout_review_decisions;

CREATE TRIGGER chw_payout_review_decisions_four_eyes
  BEFORE INSERT ON public.chw_payout_review_decisions
  FOR EACH ROW
  EXECUTE FUNCTION public.chw_payout_review_decisions_enforce_four_eyes();

-- ---------------------------------------------------------------------------
-- Trigger: rejected payouts flow into the dispute workflow
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.chw_payouts_rejection_to_dispute()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'rejected' AND OLD.status IS DISTINCT FROM 'rejected' THEN
    NEW.dispute_opened_at := COALESCE(NEW.dispute_opened_at, now());
    NEW.dispute_id := COALESCE(NEW.dispute_id, gen_random_uuid());
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chw_payouts_rejection_to_dispute ON public.chw_payouts;

CREATE TRIGGER chw_payouts_rejection_to_dispute
  BEFORE UPDATE ON public.chw_payouts
  FOR EACH ROW
  EXECUTE FUNCTION public.chw_payouts_rejection_to_dispute();

-- ---------------------------------------------------------------------------
-- Trigger: mark SLA breaches
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.chw_payouts_mark_sla_breach()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'pending'
     AND NEW.sla_deadline IS NOT NULL
     AND NEW.sla_deadline < now()
     AND NEW.sla_breached_at IS NULL THEN
    NEW.sla_breached_at := now();
    IF NEW.escalation_state = 'none' THEN
      NEW.escalation_state := 'sla_breached';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chw_payouts_mark_sla_breach ON public.chw_payouts;

CREATE TRIGGER chw_payouts_mark_sla_breach
  BEFORE UPDATE ON public.chw_payouts
  FOR EACH ROW
  EXECUTE FUNCTION public.chw_payouts_mark_sla_breach();

-- ---------------------------------------------------------------------------
-- Queue metrics view (age, decision time) for export
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW public.chw_payout_queue_metrics AS
SELECT
  p.id AS payout_id,
  p.chw_id,
  p.risk_tier,
  p.risk_tier_config_version,
  p.risk_score,
  p.status,
  p.escalation_state,
  p.created_at,
  p.sla_deadline,
  p.sla_breached_at,
  p.released_at,
  p.dispute_id,
  EXTRACT(EPOCH FROM (COALESCE(p.released_at, now()) - p.created_at)) / 3600.0 AS age_hours,
  EXTRACT(EPOCH FROM (p.sla_deadline - p.created_at)) / 3600.0 AS sla_hours,
  (
    SELECT EXTRACT(EPOCH FROM (MIN(d.decided_at) - p.created_at)) / 3600.0
      FROM public.chw_payout_review_decisions d
     WHERE d.payout_id = p.id
  ) AS time_to_first_decision_hours,
  (
    SELECT EXTRACT(EPOCH FROM (MAX(d.decided_at) - p.created_at)) / 3600.0
      FROM public.chw_payout_review_decisions d
     WHERE d.payout_id = p.id
  ) AS time_to_final_decision_hours,
  (
    SELECT COUNT(*)
      FROM public.chw_payout_review_decisions d
     WHERE d.payout_id = p.id
  ) AS decision_count
FROM public.chw_payouts p;

-- ---------------------------------------------------------------------------
-- Labelled outcomes export for fraud-model calibration
-- ---------------------------------------------------------------------------

CREATE OR REPLACE VIEW public.chw_payout_calibration_outcomes AS
SELECT
  p.id AS payout_id,
  p.chw_id,
  p.amount,
  p.risk_score,
  p.risk_tier,
  p.risk_tier_config_version,
  p.risk_tier_factors,
  p.status,
  p.created_at,
  p.released_at,
  p.dispute_id,
  d.decision AS final_decision,
  d.reason_code AS final_reason_code,
  d.reviewer_id AS final_reviewer_id,
  d.decided_at AS final_decided_at,
  CASE
    WHEN p.status = 'rejected' THEN 'rejected'
    WHEN p.dispute_id IS NOT NULL THEN 'disputed'
    WHEN p.released_at IS NOT NULL THEN 'released'
    ELSE 'pending'
  END AS outcome_label
FROM public.chw_payouts p
LEFT JOIN LATERAL (
  SELECT decision, reason_code, reviewer_id, decided_at
    FROM public.chw_payout_review_decisions d
   WHERE d.payout_id = p.id
   ORDER BY d.decided_at DESC
   LIMIT 1
) d ON true;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

ALTER TABLE public.chw_payout_review_decisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS chw_payout_review_decisions_admin_read ON public.chw_payout_review_decisions;
CREATE POLICY chw_payout_review_decisions_admin_read
  ON public.chw_payout_review_decisions
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS chw_payout_review_decisions_admin_insert ON public.chw_payout_review_decisions;
CREATE POLICY chw_payout_review_decisions_admin_insert
  ON public.chw_payout_review_decisions
  FOR INSERT
  TO authenticated
  WITH CHECK (reviewer_id = auth.uid());