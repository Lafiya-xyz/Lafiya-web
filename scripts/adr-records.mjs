/**
 * scripts/adr-records.mjs
 *
 * Shared helpers for the architecture decision records in docs/adr/.
 * Each ADR is `docs/adr/NNNN-slug.md` with YAML-style front matter:
 *
 *   ---
 *   title: "Short title"
 *   status: proposed | accepted | rejected | deprecated | superseded
 *   date: YYYY-MM-DD | unknown
 *   supersedes: [0004, 0006]      # ADRs this one replaces
 *   superseded-by: []             # ADRs that replace this one
 *   areas: [phi, records]
 *   ---
 *
 * Only the subset above is supported: scalar values (optionally quoted) and
 * single-line inline arrays. Used by check-adr-template.mjs and
 * generate-adr-index.mjs.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(new URL(".", import.meta.url).pathname, "..");
export const ADR_DIR = join(ROOT, "docs", "adr");
export const INDEX_FILE = join(ADR_DIR, "README.md");

export const REQUIRED_KEYS = ["title", "status", "date", "supersedes", "superseded-by", "areas"];
export const STATUSES = ["proposed", "accepted", "rejected", "deprecated", "superseded"];

const FILE_RE = /^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

function unquote(value) {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseValue(raw) {
  const v = raw.trim();
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((item) => unquote(item));
  }
  return unquote(v);
}

/**
 * Split front matter from the body. Returns { data, body, error }.
 * `data` is null when the file has no front matter block.
 */
export function parseFrontMatter(content) {
  if (!content.startsWith("---\n")) return { data: null, body: content, error: null };
  const end = content.indexOf("\n---\n", 4);
  if (end === -1) return { data: null, body: content, error: "front matter is not closed by ---" };

  const data = {};
  const lines = content.slice(4, end).split("\n");
  for (const line of lines) {
    if (line.trim() === "") continue;
    const match = /^([a-z][a-z-]*):\s*(.*)$/.exec(line);
    if (!match) return { data, body: content.slice(end + 5), error: `unparseable line: "${line}"` };
    data[match[1]] = parseValue(match[2]);
  }
  return { data, body: content.slice(end + 5), error: null };
}

/** Load every ADR in docs/adr/. Files that do not match NNNN-slug.md are reported. */
export function loadAdrs(adrDir = ADR_DIR) {
  const entries = readdirSync(adrDir, { withFileTypes: true });
  const adrs = [];
  const problems = [];

  for (const entry of entries) {
    if (!entry.isFile() || entry.name === "README.md") continue;
    const match = FILE_RE.exec(entry.name);
    if (!match) {
      problems.push(`${entry.name}: file name must be NNNN-slug.md (lowercase, hyphenated)`);
      continue;
    }
    const file = join(adrDir, entry.name);
    const content = readFileSync(file, "utf8");
    const { data, body, error } = parseFrontMatter(content);
    adrs.push({ file, name: entry.name, num: match[1], data, body, error });
  }

  adrs.sort((a, b) => a.num.localeCompare(b.num));
  return { adrs, problems };
}

/** Validate front matter and cross-ADR rules. Returns a list of error strings. */
export function validateFrontMatter(adrs) {
  const errors = [];
  const byNum = new Map();

  for (const adr of adrs) {
    const prefix = `docs/adr/${adr.name}`;
    if (adr.error) {
      errors.push(`${prefix}: ${adr.error}`);
      continue;
    }
    if (!adr.data) {
      errors.push(`${prefix}: missing front matter`);
      continue;
    }
    const d = adr.data;

    for (const key of REQUIRED_KEYS) {
      if (!(key in d)) errors.push(`${prefix}: front matter is missing "${key}"`);
    }
    if (typeof d.title === "string" && d.title.trim() === "") {
      errors.push(`${prefix}: "title" is empty`);
    }
    if (typeof d.status === "string" && !STATUSES.includes(d.status)) {
      errors.push(`${prefix}: "status" must be one of ${STATUSES.join(", ")}`);
    }
    if (typeof d.date === "string" && d.date !== "unknown" && !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) {
      errors.push(`${prefix}: "date" must be YYYY-MM-DD or "unknown"`);
    }
    for (const key of ["supersedes", "superseded-by"]) {
      if (key in d && !Array.isArray(d[key])) {
        errors.push(`${prefix}: "${key}" must be an inline array, e.g. []`);
      }
    }
    if (Array.isArray(d.areas) && d.areas.length === 0) {
      errors.push(`${prefix}: "areas" must name at least one area`);
    }

    if (byNum.has(adr.num)) {
      errors.push(`${prefix}: number ${adr.num} is already used by ${byNum.get(adr.num).name}`);
    } else {
      byNum.set(adr.num, adr);
    }
  }

  for (const adr of adrs) {
    if (!adr.data || adr.error) continue;
    const prefix = `docs/adr/${adr.name}`;
    for (const key of ["supersedes", "superseded-by"]) {
      if (!Array.isArray(adr.data[key])) continue;
      for (const raw of adr.data[key]) {
        if (!/^\d{4}$/.test(raw)) {
          errors.push(`${prefix}: "${key}" entry "${raw}" must be a four-digit ADR number`);
          continue;
        }
        if (!byNum.has(raw)) {
          errors.push(`${prefix}: "${key}" references ADR ${raw}, which does not exist`);
        }
      }
    }
  }

  // Supersession must be symmetric: A supersedes B  <=>  B is superseded-by A.
  for (const adr of adrs) {
    if (!adr.data || adr.error) continue;
    const prefix = `docs/adr/${adr.name}`;
    const supersedes = Array.isArray(adr.data.supersedes) ? adr.data.supersedes : [];
    const supersededBy = Array.isArray(adr.data["superseded-by"]) ? adr.data["superseded-by"] : [];

    for (const target of supersedes) {
      const other = byNum.get(target);
      if (other && !(other.data?.["superseded-by"] ?? []).includes(adr.num)) {
        errors.push(`${prefix}: supersedes ${target}, but ${other.name} does not list ${adr.num} in "superseded-by"`);
      }
    }
    for (const source of supersededBy) {
      const other = byNum.get(source);
      if (other && !(other.data?.supersedes ?? []).includes(adr.num)) {
        errors.push(`${prefix}: is superseded-by ${source}, but ${other.name} does not list ${adr.num} in "supersedes"`);
      }
    }
  }

  return errors;
}

function cell(value) {
  const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  return text === "" ? "—" : text.replace(/\|/g, "\\|");
}

/** Render docs/adr/README.md from the front matter. Output is deterministic. */
export function renderIndex(adrs) {
  const rows = adrs.map((adr) => {
    const d = adr.data ?? {};
    const supersedes = Array.isArray(d.supersedes) ? d.supersedes : [];
    const supersededBy = Array.isArray(d["superseded-by"]) ? d["superseded-by"] : [];
    const linkTo = (nums) =>
      nums.length === 0
        ? "—"
        : nums.map((n) => `[${n}](${adrs.find((a) => a.num === n)?.name ?? `${n}.md`})`).join(", ");
    return `| [${adr.num}](${adr.name}) | ${cell(d.title)} | ${cell(d.status)} | ${cell(d.date)} | ${cell(d.areas)} | ${linkTo(supersedes)} | ${linkTo(supersededBy)} |`;
  });

  return [
    "# Architecture decision records",
    "",
    "<!-- Generated by scripts/generate-adr-index.mjs from the front matter of each ADR. Do not edit by hand. -->",
    "",
    "Every ADR lives in this directory as `NNNN-slug.md` with a unique number. To add one,",
    "take the next free number, copy the front matter from an existing ADR, and run",
    "`npm run adr:index` to regenerate this table. To change a decision, add a new ADR and set",
    "`supersedes` on it and `superseded-by` on the old one.",
    "",
    "| ADR | Title | Status | Date | Areas | Supersedes | Superseded by |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}
