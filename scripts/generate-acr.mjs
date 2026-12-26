#!/usr/bin/env node
/**
 * Accessibility Conformance Report (ACR) generator — issue #1105.
 *
 * Maps every WCAG 2.2 A/AA success criterion to automated and manual
 * evidence sources and emits a VPAT 2.x-style ACR in HTML and Markdown.
 * Fails (exit 1) when any criterion has neither evidence nor a documented
 * gap, or when the evidence is stale.
 *
 * Usage:
 *   node scripts/generate-acr.mjs [--out docs/accessibility] [--max-age-days 180]
 *                                 [--release <tag>] [--check]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const EVIDENCE_FILE = path.join(ROOT, "compliance", "accessibility-evidence.json");

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
}
const OUT_DIR = path.resolve(ROOT, arg("out", "docs/accessibility"));
const MAX_AGE_DAYS = Number(arg("max-age-days", "180"));
const RELEASE = arg("release", process.env.GITHUB_REF_NAME || "unreleased");
const CHECK_ONLY = args.includes("--check");

/** WCAG 2.2 level A + AA success criteria (W3C, 2023-10-05). */
export const WCAG_22_AA = [
  ["1.1.1", "Non-text Content", "A"],
  ["1.2.1", "Audio-only and Video-only (Prerecorded)", "A"],
  ["1.2.2", "Captions (Prerecorded)", "A"],
  ["1.2.3", "Audio Description or Media Alternative (Prerecorded)", "A"],
  ["1.2.4", "Captions (Live)", "AA"],
  ["1.2.5", "Audio Description (Prerecorded)", "AA"],
  ["1.3.1", "Info and Relationships", "A"],
  ["1.3.2", "Meaningful Sequence", "A"],
  ["1.3.3", "Sensory Characteristics", "A"],
  ["1.3.4", "Orientation", "AA"],
  ["1.3.5", "Identify Input Purpose", "AA"],
  ["1.4.1", "Use of Color", "A"],
  ["1.4.3", "Contrast (Minimum)", "AA"],
  ["1.4.4", "Resize Text", "AA"],
  ["1.4.5", "Images of Text", "AA"],
  ["1.4.10", "Reflow", "AA"],
  ["1.4.11", "Non-text Contrast", "AA"],
  ["1.4.12", "Text Spacing", "AA"],
  ["1.4.13", "Content on Hover or Focus", "AA"],
  ["2.1.1", "Keyboard", "A"],
  ["2.1.2", "No Keyboard Trap", "A"],
  ["2.1.4", "Character Key Shortcuts", "A"],
  ["2.2.1", "Timing Adjustable", "A"],
  ["2.2.2", "Pause, Stop, Hide", "A"],
  ["2.3.1", "Three Flashes or Below Threshold", "A"],
  ["2.4.1", "Bypass Blocks", "A"],
  ["2.4.2", "Page Titled", "A"],
  ["2.4.3", "Focus Order", "A"],
  ["2.4.4", "Link Purpose (In Context)", "A"],
  ["2.4.6", "Headings and Labels", "AA"],
  ["2.4.7", "Focus Visible", "AA"],
  ["2.4.11", "Focus Not Obscured (Minimum)", "AA"],
  ["2.5.1", "Pointer Gestures", "A"],
  ["2.5.2", "Pointer Cancellation", "A"],
  ["2.5.3", "Label in Name", "A"],
  ["2.5.4", "Motion Actuation", "A"],
  ["2.5.7", "Dragging Movements", "AA"],
  ["2.5.8", "Target Size (Minimum)", "AA"],
  ["3.1.1", "Language of Page", "A"],
  ["3.1.2", "Language of Parts", "AA"],
  ["3.2.1", "On Focus", "A"],
  ["3.2.2", "On Input", "A"],
  ["3.2.3", "Consistent Navigation", "AA"],
  ["3.2.4", "Consistent Identification", "AA"],
  ["3.2.6", "Consistent Help", "A"],
  ["3.3.1", "Error Identification", "A"],
  ["3.3.2", "Labels or Instructions", "A"],
  ["3.3.3", "Error Suggestion", "AA"],
  ["3.3.4", "Error Prevention (Legal, Financial, Data)", "AA"],
  ["3.3.7", "Redundant Entry", "A"],
  ["3.3.8", "Accessible Authentication (Minimum)", "AA"],
  ["4.1.2", "Name, Role, Value", "A"],
  ["4.1.3", "Status Messages", "AA"],
];

const CONFORMANCE = {
  supports: "Supports",
  partial: "Partially Supports",
  does_not_support: "Does Not Support",
  not_applicable: "Not Applicable",
  gap: "Not Evaluated",
};

function daysSince(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return Infinity;
  return (Date.now() - t) / 86_400_000;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Validate the evidence file against the WCAG 2.2 A/AA criterion list.
 * Returns { rows, errors } where rows are ready for rendering.
 */
export function buildRows(evidence, { maxAgeDays = MAX_AGE_DAYS, now = Date.now() } = {}) {
  const errors = [];
  const byCriterion = new Map(
    (evidence.criteria ?? []).map((c) => [String(c.criterion), c]),
  );
  const rows = [];

  for (const [criterion, title, level] of WCAG_22_AA) {
    const entry = byCriterion.get(criterion);
    if (!entry) {
      errors.push(`${criterion} ${title} (${level}): no evidence and no documented gap`);
      rows.push({ criterion, title, level, conformance: CONFORMANCE.gap, remarks: "Documented gap — not yet evaluated." });
      continue;
    }

    const automated = Array.isArray(entry.automated) ? entry.automated : [];
    const manual = Array.isArray(entry.manual) ? entry.manual : [];
    const gap = typeof entry.gap === "string" && entry.gap.trim() ? entry.gap.trim() : null;

    if (automated.length === 0 && manual.length === 0 && !gap) {
      errors.push(`${criterion} ${title} (${level}): no evidence and no documented gap`);
    }

    const sources = [...automated, ...manual];
    for (const src of sources) {
      const age = (now - Date.parse(src.verifiedAt ?? "")) / 86_400_000;
      if (!Number.isFinite(age)) {
        errors.push(`${criterion}: evidence "${src.source ?? "unknown"}" has no valid verifiedAt date`);
      } else if (age > maxAgeDays) {
        errors.push(
          `${criterion}: evidence "${src.source ?? "unknown"}" is stale (${Math.floor(age)} days old, limit ${maxAgeDays})`,
        );
      }
    }

    const conformance = CONFORMANCE[entry.conformance] ?? CONFORMANCE.gap;
    const remarks = [
      entry.remarks,
      gap ? `Gap: ${gap}` : null,
      sources.length
        ? `Evidence: ${sources.map((s) => `${s.type === "manual" ? "manual" : "automated"} — ${s.source}`).join("; ")}`
        : null,
    ]
      .filter(Boolean)
      .join(" ");

    rows.push({ criterion, title, level, conformance, remarks });
  }

  return { rows, errors };
}

function renderMarkdown(rows, meta) {
  const lines = [
    `# Accessibility Conformance Report — Lafiya (${meta.release})`,
    "",
    `- Report date: ${meta.date}`,
    `- Product: Lafiya emergency health card web app`,
    `- Standard: WCAG 2.2 Level A and AA`,
    `- Report format: VPAT 2.x-style ACR (generated)`,
    "",
    "| Criterion | Level | Conformance | Remarks and Explanations |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.criterion} ${r.title} | ${r.level} | ${r.conformance} | ${String(r.remarks).replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

function renderHtml(rows, meta) {
  const body = rows
    .map(
      (r) =>
        `<tr><th scope="row">${escapeHtml(r.criterion)} ${escapeHtml(r.title)}</th><td>${escapeHtml(r.level)}</td><td>${escapeHtml(r.conformance)}</td><td>${escapeHtml(r.remarks)}</td></tr>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Accessibility Conformance Report — Lafiya (${escapeHtml(meta.release)})</title>
</head>
<body>
<h1>Accessibility Conformance Report — Lafiya (${escapeHtml(meta.release)})</h1>
<p>Report date: ${escapeHtml(meta.date)} · Standard: WCAG 2.2 Level A and AA · VPAT 2.x-style ACR (generated)</p>
<table>
<caption>WCAG 2.2 A/AA conformance</caption>
<thead><tr><th scope="col">Criterion</th><th scope="col">Level</th><th scope="col">Conformance</th><th scope="col">Remarks and Explanations</th></tr></thead>
<tbody>
${body}
</tbody>
</table>
</body>
</html>
`;
}

async function main() {
  let evidence;
  try {
    evidence = JSON.parse(await readFile(EVIDENCE_FILE, "utf8"));
  } catch (err) {
    console.error(`[acr] cannot read ${path.relative(ROOT, EVIDENCE_FILE)}: ${err.message}`);
    process.exit(1);
  }

  const { rows, errors } = buildRows(evidence);
  if (errors.length) {
    for (const e of errors) console.error(`[acr] ${e}`);
    console.error(`[acr] FAILED: ${errors.length} criterion/evidence problem(s).`);
    process.exit(1);
  }

  const meta = { release: RELEASE, date: new Date().toISOString().slice(0, 10) };
  const md = renderMarkdown(rows, meta);
  const html = renderHtml(rows, meta);

  if (CHECK_ONLY) {
    console.log(`[acr] OK: ${rows.length} criteria covered.`);
    return;
  }

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(path.join(OUT_DIR, "acr.md"), md, "utf8");
  await writeFile(path.join(OUT_DIR, "acr.html"), html, "utf8");
  console.log(`[acr] wrote ${path.relative(ROOT, OUT_DIR)}/acr.{md,html} (${rows.length} criteria)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
