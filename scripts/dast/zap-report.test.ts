import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decide,
  defaultDecision,
  parseRules,
  redactUri,
  runPipeline,
  scrubReport,
  summarize,
  toSarif,
} from "./zap-report.mjs";

// Synthetic canary standing in for PHI. It must never appear in any artifact.
const CANARY = "CANARY-PHI-7f3a9c-Amina-Yusuf-1998-03-14";

function rawReport(): Record<string, unknown> {
  return {
    "@version": "2.16.0",
    messages: [{ requestBody: `{"name":"${CANARY}"}`, responseBody: CANARY }],
    site: [
      {
        "@name": "https://preview.example",
        "@host": "preview.example",
        alerts: [
          {
            pluginid: "40012",
            alert: "Cross Site Scripting (Reflected)",
            riskcode: "3",
            confidence: "2",
            cweid: "79",
            desc: `Reflected input ${CANARY}`,
            otherinfo: `Echoed ${CANARY}`,
            instances: [
              {
                method: "GET",
                uri: `https://preview.example/card?name=${CANARY}#${CANARY}`,
                param: "name",
                attack: CANARY,
                evidence: `<p>${CANARY}</p>`,
              },
            ],
          },
          {
            pluginid: "10015",
            alert: "Incomplete or No Cache-control Header Set",
            riskcode: "1",
            confidence: "2",
            cweid: "525",
            instances: [{ method: "GET", uri: "https://preview.example/profile", evidence: CANARY }],
          },
          {
            pluginid: "10109",
            alert: "Modern Web Application",
            riskcode: "0",
            confidence: "2",
            instances: [{ method: "GET", uri: "https://preview.example/", otherinfo: CANARY }],
          },
        ],
      },
    ],
  };
}

const RULES = `# comment line
10015\tWARN\t(Cache-control)
10109\tIGNORE\t(Modern Web Application)
40012\tFAIL\t(XSS reflected)
`;

describe("zap-report scrubbing", () => {
  it("never emits the canary in scrubbed JSON or SARIF", () => {
    const scrubbed = scrubReport(rawReport());
    const findings = decide(scrubbed, parseRules(RULES));
    const sarif = toSarif(findings);
    const summary = summarize(findings);

    for (const output of [JSON.stringify(scrubbed), JSON.stringify(sarif), summary]) {
      expect(output).not.toContain(CANARY);
      expect(output).not.toContain("Amina");
      expect(output).not.toContain("1998-03-14");
    }
  });

  it("strips query strings and fragments from URIs", () => {
    expect(redactUri(`https://h/card?name=${CANARY}#${CANARY}`)).toBe("https://h/card?[redacted]");
    expect(redactUri("https://h/profile")).toBe("https://h/profile");
  });

  it("keeps only allowlisted alert fields", () => {
    const alert = scrubReport(rawReport()).sites[0].alerts[0];
    expect(Object.keys(alert).sort()).toEqual(
      ["alert", "confidence", "cweid", "instances", "pluginid", "riskcode"].sort(),
    );
    expect(Object.keys(alert.instances[0]).sort()).toEqual(["method", "uri"]);
  });

  it("writes canary-free files to the output directory via runPipeline", () => {
    const dir = mkdtempSync(join(tmpdir(), "zap-out-"));
    try {
      const failures = runPipeline({
        reportJson: JSON.stringify(rawReport()),
        rulesTsv: RULES,
        outDir: dir,
      });
      expect(failures).toBe(1);
      for (const file of ["zap-scrubbed.json", "zap-results.sarif", "zap-summary.md"]) {
        expect(readFileSync(join(dir, file), "utf8")).not.toContain(CANARY);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("zap-report gate", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zap-gate-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies IGNORE, WARN and FAIL decisions from the rules file", () => {
    const findings = decide(scrubReport(rawReport()), parseRules(RULES));
    const byId = Object.fromEntries(findings.map((f) => [f.pluginid, f.decision]));
    expect(byId).toEqual({ "40012": "FAIL", "10015": "WARN" });
  });

  it("fails on an unlisted High-risk alert and warns on an unlisted low one", () => {
    expect(defaultDecision("3")).toBe("FAIL");
    expect(defaultDecision("2")).toBe("WARN");
    const findings = decide(scrubReport(rawReport()), parseRules("# empty\n"));
    expect(findings.find((f) => f.pluginid === "40012")?.decision).toBe("FAIL");
    expect(findings.find((f) => f.pluginid === "10109")?.decision).toBe("WARN");
  });

  it("returns zero failures when every FAIL rule is ignored or absent", () => {
    const failures = runPipeline({
      reportJson: JSON.stringify(rawReport()),
      rulesTsv: "40012\tWARN\t(downgraded)\n",
      outDir: dir,
    });
    expect(failures).toBe(0);
  });

  it("rejects malformed rules files", () => {
    expect(() => parseRules("40012\tMAYBE\n")).toThrow(/decision must be/);
    expect(() => parseRules("abc\tFAIL\n")).toThrow(/invalid plugin id/);
    expect(() => parseRules("10015\tWARN\n10015\tFAIL\n")).toThrow(/duplicate rule/);
  });

  it("emits SARIF with error level for FAIL and warning for WARN", () => {
    const sarif = toSarif(decide(scrubReport(rawReport()), parseRules(RULES)));
    const levels = Object.fromEntries(sarif.runs[0].results.map((r) => [r.ruleId, r.level]));
    expect(levels).toEqual({ "zap-40012": "error", "zap-10015": "warning" });
  });
});
