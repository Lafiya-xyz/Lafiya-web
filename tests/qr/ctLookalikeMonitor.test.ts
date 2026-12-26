import { describe, expect, it } from "vitest";
import {
  buildCtQueries,
  candidateHostnames,
  extractCtNames,
  findLookalikeNames,
  generateLookalikeLabels,
} from "../../lib/qr/ctLookalikeMonitor";

describe("generateLookalikeLabels", () => {
  const labels = generateLookalikeLabels();

  it("includes Cyrillic homoglyph substitutions of the brand token", () => {
    expect(labels).toContain("lаfiya");
    expect(labels).toContain("lafiіya");
  });

  it("includes deletions, duplications and transpositions", () => {
    expect(labels).toContain("lfiya");
    expect(labels).toContain("laafiya");
    expect(labels).toContain("lafiay");
  });

  it("never includes the genuine brand token", () => {
    expect(labels).not.toContain("lafiya");
  });
});

describe("candidateHostnames", () => {
  it("converts homoglyph labels to punycode, as CT logs store them", () => {
    const hosts = candidateHostnames(["lаfiya"], ["net"]);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].startsWith("xn--")).toBe(true);
  });
});

describe("buildCtQueries", () => {
  it("queries every candidate hostname plus the brand substring", () => {
    const queries = buildCtQueries();
    expect(queries).toContain("%lafiya%");
    expect(queries.some((q) => q.startsWith("xn--"))).toBe(true);
    expect(new Set(queries).size).toBe(queries.length);
  });
});

describe("extractCtNames", () => {
  it("splits multi-name rows, strips wildcards and dedupes", () => {
    const names = extractCtNames([
      { name_value: "*.Lafiya-Care.com\nlafiya-care.com" },
      { name_value: "lafiya.net" },
      {},
    ]);
    expect(names).toEqual(["lafiya-care.com", "lafiya.net"]);
  });
});

describe("findLookalikeNames", () => {
  it("keeps look-alikes and drops canonical and unrelated names", () => {
    const punycode = candidateHostnames(["lаfiya"], ["net"])[0];
    const found = findLookalikeNames([
      "app.lafiya.net",
      "example.com",
      "lafiya-care.com",
      punycode,
    ]);
    expect(found).toEqual(["lafiya-care.com", punycode]);
  });
});
