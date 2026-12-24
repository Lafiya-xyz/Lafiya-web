import { z } from "zod";

/**
 * Issue #1100: schema-driven fuzzing registry.
 *
 * Every Server Action and route handler input must be registered here with the
 * Zod schema that describes its accepted input. `tests/fuzz/registry.test.ts`
 * walks the repository and fails when a handler is missing from this registry.
 */

export type HandlerKind = "route" | "action";

export type HandlerEntry = {
  /** Stable id, e.g. "route:POST /api/chw/planner/completions". */
  id: string;
  kind: HandlerKind;
  /** Repository-relative path of the module that exports the handler. */
  file: string;
  /** Exported symbol name (route verb or server action name). */
  exportName: string;
  /** Zod schema describing the handler's accepted input. */
  schema: z.ZodType;
  /** HTTP verb for route handlers; omitted for server actions. */
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Upper bound on acceptable response time, in milliseconds. */
  maxDurationMs?: number;
};

const DEFAULT_MAX_DURATION_MS = 2_000;

export const HANDLER_REGISTRY: readonly HandlerEntry[] = [
  {
    id: "route:GET /api/connectivity",
    kind: "route",
    file: "app/api/connectivity/route.ts",
    exportName: "GET",
    method: "GET",
    schema: z.object({
      nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    }),
  },
  {
    id: "route:POST /api/chw/planner/completions",
    kind: "route",
    file: "app/api/chw/planner/completions/route.ts",
    exportName: "POST",
    method: "POST",
    schema: z.object({
      completions: z.array(z.unknown()).max(50),
    }),
  },
];

export function maxDurationMs(entry: HandlerEntry): number {
  return entry.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
}

export function registryIds(): string[] {
  return HANDLER_REGISTRY.map((entry) => entry.id);
}
