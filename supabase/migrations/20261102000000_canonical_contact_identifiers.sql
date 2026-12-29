-- Issue #1091: canonicalize emails and phone numbers at the database layer.
--
-- Emails: NFKC-normalized, trimmed, domain lowercased, local part lowercased
-- by default (configurable via public.canonical_email_local_part_policy()).
-- Phones: digits-only E.164 with Nigerian (234) defaults for local 0-prefixed
-- numbers and 00-prefixed international dialling.
--
-- Both functions are pure and idempotent: canonicalize(canonicalize(x)) = x.
-- They return null for values that cannot be canonicalized, so callers can
-- treat "unparseable" as "no canonical identifier".

-- Configurable local-part policy: 'lowercase' (default) or 'preserve'.
create or replace function public.canonical_email_local_part_policy()
returns text
language sql
immutable
as $$
  select coalesce(
    nullif(current_setting('lafiya.email_local_part_policy', true), ''),
    'lowercase'
  );
$$;

create or replace function public.canonicalize_email(p_email text)
returns text
language plpgsql
immutable
as $$
declare
  v_norm text;
  v_at   integer;
  v_local text;
  v_domain text;
begin
  if p_email is null then
    return null;
  end if;

  -- NFKC folds compatibility forms (full-width, ligatures) to canonical ones.
  v_norm := btrim(normalize(p_email, NFKC));
  if v_norm = '' then
    return null;
  end if;

  v_at := strpos(v_norm, '@');
  if v_at = 0 or v_at = 1 or v_at = char_length(v_norm) then
    return null;
  end if;

  v_local  := substr(v_norm, 1, v_at - 1);
  v_domain := lower(substr(v_norm, v_at + 1));

  if public.canonical_email_local_part_policy() = 'lowercase' then
    v_local := lower(v_local);
  end if;

  if v_local = '' or v_domain = '' or strpos(v_domain, '@') > 0 then
    return null;
  end if;

  return v_local || '@' || v_domain;
end;
$$;

create or replace function public.canonicalize_phone(
  p_phone text,
  p_default_country_code text default '234'
)
returns text
language plpgsql
immutable
as $$
declare
  v_digits text;
  v_cc     text := coalesce(nullif(p_default_country_code, ''), '234');
begin
  if p_phone is null then
    return null;
  end if;

  v_digits := regexp_replace(normalize(p_phone, NFKC), '[^0-9]', '', 'g');
  if v_digits = '' then
    return null;
  end if;

  -- 00-prefixed international dialling -> strip the trunk prefix.
  if left(v_digits, 2) = '00' then
    v_digits := substr(v_digits, 3);
  end if;

  -- Nigerian local form: 0 + 10 digits -> 234 + 10 digits.
  if v_cc = '234' and char_length(v_digits) = 11 and left(v_digits, 1) = '0' then
    v_digits := '234' || substr(v_digits, 2);
  end if;

  if char_length(v_digits) < 8 or char_length(v_digits) > 15 then
    return null;
  end if;

  return '+' || v_digits;
end;
$$;

-- Format check constraints on the columns that hold contact identifiers.
alter table public.verification_requests
  add constraint verification_requests_contact_phone_e164
  check (
    contact_phone is null
    or contact_phone ~ '^\+[1-9][0-9]{7,14}$'
  );

-- Canonical columns + unique indexes where uniqueness applies.
alter table public.profiles
  add column if not exists canonical_phone text;

create unique index if not exists profiles_canonical_phone_key
  on public.profiles (canonical_phone)
  where canonical_phone is not null;

-- Backfill: canonicalize existing values, then report duplicates for manual
-- merge rather than failing the migration.
update public.verification_requests
   set contact_phone = public.canonicalize_phone(contact_phone)
 where contact_phone is not null
   and public.canonicalize_phone(contact_phone) is not null
   and contact_phone <> public.canonicalize_phone(contact_phone);

create or replace function public.report_contact_identifier_duplicates()
returns table (
  identifier_kind text,
  canonical_value text,
  duplicate_count bigint
)
language sql
stable
as $$
  select 'phone'::text,
         public.canonicalize_phone(contact_phone),
         count(*)
    from public.verification_requests
   where contact_phone is not null
   group by 2
  having count(*) > 1
  union all
  select 'email'::text,
         public.canonicalize_email(email),
         count(*)
    from auth.users
   where email is not null
   group by 2
  having count(*) > 1;
$$;

-- Route the email lookup through the canonical form (issue #1091).
create or replace function public.find_user_id_by_email(p_email text)
returns uuid language sql stable security definer set search_path = '' as $$
  select id from auth.users
   where public.canonicalize_email(email) = public.canonicalize_email(p_email)
   limit 1;
$$;

comment on function public.report_contact_identifier_duplicates() is
  'Issue #1091: lists canonical phone/email values that collide across rows so they can be merged manually before a unique index is enforced.';
