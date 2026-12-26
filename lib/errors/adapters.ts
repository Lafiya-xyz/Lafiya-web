import { DOMAIN_ERRORS, type DomainErrorCode } from "./catalog";
import { DomainError, isDomainError, type SafeDetails } from "./domain-error";

/** Wire shape of a domain error in an HTTP response body. */
export interface DomainErrorBody {
  error: {
    code: DomainErrorCode;
    messageKey: string;
    retryable: boolean;
    details: SafeDetails;
  };
}

/** Failure shape returned by Server Actions that adopt the taxonomy. */
export interface DomainActionFailure {
  ok: false;
  code: DomainErrorCode;
  messageKey: string;
  retryable: boolean;
  details: SafeDetails;
}

function normalize(error: unknown): DomainError {
  // Anything outside the taxonomy is reported as INTERNAL_ERROR without its
  // message: raw errors may carry database or provider text.
  return isDomainError(error) ? error : new DomainError("INTERNAL_ERROR");
}

/** Maps any thrown value to an HTTP response from the catalogue. */
export function toHttpResponse(error: unknown): Response {
  const domain = normalize(error);
  const definition = DOMAIN_ERRORS[domain.code];
  const body: DomainErrorBody = {
    error: {
      code: domain.code,
      messageKey: definition.messageKey,
      retryable: definition.retryable,
      details: domain.details,
    },
  };
  return Response.json(body, { status: definition.httpStatus });
}

/** Maps any thrown value to a Server Action failure from the catalogue. */
export function toActionResult(error: unknown): DomainActionFailure {
  const domain = normalize(error);
  const definition = DOMAIN_ERRORS[domain.code];
  return {
    ok: false,
    code: domain.code,
    messageKey: definition.messageKey,
    retryable: definition.retryable,
    details: domain.details,
  };
}
