import { describe, expect, it } from "vitest";

import { CARD_ROLES } from "@/lib/clinical/card-role-layout";

import {
  CARD_RENDITIONS,
  ifNoneMatchMatches,
  renderEtag,
  renderKey,
  type RenderKeyInputs,
} from "./render-key";

const BASE: RenderKeyInputs = {
  recordRevisionId: "rev-1",
  visibilityPolicyVersion: 1,
  locale: "en",
  roleLayout: "paramedic",
  rendition: "standard",
  templateBuildId: "build-a",
};

/** Deterministic PRNG so the property test is reproducible. */
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(next: () => number, values: readonly T[]): T {
  return values[Math.floor(next() * values.length)] as T;
}

function randomInputs(next: () => number): RenderKeyInputs {
  return {
    recordRevisionId: `rev-${Math.floor(next() * 50)}`,
    visibilityPolicyVersion: Math.floor(next() * 5),
    locale: pick(next, ["en", "fr", "ha", "yo", "ig"]),
    roleLayout: pick(next, CARD_ROLES),
    rendition: pick(next, CARD_RENDITIONS),
    templateBuildId: `build-${Math.floor(next() * 4)}`,
  };
}

const ALTERNATES: { [K in keyof RenderKeyInputs]: RenderKeyInputs[K][] } = {
  recordRevisionId: ["rev-2", "rev-1 "],
  visibilityPolicyVersion: [0, 2],
  locale: ["fr", "EN"],
  roleLayout: ["ed_clinician", "pharmacist"],
  rendition: ["text", "print"],
  templateBuildId: ["build-b", "build-a "],
};

describe("render keys (issue #1023)", () => {
  it("is deterministic and hex-encoded SHA-256", () => {
    expect(renderKey(BASE)).toMatch(/^[0-9a-f]{64}$/);
    expect(renderKey({ ...BASE })).toBe(renderKey(BASE));
  });

  it("changes when any single input changes (property over random inputs)", () => {
    const next = prng(1023);
    for (let i = 0; i < 300; i++) {
      const inputs = randomInputs(next);
      const key = renderKey(inputs);
      for (const field of Object.keys(ALTERNATES) as (keyof RenderKeyInputs)[]) {
        for (const alternate of ALTERNATES[field]) {
          if (alternate === inputs[field]) continue;
          const mutated = { ...inputs, [field]: alternate } as RenderKeyInputs;
          expect(renderKey(mutated)).not.toBe(key);
        }
      }
    }
  });

  it("never collides across distinct random input sets", () => {
    const next = prng(42);
    const seen = new Map<string, string>();
    for (let i = 0; i < 500; i++) {
      const inputs = randomInputs(next);
      const identity = JSON.stringify(inputs);
      const key = renderKey(inputs);
      const previous = seen.get(key);
      if (previous !== undefined) expect(previous).toBe(identity);
      seen.set(key, identity);
    }
  });

  it("never includes the capability token", () => {
    const token = "lafiya_e1_" + "A".repeat(43);
    const withToken = { ...BASE, capabilityToken: token } as RenderKeyInputs;
    expect(renderKey(withToken)).toBe(renderKey(BASE));
  });

  it("never lets two patients' capabilities share a key", () => {
    const patientA = renderKey({ ...BASE, recordRevisionId: "patient-a-rev-7" });
    const patientB = renderKey({ ...BASE, recordRevisionId: "patient-b-rev-7" });
    expect(patientA).not.toBe(patientB);
  });

  it("rejects inputs outside the key contract", () => {
    expect(() => renderKey({ ...BASE, recordRevisionId: "" })).toThrow(
      "INVALID_RENDER_KEY_INPUT",
    );
    expect(() => renderKey({ ...BASE, visibilityPolicyVersion: -1 })).toThrow(
      "INVALID_RENDER_KEY_INPUT",
    );
    expect(() =>
      renderKey({ ...BASE, roleLayout: "nurse" as RenderKeyInputs["roleLayout"] }),
    ).toThrow("INVALID_RENDER_KEY_INPUT");
  });
});

describe("render ETags (issue #1023)", () => {
  const key = renderKey(BASE);
  const etag = renderEtag(key);

  it("emits a strong, quoted ETag from the key", () => {
    expect(etag).toBe(`"${key}"`);
    expect(etag.startsWith("W/")).toBe(false);
  });

  it("matches If-None-Match only for the exact strong tag", () => {
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`W/${etag}`, etag)).toBe(false);
    expect(ifNoneMatchMatches(`"${"0".repeat(64)}"`, etag)).toBe(false);
    expect(ifNoneMatchMatches(null, etag)).toBe(false);
  });
});
