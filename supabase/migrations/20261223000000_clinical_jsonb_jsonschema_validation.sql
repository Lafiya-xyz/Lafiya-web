-- Issue #1093: validate JSONB clinical columns against the published JSON
-- Schemas in contracts/ using pg_jsonschema.
--
-- The schemas are generated at build time by scripts/generate-clinical-schemas.mjs
-- from the Zod/contract definitions (lib/validation/profile.ts,
-- lib/records/canonicalization.ts, packages/protocol/src/types.ts) and are
-- checked for drift in CI (npm run schemas:check). The generated SQL below is
-- the single source of truth for the check constraints; regenerate it with
-- `npm run schemas:generate` rather than editing the literals by hand.

create extension if not exists pg_jsonschema;

-- ── profiles.emergency_contacts ──────────────────────────────────────────────
-- Array of {name, phone, relationship} (lib/validation/profile.ts
-- emergencyContactSchema), bounded to 3 entries by the existing
-- emergency_contacts_is_bounded_array constraint.
alter table public.profiles
  drop constraint if exists profiles_emergency_contacts_schema;

alter table public.profiles
  add constraint profiles_emergency_contacts_schema check (
    jsonb_matches_schema(
      '{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "array",
        "maxItems": 3,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": ["name", "phone", "relationship"],
          "properties": {
            "name": { "type": "string", "minLength": 1, "maxLength": 100 },
            "phone": { "type": "string", "minLength": 1, "maxLength": 30 },
            "relationship": { "type": "string", "minLength": 1, "maxLength": 50 }
          }
        }
      }'::json,
      emergency_contacts
    )
  );

-- ── record_revisions.emergency_data ──────────────────────────────────────────
-- EmergencyRecordData (lib/records/canonicalization.ts).
alter table public.record_revisions
  drop constraint if exists record_revisions_emergency_data_schema;

alter table public.record_revisions
  add constraint record_revisions_emergency_data_schema check (
    jsonb_matches_schema(
      '{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": [
          "name", "date_of_birth", "photo_url", "language", "blood_group",
          "genotype", "allergies", "medications", "chronic_conditions",
          "emergency_contacts"
        ],
        "properties": {
          "name": { "type": "string", "minLength": 1 },
          "date_of_birth": { "type": ["string", "null"] },
          "photo_url": { "type": ["string", "null"] },
          "language": { "type": ["string", "null"] },
          "blood_group": {
            "type": "string",
            "enum": ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "unknown"]
          },
          "genotype": {
            "type": "string",
            "enum": ["AA", "AS", "SS", "SC", "AC", "unknown"]
          },
          "allergies": { "type": "array", "items": { "type": "string" } },
          "medications": { "type": "array", "items": { "type": "string" } },
          "chronic_conditions": { "type": "array", "items": { "type": "string" } },
          "emergency_contacts": {
            "type": "array",
            "maxItems": 3,
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["name", "phone", "relationship"],
              "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 100 },
                "phone": { "type": "string", "minLength": 1, "maxLength": 30 },
                "relationship": { "type": "string", "minLength": 1, "maxLength": 50 }
              }
            }
          }
        }
      }'::json,
      emergency_data
    )
  );

-- ── record_revisions.disclosure_policy / profiles.disclosure_policy ──────────
-- DisclosurePolicy (lib/records/canonicalization.ts).
alter table public.record_revisions
  drop constraint if exists record_revisions_disclosure_policy_schema;

alter table public.record_revisions
  add constraint record_revisions_disclosure_policy_schema check (
    jsonb_matches_schema(
      '{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["version", "fields"],
        "properties": {
          "version": { "type": "integer", "const": 1 },
          "fields": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name", "date_of_birth", "age", "photo_url", "language",
              "blood_group", "genotype", "allergies", "medications",
              "chronic_conditions", "emergency_contacts"
            ],
            "properties": {
              "name": { "type": "boolean" },
              "date_of_birth": { "type": "boolean" },
              "age": { "type": "boolean" },
              "photo_url": { "type": "boolean" },
              "language": { "type": "boolean" },
              "blood_group": { "type": "boolean" },
              "genotype": { "type": "boolean" },
              "allergies": { "type": "boolean" },
              "medications": { "type": "boolean" },
              "chronic_conditions": { "type": "boolean" },
              "emergency_contacts": { "type": "boolean" }
            }
          }
        }
      }'::json,
      disclosure_policy
    )
  );

alter table public.profiles
  drop constraint if exists profiles_disclosure_policy_schema;

alter table public.profiles
  add constraint profiles_disclosure_policy_schema check (
    jsonb_matches_schema(
      '{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["version", "fields"],
        "properties": {
          "version": { "type": "integer", "const": 1 },
          "fields": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "name", "date_of_birth", "age", "photo_url", "language",
              "blood_group", "genotype", "allergies", "medications",
              "chronic_conditions", "emergency_contacts"
            ],
            "properties": {
              "name": { "type": "boolean" },
              "date_of_birth": { "type": "boolean" },
              "age": { "type": "boolean" },
              "photo_url": { "type": "boolean" },
              "language": { "type": "boolean" },
              "blood_group": { "type": "boolean" },
              "genotype": { "type": "boolean" },
              "allergies": { "type": "boolean" },
              "medications": { "type": "boolean" },
              "chronic_conditions": { "type": "boolean" },
              "emergency_contacts": { "type": "boolean" }
            }
          }
        }
      }'::json,
      disclosure_policy
    )
  );

-- ── record_revisions.provenance ──────────────────────────────────────────────
-- Map of field name -> data_provenance enum value; defaults to '{}'.
alter table public.record_revisions
  drop constraint if exists record_revisions_provenance_schema;

alter table public.record_revisions
  add constraint record_revisions_provenance_schema check (
    jsonb_matches_schema(
      '{
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": {
          "type": "string",
          "enum": ["absent", "unknown", "patient_reported", "clinician_verified"]
        }
      }'::json,
      provenance
    )
  );
