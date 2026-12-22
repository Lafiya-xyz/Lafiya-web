-- Issue #1117: impersonation report -> evidence -> review -> takedown flow.
--
-- Public reporters submit a report referencing a card by public link or
-- printed code, with contact details and validated evidence. Reviewers work a
-- queue with identity evidence checks, verification history and account
-- signals; a takedown requires four-eyes approval (two distinct reviewers).
-- A takedown suspends the card, revokes capabilities, freezes related payouts
-- and notifies the holder with an appeal path.
--
-- No PHI is stored in reporter-facing columns: reporter contact is kept in a
-- separate, service-role-only table and never echoed back to the reporter.

create table public.impersonation_reports (
  id                uuid        primary key default gen_random_uuid(),
  -- Card reference: either the public card id or the printed code.
  card_id           uuid,
  printed_code      text,
  -- Reporter-supplied, free-text description. Never returned to the reporter.
  details           text        not null check (length(trim(details)) > 0),
  status            text        not null default 'submitted'
                    check (status in ('submitted', 'triaged', 'rejected', 'takedown')),
  -- Turnaround metrics: submitted -> first review, submitted -> decision.
  first_reviewed_at timestamptz,
  decided_at        timestamptz,
  created_at        timestamptz not null default now(),
  check (card_id is not null or printed_code is not null)
);

create index impersonation_reports_status_idx
  on public.impersonation_reports(status, created_at);

-- Reporter contact lives apart from the report body so it can be purged and
-- is never selected by reporter-facing code paths.
create table public.impersonation_report_contacts (
  report_id  uuid        primary key references public.impersonation_reports(id) on delete cascade,
  email      text,
  phone      text,
  created_at timestamptz not null default now(),
  check (email is not null or phone is not null)
);

-- Evidence uploads (validated/scanned artefacts). Stored by object key only;
-- the bytes live in the private evidence bucket.
create table public.impersonation_report_evidence (
  id          uuid        primary key default gen_random_uuid(),
  report_id   uuid        not null references public.impersonation_reports(id) on delete cascade,
  object_key  text        not null,
  content_type text       not null,
  byte_size   integer     not null check (byte_size > 0),
  sha256      text        not null,
  created_at  timestamptz not null default now()
);

create index impersonation_report_evidence_report_idx
  on public.impersonation_report_evidence(report_id);

-- Review decisions. Four-eyes: a takedown needs two distinct reviewers, the
-- second of whom approves the first's proposal.
create table public.impersonation_report_reviews (
  id           uuid        primary key default gen_random_uuid(),
  report_id    uuid        not null references public.impersonation_reports(id) on delete cascade,
  reviewer_id  uuid        not null references auth.users(id),
  decision     text        not null check (decision in ('approve_takedown', 'reject', 'request_info')),
  -- Identity evidence checks and account signals captured at review time.
  checks       jsonb       not null default '{}',
  notes        text,
  created_at   timestamptz not null default now()
);

create index impersonation_report_reviews_report_idx
  on public.impersonation_report_reviews(report_id, created_at);

-- Takedowns: the enforcement record. Suspension is immediate; the card's
-- offline copies pick it up at their next recheck via the suspension flag.
create table public.impersonation_takedowns (
  id             uuid        primary key default gen_random_uuid(),
  report_id      uuid        not null unique references public.impersonation_reports(id),
  card_id        uuid        not null,
  -- The two distinct reviewers whose approval satisfied four-eyes.
  proposed_by    uuid        not null references auth.users(id),
  approved_by    uuid        not null references auth.users(id),
  suspended_at   timestamptz not null default now(),
  capabilities_revoked_at timestamptz,
  payouts_frozen_at       timestamptz,
  holder_notified_at      timestamptz,
  created_at     timestamptz not null default now(),
  check (proposed_by <> approved_by)
);

-- Appeals against a takedown, with their outcome for metrics.
create table public.impersonation_takedown_appeals (
  id           uuid        primary key default gen_random_uuid(),
  takedown_id  uuid        not null references public.impersonation_takedowns(id) on delete cascade,
  appellant_id uuid        not null references auth.users(id),
  statement    text        not null check (length(trim(statement)) > 0),
  status       text        not null default 'open'
               check (status in ('open', 'upheld', 'overturned')),
  decided_by   uuid        references auth.users(id),
  decided_at   timestamptz,
  created_at   timestamptz not null default now()
);

create index impersonation_takedown_appeals_takedown_idx
  on public.impersonation_takedown_appeals(takedown_id, created_at);

-- Append-only audit trail for every abuse-flow action.
create table public.impersonation_audit_log (
  id          uuid        primary key default gen_random_uuid(),
  report_id   uuid        references public.impersonation_reports(id) on delete set null,
  actor_id    uuid        references auth.users(id),
  action      text        not null,
  metadata    jsonb       not null default '{}',
  created_at  timestamptz not null default now()
);

create index impersonation_audit_log_report_idx
  on public.impersonation_audit_log(report_id, created_at);

-- RLS: default-deny everywhere. Only the service-role client (server actions
-- and the review queue) reads or writes these tables.
alter table public.impersonation_reports enable row level security;
alter table public.impersonation_report_contacts enable row level security;
alter table public.impersonation_report_evidence enable row level security;
alter table public.impersonation_report_reviews enable row level security;
alter table public.impersonation_takedowns enable row level security;
alter table public.impersonation_takedown_appeals enable row level security;
alter table public.impersonation_audit_log enable row level security;

revoke all on public.impersonation_reports from anon, authenticated;
revoke all on public.impersonation_report_contacts from anon, authenticated;
revoke all on public.impersonation_report_evidence from anon, authenticated;
revoke all on public.impersonation_report_reviews from anon, authenticated;
revoke all on public.impersonation_takedowns from anon, authenticated;
revoke all on public.impersonation_takedown_appeals from anon, authenticated;
revoke all on public.impersonation_audit_log from anon, authenticated;

-- The audit log is append-only even for the service role.
revoke update, delete on public.impersonation_audit_log from service_role;

grant select, insert, update on public.impersonation_reports to service_role;
grant select, insert, delete on public.impersonation_report_contacts to service_role;
grant select, insert on public.impersonation_report_evidence to service_role;
grant select, insert on public.impersonation_report_reviews to service_role;
grant select, insert, update on public.impersonation_takedowns to service_role;
grant select, insert, update on public.impersonation_takedown_appeals to service_role;
grant select, insert on public.impersonation_audit_log to service_role;

-- Turnaround and appeal-outcome metrics, computed from the tables above.
create or replace view public.impersonation_report_metrics as
select
  count(*) filter (where first_reviewed_at is not null) as reviewed_reports,
  avg(extract(epoch from (first_reviewed_at - created_at)))
    filter (where first_reviewed_at is not null) as avg_seconds_to_first_review,
  avg(extract(epoch from (decided_at - created_at)))
    filter (where decided_at is not null) as avg_seconds_to_decision,
  count(*) filter (where status = 'takedown') as takedowns
from public.impersonation_reports;

create or replace view public.impersonation_appeal_metrics as
select
  count(*) as total_appeals,
  count(*) filter (where status = 'upheld') as upheld,
  count(*) filter (where status = 'overturned') as overturned,
  avg(extract(epoch from (decided_at - created_at)))
    filter (where decided_at is not null) as avg_seconds_to_outcome
from public.impersonation_takedown_appeals;

revoke all on public.impersonation_report_metrics from anon, authenticated;
revoke all on public.impersonation_appeal_metrics from anon, authenticated;
grant select on public.impersonation_report_metrics to service_role;
grant select on public.impersonation_appeal_metrics to service_role;
