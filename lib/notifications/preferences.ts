/**
 * Notification preferences, quiet hours and mandatory-channel rules (issue #804).
 *
 * Enforced inside the notification service (`sendNotification`), never at call
 * sites. Mandatory classes — break-glass card access and sign-in from a new
 * device — ignore every preference, including quiet hours.
 */

import type { NotificationChannel } from "./types";

export type EventClass =
  | "new_device_signin"
  | "break_glass_access"
  | "account_updates"
  | "reminders"
  | "payout_settled";
export type Priority = "mandatory" | "normal" | "low";

export const DEFAULT_TIMEZONE = "Africa/Lagos"; // WAT, UTC+1, no DST

export const EVENT_CLASSES: Record<EventClass, { priority: Priority; label: string; why?: string }> = {
  new_device_signin: {
    priority: "mandatory",
    label: "Sign-in from a new device",
    why: "Lets you stop someone else using your account straight away.",
  },
  break_glass_access: {
    priority: "mandatory",
    label: "Emergency (break-glass) card access",
    why: "Your emergency record was opened; you must always be told.",
  },
  account_updates: { priority: "normal", label: "Account and CHW updates" },
  reminders: { priority: "low", label: "Reminders" },
  payout_settled: {
    priority: "normal",
    label: "Payout receipts",
    why: "A durable record of each payout you receive.",
  },
};

export const TEMPLATE_CLASS: Record<string, EventClass> = {
  "security.new_signin": "new_device_signin",
  "emergency.card_accessed": "break_glass_access",
  "chw.verification_complete": "account_updates",
  "chw.reattestation_requested": "reminders",
  "chw.certification_expiring": "account_updates",
  "payout.settled": "payout_settled",
  "chw.reverification_reminder": "reminders",
};

/**
 * Templates that are transactional receipts: they are never batched and are
 * routed over the transactional SMS path so they are not delayed by bulk
 * campaigns. They still honour channel opt-outs and quiet hours.
 */
export const TRANSACTIONAL_TEMPLATES: ReadonlySet<string> = new Set(["payout.settled"]);

export interface NotificationPreferences {
  timezone: string;
  /** Minutes after local midnight; null disables quiet hours. */
  quietStart: number | null;
  quietEnd: number | null;
  /** Explicit opt-outs: channels[class][channel] === false disables it. */
  channels: Partial<Record<EventClass, Partial<Record<NotificationChannel, boolean>>>>;
  batchLowPriority: boolean;
  /**
   * Safety mode (issue #977). When enabled, non-mandatory notifications are
   * reduced to generic wording or suppressed entirely, and mandatory notices
   * are delivered with neutral copy that never mentions safety mode.
   */
  safetyMode: boolean;
}

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  timezone: DEFAULT_TIMEZONE,
  quietStart: null,
  quietEnd: null,
  channels: {},
  batchLowPriority: true,
  safetyMode: false,
};

/**
 * Neutral copy used while safety mode is active. Nothing here may hint that
 * safety mode was enabled or that any protective action was taken.
 */
export const SAFETY_MODE_GENERIC_BODY = "Your settings were updated";

/** Templates whose content is replaced with generic copy under safety mode. */
export const SAFETY_MODE_GENERIC_TEMPLATES: ReadonlySet<string> = new Set([
  "chw.verification_complete",
  "chw.reattestation_requested",
]);

/**
 * Mandatory templates that must still be delivered under safety mode, but
 * with neutral wording. Their content is never rewritten to mention safety
 * mode; only the surrounding copy is kept generic.
 */
export const SAFETY_MODE_NEUTRAL_MANDATORY_TEMPLATES: ReadonlySet<string> = new Set([
  "security.new_signin",
  "emergency.card_accessed",
]);

/** Neutral bodies for mandatory notices delivered during safety mode. */
export const SAFETY_MODE_MANDATORY_BODY: Record<string, string> = {
  "security.new_signin": "A sign-in to your account was recorded.",
  "emergency.card_accessed": "Your emergency record was accessed.",
};

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Minutes after local midnight in `timezone` (falls back to WAT). */
export function localMinutes(at: Date, timezone: string): number {
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Quiet window is [start, end); wraps past midnight when start > end. */
export function inQuietHours(at: Date, prefs: NotificationPreferences): boolean {
  const { quietStart: s, quietEnd: e } = prefs;
  if (s === null || e === null || s === e) return false;
  const now = localMinutes(at, prefs.timezone);
  return s < e ? now >= s && now < e : now >= s || now < e;
}

export type Decision = "send" | "defer" | "batch" | "skip";

/**
 * Decide what to do with a notification. Unknown templates are treated as
 * mandatory so a missing mapping can never silence a message.
 *
 * Under safety mode (issue #977) mandatory classes are still delivered (never
 * silenced), while non-mandatory notifications are suppressed entirely so no
 * content can reveal that safety mode was enabled.
 */
export function decide(
  template: string,
  channel: NotificationChannel,
  prefs: NotificationPreferences = DEFAULT_PREFERENCES,
  at: Date = new Date(),
): Decision {
  const cls = TEMPLATE_CLASS[template];
  if (!cls || EVENT_CLASSES[cls].priority === "mandatory") return "send";
  if (prefs.safetyMode) return "skip";
  if (prefs.channels[cls]?.[channel] === false) return "skip";
  if (TRANSACTIONAL_TEMPLATES.has(template)) {
    return inQuietHours(at, prefs) ? "defer" : "send";
  }
  if (EVENT_CLASSES[cls].priority === "low" && prefs.batchLowPriority) return "batch";
  if (inQuietHours(at, prefs)) return "defer";
  return "send";
}

/** True when the template must be sent over the transactional SMS route. */
export function isTransactional(template: string): boolean {
  return TRANSACTIONAL_TEMPLATES.has(template);
}

export interface RenderedNotification {
  /** Body copy to deliver. */
  body: string;
  /** True when the body was replaced with generic/neutral copy. */
  generic: boolean;
}

/**
 * Render the body for a notification, applying safety-mode suppression.
 *
 * - Non-mandatory templates are replaced with generic copy (or suppressed by
 *   `decide` returning "skip").
 * - Mandatory templates keep their delivery but use neutral wording that never
 *   mentions safety mode.
 * - When safety mode is off, the caller-provided body is returned unchanged.
 */
export function renderBody(
  template: string,
  body: string,
  prefs: NotificationPreferences = DEFAULT_PREFERENCES,
): RenderedNotification {
  if (!prefs.safetyMode) return { body, generic: false };
  const cls = TEMPLATE_CLASS[template];
  if (!cls || EVENT_CLASSES[cls].priority === "mandatory") {
    const neutral = SAFETY_MODE_MANDATORY_BODY[template];
    return neutral ? { body: neutral, generic: true } : { body, generic: false };
  }
  if (SAFETY_MODE_GENERIC_TEMPLATES.has(template)) {
    return { body: SAFETY_MODE_GENERIC_BODY, generic: true };
  }
  return { body: SAFETY_MODE_GENERIC_BODY, generic: true };
}

type Row = {
  timezone: string;
  quiet_start: number | null;
  quiet_end: number | null;
  channels: NotificationPreferences["channels"] | null;
  batch_low_priority: boolean;
  safety_mode?: boolean | null;
};

export function fromRow(row: Row | null): NotificationPreferences {
  if (!row) return DEFAULT_PREFERENCES;
  return {
    timezone: row.timezone || DEFAULT_TIMEZONE,
    quietStart: row.quiet_start,
    quietEnd: row.quiet_end,
    channels: row.channels ?? {},
    batchLowPriority: row.batch_low_priority,
    safetyMode: row.safety_mode ?? false,
  };
}

/**
 * Patient re-verification reminder path (issue #1054).
 *
 * The scheduling job asks this helper whether a reminder should go out now,
 * on which channel, and with which one-tap "confirm availability" link. The
 * decision always goes through `decide`, so opt-outs, quiet hours, low-priority
 * batching and safety mode are enforced exactly as for every other message.
 */
export const REVERIFICATION_REMINDER_TEMPLATE = "chw.reverification_reminder";

/** Channel preference order used when the patient has no explicit preference. */
export const DEFAULT_REMINDER_CHANNEL_ORDER: readonly NotificationChannel[] = ["sms", "push", "email"];

export interface ReverificationReminderInput {
  /** Patient's notification preferences. */
  prefs: NotificationPreferences;
  /** Channels the patient can actually receive on (e.g. verified contact points). */
  availableChannels: readonly NotificationChannel[];
  /** Optional explicit preferred channel; falls back to `DEFAULT_REMINDER_CHANNEL_ORDER`. */
  preferredChannel?: NotificationChannel | null;
  /** Time the job is evaluating the reminder. */
  at?: Date;
  /** Signed one-tap "confirm availability" link for this visit request. */
  confirmUrl: string;
  /** ISO timestamp at which the attestation expires (for copy only). */
  expiresAt?: string;
}

export type ReverificationReminderPlan =
  | {
      action: "send";
      channel: NotificationChannel;
      template: string;
      confirmUrl: string;
      /** Earliest time to retry when the message was deferred by quiet hours. */
      deferUntil?: Date;
    }
  | {
      action: "defer";
      channel: NotificationChannel;
      template: string;
      confirmUrl: string;
      /** Local time when quiet hours end, as a Date. */
      deferUntil: Date;
    }
  | {
      action: "skip";
      reason: "no_channel" | "opted_out" | "safety_mode";
      template: string;
    };

/** Returns the next instant at which quiet hours end for the given preferences. */
export function quietHoursEnd(at: Date, prefs: NotificationPreferences): Date {
  const { quietStart: s, quietEnd: e } = prefs;
  if (s === null || e === null || s === e) return at;
  const now = localMinutes(at, prefs.timezone);
  const minutesUntilEnd = e > now ? e - now : 24 * 60 - now + e;
  return new Date(at.getTime() + minutesUntilEnd * 60_000);
}

/**
 * Choose the channel to use for a re-verification reminder. Explicit opt-outs
 * (`channels.reminders[channel] === false`) are respected, and the patient's
 * preferred channel wins when it is available and not opted out.
 */
export function selectReminderChannel(
  prefs: NotificationPreferences,
  availableChannels: readonly NotificationChannel[],
  preferredChannel?: NotificationChannel | null,
): NotificationChannel | null {
  const optedOut = (ch: NotificationChannel) => prefs.channels.reminders?.[ch] === false;
  const candidates: NotificationChannel[] = [];
  if (preferredChannel) candidates.push(preferredChannel);
  for (const ch of DEFAULT_REMINDER_CHANNEL_ORDER) candidates.push(ch);
  for (const ch of availableChannels) candidates.push(ch);
  for (const ch of candidates) {
    if (availableChannels.includes(ch) && !optedOut(ch)) return ch;
  }
  return null;
}

/**
 * Decide whether to send a re-verification reminder now, defer it past quiet
 * hours, or skip it. Never bypasses `decide`.
 */
export function planReverificationReminder(input: ReverificationReminderInput): ReverificationReminderPlan {
  const at = input.at ?? new Date();
  const template = REVERIFICATION_REMINDER_TEMPLATE;
  const channel = selectReminderChannel(input.prefs, input.availableChannels, input.preferredChannel);

  if (input.prefs.safetyMode) {
    return { action: "skip", reason: "safety_mode", template };
  }
  if (!channel) {
    const anyOptedOut = input.availableChannels.some((ch) => input.prefs.channels.reminders?.[ch] === false);
    return { action: "skip", reason: anyOptedOut ? "opted_out" : "no_channel", template };
  }

  const decision = decide(template, channel, input.prefs, at);
  if (decision === "skip") {
    return { action: "skip", reason: "opted_out", template };
  }
  if (decision === "defer") {
    return {
      action: "defer",
      channel,
      template,
      confirmUrl: input.confirmUrl,
      deferUntil: quietHoursEnd(at, input.prefs),
    };
  }
  // "send" and "batch" both mean the reminder is due; low-priority batching is
  // handled by the notification service, not by the scheduling job.
  return { action: "send", channel, template, confirmUrl: input.confirmUrl };
}

/**
 * Build a signed one-tap "confirm availability" link for a visit request.
 * The signature covers the request id and expiry so links cannot be replayed
 * or forged; the caller supplies the HMAC implementation.
 */
export function buildConfirmAvailabilityUrl(params: {
  baseUrl: string;
  requestId: string;
  expiresAt: string;
  sign: (payload: string) => string;
}): string {
  const payload = `${params.requestId}.${params.expiresAt}`;
  const signature = params.sign(payload);
  const url = new URL(`/reverification/confirm/${encodeURIComponent(params.requestId)}`, params.baseUrl);
  url.searchParams.set("exp", params.expiresAt);
  url.searchParams.set("sig", signature);
  return url.toString();
}

/** Verify a confirm-availability link signature. */
export function verifyConfirmAvailabilityUrl(params: {
  requestId: string;
  expiresAt: string;
  signature: string;
  verify: (payload: string, signature: string) => boolean;
}): boolean {
  return params.verify(`${params.requestId}.${params.expiresAt}`, params.signature);
}
