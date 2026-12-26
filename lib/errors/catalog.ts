/**
 * Domain error catalogue (issue #1021).
 *
 * Every error code that converted modules throw is declared here once. The
 * code is the stable machine identifier used by telemetry, HTTP bodies and
 * UI branching. Changing a code is a breaking change; changing a message is
 * not, because messages are not part of the contract.
 *
 * This file must stay free of imports so it can be loaded by the docs
 * generator (scripts/generate-errors-doc.ts) without the Next.js runtime.
 */

export type ErrorLevel = "warn" | "error";

export interface ErrorDefinition<Code extends string = string> {
  readonly code: Code;
  /** HTTP status returned by `toHttpResponse`. */
  readonly httpStatus: number;
  /** Key of the localized user-facing message. Never the message itself. */
  readonly messageKey: string;
  /** Whether the same request may succeed if the caller retries later. */
  readonly retryable: boolean;
  /** Severity for logs and telemetry. */
  readonly level: ErrorLevel;
}

export function defineError<const Code extends string>(
  definition: ErrorDefinition<Code>,
): Readonly<ErrorDefinition<Code>> {
  return Object.freeze({ ...definition });
}

export const DOMAIN_ERRORS = {
  INTERNAL_ERROR: defineError({
    code: "INTERNAL_ERROR",
    httpStatus: 500,
    messageKey: "errors.internal",
    retryable: false,
    level: "error",
  }),

  // lib/emergency
  INVALID_CAPABILITY: defineError({
    code: "INVALID_CAPABILITY",
    httpStatus: 400,
    messageKey: "errors.emergency.invalid_capability",
    retryable: false,
    level: "warn",
  }),
  INVALID_CARD_PIN: defineError({
    code: "INVALID_CARD_PIN",
    httpStatus: 400,
    messageKey: "errors.emergency.invalid_card_pin",
    retryable: false,
    level: "warn",
  }),
  CARD_PIN_GATE_UNAVAILABLE: defineError({
    code: "CARD_PIN_GATE_UNAVAILABLE",
    httpStatus: 503,
    messageKey: "errors.emergency.card_pin_gate_unavailable",
    retryable: true,
    level: "error",
  }),

  // lib/account
  OTP_SEND_FAILED: defineError({
    code: "OTP_SEND_FAILED",
    httpStatus: 502,
    messageKey: "errors.account.otp_send_failed",
    retryable: true,
    level: "error",
  }),
  BLOCKING_KEYS_UNAVAILABLE: defineError({
    code: "BLOCKING_KEYS_UNAVAILABLE",
    httpStatus: 503,
    messageKey: "errors.account.blocking_keys_unavailable",
    retryable: true,
    level: "error",
  }),
  DUPLICATE_CHECK_UNAVAILABLE: defineError({
    code: "DUPLICATE_CHECK_UNAVAILABLE",
    httpStatus: 503,
    messageKey: "errors.account.duplicate_check_unavailable",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_KEY_LOOKUP_FAILED: defineError({
    code: "ACCOUNT_KEY_LOOKUP_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_KEY_DESTROY_FAILED: defineError({
    code: "ACCOUNT_KEY_DESTROY_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_SHRED_AUDIT_FAILED: defineError({
    code: "ACCOUNT_SHRED_AUDIT_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_CAPABILITY_LIST_FAILED: defineError({
    code: "ACCOUNT_CAPABILITY_LIST_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_CAPABILITY_REVOKE_FAILED: defineError({
    code: "ACCOUNT_CAPABILITY_REVOKE_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_AVATAR_LIST_FAILED: defineError({
    code: "ACCOUNT_AVATAR_LIST_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_AVATAR_REMOVE_FAILED: defineError({
    code: "ACCOUNT_AVATAR_REMOVE_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),
  ACCOUNT_AUTH_DELETE_FAILED: defineError({
    code: "ACCOUNT_AUTH_DELETE_FAILED",
    httpStatus: 500,
    messageKey: "errors.account.delete_failed",
    retryable: true,
    level: "error",
  }),

  // lib/notifications
  SMS_ROUTING_INVALID: defineError({
    code: "SMS_ROUTING_INVALID",
    httpStatus: 500,
    messageKey: "errors.notifications.sms_routing_invalid",
    retryable: false,
    level: "error",
  }),
  SMS_ROUTE_NOT_FOUND: defineError({
    code: "SMS_ROUTE_NOT_FOUND",
    httpStatus: 500,
    messageKey: "errors.notifications.sms_route_not_found",
    retryable: false,
    level: "error",
  }),
  NOTIFICATION_PHI_FIELD_BLOCKED: defineError({
    code: "NOTIFICATION_PHI_FIELD_BLOCKED",
    httpStatus: 500,
    messageKey: "errors.notifications.phi_field_blocked",
    retryable: false,
    level: "error",
  }),
  NOTIFICATION_TEMPLATE_UNKNOWN: defineError({
    code: "NOTIFICATION_TEMPLATE_UNKNOWN",
    httpStatus: 500,
    messageKey: "errors.notifications.template_unknown",
    retryable: false,
    level: "error",
  }),
  NOTIFICATION_TEMPLATE_LOCALE_MISSING: defineError({
    code: "NOTIFICATION_TEMPLATE_LOCALE_MISSING",
    httpStatus: 500,
    messageKey: "errors.notifications.template_locale_missing",
    retryable: false,
    level: "error",
  }),
  SECURITY_EVENT_UNKNOWN: defineError({
    code: "SECURITY_EVENT_UNKNOWN",
    httpStatus: 500,
    messageKey: "errors.notifications.security_event_unknown",
    retryable: false,
    level: "error",
  }),
} as const;

export type DomainErrorCode = keyof typeof DOMAIN_ERRORS;

export const DOMAIN_ERROR_CODES = Object.freeze(
  Object.keys(DOMAIN_ERRORS) as DomainErrorCode[],
);
