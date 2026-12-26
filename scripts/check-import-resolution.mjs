#!/usr/bin/env node
/**
 * Import-resolution gate (issue #1145).
 *
 * Scans tracked source files under app/, lib/, packages/, scripts/ and
 * eslint-rules/ for first-party imports (the `@/` alias and relative paths),
 * including JSON imports and dynamic `import()`, and fails when a specifier
 * cannot be resolved to a file on disk.
 *
 * Usage:
 *   node scripts/check-import-resolution.mjs [--root <dir>]
 *
 * Exits non-zero on any unresolved first-party import.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['app', 'lib', 'packages', 'scripts', 'eslint-rules'];
const SOURCE_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const RESOLVE_EXT = [...SOURCE_EXT, '.json', '.css', '.d.ts'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'coverage', '.turbo']);

const IMPORT_RE = /(?:^|[\s;{}()])(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_EXT.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function isFirstParty(spec) {
  return spec.startsWith('@/') || spec.startsWith('./') || spec.startsWith('../');
}

function resolveSpecifier(root, fromFile, spec) {
  const base = spec.startsWith('@/')
    ? path.join(root, spec.slice(2))
    : path.resolve(path.dirname(fromFile), spec);
  const candidates = [base];
  for (const ext of RESOLVE_EXT) candidates.push(base + ext);
  for (const ext of RESOLVE_EXT) candidates.push(path.join(base, 'index' + ext));
  return candidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile());
}

function extractSpecifiers(source) {
  const specs = new Set();
  for (const re of [IMPORT_RE, DYNAMIC_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source)) !== null) specs.add(m[1]);
  }
  return [...specs];
}

export function checkImportResolution(root = DEFAULT_ROOT) {
  const failures = [];
  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(root, dir))) {
      const source = fs.readFileSync(file, 'utf8');
      for (const spec of extractSpecifiers(source)) {
        if (!isFirstParty(spec)) continue;
        if (!resolveSpecifier(root, file, spec)) {
          failures.push({ file: path.relative(root, file), specifier: spec });
        }
      }
    }
  }
  return failures;
}

function main() {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : DEFAULT_ROOT;
  const failures = checkImportResolution(root);
  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`Unresolved import: ${f.specifier} in ${f.file}`);
    }
    console.error(`\n${failures.length} unresolved first-party import(s) found.`);
    process.exit(1);
  }
  console.log('Import resolution check passed.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
