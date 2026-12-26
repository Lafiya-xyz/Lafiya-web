import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import noWildcardPhiSelect from "./eslint-rules/no-wildcard-phi-select.js";
import noHardcodedJurisdiction from "./eslint-rules/no-hardcoded-jurisdiction.js";
import mutationActionsOnly from "./eslint-rules/mutation-actions-only.js";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Issue #370: genuine logging needs go through lib/logging/logger.ts,
    // not a raw console call — a stray console.log/debug left over from a
    // debugging session won't be captured by whatever log
    // aggregation/monitoring the logger is wired up to. console.warn/error
    // are still allowed for legitimate low-level/startup diagnostics that
    // run before the logger itself is available.
    rules: {
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  {
    // Issue #586: application and library code must emit structured events
    // through lib/logging/logger.ts so every log conforms to the PHI-safe
    // schema. Forbid console.* entirely in app/ and lib/ (no warn/error
    // escape hatch) so free-form messages can't bypass the schema.
    files: ["app/**/*.{ts,tsx,js,jsx,mjs,cjs}", "lib/**/*.{ts,tsx,js,jsx,mjs,cjs}"],
    rules: {
      "no-console": "error",
    },
  },
  {
    // Issue #1021: converted domain modules throw DomainError from lib/errors/
    // so every failure carries a stable, catalogued code. Tests are exempt.
    files: [
      "lib/emergency/**/*.{ts,tsx}",
      "lib/account/**/*.{ts,tsx}",
      "lib/notifications/**/*.{ts,tsx}",
    ],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ThrowStatement > NewExpression[callee.name='Error']",
          message:
            "Throw a DomainError from lib/errors/ with a catalogued code instead of `new Error(...)` (Issue #1021).",
        },
      ],
    },
  },
  {
    // The logger's own console.log call is the intended sink, not a leftover.
    files: ["lib/logging/logger.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    // Issue #612: forbid wildcard selects on PHI-bearing Supabase tables.
    // The PHI table list is configurable and should be kept in sync with the
    // RoPA annotations.
    files: ["**/*.{js,jsx,ts,tsx,mjs,cjs}"],
    plugins: {
      local: {
        rules: {
          "no-wildcard-phi-select": noWildcardPhiSelect,
          "mutation-actions-only": mutationActionsOnly,
        },
      },
    },
    rules: {
      "local/no-wildcard-phi-select": [
        "error",
        {
          phiTables: ["profiles", "record_revisions", "profile_secrets"],
        },
      ],
      // Issue #1022: app/**/actions.ts exports only defineMutation results.
      "local/mutation-actions-only": "error",
    },
  },
  {
    // Issue #1055: freshness and expiry decisions must go through the Clock
    // abstraction so ledger close time, server time and Postgres now() can be
    // reconciled with an explicit skew budget. Raw Date.now() calls in these
    // modules bypass that authority and cause UI/audit disagreement.
    files: ["lib/attestation/**/*.{ts,tsx,js,jsx,mjs,cjs}", "lib/stellar/**/*.{ts,tsx,js,jsx,mjs,cjs}"],
    ignores: ["**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message:
            "Do not call Date.now() directly (Issue #1055). Use the Clock abstraction so freshness/expiry decisions share one time authority.",
        },
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message:
            "Do not construct a bare new Date() for time reads (Issue #1055). Use the Clock abstraction.",
        },
      ],
    },
  },
  {
    // Issue #880: keep @stellar/stellar-sdk out of the public card hot path.
    // The card route uses the minimal codec in lib/stellar/soroban-lite.ts;
    // the full SDK stays available to CHW / payout / SEP-10 code.
    files: [
      "app/(public)/card/**/*.{ts,tsx}",
      "lib/stellar/attestation.ts",
      "lib/stellar/soroban-lite.ts",
      "lib/stellar/verification-indexer/trust-state.ts",
      "lib/http/dispatchers.ts",
    ],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@stellar/stellar-sdk",
              message:
                "The card route must not import the Stellar SDK (Issue #880). Use lib/stellar/soroban-lite.ts.",
            },
          ],
          patterns: [{ group: ["@stellar/stellar-sdk/*"], message: "See Issue #880." }],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Raw browser assets: the offline service worker (public/sw.js) and its
    // shared helper (public/offline-cache-helpers.js) use Worker/DOM globals
    // and ES-module syntax that the Next TypeScript lint rules shouldn't
    // analyse. They are exercised by their own unit tests instead.
    "public/**",
  ]),
]);

export default eslintConfig;
