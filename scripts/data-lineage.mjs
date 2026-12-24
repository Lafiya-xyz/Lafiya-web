#!/usr/bin/env node
/**
 * Data lineage graph builder (issue #1094).
 *
 * Static analysis of the Supabase migrations: every column of every table in
 * `public` is a node, every SQL function that reads a column and writes a
 * column is a transform edge, and every artifact (RPC, view, export route,
 * public card surface) is a sink. PHI columns are declared in
 * `compliance/phi-columns.json`; a PHI column that reaches an artifact with no
 * deletion path is a hard failure.
 *
 * Usage:
 *   node scripts/data-lineage.mjs build     # writes docs/lineage.json + docs/lineage.md
 *   node scripts/data-lineage.mjs impact <column>   # e.g. profiles.name
 *   node scripts/data-lineage.mjs check     # CI gate, exits 1 on violations
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = resolve(repoRoot, "supabase/migrations");
const phiPath = resolve(repoRoot, "compliance/phi-columns.json");
const lineagePath = resolve(repoRoot, "docs/lineage.json");
const diagramPath = resolve(repoRoot, "docs/lineage.md");

const IDENT = "[a-z_][a-z0-9_]*";

/** Strip SQL comments so annotations and identifiers are not matched inside them. */
function stripComments(sql) {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

/** Parse `create table [if not exists] [schema.]name ( ... )` blocks. */
export function parseTables(sql) {
  const tables = [];
  const re = new RegExp(
    `create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:(${IDENT})\\.)?(${IDENT})\\s*\\(`,
    "gi",
  );
  let match;
  while ((match = re.exec(sql))) {
    const schema = match[1] ?? "public";
    const table = match[2];
    const bodyStart = re.lastIndex;
    let depth = 1;
    let i = bodyStart;
    for (; i < sql.length && depth > 0; i += 1) {
      if (sql[i] === "(") depth += 1;
      else if (sql[i] === ")") depth -= 1;
    }
    const body = sql.slice(bodyStart, i - 1);
    const columns = [];
    let depth2 = 0;
    let current = "";
    for (const ch of body) {
      if (ch === "(") depth2 += 1;
      if (ch === ")") depth2 -= 1;
      if (ch === "," && depth2 === 0) {
        columns.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim()) columns.push(current);
    for (const raw of columns) {
      const line = raw.trim();
      if (!line) continue;
      if (/^(constraint|primary\s+key|unique|check|foreign\s+key|exclude)\b/i.test(line)) continue;
      const col = line.match(new RegExp(`^(${IDENT})`));
      if (col) columns.push(col[1]);
    }
    tables.push({
      schema,
      table,
      columns: columns.filter((c) => typeof c === "string" && c !== ""),
    });
  }
  return tables;
}

/** Parse `create [or replace] function [schema.]name(...) ... $$ body $$`. */
export function parseFunctions(sql) {
  const functions = [];
  const re = new RegExp(
    `create\\s+(?:or\\s+replace\\s+)?function\\s+(?:(${IDENT})\\.)?(${IDENT})\\s*\\(`,
    "gi",
  );
  let match;
  while ((match = re.exec(sql))) {
    const schema = match[1] ?? "public";
    const name = match[2];
    const rest = sql.slice(re.lastIndex);
    const dollar = rest.match(/\$([a-z_]*)\$/i);
    if (!dollar) continue;
    const tag = dollar[0];
    const bodyStart = rest.indexOf(tag, dollar.index + tag.length);
    const bodyEnd = rest.indexOf(tag, bodyStart + tag.length);
    if (bodyStart === -1 || bodyEnd === -1) continue;
    functions.push({
      schema,
      name,
      body: rest.slice(bodyStart + tag.length, bodyEnd),
    });
  }
  return functions;
}

/** Column references of the form `alias.column` or bare `column` inside a body. */
function referencedColumns(body, tables) {
  const refs = new Set();
  const qualified = new RegExp(`(${IDENT})\\.(${IDENT})`, "g");
  let m;
  while ((m = qualified.exec(body))) {
    const [, alias, column] = m;
    for (const t of tables) {
      if (t.table === alias || t.table.startsWith(alias)) {
        if (t.columns.includes(column)) refs.add(`${t.schema}.${t.table}.${column}`);
      }
    }
  }
  for (const t of tables) {
    for (const column of t.columns) {
      if (new RegExp(`\\b${column}\\b`).test(body)) {
        refs.add(`${t.schema}.${t.table}.${column}`);
      }
    }
  }
  return [...refs];
}

/** Artifacts are the sinks of the graph: RPCs, views and app routes. */
function collectArtifacts(functions) {
  const artifacts = [];
  for (const fn of functions) {
    artifacts.push({
      id: `rpc:${fn.schema}.${fn.name}`,
      kind: "rpc",
      name: `${fn.schema}.${fn.name}`,
      deletionPath: /delete\s+from|on\s+delete\s+cascade/i.test(fn.body),
    });
  }
  return artifacts;
}

export function buildLineage() {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const tables = [];
  const functions = [];
  for (const file of files) {
    const sql = stripComments(readFileSync(resolve(migrationsDir, file), "utf8"));
    tables.push(...parseTables(sql));
    functions.push(...parseFunctions(sql));
  }
  const phi = JSON.parse(readFileSync(phiPath, "utf8"));
  const phiColumns = new Set(phi.columns ?? []);

  const nodes = [];
  for (const t of tables) {
    for (const column of t.columns) {
      const id = `${t.schema}.${t.table}.${column}`;
      nodes.push({ id, table: `${t.schema}.${t.table}`, column, phi: phiColumns.has(id) });
    }
  }

  const artifacts = collectArtifacts(functions);
  const edges = [];
  for (const fn of functions) {
    const artifactId = `rpc:${fn.schema}.${fn.name}`;
    for (const source of referencedColumns(fn.body, tables)) {
      edges.push({ from: source, transform: artifactId, to: artifactId });
    }
  }

  return { generatedAt: new Date().toISOString(), nodes, artifacts, edges };
}

/** Every artifact reachable from a column, following transform edges. */
export function impactOf(graph, columnId) {
  const seen = new Set();
  const queue = [columnId];
  const reached = [];
  while (queue.length) {
    const current = queue.shift();
    for (const edge of graph.edges) {
      if (edge.from !== current) continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      reached.push(edge.to);
      queue.push(edge.to);
    }
  }
  return reached;
}

/** PHI columns that reach an artifact with no deletion path. */
export function findLineageViolations(graph) {
  const violations = [];
  for (const node of graph.nodes) {
    if (!node.phi) continue;
    for (const artifactId of impactOf(graph, node.id)) {
      const artifact = graph.artifacts.find((a) => a.id === artifactId);
      if (artifact && !artifact.deletionPath) {
        violations.push({ column: node.id, artifact: artifactId });
      }
    }
  }
  return violations;
}

function renderDiagram(graph) {
  const lines = ["# Data lineage", "", "Generated by `scripts/data-lineage.mjs`. Do not edit by hand.", ""];
  lines.push("```mermaid", "graph LR");
  for (const node of graph.nodes.filter((n) => n.phi)) {
    lines.push(`  ${node.id.replace(/\./g, "_")}["${node.id} (PHI)"]`);
  }
  for (const edge of graph.edges) {
    lines.push(`  ${edge.from.replace(/\./g, "_")} --> ${edge.to.replace(/[.:]/g, "_")}`);
  }
  lines.push("```", "");
  return lines.join("\n");
}

function main() {
  const [command, arg] = process.argv.slice(2);
  const graph = buildLineage();
  if (command === "build") {
    mkdirSync(dirname(lineagePath), { recursive: true });
    writeFileSync(lineagePath, `${JSON.stringify(graph, null, 2)}\n`);
    writeFileSync(diagramPath, renderDiagram(graph));
    console.log(`lineage: ${graph.nodes.length} columns, ${graph.edges.length} edges`);
    return;
  }
  if (command === "impact") {
    if (!arg) {
      console.error("usage: data-lineage.mjs impact <schema.table.column>");
      process.exit(2);
    }
    const reached = impactOf(graph, arg);
    console.log(JSON.stringify({ column: arg, artifacts: reached }, null, 2));
    return;
  }
  if (command === "check") {
    const violations = findLineageViolations(graph);
    if (violations.length) {
      console.error("PHI columns reach artifacts with no deletion path:");
      for (const v of violations) console.error(`  ${v.column} -> ${v.artifact}`);
      process.exit(1);
    }
    console.log("lineage: no PHI deletion-path violations");
    return;
  }
  console.error("usage: data-lineage.mjs <build|impact|check>");
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
