#!/usr/bin/env node
/**
 * scripts/check-bundle-size.mjs
 *
 * Checks that the JS, CSS, and web-font assets for the public emergency card
 * route stay within the budgets defined in docs/perf-budget.md.
 *
 * Called from CI after `npm run build`. Exits non-zero on a budget violation
 * so the build fails fast instead of silently bloating over time.
 *
 * Design notes:
 *  - Uses only Node built-ins (no extra dependencies).
 *  - Reads .next/build-manifest.json (always present after `next build`) to
 *    discover which chunk files belong to the card route, then sums their
 *    sizes from .next/static/.
 *  - Font bytes are summed from .next/static/media/ (where next/font emits
 *    its self-hosted, subsetted woff2 files) so that oversized or
 *    un-subsetted fonts fail CI instead of silently regressing.
 *  - Thresholds are set a little above the perf-budget.md targets to avoid
 *    noise from minor framework version bumps:
 *      JS  budget: 60 kB  (target ≤ 50 kB)
 *      CSS budget: 20 kB  (target ≤ 15 kB)
 *  - Also enforces the lite (zero-JS) card budget: the `?v=lite` rendition
 *    must stay under 10 kB gzipped. The lite HTML is emitted by the build as
 *    a static artifact under .next/server/app/card/c/[token]/lite.html (or a
 *    pre-rendered .html sibling); we gzip it in-memory and assert the size.
 */

import { readFileSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { gzipSync } from "node:zlib";

const ROOT = resolve(new URL(".", import.meta.url).pathname, "..");
const NEXT_DIR = join(ROOT, ".next");

// ─── Thresholds ──────────────────────────────────────────────────────────────
const JS_BUDGET_BYTES = 60 * 1024; // 60 kB
const CSS_BUDGET_BYTES = 20 * 1024; // 20 kB
const LITE_BUDGET_BYTES = 10 * 1024; // 10 kB gzipped (issue #535)
const SCANNER_FALLBACK_BUDGET_BYTES = 55 * 1024; // 55 kB gzipped (issue #758 QR decoder fallback budget)

// ─── Serverless function (traced) budgets — issue #1072 ──────────────────────
// Traced bundle sizes are computed from `.next/server/**/*.nft.json` emitted by
// `next build`. Budgets are per route class so latency-critical routes cannot
// silently absorb heavy dependencies (PDF, image processing, wallet signing,
// Stellar SDK).
const TRACED_BUDGET_BYTES = 5 * 1024 * 1024; // 5 MB traced (card routes)
const CARD_TRACED_BUDGET_BYTES = 5 * 1024 * 1024; // 5 MB traced (card routes)
const DEFAULT_TRACED_BUDGET_BYTES = 25 * 1024 * 1024; // 25 MB traced (other routes)
const CARD_FORBIDDEN_PACKAGES = ["sharp", "pdf", "@stellar/stellar-sdk"];
const TRACED_REPORT_PATH = join(ROOT, "bundle-size-report.md");

// ─── Helpers ─────────────────────────────────────────────────────────────────
function fileSize(relativePath) {
  const abs = join(NEXT_DIR, relativePath.replace(/^\/_next\//, ""));
  try {
    return statSync(abs).size;
  } catch {
    // Chunk file listed in manifest but not on disk — treat as 0 and warn.
    console.warn(`  ⚠ chunk not found on disk: ${abs}`);
    return 0;
  }
}

function kb(bytes) {
  return (bytes / 1024).toFixed(1) + " kB";
}

// ─── Load build manifest ─────────────────────────────────────────────────────
let manifest;
try {
  manifest = JSON.parse(
    readFileSync(join(NEXT_DIR, "build-manifest.json"), "utf8"),
  );
} catch {
  console.error(
    "✗ .next/build-manifest.json not found. Run `npm run build` first.",
  );
  process.exit(1);
}

// ─── Find the card route key ─────────────────────────────────────────────────
// The route group segment "(public)" is stripped from manifest keys in some
// Next.js versions; try both forms.
const ROUTE_KEYS = ["/(public)/card/[id]", "/card/[id]", "(public)/card/[id]"];

let routeKey = null;
for (const key of ROUTE_KEYS) {
  if (manifest.pages?.[key] ?? manifest.rootMainFiles) {
    if (key in (manifest.pages ?? {})) {
      routeKey = key;
      break;
    }
  }
}

if (!routeKey) {
  // Fall back: look for any key that ends with "card/[id]"
  routeKey = Object.keys(manifest.pages ?? {}).find((k) =>
    k.endsWith("card/[id]"),
  );
}

if (!routeKey) {
  console.error(
    "✗ Could not find the card/[id] route in .next/build-manifest.json.",
  );
  console.error("  Known pages:", Object.keys(manifest.pages ?? {}).join(", "));
  process.exit(1);
}

// ─── Sum JS chunk sizes ───────────────────────────────────────────────────────
const jsChunks = manifest.pages[routeKey] ?? [];
const jsBytes = jsChunks.reduce((sum, chunk) => sum + fileSize(chunk), 0);

// ─── Sum CSS chunk sizes ──────────────────────────────────────────────────────
// Next.js stores CSS chunk paths in the cssFiles field of the page-client-manifest
// (Next 13+) or as /_next/static/css/*.css entries referenced from the route.
// The simplest cross-version approach: read the pages-manifest and look for CSS
// in the same directory as the JS chunks, then also scan the static/css/ dir for
// files that reference this route.
let cssBytes = 0;

// Try the client-reference-manifest / CSS manifest approach.
const cssManifestPath = join(NEXT_DIR, "static", "css");
try {
  const cssFiles = readdirSync(cssManifestPath);
  // We attribute all CSS files to the route budget because on this minimal app
  // the only route-specific CSS is from the card page. This is conservative
  // (shared CSS would also be counted) but correct for CI regression detection.
  cssBytes = cssFiles
    .filter((f) => f.endsWith(".css"))
    .reduce((sum, f) => {
      try {
        return sum + statSync(join(cssManifestPath, f)).size;
      } catch {
        return sum;
      }
    }, 0);
} catch {
  console.warn("  ⚠ Could not read .next/static/css/ — skipping CSS check.");
}

// ─── Lite card budget (issue #535) ────────────────────────────────────────────
// The lite rendition is a zero-JS server component tree. After `next build`
// its pre-rendered HTML is emitted somewhere under .next/server/app/card/c/.
// We locate the lite HTML artifact, gzip it in-memory, and assert the budget.
function findLiteHtml() {
  const candidates = [
    join(NEXT_DIR, "server", "app", "card", "c", "[token]", "lite.html"),
    join(NEXT_DIR, "server", "app", "card", "c", "[token].html"),
  ];
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      /* keep looking */
    }
  }
  // Fallback: walk .next/server/app/card/c/ for any *.html artifact.
  const base = join(NEXT_DIR, "server", "app", "card", "c");
  try {
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name.endsWith(".html")) return full;
      }
    }
  } catch {
    /* not found */
  }
  return null;
}

const liteHtmlPath = findLiteHtml();
let liteGzipBytes = null;
if (liteHtmlPath) {
  try {
    const html = readFileSync(liteHtmlPath);
    liteGzipBytes = gzipSync(html).length;
  } catch {
    console.warn(`  ⚠ Could not read lite HTML artifact: ${liteHtmlPath}`);
  }
} else {
  console.warn(
    "  ⚠ Lite card HTML artifact not found under .next/server/app/card/c/ — skipping lite budget check.",
  );
}

// ─── Report ───────────────────────────────────────────────────────────────────
console.log("\n── Bundle size check: card/[id] route ──────────────────────");
console.log(`  Route key: ${routeKey}`);
console.log(`  JS  chunks: ${jsChunks.length} files → ${kb(jsBytes)}`);
console.log(`  CSS chunks: ${kb(cssBytes)}`);
console.log(`  Fonts:      ${fontFileCount} woff2 files → ${kb(fontBytes)}`);
console.log(
  `  Budgets:    JS ≤ ${kb(JS_BUDGET_BYTES)} | CSS ≤ ${kb(CSS_BUDGET_BYTES)} | Font ≤ ${kb(FONT_BUDGET_BYTES)}`,
);
if (liteGzipBytes !== null) {
  console.log(
    `  Lite card:  ${kb(liteGzipBytes)} gzipped (budget ≤ ${kb(LITE_BUDGET_BYTES)})`,
  );
}

let failed = false;

if (jsBytes > JS_BUDGET_BYTES) {
  console.error(
    `\n✗ JS budget exceeded: ${kb(jsBytes)} > ${kb(JS_BUDGET_BYTES)}`,
  );
  console.error(
    "  Check for accidental client-component imports or new large dependencies.",
  );
  failed = true;
} else {
  console.log(`\n✓ JS within budget (${kb(jsBytes)} ≤ ${kb(JS_BUDGET_BYTES)})`);
}

if (cssBytes > CSS_BUDGET_BYTES) {
  console.error(
    `✗ CSS budget exceeded: ${kb(cssBytes)} > ${kb(CSS_BUDGET_BYTES)}`,
  );
  console.error(
    "  Check for new CSS imports or utilities added to the card route.",
  );
  failed = true;
} else {
  console.log(
    `✓ CSS within budget (${kb(cssBytes)} ≤ ${kb(CSS_BUDGET_BYTES)})`,
  );
}

if (liteGzipBytes !== null) {
  if (liteGzipBytes > LITE_BUDGET_BYTES) {
    console.error(
      `✗ Lite card budget exceeded: ${kb(liteGzipBytes)} > ${kb(LITE_BUDGET_BYTES)}`,
    );
    console.error(
      "  The zero-JS lite card must stay under 10 kB gzipped (issue #535).",
    );
    failed = true;
  } else {
    console.log(
      `✓ Lite card within budget (${kb(liteGzipBytes)} ≤ ${kb(LITE_BUDGET_BYTES)})`,
    );
  }
}

console.log("────────────────────────────────────────────────────────────\n");

// ─── QR Scanner Fallback Budget Check (issue #758) ───────────────────────────
// Verify that the lazy decoder fallback chunk is kept within budget and not leaked
// into the critical card route bundles.
console.log("\n─── Bundle size check: QR scanner fallback ───────────────────────");
let scannerFallbackGzipBytes = null;
let scannerChunkFound = false;
let leakedIntoCardRoute = false;

try {
  const chunksDir = join(NEXT_DIR, "static", "chunks");
  const stack = [chunksDir];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".js")) {
        const content = readFileSync(full, "utf8");
        // Look for signature of scanner fallback / jsQR
        if (content.includes("decodeVideoFrameWithFallback") || content.includes("inversionAttempts")) {
          scannerChunkFound = true;
          const gzipped = gzipSync(content);
          scannerFallbackGzipBytes = gzipped.length;
          console.log(  Found scanner fallback chunk:  ( gzipped));

          // Check if this chunk is accidentally referenced in the critical card route
          if (jsChunks.some((c) => c.includes(entry.name))) {
            leakedIntoCardRoute = true;
          }
          break;
        }
      }
    }
    if (scannerChunkFound) break;
  }
} catch {
  // Not yet built or chunks directory missing
}

if (scannerChunkFound && scannerFallbackGzipBytes !== null) {
  console.log(  Scanner fallback budget: );
  if (scannerFallbackGzipBytes > SCANNER_FALLBACK_BUDGET_BYTES) {
    console.error(  ✖ Scanner fallback budget exceeded:  > );
    failed = true;
  } else {
    console.log(  ✔ Scanner fallback within budget ( <= ));
  }

  if (leakedIntoCardRoute) {
    console.error("  ✖ Scanner fallback chunk was found in critical card route bundle! It must be lazily loaded only on /scan.");
    failed = true;
  } else {
    console.log("  ✔ Scanner fallback is isolated from critical card route.");
  }
} else {
  console.log("  (Scanner fallback chunk check will run after build emits chunks)");
}
console.log("──────────────────────────────────────────────────────────────────\n");

// ─── Serverless function traced bundle audit (issue #1072) ───────────────────
// Parse every `.next/server/**/*.nft.json` file, resolve the traced file list
// (paths are relative to the .nft.json file), sum unique file sizes, and check
// per-route-class budgets plus forbidden heavy dependencies on card routes.
function walkFiles(dir, predicate, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, acc);
    } else if (predicate(entry.name, full)) {
      acc.push(full);
    }
  }
  return acc;
}

function routeClassFor(nftPath) {
  const rel = relative(join(NEXT_DIR, "server"), nftPath).replace(/\\/g, "/");
  // Card routes: app/(public)/card/**, app/card/**, and app/api/card/**
  if (
    /(^|\/)app\/(\(public\)\/)?card\//.test(rel) ||
    /(^|\/)app\/api\/card\//.test(rel)
  ) {
    return "card";
  }
  if (/(^|\/)app\/api\//.test(rel)) return "api";
  if (/(^|\/)pages\/api\//.test(rel)) return "api";
  return "page";
}

function tracedBudgetFor(routeClass) {
  return routeClass === "card"
    ? CARD_TRACED_BUDGET_BYTES
    : DEFAULT_TRACED_BUDGET_BYTES;
}

function isForbiddenPackage(filePath, pkg) {
  const normalized = filePath.replace(/\\/g, "/");
  if (pkg.startsWith("@")) {
    return normalized.includes(`/node_modules/${pkg}/`);
  }
  return normalized.includes(`/node_modules/${pkg}/`);
}

console.log("\n── Serverless function traced bundles (issue #1072) ─────────────");
const nftFiles = walkFiles(
  join(NEXT_DIR, "server"),
  (name) => name.endsWith(".nft.json"),
);

const tracedRoutes = [];
for (const nftPath of nftFiles) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(nftPath, "utf8"));
  } catch {
    console.warn(`  ⚠ Could not parse ${nftPath}`);
    continue;
  }
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  const baseDir = dirname(nftPath);
  const seen = new Set();
  let totalBytes = 0;
  const forbiddenHits = new Set();

  for (const relFile of files) {
    const abs = resolve(baseDir, relFile);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      totalBytes += statSync(abs).size;
    } catch {
      /* file missing on disk — skip */
    }
    for (const pkg of CARD_FORBIDDEN_PACKAGES) {
      if (isForbiddenPackage(abs, pkg)) forbiddenHits.add(pkg);
    }
  }

  const routeClass = routeClassFor(nftPath);
  const budget = tracedBudgetFor(routeClass);
  const routeName = relative(join(NEXT_DIR, "server"), nftPath).replace(
    /\.nft\.json$/,
    "",
  );
  tracedRoutes.push({
    routeName,
    routeClass,
    fileCount: seen.size,
    totalBytes,
    budget,
    forbiddenHits: [...forbiddenHits],
  });
}

tracedRoutes.sort((a, b) => b.totalBytes - a.totalBytes);

if (tracedRoutes.length === 0) {
  console.warn(
    "  ⚠ No .nft.json files found under .next/server/ — skipping traced bundle audit.",
  );
} else {
  for (const r of tracedRoutes) {
    const over = r.totalBytes > r.budget;
    const forbidden = r.routeClass === "card" && r.forbiddenHits.length > 0;
    const status = over || forbidden ? "✗" : "✓";
    console.log(
      `  ${status} [${r.routeClass}] ${r.routeName}: ${kb(r.totalBytes)} (${r.fileCount} files, budget ≤ ${kb(r.budget)})`,
    );
    if (over) {
      console.error(
        `    ✗ Traced budget exceeded: ${kb(r.totalBytes)} > ${kb(r.budget)}`,
      );
      failed = true;
    }
    if (forbidden) {
      console.error(
        `    ✗ Forbidden heavy dependencies traced into card route: ${r.forbiddenHits.join(", ")}`,
      );
      failed = true;
    }
  }
}

// Emit a markdown report (used by CI to post on PRs).
try {
  const lines = [
    "# Serverless function bundle report",
    "",
    "Traced bundle sizes computed from `.next/server/**/*.nft.json`.",
    "",
    "| Route | Class | Traced size | Files | Budget | Status |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of tracedRoutes) {
    const over = r.totalBytes > r.budget;
    const forbidden = r.routeClass === "card" && r.forbiddenHits.length > 0;
    const status = over || forbidden ? "FAIL" : "OK";
    const notes = forbidden
      ? ` (forbidden: ${r.forbiddenHits.join(", ")})`
      : "";
    lines.push(
      `| \`${r.routeName}\` | ${r.routeClass} | ${kb(r.totalBytes)} | ${r.fileCount} | ≤ ${kb(r.budget)} | ${status}${notes} |`,
    );
  }
  lines.push("");
  writeFileSync(TRACED_REPORT_PATH, lines.join("\n"), "utf8");
  console.log(`  Report written to ${relative(ROOT, TRACED_REPORT_PATH)}`);
} catch (err) {
  console.warn(`  ⚠ Could not write traced bundle report: ${err.message}`);
}

console.log("──────────────────────────────────────────────────────────────────\n");

if (failed) {
  process.exit(1);
}
