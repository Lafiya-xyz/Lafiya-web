// Mutation testing for security-critical modules (issue #1038).
//
// Weakened guards (">=" -> ">", dropped revocation checks, early `return true`)
// must fail the run, not merely execute under coverage. The `break` threshold
// is read from mutation-ratchet.json, which only ever moves upward
// (`npm run mutation:ratchet -- --update`).
import { readFileSync } from "node:fs";

const ratchet = JSON.parse(
  readFileSync(new URL("./mutation-ratchet.json", import.meta.url), "utf8"),
);

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.config.ts" },
  coverageAnalysis: "perTest",
  mutate: [
    "lib/emergency/**/*.ts",
    "lib/auth/**/*.ts",
    "lib/security/**/*.ts",
    "lib/sessions/**/*.ts",
    "proxy.ts",
    "!lib/**/*.test.ts",
    "!lib/**/*.d.ts",
  ],
  reporters: ["clear-text", "progress", "html", "json"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
  // PRs run `stryker run --incremental`, which reuses results for unchanged
  // mutants from this file; CI caches it between runs.
  incremental: false,
  incrementalFile: "reports/stryker-incremental.json",
  thresholds: {
    high: 90,
    low: 85,
    break: ratchet.break,
  },
  timeoutMS: 20000,
  concurrency: 4,
};
