#!/usr/bin/env node
// Mutation-score ratchet (issue #1038).
//
// Reads the Stryker JSON report and checks it against mutation-ratchet.json:
//   - the overall score must be >= `break` (the ratchet value)
//   - each file in `perFileFloor` must be >= its floor
// With --update, `break` is raised to the current score (never lowered), so
// the committed value only ever goes up.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const REPORT_PATH = resolve(ROOT, "reports", "mutation", "mutation.json");
const RATCHET_PATH = resolve(ROOT, "mutation-ratchet.json");

/** Stryker's score: killed + timeout over every non-ignored mutant. */
export function scoreOf(mutants) {
  const counted = mutants.filter((m) => m.status !== "Ignored");
  if (counted.length === 0) return 100;
  const detected = counted.filter(
    (m) => m.status === "Killed" || m.status === "Timeout",
  ).length;
  return Math.floor((detected / counted.length) * 10000) / 100;
}

export function checkRatchet({ report, ratchet }) {
  const failures = [];
  const all = [];
  for (const [file, { mutants }] of Object.entries(report.files)) {
    all.push(...mutants);
    const floor = ratchet.perFileFloor?.[file];
    if (floor !== undefined) {
      const score = scoreOf(mutants);
      if (score < floor) {
        failures.push(`${file}: mutation score ${score}% < floor ${floor}%`);
      }
    }
  }
  const overall = scoreOf(all);
  if (overall < ratchet.break) {
    failures.push(
      `overall mutation score ${overall}% < ratchet ${ratchet.break}%`,
    );
  }
  return { overall, failures };
}

function main() {
  const update = process.argv.includes("--update");
  const report = JSON.parse(readFileSync(REPORT_PATH, "utf8"));
  const ratchet = JSON.parse(readFileSync(RATCHET_PATH, "utf8"));
  const { overall, failures } = checkRatchet({ report, ratchet });

  if (failures.length > 0) {
    for (const failure of failures) console.error(`::error::${failure}`);
    process.exitCode = 1;
    return;
  }

  if (update && overall > ratchet.break) {
    ratchet.break = overall;
    writeFileSync(RATCHET_PATH, `${JSON.stringify(ratchet, null, 2)}\n`);
    console.log(`mutation ratchet raised to ${overall}%`);
  } else {
    console.log(`mutation score ${overall}% meets ratchet ${ratchet.break}%`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
