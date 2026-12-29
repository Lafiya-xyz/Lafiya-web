import type { DomainErrorCode } from "./catalog";

/**
 * Details a domain error may carry. Values are coarse identifiers only
 * (template ids, counts, enum values). Never put PHI, capability tokens or
 * raw database messages here: details are serialized into HTTP bodies.
 */
export type SafeDetails = Readonly<
  Record<string, string | number | boolean | null>
>;

/**
 * A failure with a stable machine code from the catalogue.
 *
 * `message` is the code itself, so Sentry and logs that read `message` or
 * `name` group by code, and tests can keep matching on the code string.
 * Free-text context belongs in `details`, which is safe to expose.
 */
export class DomainError<C extends DomainErrorCode = DomainErrorCode> extends Error {
  readonly code: C;
  readonly details: SafeDetails;

  constructor(
    code: C,
    options: { details?: SafeDetails; cause?: unknown } = {},
  ) {
    super(code, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = code;
    this.code = code;
    this.details = Object.freeze({ ...options.details });
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
