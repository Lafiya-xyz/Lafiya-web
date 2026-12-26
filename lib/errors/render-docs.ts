import { DOMAIN_ERRORS } from "./catalog";

/** Renders docs/errors.md from the catalogue. Output is deterministic. */
export function renderErrorsMarkdown(): string {
  const rows = Object.values(DOMAIN_ERRORS).map(
    (definition) =>
      `| \`${definition.code}\` | ${definition.httpStatus} | \`${definition.messageKey}\` | ${definition.retryable ? "yes" : "no"} | ${definition.level} |`,
  );
  return [
    "# Domain error codes",
    "",
    "<!-- Generated from lib/errors/catalog.ts by `npm run errors:docs`. Do not edit by hand. -->",
    "",
    "Each domain error has a stable `code`. Telemetry groups by it, HTTP responses",
    "use `httpStatus`, and UI copy is looked up by `messageKey`. Messages are not",
    "part of the contract and must not be branched on.",
    "",
    "| Code | HTTP status | Message key | Retryable | Log level |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}
