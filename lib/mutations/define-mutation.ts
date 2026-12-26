/**
 * Declarative mutation pipeline (issue #1022).
 *
 * Every state-changing Server Action runs the same ordered stages:
 *
 *   1. resolve actor   — signed-in user, otherwise "You must be signed in."
 *   2. load            — optional read-only lookups the checks need
 *   3. authorize       — optional; returning a result stops the pipeline
 *   4. validate        — Zod parse of the form input
 *   5. idempotency     — lib/idempotency: a replayed key returns the stored
 *                        result and never reaches the commit stage
 *   6. commit          — ONE RPC call. The SQL function performs the domain
 *                        write and calls `mutation_record_effects`, which
 *                        inserts the audit row and (optional) outbox event in
 *                        the same transaction. A crash or error therefore
 *                        leaves none of the three committed.
 *   7. onCommitted     — post-commit side effects (revalidation, best-effort
 *                        sync). Runs only for fresh, successful commits.
 *
 * Skipping idempotency or the outbox is a compile-time decision: the spec must
 * pass `{ skip: "<reason>" }`, and the reason is checked at definition time.
 * Audit cannot be skipped.
 *
 * Usage:
 *
 * ```ts
 * export const regenerateCardId = defineMutation({ ... });
 * ```
 *
 * Files under `app/**\/actions.ts` must export only `defineMutation` results
 * (or carry a `// mutation-exempt: <reason>` comment); see
 * eslint-rules/mutation-actions-only.js.
 */

import "server-only";

import type { User } from "@supabase/supabase-js";
import type { z } from "zod";

import { withIdempotency } from "@/lib/idempotency/withIdempotency";
import { validateOutboxPayload } from "@/lib/outbox/types";
import { createClient } from "@/lib/supabase/server";
import { formatZodError } from "@/lib/validation/zod";

/** A stage the mutation deliberately does not run. The reason is mandatory. */
export type Skip = { readonly skip: string };

export interface MutationActor {
  readonly user: User;
  readonly supabase: Awaited<ReturnType<typeof createClient>>;
}

/** Error summary a stage can return to the caller, e.g. `{ error, errors }`. */
export interface MutationFailure {
  error: string;
  code?: string;
  errors?: Record<string, string>;
}

export interface OutboxEvent {
  aggregate: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface MutationError {
  /** "prepare" = failed building RPC args (nothing sent); "commit" = RPC error. */
  stage: "prepare" | "commit";
  code?: string;
  message?: string;
  cause: unknown;
}

export interface StageContext<TLoaded> {
  readonly actor: MutationActor;
  readonly formData: FormData;
  readonly loaded: TLoaded;
}

export interface CommitContext<TInput, TLoaded> extends StageContext<TLoaded> {
  readonly input: TInput;
}

export interface MutationSpec<TInput, TLoaded, TResult extends object> {
  /** Action name. Used as the idempotency discriminator and the audit action. */
  name: string;
  load?: (ctx: Omit<StageContext<undefined>, "loaded">) => Promise<TLoaded>;
  authorize?: (ctx: StageContext<TLoaded>) => Promise<TResult | null>;
  readInput: (ctx: StageContext<TLoaded>) => unknown;
  schema: z.ZodType<TInput>;
  idempotency: true | Skip;
  /** Opaque, PHI-free audit metadata. Defaults to `{}`. */
  audit?: (ctx: CommitContext<TInput, TLoaded>) => Record<string, unknown>;
  outbox: Skip | ((ctx: CommitContext<TInput, TLoaded>) => OutboxEvent);
  write: {
    /** Postgres function that performs the domain write and calls mutation_record_effects. */
    rpc: string;
    args: (
      ctx: CommitContext<TInput, TLoaded>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  };
  fail: (failure: MutationFailure) => TResult;
  onError: (error: MutationError, ctx: CommitContext<TInput, TLoaded>) => TResult;
  onCommitted: (
    data: unknown,
    ctx: CommitContext<TInput, TLoaded>,
  ) => Promise<TResult> | TResult;
}

type RpcResult = {
  data: unknown;
  error: { code?: string; message: string } | null;
};

function assertJustifiedSkips(
  name: string,
  stages: Record<string, unknown>,
): void {
  for (const [stage, value] of Object.entries(stages)) {
    if (value === undefined || value === true) continue;
    if (
      typeof value === "function" ||
      (typeof value === "object" &&
        value !== null &&
        typeof (value as Skip).skip === "string" &&
        (value as Skip).skip.trim().length > 0)
    ) {
      continue;
    }
    throw new Error(
      `defineMutation(${name}): stage "${stage}" must be enabled or skipped with a written reason ({ skip: "..." })`,
    );
  }
}

/**
 * Builds a Server Action that runs the fixed pipeline described above.
 * Throws at module load if a skip has no reason, so a bad spec cannot ship.
 */
export function defineMutation<TInput, TLoaded, TResult extends object>(
  spec: MutationSpec<TInput, TLoaded, TResult>,
): (_previous: unknown, formData: FormData) => Promise<TResult> {
  assertJustifiedSkips(spec.name, {
    idempotency: spec.idempotency,
    outbox: spec.outbox,
  });

  return async (_previous, formData) => runMutation(spec, formData);
}

async function runMutation<TInput, TLoaded, TResult extends object>(
  spec: MutationSpec<TInput, TLoaded, TResult>,
  formData: FormData,
): Promise<TResult> {
  // 1. Actor.
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return spec.fail({ error: "You must be signed in." });
  const actor: MutationActor = { user, supabase };

  // 2. Load.
  const loaded = (spec.load
    ? await spec.load({ actor, formData })
    : undefined) as TLoaded;
  const stage: StageContext<TLoaded> = { actor, formData, loaded };

  // 3. Authorize.
  const denied = spec.authorize ? await spec.authorize(stage) : null;
  if (denied) return denied;

  // 4. Validate.
  const parsed = spec.schema.safeParse(spec.readInput(stage));
  if (!parsed.success) return spec.fail(formatZodError(parsed.error));
  const ctx: CommitContext<TInput, TLoaded> = {
    ...stage,
    input: parsed.data,
  };

  // Write-time outbox validation: the payload must match its registered schema
  // before the transaction starts. Undocumented events are programmer errors.
  const outboxEvent =
    typeof spec.outbox === "function" ? spec.outbox(ctx) : null;
  if (outboxEvent) assertValidOutboxEvent(outboxEvent);

  // 5 + 6. Idempotency wraps the single commit RPC.
  const commit = async (): Promise<TResult> => {
    let args: Record<string, unknown>;
    try {
      args = await spec.write.args(ctx);
    } catch (cause) {
      return spec.onError({ stage: "prepare", cause }, ctx);
    }

    const { data, error } = await callRpc(supabase, spec.write.rpc, {
      ...args,
      p_audit: {
        action: spec.name,
        meta: spec.audit ? spec.audit(ctx) : {},
      },
      p_outbox: outboxEvent
        ? {
            aggregate: outboxEvent.aggregate,
            event_type: outboxEvent.eventType,
            payload: outboxEvent.payload,
          }
        : null,
    });

    if (error) {
      return spec.onError(
        {
          stage: "commit",
          code: error.code,
          message: error.message,
          cause: error,
        },
        ctx,
      );
    }

    // 7. Post-commit.
    return spec.onCommitted(data, ctx);
  };

  if (typeof spec.idempotency === "object") return commit();

  return withIdempotency(
    { formData, action: spec.name },
    commit as () => Promise<Record<string, unknown>>,
  ) as unknown as Promise<TResult>;
}

function assertValidOutboxEvent(event: OutboxEvent): void {
  const key = `${event.aggregate}:${event.eventType}`;
  const result = validateOutboxPayload(key, event.payload);
  if (!result.ok) {
    throw new Error(`outbox: invalid payload for ${key}: ${result.error}`);
  }
}

/**
 * Calls an RPC by name. The Database type is not generated for these
 * pipeline-managed functions, so the call is made through a narrow structural
 * type rather than a typed overload.
 */
function callRpc(
  supabase: MutationActor["supabase"],
  name: string,
  args: Record<string, unknown>,
): PromiseLike<RpcResult> {
  const client = supabase as unknown as {
    rpc: (fn: string, params: Record<string, unknown>) => PromiseLike<RpcResult>;
  };
  return client.rpc(name, args);
}
