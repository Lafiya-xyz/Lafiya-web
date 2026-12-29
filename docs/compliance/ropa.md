# Record of Processing Activities (RoPA)

> **Generated file — do not edit by hand.**
> This document is produced by `scripts/generate-ropa.mjs`, which reads the
> `pg_description` metadata written by the `comment on table` / `comment on column`
> statements in `supabase/migrations/`. Regenerate it with:
>
> ```sh
> supabase db reset
> node scripts/generate-ropa.mjs
> ```
>
> CI fails when this committed copy is stale or when a PHI-bearing table has an
> unannotated column.

## Annotation convention

Table and column comments carry a JSON object describing the processing activity:

<!-- doctest -->

```sql
comment on column public.encounters.chief_complaint is
  '{"purpose":"emergency_care","basis":"consent","retention":"account_lifetime","recipients":["care_team"]}';
```

| Field        | Required | Description                                                        |
| ------------ | -------- | ------------------------------------------------------------------ |
| `purpose`    | yes      | Why the data is processed (e.g. `emergency_care`).                 |
| `basis`      | yes      | GDPR/NDPA legal basis (e.g. `consent`, `vital_interests`).         |
| `retention`  | yes      | Retention rule key (e.g. `account_lifetime`, `7_years`).           |
| `recipients` | no       | Array of recipient categories the data may be shared with.         |

A table is treated as **PHI-bearing** when its comment contains `"phi":true`.
Every column of a PHI-bearing table must carry a valid annotation, otherwise the
CI check fails.

## Processing activities

<!-- ROPA:TABLE_START -->

_No annotated tables found. Run `supabase db reset && node scripts/generate-ropa.mjs`
against a database with the compliance migrations applied to populate this section._

<!-- ROPA:TABLE_END -->
## Processors and recipients

Source: `lib/privacy/processing-register.json`. The patient-facing data map at
`/profile/privacy/data-map` is generated from the same entries.

| Processor or recipient | Kind | Data categories | Purpose | Legal basis | Retention | Patient setting |
| --- | --- | --- | --- | --- | --- | --- |
| SMS provider (Termii, with Twilio as backup) | processor | phone_number, notification_text | sms_notifications | contract | delivery_records | /profile#notification-preferences-heading |
| Email provider | processor | email_address, notification_text | email_notifications | contract | delivery_records | /profile#notification-preferences-heading |
| Stellar network (record fingerprints only) | processor | record_fingerprint | record_attestation | consent | public_ledger | /profile |
| Responders with your card share link | recipient | fields_you_allowed | emergency_care | consent | share_expiry | /profile#privacy-controls-heading |
| Responder devices that cache emergency fields | recipient | fields_you_allowed | offline_caching | consent | device_cache | /profile#privacy-controls-heading |

