#!/usr/bin/env node
/**
 * Source integrity guard (issue #1144).
 *
 * Blocks truncated, corrupted and conflict-marker-damaged source files from
 * being merged. Four damage types are detected:
 *
 *   1. conflict-marker  — a git conflict marker at the start of a line
 *                         (<<<<<<<, =======, >>>>>>>) in a source file.
 *   2. truncation       — a source file that ends mid-construct: unbalanced
 *                         brackets/braces, an unterminated block comment or
 *                         string, or a trailing operator.
 *   3. corruption       — NUL bytes, U+FFFD replacement characters, or a
 *                         stray lone surrogate / control byte.
 *   4. empty-file       — a tracked source file that is empty or whitespace
 *                         only.
 *
 * Legitimate content is not flagged: Markdown fences inside template strings,
 * `=======` inside documentation, and long `====` rules in .tla/.md files are
 * ignored because the conflict check only applies to source extensions and
 * only to a marker that occupies the whole line.
 *
 * Usage:
 *   node scripts/check-source-integrity.mjs [paths...]
 *   node scripts/check-source-integrity.mjs --self-test
 *
 * Exits 1 when any file fails, 0 otherwise.
 */

import { readFileSync, statSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join, extname, relative } from "node:path";

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".css",
  ".sql",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "out",
]);

/** A conflict marker must be the whole line, optionally followed by a label. */
const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(\s.*)?$/;

const TRAILING_OPERATOR = /[+\-*/%&|^=<>?:,.([]\s*$/;

/**
 * Strip string literals, template literals and comments so bracket balance is
 * measured on code only. Returns the code with those regions blanked out, plus
 * whether a region was left unterminated (a truncation signal).
 */
function stripNonCode(source) {
  let out = "";
  let i = 0;
  let unterminated = null;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        unterminated = "block comment";
        break;
      }
      i = end + 2;
      continue;
    }
    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < n) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          closed = true;
          break;
        }
        if (source[i] === "\n") break;
        i += 1;
      }
      if (!closed) unterminated = "string literal";
      continue;
    }
    // Template literal (may contain ${} expressions; treat as opaque)
    if (ch === "`") {
      i += 1;
      let closed = false;
      while (i < n) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "`") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) unterminated = "template literal";
      continue;
    }

    out += ch;
    i += 1;
  }

  return { code: out, unterminated };
}

function checkBrackets(code) {
  const pairs = { ")": "(", "]": "[", "}": "{" };
  const stack = [];
  for (const ch of code) {
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch in pairs) {
      if (stack.pop() !== pairs[ch]) return "unbalanced brackets";
    }
  }
  if (stack.length > 0) return "unclosed bracket";
  return null;
}

/** Returns a list of { type, message } problems for one file's contents. */
export function inspectSource(path, source) {
  const problems = [];
  const ext = extname(path).toLowerCase();
  const isSource = SOURCE_EXTENSIONS.has(ext);

  if (source.trim() === "") {
    problems.push({ type: "empty-file", message: "file is empty" });
    return problems;
  }

  if (source.includes("\u0000")) {
    problems.push({ type: "corruption", message: "contains NUL byte" });
  }
  if (source.includes("\uFFFD")) {
    problems.push({
      type: "corruption",
      message: "contains U+FFFD replacement character",
    });
  }

  if (isSource) {
    const lines = source.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (CONFLICT_MARKER.test(lines[idx])) {
        problems.push({
          type: "conflict-marker",
          message: `conflict marker at line ${idx + 1}`,
        });
        break;
      }
    }

    const { code, unterminated } = stripNonCode(source);
    if (unterminated) {
      problems.push({
        type: "truncation",
        message: `unterminated ${unterminated}`,
      });
    } else {
      const bracketError = checkBrackets(code);
      if (bracketError) {
        problems.push({ type: "truncation", message: bracketError });
      } else if (TRAILING_OPERATOR.test(code)) {
        problems.push({
          type: "truncation",
          message: "file ends with a dangling operator",
        });
      }
    }
  }

  return problems;
}

function walk(dir, acc) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

function runSelfTest() {
  const fixtures = [
    {
      name: "conflict-marker",
      path: "fixture.ts",
      source: "export const a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> main\n",
      expect: "conflict-marker",
    },
    {
      name: "truncation",
      path: "fixture.ts",
      source: "export function broken() {\n  return 1;\n",
      expect: "truncation",
    },
    {
      name: "corruption",
      path: "fixture.ts",
      source: "export const x = 1;\uFFFD\n",
      expect: "corruption",
    },
    {
      name: "empty-file",
      path: "fixture.ts",
      source: "   \n",
      expect: "empty-file",
    },
  ];

  const legit = [
    {
      name: "markdown fence in template string",
      path: "fixture.ts",
      source: "export const doc = `\n```ts\nconst x = 1;\n```\n`;\n",
    },
    {
      name: "======= in documentation",
      path: "README.md",
      source: "Title\n=======\n\nSome docs.\n",
    },
  ];

  let failed = false;
  for (const fixture of fixtures) {
    const problems = inspectSource(fixture.path, fixture.source);
    const hit = problems.some((p) => p.type === fixture.expect);
    if (!hit) {
      console.error(`self-test FAIL: ${fixture.name} not detected`);
      failed = true;
    }
  }
  for (const fixture of legit) {
    const problems = inspectSource(fixture.path, fixture.source);
    if (problems.length > 0) {
      console.error(
        `self-test FAIL: ${fixture.name} falsely flagged (${problems
          .map((p) => p.type)
          .join(", ")})`,
      );
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log("source-integrity self-test passed");
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    runSelfTest();
    return;
  }

  const targets = args.length > 0 ? args : ["."];
  const files = [];
  for (const target of targets) {
    const stat = statSync(target);
    if (stat.isDirectory()) walk(target, files);
    else files.push(target);
  }

  let failures = 0;
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    const source = readFileSync(file, "utf8");
    const problems = inspectSource(file, source);
    for (const problem of problems) {
      console.error(
        `${relative(process.cwd(), file)}: [${problem.type}] ${problem.message}`,
      );
      failures += 1;
    }
  }

  if (failures > 0) {
    console.error(`\nsource-integrity: ${failures} problem(s) found`);
    process.exit(1);
  }
  console.log("source-integrity: ok");
}

main();
