/**
 * Issue #1112: structured responder feedback on a capability card.
 *
 * Pure, side-effect-free core: category/severity taxonomy, validation, the
 * safety-triage queue projection (priority + SLA deadline + on-call page) and
 * the patient-notification copy. No PHI, no capability tokens, no I/O.
 */

export const FEEDBACK_CATEGORIES = [
  "safety",
  "accuracy",
  "availability",
  "privacy",
  "usability",
  "other",
] as const;

export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export const FEEDBACK_SEVERITIES = ["critical", "high", "medium", "low"] as const;

export type FeedbackSeverity = (typeof FEEDBACK_SEVERITIES)[number];

/** Categories that can harm a patient if the card is wrong or missing. */
export const SAFETY_CATEGORIES: readonly FeedbackCategory[] = [
  "safety",
  "accuracy",
];

export const FEEDBACK_TEXT_MAX_LENGTH = 1000;

/** Triage SLA per severity, in minutes, for the safety queue. */
export const TRIAGE_SLA_MINUTES: Record<FeedbackSeverity, number> = {
  critical: 60,
  high: 240,
  medium: 1440,
  low: 4320,
};

export interface ResponderFeedbackInput {
  category: string;
  severity: string;
  freeText?: string | null;
  hazardRef?: string | null;
}

export interface ResponderFeedback {
  category: FeedbackCategory;
  severity: FeedbackSeverity;
  freeText: string | null;
  hazardRef: string | null;
}

export type FeedbackValidationResult =
  | { ok: true; value: ResponderFeedback }
  | { ok: false; errors: string[] };

const HAZARD_REF_PATTERN = /^HZ-[0-9]{3}$/;

function isCategory(value: string): value is FeedbackCategory {
  return (FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

function isSeverity(value: string): value is FeedbackSeverity {
  return (FEEDBACK_SEVERITIES as readonly string[]).includes(value);
}

/** Validates and normalizes a responder feedback submission. */
export function validateResponderFeedback(
  input: ResponderFeedbackInput,
): FeedbackValidationResult {
  const errors: string[] = [];
  const category = typeof input.category === "string" ? input.category.trim() : "";
  const severity = typeof input.severity === "string" ? input.severity.trim() : "";
  if (!isCategory(category)) errors.push("category: unknown category");
  if (!isSeverity(severity)) errors.push("severity: unknown severity");

  let freeText: string | null = null;
  if (input.freeText !== undefined && input.freeText !== null) {
    const trimmed = String(input.freeText).trim();
    if (trimmed.length > FEEDBACK_TEXT_MAX_LENGTH) {
      errors.push(
        `freeText: must be at most ${FEEDBACK_TEXT_MAX_LENGTH} characters`,
      );
    } else if (trimmed.length > 0) {
      freeText = trimmed;
    }
  }

  let hazardRef: string | null = null;
  if (input.hazardRef !== undefined && input.hazardRef !== null) {
    const trimmed = String(input.hazardRef).trim();
    if (trimmed.length > 0) {
      if (!HAZARD_REF_PATTERN.test(trimmed)) {
        errors.push("hazardRef: must match HZ-000");
      } else {
        hazardRef = trimmed;
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      category: category as FeedbackCategory,
      severity: severity as FeedbackSeverity,
      freeText,
      hazardRef,
    },
  };
}

export interface TriageQueueItem {
  priority: "high" | "normal";
  pageOnCall: boolean;
  slaMinutes: number;
  slaDueAt: string;
}

/**
 * Projects a validated report onto the safety-triage queue: safety categories
 * always become a high-priority item and page the on-call clinician.
 */
export function buildTriageQueueItem(
  feedback: ResponderFeedback,
  { receivedAt = new Date() }: { receivedAt?: Date } = {},
): TriageQueueItem {
  const isSafety = SAFETY_CATEGORIES.includes(feedback.category);
  const slaMinutes = TRIAGE_SLA_MINUTES[feedback.severity];
  return {
    priority: isSafety ? "high" : "normal",
    pageOnCall: isSafety,
    slaMinutes,
    slaDueAt: new Date(receivedAt.getTime() + slaMinutes * 60_000).toISOString(),
  };
}

/**
 * Patient-facing notification copy for a safety report. Clinically reviewed
 * wording: no diagnosis, no alarm, no responder identity, no free text.
 */
export const PATIENT_SAFETY_NOTIFICATION_COPY =
  "Someone who viewed your emergency card reported a possible problem with " +
  "the information shown. Our clinical safety team is reviewing it. Please " +
  "check that your blood group, allergies and emergency contacts are up to " +
  "date.";

/** Whether the patient may be notified: safety reports only, opt-in gated. */
export function shouldNotifyPatient(
  feedback: ResponderFeedback,
  { patientOptedIn }: { patientOptedIn: boolean },
): boolean {
  return patientOptedIn && SAFETY_CATEGORIES.includes(feedback.category);
}
