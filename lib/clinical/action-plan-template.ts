import { createHash } from "node:crypto";

/**
 * Issue #1115: declarative, versioned action-plan template engine.
 *
 * A template is a versioned document describing the sections and fields of a
 * condition action plan (sickle-cell, anaphylaxis, epilepsy, diabetes, asthma).
 * Templates are declarative data: the renderer walks the sections, resolves
 * personalization slots against the patient's plan payload and emits a stable
 * plain-text rendering. Because the rendering is derived from the template
 * alone, porting an existing plan to a template is verifiable by snapshot
 * equality.
 *
 * Every template carries a content hash and must have a matching reviewer
 * sign-off for that exact hash (see `lib/clinical/action-plan-signoff.ts` and
 * the CI gate in `scripts/check-action-plan-signoff.mjs`).
 */

export const ACTION_PLAN_CONDITIONS = [
  "sickle-cell",
  "anaphylaxis",
  "epilepsy",
  "diabetes",
  "asthma",
] as const;

export type ActionPlanCondition = (typeof ACTION_PLAN_CONDITIONS)[number];

/** A personalization slot: `{{path.to.value}}` resolved against the payload. */
export type ActionPlanSlot = {
  /** Dotted path into the plan payload, e.g. "hydroxyurea.dose". */
  path: string;
  /** Label rendered before the value, e.g. "Hydroxyurea". */
  label: string;
  /** Optional unit appended after the value, e.g. "g/dL". */
  unit?: string;
  /** When true the line is omitted if the value is empty. */
  optional?: boolean;
};

export type ActionPlanSection = {
  id: string;
  title: string;
  /** Static instruction lines rendered verbatim, in order. */
  lines?: string[];
  /** Personalization slots rendered after the static lines. */
  slots?: ActionPlanSlot[];
};

export type ActionPlanTemplate = {
  condition: ActionPlanCondition;
  /** Semantic version of the template content. */
  version: string;
  title: string;
  /** Feature flag key gating the template for patients. */
  flag: string;
  sections: ActionPlanSection[];
};

export type ActionPlanSignOff = {
  condition: ActionPlanCondition;
  version: string;
  /** SHA-256 of the canonical template content (see `templateHash`). */
  hash: string;
  reviewer: string;
  reviewedAt: string;
};

/** Deterministic JSON serialization used for hashing. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

/** SHA-256 content hash of a template, independent of key ordering. */
export function templateHash(template: ActionPlanTemplate): string {
  return createHash("sha256").update(canonicalJson(template)).digest("hex");
}

/** Resolves a dotted path against an arbitrary payload. */
export function resolveSlot(payload: unknown, path: string): unknown {
  let current: unknown = payload;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function formatValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value
      .map((item) => formatValue(item))
      .filter((item): item is string => item !== null);
    return items.length > 0 ? items.join(", ") : null;
  }
  return null;
}

/**
 * Renders a template against a plan payload. Output is deterministic: the same
 * template and payload always produce byte-identical text.
 */
export function renderActionPlan(
  template: ActionPlanTemplate,
  payload: unknown,
): string {
  const out: string[] = [template.title];
  for (const section of template.sections) {
    const body: string[] = [];
    for (const line of section.lines ?? []) body.push(line);
    for (const slot of section.slots ?? []) {
      const value = formatValue(resolveSlot(payload, slot.path));
      if (value === null) {
        if (slot.optional) continue;
        body.push(`${slot.label}: —`);
        continue;
      }
      body.push(`${slot.label}: ${value}${slot.unit ? ` ${slot.unit}` : ""}`);
    }
    if (body.length === 0) continue;
    out.push("", section.title, ...body);
  }
  return out.join("\n");
}

/** True when a template is gated behind a flag and must not render unflagged. */
export function isTemplateFlagged(template: ActionPlanTemplate): boolean {
  return template.flag.length > 0;
}
