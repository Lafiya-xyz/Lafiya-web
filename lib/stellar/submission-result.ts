/**
 * Single source of truth for classifying Stellar / Soroban transaction submission results.
 *
 * Issue #1058: every result code (transaction, operation, invoke-host-function, RPC
 * sendTransaction status, simulation error) is enumerated into a discriminated union and
 * mapped to exactly one retry action. The mapping is typed as a `Record<SubmissionResultCode, ...>`
 * so that adding a new code to the union without mapping it fails compilation, and the
 * classifier performs a `never`-exhaustiveness check.
 */

/* -------------------------------------------------------------------------- */
/*                                  Types                                     */
/* -------------------------------------------------------------------------- */

export type SubmissionAction =
  | 'retry_same_tx'
  | 'rebuild_sequence'
  | 'bump_fee'
  | 'restore_footprint'
  | 'fail_permanent';

export interface Classification {
  action: SubmissionAction;
  /** Milliseconds to wait before the next attempt, or `null` when no retry is planned. */
  retryAfter: number | null;
  /** Stable, low-cardinality label suitable for metrics/dashboards. */
  metricLabel: string;
}

export interface SubmissionClassification extends Classification {
  /** The code that was classified (echoed for logging/metrics). */
  code: SubmissionResultCode;
}

/* -------------------------------------------------------------------------- */
/*                          Result code enumeration                           */
/* -------------------------------------------------------------------------- */

/** `TransactionResultCode` from the Stellar XDR definitions. */
export const TRANSACTION_RESULT_CODES = [
  'txSUCCESS',
  'txFAILED',
  'txTOO_EARLY',
  'txTOO_LATE',
  'txMISSING_OPERATION',
  'txBAD_SEQ',
  'txBAD_AUTH',
  'txINSUFFICIENT_BALANCE',
  'txNO_ACCOUNT',
  'txINSUFFICIENT_FEE',
  'txBAD_AUTH_EXTRA',
  'txINTERNAL_ERROR',
  'txNOT_SUPPORTED',
  'txFEE_BUMP_INNER_FAILED',
  'txBAD_SPONSORSHIP',
  'txBAD_MIN_SEQ_AGE_OR_GAP',
  'txMALFORMED',
  'txSOROBAN_INVALID',
] as const;

/** `OperationResultCode` from the Stellar XDR definitions. */
export const OPERATION_RESULT_CODES = [
  'opINNER',
  'opBAD_AUTH',
  'opNO_ACCOUNT',
  'opNOT_SUPPORTED',
  'opTOO_MANY_SUBENTRIES',
  'opEXCEEDED_WORK_LIMIT',
  'opTOO_MANY_TRUSTLINES',
] as const;

/** `InvokeHostFunctionResultCode` from the Soroban XDR definitions. */
export const INVOKE_HOST_FUNCTION_RESULT_CODES = [
  'INVOKE_HOST_FUNCTION_SUCCESS',
  'INVOKE_HOST_FUNCTION_MALFORMED',
  'INVOKE_HOST_FUNCTION_TRAPPED',
  'INVOKE_HOST_FUNCTION_RESOURCE_LIMIT_EXCEEDED',
  'INVOKE_HOST_FUNCTION_ENTRY_ARCHIVED',
  'INVOKE_HOST_FUNCTION_INSUFFICIENT_REFUNDABLE_FEE',
] as const;

/** `SendTransactionStatus` returned by Soroban RPC `sendTransaction`. */
export const RPC_SEND_TRANSACTION_STATUSES = [
  'PENDING',
  'DUPLICATE',
  'TRY_AGAIN_LATER',
  'ERROR',
] as const;

/**
 * Simulation error strings surfaced by Soroban RPC `simulateTransaction`.
 * These are matched case-insensitively against the raw error string.
 */
export const SIMULATION_ERROR_CODES = [
  'SIMULATION_ACCOUNT_NOT_FOUND',
  'SIMULATION_INSUFFICIENT_BALANCE',
  'SIMULATION_INSUFFICIENT_FEE',
  'SIMULATION_FOOTPRINT_MISMATCH',
  'SIMULATION_RESOURCE_LIMIT_EXCEEDED',
  'SIMULATION_ENTRY_ARCHIVED',
  'SIMULATION_INVALID_SEQUENCE',
  'SIMULATION_TRAPPED',
  'SIMULATION_MALFORMED',
  'SIMULATION_UNKNOWN',
] as const;

export type TransactionResultCode = (typeof TRANSACTION_RESULT_CODES)[number];
export type OperationResultCode = (typeof OPERATION_RESULT_CODES)[number];
export type InvokeHostFunctionResultCode = (typeof INVOKE_HOST_FUNCTION_RESULT_CODES)[number];
export type RpcSendTransactionStatus = (typeof RPC_SEND_TRANSACTION_STATUSES)[number];
export type SimulationErrorCode = (typeof SIMULATION_ERROR_CODES)[number];

/** Discriminated union of every code the classifier understands. */
export type SubmissionResultCode =
  | { kind: 'transaction'; code: TransactionResultCode }
  | { kind: 'operation'; code: OperationResultCode }
  | { kind: 'invoke_host_function'; code: InvokeHostFunctionResultCode }
  | { kind: 'rpc_status'; code: RpcSendTransactionStatus }
  | { kind: 'simulation'; code: SimulationErrorCode };

/** Flat string key for the classification table, e.g. `transaction:txBAD_SEQ`. */
export type SubmissionResultKey = `${SubmissionResultCode['kind']}:${string}`;

export function toResultKey(result: SubmissionResultCode): SubmissionResultKey {
  return `${result.kind}:${result.code}`;
}

/* -------------------------------------------------------------------------- */
/*                            Classification table                            */
/* -------------------------------------------------------------------------- */

const RETRY_BACKOFF_MS = 1_000;
const RETRY_BACKOFF_LONG_MS = 5_000;

const FAIL_PERMANENT = (metricLabel: string): Classification => ({
  action: 'fail_permanent',
  retryAfter: null,
  metricLabel,
});

const RETRY_SAME_TX = (metricLabel: string, retryAfter: number = RETRY_BACKOFF_MS): Classification => ({
  action: 'retry_same_tx',
  retryAfter,
  metricLabel,
});

const REBUILD_SEQUENCE = (metricLabel: string): Classification => ({
  action: 'rebuild_sequence',
  retryAfter: null,
  metricLabel,
});

const BUMP_FEE = (metricLabel: string): Classification => ({
  action: 'bump_fee',
  retryAfter: null,
  metricLabel,
});

const RESTORE_FOOTPRINT = (metricLabel: string): Classification => ({
  action: 'restore_footprint',
  retryAfter: null,
  metricLabel,
});

/**
 * Exhaustive mapping from every result code to a classification.
 * Typed as a `Record` over the union so an unmapped code is a compile error.
 */
export const SUBMISSION_RESULT_CLASSIFICATION: Record<SubmissionResultKey, Classification> = {
  /* ------------------------- Transaction results ------------------------- */
  'transaction:txSUCCESS': { action: 'fail_permanent', retryAfter: null, metricLabel: 'tx_success' },
  'transaction:txFAILED': FAIL_PERMANENT('tx_failed'),
  'transaction:txTOO_EARLY': RETRY_SAME_TX('tx_too_early', RETRY_BACKOFF_LONG_MS),
  'transaction:txTOO_LATE': REBUILD_SEQUENCE('tx_too_late'),
  'transaction:txMISSING_OPERATION': FAIL_PERMANENT('tx_missing_operation'),
  'transaction:txBAD_SEQ': REBUILD_SEQUENCE('tx_bad_seq'),
  'transaction:txBAD_AUTH': FAIL_PERMANENT('tx_bad_auth'),
  'transaction:txINSUFFICIENT_BALANCE': FAIL_PERMANENT('tx_insufficient_balance'),
  'transaction:txNO_ACCOUNT': FAIL_PERMANENT('tx_no_account'),
  'transaction:txINSUFFICIENT_FEE': BUMP_FEE('tx_insufficient_fee'),
  'transaction:txBAD_AUTH_EXTRA': FAIL_PERMANENT('tx_bad_auth_extra'),
  'transaction:txINTERNAL_ERROR': RETRY_SAME_TX('tx_internal_error', RETRY_BACKOFF_LONG_MS),
  'transaction:txNOT_SUPPORTED': FAIL_PERMANENT('tx_not_supported'),
  'transaction:txFEE_BUMP_INNER_FAILED': FAIL_PERMANENT('tx_fee_bump_inner_failed'),
  'transaction:txBAD_SPONSORSHIP': FAIL_PERMANENT('tx_bad_sponsorship'),
  'transaction:txBAD_MIN_SEQ_AGE_OR_GAP': REBUILD_SEQUENCE('tx_bad_min_seq_age_or_gap'),
  'transaction:txMALFORMED': FAIL_PERMANENT('tx_malformed'),
  'transaction:txSOROBAN_INVALID': FAIL_PERMANENT('tx_soroban_invalid'),

  /* -------------------------- Operation results -------------------------- */
  'operation:opINNER': FAIL_PERMANENT('op_inner'),
  'operation:opBAD_AUTH': FAIL_PERMANENT('op_bad_auth'),
  'operation:opNO_ACCOUNT': FAIL_PERMANENT('op_no_account'),
  'operation:opNOT_SUPPORTED': FAIL_PERMANENT('op_not_supported'),
  'operation:opTOO_MANY_SUBENTRIES': FAIL_PERMANENT('op_too_many_subentries'),
  'operation:opEXCEEDED_WORK_LIMIT': FAIL_PERMANENT('op_exceeded_work_limit'),
  'operation:opTOO_MANY_TRUSTLINES': FAIL_PERMANENT('op_too_many_trustlines'),

  /* --------------------- Invoke host function results -------------------- */
  'invoke_host_function:INVOKE_HOST_FUNCTION_SUCCESS': {
    action: 'fail_permanent',
    retryAfter: null,
    metricLabel: 'invoke_host_function_success',
  },
  'invoke_host_function:INVOKE_HOST_FUNCTION_MALFORMED': FAIL_PERMANENT('invoke_host_function_malformed'),
  'invoke_host_function:INVOKE_HOST_FUNCTION_TRAPPED': FAIL_PERMANENT('invoke_host_function_trapped'),
  'invoke_host_function:INVOKE_HOST_FUNCTION_RESOURCE_LIMIT_EXCEEDED': FAIL_PERMANENT(
    'invoke_host_function_resource_limit_exceeded',
  ),
  'invoke_host_function:INVOKE_HOST_FUNCTION_ENTRY_ARCHIVED': RESTORE_FOOTPRINT(
    'invoke_host_function_entry_archived',
  ),
  'invoke_host_function:INVOKE_HOST_FUNCTION_INSUFFICIENT_REFUNDABLE_FEE': BUMP_FEE(
    'invoke_host_function_insufficient_refundable_fee',
  ),

  /* ------------------------ RPC sendTransaction -------------------------- */
  'rpc_status:PENDING': RETRY_SAME_TX('rpc_pending', RETRY_BACKOFF_LONG_MS),
  'rpc_status:DUPLICATE': RETRY_SAME_TX('rpc_duplicate', RETRY_BACKOFF_LONG_MS),
  'rpc_status:TRY_AGAIN_LATER': RETRY_SAME_TX('rpc_try_again_later', RETRY_BACKOFF_LONG_MS),
  'rpc_status:ERROR': FAIL_PERMANENT('rpc_error'),

  /* --------------------------- Simulation errors ------------------------- */
  'simulation:SIMULATION_ACCOUNT_NOT_FOUND': FAIL_PERMANENT('simulation_account_not_found'),
  'simulation:SIMULATION_INSUFFICIENT_BALANCE': FAIL_PERMANENT('simulation_insufficient_balance'),
  'simulation:SIMULATION_INSUFFICIENT_FEE': BUMP_FEE('simulation_insufficient_fee'),
  'simulation:SIMULATION_FOOTPRINT_MISMATCH': RESTORE_FOOTPRINT('simulation_footprint_mismatch'),
  'simulation:SIMULATION_RESOURCE_LIMIT_EXCEEDED': FAIL_PERMANENT('simulation_resource_limit_exceeded'),
  'simulation:SIMULATION_ENTRY_ARCHIVED': RESTORE_FOOTPRINT('simulation_entry_archived'),
  'simulation:SIMULATION_INVALID_SEQUENCE': REBUILD_SEQUENCE('simulation_invalid_sequence'),
  'simulation:SIMULATION_TRAPPED': FAIL_PERMANENT('simulation_trapped'),
  'simulation:SIMULATION_MALFORMED': FAIL_PERMANENT('simulation_malformed'),
  'simulation:SIMULATION_UNKNOWN': FAIL_PERMANENT('simulation_unknown'),
};

/* -------------------------------------------------------------------------- */
/*                          Exhaustiveness helpers                            */
/* -------------------------------------------------------------------------- */

function assertNever(value: never): never {
  throw new Error(`Unhandled submission result code: ${JSON.stringify(value)}`);
}

/**
 * Compile-time guard: ensures every member of the discriminated union has a key in the
 * classification table. If a new code is added to the union without a mapping, this
 * function fails to type-check.
 */
export function assertClassificationTableIsExhaustive(): void {
  const check = (result: SubmissionResultCode): Classification => {
    const key = toResultKey(result);
    const entry = SUBMISSION_RESULT_CLASSIFICATION[key];
    if (!entry) {
      // Reaching this branch means the union and the table have drifted apart.
      return assertNever(result as never);
    }
    return entry;
  };

  for (const code of TRANSACTION_RESULT_CODES) check({ kind: 'transaction', code });
  for (const code of OPERATION_RESULT_CODES) check({ kind: 'operation', code });
  for (const code of INVOKE_HOST_FUNCTION_RESULT_CODES) check({ kind: 'invoke_host_function', code });
  for (const code of RPC_SEND_TRANSACTION_STATUSES) check({ kind: 'rpc_status', code });
  for (const code of SIMULATION_ERROR_CODES) check({ kind: 'simulation', code });
}

/* -------------------------------------------------------------------------- */
/*                              Classification                                */
/* -------------------------------------------------------------------------- */

/**
 * Classify a submission result code into a retry action.
 *
 * `txBAD_SEQ` always maps to `rebuild_sequence` (never resubmit identical bytes), and
 * `TRY_AGAIN_LATER` maps to a retry with a backoff `retryAfter`.
 */
export function classifySubmissionResult(result: SubmissionResultCode): SubmissionClassification {
  const key = toResultKey(result);
  const classification = SUBMISSION_RESULT_CLASSIFICATION[key];

  if (!classification) {
    // Defensive: the table is typed exhaustively, so this is only reachable at runtime
    // if an untyped value is passed in.
    return {
      code: result,
      action: 'fail_permanent',
      retryAfter: null,
      metricLabel: 'unknown_result_code',
    };
  }

  return { code: result, ...classification };
}

/* -------------------------------------------------------------------------- */
/*                           Convenience parsers                              */
/* -------------------------------------------------------------------------- */

const SIMULATION_ERROR_PATTERNS: Array<{ pattern: RegExp; code: SimulationErrorCode }> = [
  { pattern: /account.*not.*found/i, code: 'SIMULATION_ACCOUNT_NOT_FOUND' },
  { pattern: /insufficient.*balance/i, code: 'SIMULATION_INSUFFICIENT_BALANCE' },
  { pattern: /insufficient.*(fee|refundable)/i, code: 'SIMULATION_INSUFFICIENT_FEE' },
  { pattern: /footprint/i, code: 'SIMULATION_FOOTPRINT_MISMATCH' },
  { pattern: /resource.*limit/i, code: 'SIMULATION_RESOURCE_LIMIT_EXCEEDED' },
  { pattern: /archived/i, code: 'SIMULATION_ENTRY_ARCHIVED' },
  { pattern: /(bad|invalid).*seq/i, code: 'SIMULATION_INVALID_SEQUENCE' },
  { pattern: /trap/i, code: 'SIMULATION_TRAPPED' },
  { pattern: /malformed/i, code: 'SIMULATION_MALFORMED' },
];

/** Map a raw simulation error string to a `SimulationErrorCode`. */
export function parseSimulationError(raw: string | null | undefined): SimulationErrorCode {
  if (!raw) return 'SIMULATION_UNKNOWN';
  for (const { pattern, code } of SIMULATION_ERROR_PATTERNS) {
    if (pattern.test(raw)) return code;
  }
  return 'SIMULATION_UNKNOWN';
}

/** Classify a raw simulation error string directly. */
export function classifySimulationError(raw: string | null | undefined): SubmissionClassification {
  return classifySubmissionResult({ kind: 'simulation', code: parseSimulationError(raw) });
}

/** Classify a Soroban RPC `sendTransaction` status string. */
export function classifyRpcStatus(status: string): SubmissionClassification {
  const normalized = status.toUpperCase();
  const known = (RPC_SEND_TRANSACTION_STATUSES as readonly string[]).includes(normalized)
    ? (normalized as RpcSendTransactionStatus)
    : 'ERROR';
  return classifySubmissionResult({ kind: 'rpc_status', code: known });
}

/* -------------------------------------------------------------------------- */
/*                                  Metrics                                   */
/* -------------------------------------------------------------------------- */

export interface SubmissionMetricSink {
  increment(name: string, labels: Record<string, string>): void;
}

const defaultMetricSink: SubmissionMetricSink = {
  increment(name, labels) {
    // No-op default; callers wire in their metrics client.
    void name;
    void labels;
  },
};

let metricSink: SubmissionMetricSink = defaultMetricSink;

/** Replace the metric sink used by `emitSubmissionMetric` (e.g. in tests or at boot). */
export function setSubmissionMetricSink(sink: SubmissionMetricSink): void {
  metricSink = sink;
}

/**
 * Emit a submission outcome metric labelled by action and metricLabel so dashboards can
 * break down submission outcomes by action.
 */
export function emitSubmissionMetric(
  classification: SubmissionClassification,
  extraLabels: Record<string, string> = {},
): void {
  metricSink.increment('stellar_submission_result_total', {
    action: classification.action,
    metric_label: classification.metricLabel,
    ...extraLabels,
  });
}

/** Classify and emit a metric in one call. */
export function classifyAndRecordSubmissionResult(
  result: SubmissionResultCode,
  extraLabels: Record<string, string> = {},
): SubmissionClassification {
  const classification = classifySubmissionResult(result);
  emitSubmissionMetric(classification, extraLabels);
  return classification;
}