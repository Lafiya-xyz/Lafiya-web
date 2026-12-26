#!/usr/bin/env node
/**
 * generate.mjs — synthetic staging dataset generator (issue #1051).
 *
 * The ONLY data input is an aggregate document produced by aggregates.sql
 * (counts with small-cell suppression). No patient rows are ever read, so no
 * real record can appear in the output.
 *
 * Usage:
 *   node scripts/synth/generate.mjs --aggregates <agg.json> --rows 1000000 \
 *     --format ndjson|sql [--seed 1] [--as-of 2026-01-01] [--out <file>]
 */
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import {
  ALLERGIES,
  CHRONIC_CONDITIONS,
  CONTACT_RELATIONSHIPS,
  MEDICATIONS,
  NAMES,
} from "./vocab.mjs";

export const MIN_CELL = 10;
const REQUIRED_DIMS = ["blood_group", "genotype", "language", "age_decade", "allergy_count", "emergency_contacts"];

/** Throws if the aggregate document could leak a small cell. */
export function validateAggregates(agg) {
  if (!agg || typeof agg !== "object") throw new Error("aggregates must be an object");
  if (!Number.isInteger(agg.k) || agg.k < MIN_CELL) {
    throw new Error(`aggregates.k must be an integer >= ${MIN_CELL}`);
  }
  for (const dim of REQUIRED_DIMS) {
    const cells = agg.dims?.[dim];
    if (!cells || Object.keys(cells).length === 0) throw new Error(`missing dimension: ${dim}`);
    for (const [key, n] of Object.entries(cells)) {
      if (!Number.isInteger(n) || n < agg.k) throw new Error(`cell ${dim}=${key} below k=${agg.k}`);
    }
  }
  for (const [group, stats] of Object.entries(agg.chronic_given_allergy ?? {})) {
    if (stats.n < agg.k) throw new Error(`pair group ${group} below k=${agg.k}`);
  }
  if (agg.medication && agg.medication.n < agg.k) throw new Error(`medication group below k=${agg.k}`);
  return agg;
}

/** mulberry32: small deterministic PRNG, so the same seed reproduces the same dataset. */
export function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickWeighted(rng, counts) {
  const entries = Object.entries(counts);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  let r = rng() * total;
  for (const [key, n] of entries) {
    r -= n;
    if (r < 0) return key;
  }
  return entries[entries.length - 1][0];
}

function pickUniform(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function digits(rng, count) {
  let out = "";
  for (let i = 0; i < count; i++) out += Math.floor(rng() * 10);
  return out;
}

function uuidV4(rng) {
  const hex = Array.from({ length: 16 }, () => Math.floor(rng() * 256));
  hex[6] = (hex[6] & 0x0f) | 0x40;
  hex[8] = (hex[8] & 0x3f) | 0x80;
  const h = hex.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Deterministic per-index user id, so re-running with the same seed is reproducible. */
function userIdFor(index) {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

/**
 * Yields `rows` synthetic patient records sampled from `aggregates`.
 * Pure function of (aggregates, rows, seed, asOf).
 */
export function* generateRecords({ aggregates, rows, seed = 1, asOf = "2026-01-01" }) {
  const agg = validateAggregates(aggregates);
  const rng = makeRng(seed);
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const chronicRate = (group) => {
    const stats = agg.chronic_given_allergy?.[group];
    return stats ? stats.with_chronic / stats.n : 0;
  };

  for (let index = 1; index <= rows; index++) {
    const language = pickWeighted(rng, agg.dims.language);
    const names = NAMES[language] ?? NAMES.en;
    const name = `${pickUniform(rng, names.given)} ${pickUniform(rng, names.family)}`;

    const decade = Number(pickWeighted(rng, agg.dims.age_decade));
    // Fractional age keeps the patient inside the sampled decade (no day-jitter spill-over).
    const ageYears = decade * 10 + rng() * 10;
    const dobDays = Math.floor(ageYears * 365.25);
    const dob = new Date(asOfMs - dobDays * 86400000).toISOString().slice(0, 10);

    // Draw `allergyN` distinct allergies (partial Fisher-Yates on a fresh copy).
    const allergyN = Number(pickWeighted(rng, agg.dims.allergy_count));
    const pool = [...ALLERGIES];
    const allergies = [];
    for (let i = 0; i < Math.min(allergyN, pool.length); i++) {
      const j = i + Math.floor(rng() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
      allergies.push(pool[i]);
    }

    const hasChronic = rng() < chronicRate(allergyN > 0 ? "allergy" : "no_allergy");
    const chronic = hasChronic ? [pickUniform(rng, CHRONIC_CONDITIONS)] : [];

    const medRate = agg.medication ? agg.medication.with_medication / agg.medication.n : 0;
    const medications = rng() < medRate ? [pickUniform(rng, MEDICATIONS)] : [];

    const contactN = Number(pickWeighted(rng, agg.dims.emergency_contacts));
    const contacts = Array.from({ length: contactN }, () => ({
      name: `${pickUniform(rng, names.given)} ${pickUniform(rng, names.family)}`,
      phone: `+2340${digits(rng, 8)}`,
      relationship: pickUniform(rng, CONTACT_RELATIONSHIPS),
    }));

    const bloodGroup = pickWeighted(rng, agg.dims.blood_group);
    const genotype = pickWeighted(rng, agg.dims.genotype);

    yield {
      index,
      user_id: userIdFor(index),
      email: `loadtest-${index}@lafiya.test`,
      card_public_id: uuidV4(rng),
      name,
      date_of_birth: dob,
      blood_group: bloodGroup,
      genotype,
      allergies,
      medications,
      chronic_conditions: chronic,
      emergency_contacts: contacts,
      language: language === "unknown" ? null : language,
    };
  }
}

const sqlStr = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
const sqlTextArray = (arr) => (arr.length === 0 ? "'{}'::text[]" : `ARRAY[${arr.map(sqlStr).join(", ")}]::text[]`);

/** Renders a batch of records as SQL. Assumes `:'pw'` is set via \gset in the header. */
export function renderSqlBatch(records) {
  const authRows = records.map((r) =>
    `('00000000-0000-0000-0000-000000000000', ${sqlStr(r.user_id)}, 'authenticated', 'authenticated', ${sqlStr(r.email)}, :'pw', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', '', '', '')`,
  );
  const identityRows = records.map((r) =>
    `(gen_random_uuid(), ${sqlStr(r.user_id)}, ${sqlStr(r.user_id)}, jsonb_build_object('sub', ${sqlStr(r.user_id)}, 'email', ${sqlStr(r.email)}, 'email_verified', true, 'phone_verified', false), 'email', now(), now(), now())`,
  );
  const profileRows = records.map((r) =>
    `(${sqlStr(r.user_id)}, ${sqlStr(r.card_public_id)}, ${sqlStr(r.name)}, ${r.date_of_birth ? `${sqlStr(r.date_of_birth)}::date` : "NULL"}, ${sqlStr(r.blood_group)}::public.blood_group_enum, ${sqlStr(r.genotype)}::public.genotype_enum, ${sqlTextArray(r.allergies)}, ${sqlTextArray(r.medications)}, ${sqlTextArray(r.chronic_conditions)}, ${sqlStr(JSON.stringify(r.emergency_contacts))}::jsonb, ${sqlStr(r.language)})`,
  );
  const consentRows = records.map(
    (r) => `(${sqlStr(r.user_id)}, 'emergency_public_disclosure', 1, 'acknowledged', gen_random_uuid())`,
  );
  return [
    `INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change, email_change_token_current, reauthentication_token) VALUES\n${authRows.join(",\n")}\nON CONFLICT (id) DO NOTHING;`,
    `INSERT INTO auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) VALUES\n${identityRows.join(",\n")}\nON CONFLICT DO NOTHING;`,
    `INSERT INTO public.profiles (user_id, card_public_id, name, date_of_birth, blood_group, genotype, allergies, medications, chronic_conditions, emergency_contacts, language) VALUES\n${profileRows.join(",\n")}\nON CONFLICT (user_id) DO NOTHING;`,
    `INSERT INTO public.consent_events (user_id, purpose, purpose_version, action, idempotency_key) VALUES\n${consentRows.join(",\n")};`,
  ].join("\n\n") + "\n";
}

export const SQL_HEADER = `-- Synthetic load-test seed generated by scripts/synth/generate.mjs. Do not edit.
-- Contains no real patient data (see docs/synth-dataset.md).
\\set ON_ERROR_STOP on
SELECT crypt('loadtest-password', gen_salt('bf')) AS pw \\gset
`;

export const SQL_FOOTER = `\\copy (SELECT card_public_id FROM public.profiles WHERE user_id IN (SELECT id FROM auth.users WHERE email LIKE 'loadtest-%@lafiya.test')) TO 'loadtest/card_ids.txt'
`;

const BATCH = 1000;

function* batches(iterable, size) {
  let buf = [];
  for (const item of iterable) {
    buf.push(item);
    if (buf.length === size) {
      yield buf;
      buf = [];
    }
  }
  if (buf.length) yield buf;
}

/** Renders the full output text for small sizes (tests). Large outputs should stream via main(). */
export function renderSeed({ aggregates, rows, seed, asOf, format = "ndjson" }) {
  const parts = [];
  if (format === "sql") parts.push(SQL_HEADER);
  for (const batch of batches(generateRecords({ aggregates, rows, seed, asOf }), BATCH)) {
    parts.push(format === "sql" ? renderSqlBatch(batch) : batch.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  if (format === "sql") parts.push(SQL_FOOTER);
  return parts.join("");
}

async function writeAll(stream, text) {
  if (!stream.write(text)) await once(stream, "drain");
}

async function main(argv) {
  const args = Object.fromEntries(
    argv.reduce((acc, arg, i, all) => {
      if (arg.startsWith("--")) acc.push([arg.slice(2), all[i + 1]]);
      return acc;
    }, []),
  );
  if (!args.aggregates || !args.rows) {
    throw new Error("usage: generate.mjs --aggregates <file> --rows <n> [--format ndjson|sql] [--seed n] [--as-of YYYY-MM-DD] [--out file]");
  }
  const format = args.format ?? "ndjson";
  if (format !== "ndjson" && format !== "sql") throw new Error(`unknown format: ${format}`);
  const aggregates = JSON.parse(await readFile(args.aggregates, "utf-8"));
  const rows = Number(args.rows);
  if (!Number.isInteger(rows) || rows < 1) throw new Error("--rows must be a positive integer");

  const stream = args.out ? createWriteStream(args.out) : process.stdout;
  if (format === "sql") await writeAll(stream, SQL_HEADER);
  for (const batch of batches(
    generateRecords({ aggregates, rows, seed: Number(args.seed ?? 1), asOf: args["as-of"] ?? "2026-01-01" }),
    BATCH,
  )) {
    await writeAll(stream, format === "sql" ? renderSqlBatch(batch) : batch.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  if (format === "sql") await writeAll(stream, SQL_FOOTER);
  if (args.out) {
    stream.end();
    await once(stream, "finish");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
