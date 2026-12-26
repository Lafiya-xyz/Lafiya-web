-- Wake the outbox dispatcher with LISTEN/NOTIFY (issue #1076).
--
-- Every insert into public.outbox emits a NOTIFY on the `outbox_new` channel
-- inside the inserting transaction, so the notification is delivered only if
-- the transaction commits.  The dispatcher keeps its existing poll as a
-- longer-interval fallback: if no listener is running, or the listener dies,
-- the poll still drains the queue and no event is lost.
--
-- The payload is intentionally tiny (the row id) so bursts coalesce in the
-- listener and no PHI or capability token ever leaves the database.

create or replace function public.notify_outbox_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('outbox_new', new.id::text);
  return new;
end;
$$;

revoke all on function public.notify_outbox_insert() from public;

drop trigger if exists outbox_notify_insert on public.outbox;

create trigger outbox_notify_insert
  after insert on public.outbox
  for each row
  execute function public.notify_outbox_insert();

comment on function public.notify_outbox_insert() is
  'Issue #1076: pg_notify(outbox_new, id) on outbox insert so the dispatcher '
  'wakes promptly; the scheduled poll remains the fallback.';
