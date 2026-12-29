/**
 * Issue #764: in-app notification inbox.
 *
 * Persisted rows carry only a fixed event type and a localization key
 * (never rendered text or PHI). Writes are idempotent per event key, so an
 * outbox retry cannot create a duplicate row.
 */

export const INBOX_NOTIFICATION_TYPES = [
  "new_sign_in",
  "mfa_change",
  "data_export",
  "card_rotation",
  "break_glass_access",
  "triage_note",
] as const;

export type InboxNotificationType = (typeof INBOX_NOTIFICATION_TYPES)[number];

export const INBOX_RETENTION_DAYS = 180;

export type InboxNotification = {
  id: string;
  type: InboxNotificationType;
  body_key: string;
  created_at: string;
  read_at: string | null;
};

export type InboxPayload = {
  event_key: string;
  type: InboxNotificationType;
  body_key: string;
  card_public_id: string;
};

/**
 * Issue #1069: responder triage notes synced from an offline device.
 *
 * Notes are stored encrypted on the device and delivered to the patient's
 * inbox only. They never trigger push notifications, and they are visible to
 * the next responder who scans the card only while the patient has opted in
 * (attach_until is in the future).
 */
export type TriageNotePayload = InboxPayload & {
  type: "triage_note";
  note_id: string;
  /** ISO timestamp of the note as recorded by the responder. */
  recorded_at: string;
  /** ISO timestamp of the scan that authorized the note. */
  scan_at: string;
  /** Patient opt-in window end; null means not attached to the card. */
  attach_until: string | null;
};

/** Maximum hours a patient may attach a triage note to their card. */
export const TRIAGE_NOTE_MAX_ATTACH_HOURS = 72;

/** Notification types that must never fan out to push channels. */
export const SILENT_INBOX_NOTIFICATION_TYPES: readonly InboxNotificationType[] = [
  "triage_note",
];

export function isSilentNotificationType(
  type: InboxNotificationType,
): boolean {
  return SILENT_INBOX_NOTIFICATION_TYPES.includes(type);
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_TIMESTAMP.test(value);
}

/**
 * Validates a triage-note inbox payload. Returns null when the payload is not
 * a safe triage note row (including when the opt-in window is malformed).
 */
export function parseTriageNotePayload(
  payload: Record<string, unknown>,
): TriageNotePayload | null {
  const base = parseInboxPayload(payload);
  if (!base || base.type !== "triage_note") return null;
  const { note_id, recorded_at, scan_at, attach_until } = payload;
  if (typeof note_id !== "string" || note_id.length === 0 || note_id.length > 200)
    return null;
  if (!isIsoTimestamp(recorded_at) || !isIsoTimestamp(scan_at)) return null;
  if (attach_until !== null && !isIsoTimestamp(attach_until)) return null;
  return {
    ...base,
    type: "triage_note",
    note_id,
    recorded_at,
    scan_at,
    attach_until: attach_until as string | null,
  };
}

/**
 * Computes the opt-in window end for attaching a note to the card. Returns
 * null when the requested hours are out of range or the note is not attached.
 */
export function computeAttachUntil(
  now: Date,
  hours: number,
): string | null {
  if (!Number.isFinite(hours) || hours <= 0) return null;
  const capped = Math.min(hours, TRIAGE_NOTE_MAX_ATTACH_HOURS);
  return new Date(now.getTime() + capped * 60 * 60 * 1000).toISOString();
}

/**
 * Whether a triage note is currently visible to a responder scanning the card.
 * Requires explicit patient opt-in (attach_until in the future).
 */
export function isNoteVisibleToResponder(
  note: Pick<TriageNotePayload, "attach_until">,
  now: Date,
): boolean {
  if (!note.attach_until) return false;
  const until = Date.parse(note.attach_until);
  return Number.isFinite(until) && until > now.getTime();
}

const BODY_KEY = /^[a-z0-9_.]{1,100}$/;

/** Validates an outbox payload; returns null when it is not a safe inbox row. */
export function parseInboxPayload(
  payload: Record<string, unknown>,
): InboxPayload | null {
  const { event_key, type, body_key, card_public_id } = payload;
  if (
    typeof event_key !== "string" ||
    event_key.length === 0 ||
    event_key.length > 200
  ) {
    return null;
  }
  if (!INBOX_NOTIFICATION_TYPES.includes(type as InboxNotificationType))
    return null;
  if (typeof body_key !== "string" || !BODY_KEY.test(body_key)) return null;
  if (typeof card_public_id !== "string" || card_public_id.length === 0)
    return null;
  return {
    event_key,
    type: type as InboxNotificationType,
    body_key,
    card_public_id,
  };
}

/** English fallbacks for body keys; never interpolates user data. */
export const INBOX_MESSAGES: Record<InboxNotificationType, string> = {
  new_sign_in: "A new sign-in to your account was detected.",
  mfa_change: "Your two-factor authentication settings changed.",
  data_export: "A copy of your data was exported.",
  card_rotation: "Your emergency card link was rotated.",
  break_glass_access: "Your emergency card was accessed in an emergency.",
  triage_note: "A responder added triage notes from an offline scan.",
};

export function unreadCount(items: readonly InboxNotification[]): number {
  return items.filter((item) => item.read_at === null).length;
}

/** Merges a realtime insert/update into the list, newest first, without duplicates. */
export function upsertNotification(
  items: readonly InboxNotification[],
  next: InboxNotification,
): InboxNotification[] {
  const rest = items.filter((item) => item.id !== next.id);
  return [next, ...rest].sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
}
