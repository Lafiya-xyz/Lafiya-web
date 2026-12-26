#!/usr/bin/env node
/**
 * fidelity.mjs — compares a synthetic NDJSON dataset with the target aggregates
 * (issue #1051). Exits non-zero when any metric is outside tolerance.
 *
 * Usage:
 *   node scripts/synth/fidelity.mjs --aggregates <agg.json> --data <set.ndjson> \
 *     [--tolerance 0.02] [--as-of 2026-01-01] [--out report.json]
 *
 * Metrics:
 *   - categorical marginals: total variation distance over the target's kept cells
 *   - pairwise rates: absolute difference in chronic-condition prevalence split by
 *     allergy status, and in medication prevalence
 */
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const DEFAULT_TOLERANCE = 0.02;

const ageDecade = (dob, asOfMs) => {
  const years = (asOfMs - Date.parse(`${dob}T00:00:00Z`)) / (365.25 * 86400000);
  return Math.min(Math.floor(years / 10), 9);
};

/** Streaming accumulator: feed records one at a time, then ask for a report. */
export function createAccumulator(asOf = "2026-01-01") {
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const counts = {
    blood_group: {},
    genotype: {},
    language: {},
    age_decade: {},
    allergy_count: {},
    emergency_contacts: {},
  };
  const bump = (dim, key) => {
    counts[dim][key] = (counts[dim][key] ?? 0) + 1;
  };
  const pair = { allergy: { n: 0, with_chronic: 0 }, no_allergy: { n: 0, with_chronic: 0 } };
  const med = { n: 0, with_medication: 0 };
  let rows = 0;

  return {
    add(r) {
      rows++;
      bump("blood_group", r.blood_group);
      bump("genotype", r.genotype);
      bump("language", r.language ?? "unknown");
      if (r.date_of_birth) bump("age_decade", String(ageDecade(r.date_of_birth, asOfMs)));
      bump("allergy_count", String(Math.min(r.allergies.length, 4)));
      bump("emergency_contacts", String(Math.min(r.emergency_contacts.length, 3)));
      const group = pair[r.allergies.length > 0 ? "allergy" : "no_allergy"];
      group.n++;
      if (r.chronic_conditions.length > 0) group.with_chronic++;
      med.n++;
      if (r.medications.length > 0) med.with_medication++;
    },
    report(aggregates, tolerance = DEFAULT_TOLERANCE) {
      const dims = {};
      let pass = true;
      for (const [dim, targetCells] of Object.entries(aggregates.dims)) {
        const keys = Object.keys(targetCells);
        const targetTotal = keys.reduce((s, k) => s + targetCells[k], 0);
        const synthTotal = keys.reduce((s, k) => s + (counts[dim]?.[k] ?? 0), 0);
        let tv = 0;
        for (const k of keys) {
          const p = targetCells[k] / targetTotal;
          const q = synthTotal === 0 ? 0 : (counts[dim]?.[k] ?? 0) / synthTotal;
          tv += Math.abs(p - q);
        }
        tv /= 2;
        const unexpected = Object.keys(counts[dim] ?? {}).filter((k) => !(k in targetCells));
        const ok = tv <= tolerance && unexpected.length === 0;
        pass &&= ok;
        dims[dim] = { total_variation: round(tv), unexpected_cells: unexpected, ok };
      }

      const rates = {};
      const compareRate = (name, target, synth) => {
        const diff = Math.abs(target - synth);
        const ok = diff <= tolerance;
        pass &&= ok;
        rates[name] = { target: round(target), synthetic: round(synth), abs_diff: round(diff), ok };
      };
      for (const group of ["allergy", "no_allergy"]) {
        const t = aggregates.chronic_given_allergy?.[group];
        if (!t) continue;
        compareRate(`chronic_given_${group}`, t.with_chronic / t.n, pair[group].n ? pair[group].with_chronic / pair[group].n : 0);
      }
      if (aggregates.medication) {
        const t = aggregates.medication;
        compareRate("medication", t.with_medication / t.n, med.n ? med.with_medication / med.n : 0);
      }

      return { rows, tolerance, pass, dims, rates };
    },
  };
}

const round = (x) => Math.round(x * 10000) / 10000;

export async function fidelityFromFile({ aggregatesPath, dataPath, tolerance, asOf }) {
  const aggregates = JSON.parse(await readFile(aggregatesPath, "utf-8"));
  const acc = createAccumulator(asOf);
  const lines = createInterface({ input: createReadStream(dataPath), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim()) acc.add(JSON.parse(line));
  }
  return acc.report(aggregates, tolerance);
}

async function main(argv) {
  const args = Object.fromEntries(
    argv.reduce((acc, arg, i, all) => {
      if (arg.startsWith("--")) acc.push([arg.slice(2), all[i + 1]]);
      return acc;
    }, []),
  );
  if (!args.aggregates || !args.data) {
    throw new Error("usage: fidelity.mjs --aggregates <file> --data <ndjson> [--tolerance 0.02] [--as-of YYYY-MM-DD] [--out file]");
  }
  const report = await fidelityFromFile({
    aggregatesPath: args.aggregates,
    dataPath: args.data,
    tolerance: args.tolerance ? Number(args.tolerance) : DEFAULT_TOLERANCE,
    asOf: args["as-of"] ?? "2026-01-01",
  });
  const text = JSON.stringify(report, null, 2);
  if (args.out) await writeFile(args.out, text + "\n");
  console.log(text);
  if (!report.pass) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
