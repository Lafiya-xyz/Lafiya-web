import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CANONICAL_CARD_HOSTS,
  classifyCardHost,
  levenshtein,
} from "../../lib/qr/canonicalOrigins";

/** Hostname as a browser sees it, so IDNs arrive punycode-encoded. */
const hostOf = (url: string) => new URL(url).hostname;

describe("classifyCardHost", () => {
  it("accepts canonical hosts and subdomains of lafiya.net", () => {
    for (const host of CANONICAL_CARD_HOSTS) {
      expect(classifyCardHost(host)).toBe("canonical");
    }
    expect(classifyCardHost("preview.lafiya.net")).toBe("canonical");
    expect(classifyCardHost("LAFIYA.NET.")).toBe("canonical");
  });

  it("flags punycode homoglyphs of lafiya.net as look-alikes", () => {
    // Cyrillic а (U+0430) in place of the Latin "a".
    const host = hostOf("https://lаfiya.net/card/c/abc");
    expect(host.startsWith("xn--")).toBe(true);
    expect(classifyCardHost(host)).toBe("lookalike");
  });

  it("flags punycode homoglyphs under a foreign TLD", () => {
    // Cyrillic е (U+0435) and і (U+0456) in a Latin-looking name.
    const host = hostOf("https://lаfіyа.nеt/card/c/abc");
    expect(host.startsWith("xn--")).toBe(true);
    expect(classifyCardHost(host)).toBe("lookalike");
  });

  it("flags look-alikes that contain the brand token", () => {
    expect(classifyCardHost("lafiya-care.com")).toBe("lookalike");
    expect(classifyCardHost("lafiya.net.attacker.example")).toBe("lookalike");
    expect(classifyCardHost("lafiyanet.com")).toBe("lookalike");
  });

  it("flags near misses of canonical hosts", () => {
    expect(classifyCardHost("lafiyy.net")).toBe("lookalike");
    expect(classifyCardHost("lafia.net")).toBe("lookalike");
  });

  it("leaves unrelated hosts unknown", () => {
    expect(classifyCardHost("attacker.com")).toBe("unknown");
    expect(classifyCardHost("")).toBe("unknown");
  });
});

describe("levenshtein", () => {
  it("computes edit distance", () => {
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("lafiya.net", "lafiya.net")).toBe(0);
  });
});

describe("published origins file", () => {
  it("matches CANONICAL_CARD_HOSTS so the well-known file cannot drift", () => {
    const published = JSON.parse(
      readFileSync(resolve(process.cwd(), "public/.well-known/lafiya-origins.json"), "utf8"),
    ) as { canonicalHosts: string[] };
    expect([...published.canonicalHosts].sort()).toEqual([...CANONICAL_CARD_HOSTS].sort());
  });
});
