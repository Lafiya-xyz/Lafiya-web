import { z } from "zod";

/**
 * Issue #1100: deterministic, dependency-free input generation derived from a
 * Zod schema, plus adversarial mutators.
 *
 * `fast-check` is not a dependency of this repository, so the generator is a
 * small seeded PRNG-based sampler. It is deterministic for a given seed, which
 * keeps the PR run reproducible and lets the nightly job replay counterexamples.
 */

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length) % values.length];
}

function intBetween(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const STRING_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- .@/:";

function randomString(rng: Rng, maxLength = 24): string {
  const length = intBetween(rng, 0, maxLength);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += STRING_ALPHABET[intBetween(rng, 0, STRING_ALPHABET.length - 1)];
  }
  return out;
}

/** Sample a value that should satisfy `schema` (best effort). */
export function sampleFromSchema(schema: z.ZodType, rng: Rng, depth = 0): unknown {
  if (depth > 4) return null;

  const def = (schema as unknown as { _zod?: { def?: Record<string, unknown> } })
    ._zod?.def;
  const type = typeof def?.type === "string" ? (def.type as string) : undefined;

  switch (type) {
    case "string": {
      const checks = (def?.checks as Array<{ _zod?: { def?: Record<string, unknown> } }>) ?? [];
      for (const check of checks) {
        const checkDef = check?._zod?.def;
        if (checkDef?.format === "regex" && checkDef.pattern instanceof RegExp) {
          const candidate = sampleFromRegex(checkDef.pattern, rng);
          if (candidate !== undefined) return candidate;
        }
      }
      return randomString(rng);
    }
    case "number":
      return intBetween(rng, -1000, 1000);
    case "boolean":
      return rng() < 0.5;
    case "null":
      return null;
    case "undefined":
      return undefined;
    case "literal":
      return def?.values ? pick(rng, def.values as unknown[]) : null;
    case "enum":
      return def?.entries ? pick(rng, Object.values(def.entries as object)) : null;
    case "array": {
      const inner = def?.element as z.ZodType | undefined;
      const length = intBetween(rng, 0, 3);
      const out: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        out.push(inner ? sampleFromSchema(inner, rng, depth + 1) : null);
      }
      return out;
    }
    case "object": {
      const shape = (def?.shape as Record<string, z.ZodType> | undefined) ?? {};
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(shape)) {
        out[key] = sampleFromSchema(value, rng, depth + 1);
      }
      return out;
    }
    case "optional":
    case "nullable":
    case "default":
    case "readonly": {
      const inner = def?.innerType as z.ZodType | undefined;
      return inner ? sampleFromSchema(inner, rng, depth + 1) : null;
    }
    case "union": {
      const options = (def?.options as z.ZodType[] | undefined) ?? [];
      return options.length
        ? sampleFromSchema(pick(rng, options), rng, depth + 1)
        : null;
    }
    default:
      return randomString(rng);
  }
}

function sampleFromRegex(pattern: RegExp, rng: Rng): string | undefined {
  const source = pattern.source;
  // Handle the common `^[A-Za-z0-9_-]{min,max}$` shape used across the repo.
  const charClass = /^\^\[([^\]]+)\]\{(\d+),(\d+)\}\$$/.exec(source);
  if (charClass) {
    const [, chars, minRaw, maxRaw] = charClass;
    const min = Number(minRaw);
    const max = Number(maxRaw);
    const length = intBetween(rng, min, max);
    let out = "";
    for (let i = 0; i < length; i += 1) {
      out += chars[intBetween(rng, 0, chars.length - 1)];
    }
    return out;
  }
  return undefined;
}

const ADVERSARIAL_VALUES: readonly unknown[] = [
  null,
  undefined,
  "",
  " ",
  "\u0000",
  "\uD800",
  "__proto__",
  "constructor",
  "a".repeat(10_000),
  -1,
  0,
  Number.MAX_SAFE_INTEGER,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  true,
  [],
  {},
  [{}, {}, {}],
  { __proto__: { polluted: true } },
  "<script>alert(1)</script>",
  "../../etc/passwd",
];

/** Mutate a sampled value into an adversarial variant. */
export function mutate(value: unknown, rng: Rng): unknown {
  const roll = rng();
  if (roll < 0.35) return pick(rng, ADVERSARIAL_VALUES);
  if (roll < 0.6 && value && typeof value === "object" && !Array.isArray(value)) {
    const clone: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    const keys = Object.keys(clone);
    if (keys.length > 0) {
      const key = pick(rng, keys);
      clone[key] = pick(rng, ADVERSARIAL_VALUES);
    } else {
      clone[pick(rng, ["extra", "__proto__", "constructor"])] = pick(
        rng,
        ADVERSARIAL_VALUES,
      );
    }
    return clone;
  }
  if (roll < 0.8 && Array.isArray(value)) {
    return [...value, pick(rng, ADVERSARIAL_VALUES)];
  }
  return pick(rng, ADVERSARIAL_VALUES);
}

export type FuzzCase = {
  seed: number;
  value: unknown;
  mutated: boolean;
};

/** Generate `count` deterministic fuzz cases for a schema. */
export function generateCases(
  schema: z.ZodType,
  count: number,
  baseSeed = 1,
): FuzzCase[] {
  const cases: FuzzCase[] = [];
  for (let i = 0; i < count; i += 1) {
    const seed = baseSeed + i;
    const rng = mulberry32(seed);
    const sampled = sampleFromSchema(schema, rng);
    const mutated = i % 2 === 1;
    cases.push({
      seed,
      value: mutated ? mutate(sampled, rng) : sampled,
      mutated,
    });
  }
  return cases;
}
