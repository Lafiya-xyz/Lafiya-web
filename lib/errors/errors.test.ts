import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DOMAIN_ERROR_CODES,
  DOMAIN_ERRORS,
  type DomainErrorCode,
} from "./catalog";
import { toActionResult, toHttpResponse } from "./adapters";
import { DomainError, isDomainError } from "./domain-error";
import { renderErrorsMarkdown } from "./render-docs";

/**
 * Expected HTTP status and message key per code. Typed as a full record so
 * adding a code to the catalogue without a row here fails to type-check.
 */
const EXPECTED: Record<DomainErrorCode, { status: number; messageKey: string }> =
  {
    INTERNAL_ERROR: { status: 500, messageKey: "errors.internal" },
    INVALID_CAPABILITY: {
      status: 400,
      messageKey: "errors.emergency.invalid_capability",
    },
    INVALID_CARD_PIN: {
      status: 400,
      messageKey: "errors.emergency.invalid_card_pin",
    },
    CARD_PIN_GATE_UNAVAILABLE: {
      status: 503,
      messageKey: "errors.emergency.card_pin_gate_unavailable",
    },
    OTP_SEND_FAILED: { status: 502, messageKey: "errors.account.otp_send_failed" },
    BLOCKING_KEYS_UNAVAILABLE: {
      status: 503,
      messageKey: "errors.account.blocking_keys_unavailable",
    },
    DUPLICATE_CHECK_UNAVAILABLE: {
      status: 503,
      messageKey: "errors.account.duplicate_check_unavailable",
    },
    ACCOUNT_KEY_LOOKUP_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_KEY_DESTROY_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_SHRED_AUDIT_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_CAPABILITY_LIST_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_CAPABILITY_REVOKE_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_AVATAR_LIST_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_AVATAR_REMOVE_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    ACCOUNT_AUTH_DELETE_FAILED: {
      status: 500,
      messageKey: "errors.account.delete_failed",
    },
    SMS_ROUTING_INVALID: {
      status: 500,
      messageKey: "errors.notifications.sms_routing_invalid",
    },
    SMS_ROUTE_NOT_FOUND: {
      status: 500,
      messageKey: "errors.notifications.sms_route_not_found",
    },
    NOTIFICATION_PHI_FIELD_BLOCKED: {
      status: 500,
      messageKey: "errors.notifications.phi_field_blocked",
    },
    NOTIFICATION_TEMPLATE_UNKNOWN: {
      status: 500,
      messageKey: "errors.notifications.template_unknown",
    },
    NOTIFICATION_TEMPLATE_LOCALE_MISSING: {
      status: 500,
      messageKey: "errors.notifications.template_locale_missing",
    },
    SECURITY_EVENT_UNKNOWN: {
      status: 500,
      messageKey: "errors.notifications.security_event_unknown",
    },
  };

describe("domain error catalogue", () => {
  it.each(DOMAIN_ERROR_CODES)(
    "%s maps to its expected HTTP status and message key",
    async (code) => {
      const definition = DOMAIN_ERRORS[code];
      expect(definition.code).toBe(code);
      expect(definition.httpStatus).toBe(EXPECTED[code].status);
      expect(definition.messageKey).toBe(EXPECTED[code].messageKey);

      const response = toHttpResponse(new DomainError(code));
      expect(response.status).toBe(EXPECTED[code].status);
      const body = await response.json();
      expect(body.error.code).toBe(code);
      expect(body.error.messageKey).toBe(EXPECTED[code].messageKey);
    },
  );

  it("covers exactly the codes in EXPECTED", () => {
    expect([...DOMAIN_ERROR_CODES].sort()).toEqual(
      Object.keys(EXPECTED).sort(),
    );
  });

  it("is frozen so definitions cannot drift at runtime", () => {
    expect(Object.isFrozen(DOMAIN_ERRORS.INVALID_CAPABILITY)).toBe(true);
  });
});

describe("DomainError", () => {
  it("uses the code as message and name so telemetry groups by code", () => {
    const error = new DomainError("OTP_SEND_FAILED");
    expect(error.message).toBe("OTP_SEND_FAILED");
    expect(error.name).toBe("OTP_SEND_FAILED");
    expect(error.code).toBe("OTP_SEND_FAILED");
    expect(error).toBeInstanceOf(Error);
    expect(isDomainError(error)).toBe(true);
    expect(isDomainError(new Error("OTP_SEND_FAILED"))).toBe(false);
  });

  it("keeps the original failure as cause without exposing it in details", () => {
    const cause = new Error("provider said: user 1234 not found");
    const error = new DomainError("ACCOUNT_AUTH_DELETE_FAILED", { cause });
    expect(error.cause).toBe(cause);
    expect(error.message).toBe("ACCOUNT_AUTH_DELETE_FAILED");
    expect(error.details).toEqual({});
  });

  it("freezes safe details", () => {
    const error = new DomainError("SMS_ROUTE_NOT_FOUND", {
      details: { template: "otp" },
    });
    expect(error.details).toEqual({ template: "otp" });
    expect(Object.isFrozen(error.details)).toBe(true);
  });
});

describe("adapters", () => {
  it("returns a generic internal error for values outside the taxonomy", async () => {
    const response = toHttpResponse(
      new Error("SELECT * FROM profiles WHERE phone = '+234...'"),
    );
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("profiles");
  });

  it("maps a thrown string to the internal error as well", () => {
    expect(toActionResult("boom")).toEqual({
      ok: false,
      code: "INTERNAL_ERROR",
      messageKey: "errors.internal",
      retryable: false,
      details: {},
    });
  });

  it("returns a Server Action failure carrying the code, key and retryability", () => {
    expect(
      toActionResult(new DomainError("CARD_PIN_GATE_UNAVAILABLE")),
    ).toEqual({
      ok: false,
      code: "CARD_PIN_GATE_UNAVAILABLE",
      messageKey: "errors.emergency.card_pin_gate_unavailable",
      retryable: true,
      details: {},
    });
  });
});

describe("docs/errors.md", () => {
  it("is generated from the catalogue and up to date", () => {
    const committed = readFileSync(resolve("docs/errors.md"), "utf8");
    expect(committed).toBe(renderErrorsMarkdown());
  });
});
