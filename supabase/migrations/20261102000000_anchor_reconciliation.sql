-- Issue #1062: Three-way reconciliation across the internal ledger, on-chain
-- settlement and anchor off-ramp statements.
--
-- This migration creates:
--   1. anchor_transactions        - normalized anchor transaction status
--                                   (SEP-24/31 GET /transactions) and
--                                   settlement statement lines, keyed on the
--                                   anchor transaction ID and the Stellar
--                                   transaction hash.
--   2. reconciliation_breaks      - one row per classified break, with
--                                   category, ageing, assignment and a link
--                                   to the CHW dispute workflow.
--   3. indexes supporting the daily leased reconciliation job and the
--      operator break view (ageing + assignment).

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_type where typname = 'anchor_transaction_kind') then
    create type public.anchor_transaction_kind as enum (
      'sep24_deposit',
      'sep24_withdrawal',
      'sep31_receive',
      'statement_line'
    );
  end if;

  if not exists (select 1 from pg_type where typname = 'anchor_transaction_status') then
    create type public.anchor_transaction_status as enum (
      'pending_anchor',
      'pending_stellar',
      'pending_external',
      'pending_user_transfer_start',
      'pending_user_transfer_complete',
      'pending_trust',
      'pending_user',
      'completed',
      'refunded',
      'expired',
      'error',
      'no_market',
      'too_small',
      'too_large',
      'incomplete',
      'unknown'
    );
  end if;

  if not exists (select 1 from pg_type where typname = 'reconciliation_break_category') then
    create type public.reconciliation_break_category as enum (
      'onchain_without_anchor_record',
      'anchor_pending_over_sla',
      'amount_mismatch_beyond_fx_tolerance',
      'refunded',
      'duplicate'
    );
  end if;

  if not exists (select 1 from pg_type where typname = 'reconciliation_break_status') then
    create type public.reconciliation_break_status as enum (
      'open',
      'acknowledged',
      'resolved',
      'ignored'
    );
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Normalized anchor transaction / statement table
-- ---------------------------------------------------------------------------

create table if not exists public.anchor_transactions (
  id uuid primary key default gen_random_uuid(),

  -- Anchor-side identity. `anchor_transaction_id` is the anchor's own
  -- transaction id (SEP-24 `id` / SEP-31 `id`); `anchor_id` identifies the
  -- anchor that issued it.
  anchor_id text not null,
  anchor_transaction_id text not null,

  -- On-chain identity. Nullable because an anchor record may exist before the
  -- Stellar leg is submitted, and statement lines may not carry a hash.
  stellar_transaction_hash text,

  -- Provenance of the row.
  kind public.anchor_transaction_kind not null,
  status public.anchor_transaction_status not null default 'unknown',

  -- Amounts. `amount` is the amount as reported by the anchor (in
  -- `amount_asset`); `settlement_amount` is the fiat amount actually settled
  -- per the anchor statement (in `settlement_currency`).
  amount numeric(28, 8),
  amount_asset text,
  settlement_amount numeric(28, 8),
  settlement_currency text,

  -- FX rate applied by the anchor, used for the FX tolerance check.
  fx_rate numeric(28, 12),

  -- Statement provenance.
  statement_id text,
  statement_period_start timestamptz,
  statement_period_end timestamptz,
  statement_line_number integer,

  -- Link back to the internal payout ledger entry this anchor leg settles.
  payout_ledger_entry_id uuid,
  chw_id uuid,

  -- Anchor-reported timestamps.
  anchor_started_at timestamptz,
  anchor_completed_at timestamptz,
  anchor_refunded_at timestamptz,

  -- Raw payloads for auditability / replay.
  raw_payload jsonb not null default '{}'::jsonb,
  statement_payload jsonb,

  -- Ingestion bookkeeping.
  source text not null default 'anchor_api',
  ingested_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint anchor_transactions_anchor_tx_unique
    unique (anchor_id, anchor_transaction_id)
);

comment on table public.anchor_transactions is
  'Normalized anchor off-ramp transaction status (SEP-24/31 GET /transactions) and settlement statement lines, keyed on anchor transaction id and Stellar transaction hash. Issue #1062.';

comment on column public.anchor_transactions.stellar_transaction_hash is
  'Stellar transaction hash for the on-chain leg; nullable until the Stellar leg is submitted.';

comment on column public.anchor_transactions.settlement_amount is
  'Fiat amount actually settled per the anchor statement, in settlement_currency.';

-- A Stellar transaction hash must not be attributed to two different anchor
-- transactions for the same anchor (duplicate detection at ingest time).
create unique index if not exists anchor_transactions_anchor_stellar_hash_unique
  on public.anchor_transactions (anchor_id, stellar_transaction_hash)
  where stellar_transaction_hash is not null;

-- Lookup by Stellar hash across anchors (three-way join from on-chain data).
create index if not exists anchor_transactions_stellar_hash_idx
  on public.anchor_transactions (stellar_transaction_hash)
  where stellar_transaction_hash is not null;

-- Join from the internal payout ledger entry.
create index if not exists anchor_transactions_payout_ledger_entry_idx
  on public.anchor_transactions (payout_ledger_entry_id)
  where payout_ledger_entry_id is not null;

-- Per-CHW lookups (dispute workflow, funder reports).
create index if not exists anchor_transactions_chw_idx
  on public.anchor_transactions (chw_id, anchor_started_at desc)
  where chw_id is not null;

-- Daily reconciliation job: find anchor records still pending past the SLA.
create index if not exists anchor_transactions_pending_idx
  on public.anchor_transactions (anchor_id, anchor_started_at)
  where status in (
    'pending_anchor',
    'pending_stellar',
    'pending_external',
    'pending_user_transfer_start',
    'pending_user_transfer_complete',
    'pending_trust',
    'pending_user',
    'unknown'
  );

-- Statement ingestion / dedupe.
create index if not exists anchor_transactions_statement_idx
  on public.anchor_transactions (anchor_id, statement_id, statement_line_number)
  where statement_id is not null;

-- Incremental ingestion: pick up rows changed since the last run.
create index if not exists anchor_transactions_updated_at_idx
  on public.anchor_transactions (updated_at desc);

-- ---------------------------------------------------------------------------
-- Reconciliation breaks
-- ---------------------------------------------------------------------------

create table if not exists public.reconciliation_breaks (
  id uuid primary key default gen_random_uuid(),

  -- Deterministic identity of the break so re-running the job is idempotent.
  break_key text not null,

  category public.reconciliation_break_category not null,
  status public.reconciliation_break_status not null default 'open',

  -- The three legs of the reconciliation. Any of these may be null depending
  -- on the category (e.g. onchain_without_anchor_record has no anchor row).
  payout_ledger_entry_id uuid,
  stellar_transaction_hash text,
  anchor_transaction_id uuid references public.anchor_transactions (id) on delete set null,
  anchor_id text,

  -- Amounts captured at detection time, for the operator view and reports.
  ledger_amount numeric(28, 8),
  onchain_amount numeric(28, 8),
  anchor_amount numeric(28, 8),
  settlement_amount numeric(28, 8),
  settlement_currency text,
  fx_rate numeric(28, 12),
  fx_tolerance_bps integer,
  amount_delta numeric(28, 8),

  -- Ageing. `detected_at` is when the break was first observed; `age_seconds`
  -- is a generated column so the operator view can sort/filter without
  -- recomputing, and `sla_deadline_at` drives the on-call alert.
  detected_at timestamptz not null default now(),
  sla_deadline_at timestamptz,
  age_seconds bigint generated always as (
    greatest(0, floor(extract(epoch from (now() - detected_at))))::bigint
  ) stored,
  sla_breached boolean generated always as (
    sla_deadline_at is not null and now() > sla_deadline_at
  ) stored,
  alerted_at timestamptz,

  -- Assignment.
  assigned_to uuid,
  assigned_at timestamptz,
  assigned_by uuid,

  -- Resolution.
  resolved_at timestamptz,
  resolved_by uuid,
  resolution_note text,

  -- Link to the CHW dispute workflow (auto-created when a break is detected).
  chw_id uuid,
  dispute_id uuid,
  dispute_linked_at timestamptz,

  -- Job bookkeeping.
  reconciliation_run_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint reconciliation_breaks_break_key_unique unique (break_key)
);

comment on table public.reconciliation_breaks is
  'Classified three-way reconciliation breaks between the internal payout ledger, on-chain settlement and anchor off-ramp statements. Issue #1062.';

comment on column public.reconciliation_breaks.break_key is
  'Deterministic key (category + legs) so the daily job upserts instead of duplicating breaks.';

comment on column public.reconciliation_breaks.age_seconds is
  'Seconds since the break was first detected; drives ageing in the operator view.';

comment on column public.reconciliation_breaks.sla_deadline_at is
  'When this break breaches SLA; breaks past this deadline alert the payouts on-call.';

comment on column public.reconciliation_breaks.dispute_id is
  'CHW dispute automatically linked when the break was detected.';

-- Operator break view: open breaks ordered by ageing, filtered by category
-- and assignment.
create index if not exists reconciliation_breaks_open_ageing_idx
  on public.reconciliation_breaks (status, detected_at)
  where status in ('open', 'acknowledged');

create index if not exists reconciliation_breaks_category_status_idx
  on public.reconciliation_breaks (category, status, detected_at desc);

create index if not exists reconciliation_breaks_assigned_idx
  on public.reconciliation_breaks (assigned_to, status, detected_at)
  where assigned_to is not null;

create index if not exists reconciliation_breaks_unassigned_idx
  on public.reconciliation_breaks (detected_at)
  where assigned_to is null and status in ('open', 'acknowledged');

-- On-call alerting: breaks past SLA that have not yet been alerted.
create index if not exists reconciliation_breaks_sla_alert_idx
  on public.reconciliation_breaks (sla_deadline_at)
  where alerted_at is null
    and status in ('open', 'acknowledged')
    and sla_deadline_at is not null;

-- Daily job lookups by leg.
create index if not exists reconciliation_breaks_anchor_tx_idx
  on public.reconciliation_breaks (anchor_transaction_id)
  where anchor_transaction_id is not null;

create index if not exists reconciliation_breaks_stellar_hash_idx
  on public.reconciliation_breaks (stellar_transaction_hash)
  where stellar_transaction_hash is not null;

create index if not exists reconciliation_breaks_ledger_entry_idx
  on public.reconciliation_breaks (payout_ledger_entry_id)
  where payout_ledger_entry_id is not null;

-- Dispute workflow and funder reports.
create index if not exists reconciliation_breaks_chw_idx
  on public.reconciliation_breaks (chw_id, detected_at desc)
  where chw_id is not null;

create index if not exists reconciliation_breaks_dispute_idx
  on public.reconciliation_breaks (dispute_id)
  where dispute_id is not null;

-- Funder reports: breaks detected within a reporting window.
create index if not exists reconciliation_breaks_detected_at_idx
  on public.reconciliation_breaks (detected_at desc);

-- ---------------------------------------------------------------------------
-- updated_at triggers
-- ---------------------------------------------------------------------------

create or replace function public.set_anchor_reconciliation_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists anchor_transactions_set_updated_at on public.anchor_transactions;
create trigger anchor_transactions_set_updated_at
  before update on public.anchor_transactions
  for each row
  execute function public.set_anchor_reconciliation_updated_at();

drop trigger if exists reconciliation_breaks_set_updated_at on public.reconciliation_breaks;
create trigger reconciliation_breaks_set_updated_at
  before update on public.reconciliation_breaks
  for each row
  execute function public.set_anchor_reconciliation_updated_at();

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table public.anchor_transactions enable row level security;
alter table public.reconciliation_breaks enable row level security;

-- Service role (reconciliation job, ingestion) has full access.
drop policy if exists anchor_transactions_service_role_all on public.anchor_transactions;
create policy anchor_transactions_service_role_all
  on public.anchor_transactions
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists reconciliation_breaks_service_role_all on public.reconciliation_breaks;
create policy reconciliation_breaks_service_role_all
  on public.reconciliation_breaks
  for all
  to service_role
  using (true)
  with check (true);

-- Authenticated operators can read breaks; writes go through the service role
-- or dedicated RPCs.
drop policy if exists reconciliation_breaks_authenticated_read on public.reconciliation_breaks;
create policy reconciliation_breaks_authenticated_read
  on public.reconciliation_breaks
  for select
  to authenticated
  using (true);

drop policy if exists anchor_transactions_authenticated_read on public.anchor_transactions;
create policy anchor_transactions_authenticated_read
  on public.anchor_transactions
  for select
  to authenticated
  using (true);