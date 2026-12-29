// DAST report gate, scrubber and SARIF writer for the authenticated ZAP scans
// (.github/workflows/dast.yml). Issue #1032.
//
// The raw ZAP traditional-JSON report can contain request/response bodies,
// evidence snippets and query strings, any of which may carry PHI. This module
// is the only place those raw fields are read:
//   - `scrubReport` keeps an allowlist of alert metadata and drops everything
//     else (instances' evidence/body/param/attack/otherinfo, messages, desc).
//   - `decide` applies the committed IGNORE / WARN / FAIL rules file.
//   - `toSarif` and `summarize` are built only from the scrubbed view.
// Only scrubbed outputs are written to the artifact directory.

import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const DECISIONS = ["IGNORE", "WARN", "FAIL"];

/** Alerts with no explicit rule are FAIL at High risk (riskcode 3+), else WARN. */
export function defaultDecision(riskcode) {
  return Number(riskcode) >= 3 ? "FAIL" : "WARN";
}

/** Parses `security/zap-rules.tsv`: `<pluginId>\t<DECISION>\t(<name>)`, `#` comments. */
export function parseRules(tsv) {
  const rules = new Map();
  for (const [index, raw] of tsv.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [pluginId, decision] = raw.split("\t");
    if (!/^\d+$/.test(pluginId ?? "")) {
      throw new Error(`zap-rules line ${index + 1}: invalid plugin id`);
    }
    if (!DECISIONS.includes(decision)) {
      throw new Error(`zap-rules line ${index + 1}: decision must be one of ${DECISIONS.join(", ")}`);
    }
    if (rules.has(pluginId)) {
      throw new Error(`zap-rules line ${index + 1}: duplicate rule ${pluginId}`);
    }
    rules.set(pluginId, decision);
  }
  return rules;
}

/** Strips query string and fragment so URLs cannot carry values into reports. */
export function redactUri(uri) {
  const text = String(uri ?? "");
  const cut = text.search(/[?#]/);
  return cut === -1 ? text : `${text.slice(0, cut)}?[redacted]`;
}

/**
 * Allowlist projection of a raw ZAP traditional-JSON report. Anything not
 * listed here (evidence, otherinfo, request/response bodies, attack, param,
 * messages, desc) is dropped.
 */
export function scrubReport(report) {
  const sites = (report?.site ?? []).map((site) => ({
    host: site["@host"] ?? site["@name"] ?? "",
    alerts: (site.alerts ?? []).map((alert) => ({
      pluginid: String(alert.pluginid),
      alert: String(alert.alert ?? alert.name ?? ""),
      riskcode: String(alert.riskcode ?? "0"),
      confidence: String(alert.confidence ?? ""),
      cweid: String(alert.cweid ?? ""),
      instances: (alert.instances ?? []).map((instance) => ({
        method: String(instance.method ?? ""),
        uri: redactUri(instance.uri),
      })),
    })),
  }));
  return { tool: "OWASP ZAP", sites };
}

/** Joins scrubbed alerts with the rules file. Unlisted alerts use `defaultDecision`. */
export function decide(scrubbed, rules) {
  const findings = [];
  for (const site of scrubbed.sites) {
    for (const alert of site.alerts) {
      const decision = rules.get(alert.pluginid) ?? defaultDecision(alert.riskcode);
      if (decision === "IGNORE") continue;
      findings.push({ ...alert, decision, uris: alert.instances.map((i) => i.uri) });
    }
  }
  return findings;
}

/** Minimal SARIF 2.1.0 document. Only rule names, levels and redacted paths. */
export function toSarif(findings) {
  const rulesById = new Map();
  const results = findings.map((finding) => {
    const ruleId = `zap-${finding.pluginid}`;
    if (!rulesById.has(ruleId)) {
      rulesById.set(ruleId, { id: ruleId, name: finding.alert, shortDescription: { text: finding.alert } });
    }
    const uris = finding.uris.length > 0 ? finding.uris : [""];
    return {
      ruleId,
      level: finding.decision === "FAIL" ? "error" : "warning",
      message: { text: `${finding.alert} (${finding.instances.length} instance(s))` },
      locations: uris.map((uri) => ({ physicalLocation: { artifactLocation: { uri } } })),
    };
  });
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{ tool: { driver: { name: "OWASP ZAP", rules: [...rulesById.values()] } }, results }],
  };
}

/** Counts only, no URLs or evidence, for the job summary. */
export function summarize(findings) {
  const count = (d) => findings.filter((f) => f.decision === d).length;
  const lines = [
    "## DAST (OWASP ZAP) summary",
    "",
    `- FAIL: ${count("FAIL")}`,
    `- WARN: ${count("WARN")}`,
    "",
    "| Decision | Rule | Alert | Instances |",
    "| --- | --- | --- | --- |",
    ...findings.map(
      (f) => `| ${f.decision} | ${f.pluginid} | ${f.alert.replaceAll("|", "\\|")} | ${f.instances.length} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

/**
 * Runs the scrub/gate pipeline. Returns the FAIL count; the caller exits non-zero
 * when it is above zero. Writes only scrubbed artifacts to `outDir`.
 */
export function runPipeline({ reportJson, rulesTsv, outDir, summaryFile }) {
  const scrubbed = scrubReport(JSON.parse(reportJson));
  const findings = decide(scrubbed, parseRules(rulesTsv));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "zap-scrubbed.json"), `${JSON.stringify(scrubbed, null, 2)}\n`);
  writeFileSync(join(outDir, "zap-results.sarif"), `${JSON.stringify(toSarif(findings), null, 2)}\n`);
  const summary = summarize(findings);
  writeFileSync(join(outDir, "zap-summary.md"), summary);
  if (summaryFile) appendFileSync(summaryFile, summary);
  return findings.filter((f) => f.decision === "FAIL").length;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    if (i === -1 || !argv[i + 1]) throw new Error(`missing --${name}`);
    return argv[i + 1];
  };
  const failures = runPipeline({
    reportJson: readFileSync(arg("report"), "utf8"),
    rulesTsv: readFileSync(arg("rules"), "utf8"),
    outDir: arg("out"),
    summaryFile: process.env.GITHUB_STEP_SUMMARY,
  });
  if (failures > 0) {
    console.error(`DAST gate failed: ${failures} FAIL-level finding(s). See security/zap-rules.tsv.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
