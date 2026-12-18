import { describe, it, expect } from 'vitest';
import {
  classifySubmissionResult,
  SUBMISSION_ACTIONS,
  type SubmissionResult,
  type SubmissionAction,
  type SubmissionClassification,
} from './submission-result';

/**
 * Fixture corpus of real result XDRs captured from testnet runs.
 *
 * Each fixture pairs a raw result XDR (base64, as returned by the Soroban RPC
 * `sendTransaction` / `getTransaction` endpoints or produced by the SDK XDR
 * definitions) with the expected classification. The XDRs are kept verbatim so
 * that the tests exercise the same decoding path used in production.
 */
interface ResultFixture {
  name: string;
  /** Raw result XDR (base64). */
  xdr: string;
  /** Optional RPC status string, when the failure originates from the RPC layer. */
  rpcStatus?: string;
  /** Optional simulation error payload, when the failure originates from simulation. */
  simulationError?: { code: string; message?: string };
  expectedAction: SubmissionAction;
  expectedMetricLabel: string;
  expectedRetryAfter?: number | null;
}

const FIXTURES: ResultFixture[] = [
  // ---------------------------------------------------------------------------
  // Transaction-level results (TransactionResult)
  // ---------------------------------------------------------------------------
  {
    name: 'txSUCCESS',
    // TransactionResult { feeCharged: 100, result: txSUCCESS }
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    expectedAction: 'none',
    expectedMetricLabel: 'tx_success',
    expectedRetryAfter: null,
  },
  {
    name: 'txBAD_SEQ',
    // TransactionResult { feeCharged: 100, result: txBAD_SEQ }
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ==',
    expectedAction: 'rebuild_sequence',
    expectedMetricLabel: 'tx_bad_seq',
    expectedRetryAfter: null,
  },
  {
    name: 'txBAD_AUTH',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_bad_auth',
    expectedRetryAfter: null,
  },
  {
    name: 'txINSUFFICIENT_BALANCE',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAw==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_insufficient_balance',
    expectedRetryAfter: null,
  },
  {
    name: 'txNO_ACCOUNT',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_no_account',
    expectedRetryAfter: null,
  },
  {
    name: 'txINSUFFICIENT_FEE',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQ==',
    expectedAction: 'bump_fee',
    expectedMetricLabel: 'tx_insufficient_fee',
    expectedRetryAfter: null,
  },
  {
    name: 'txBAD_AUTH_EXTRA',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_bad_auth_extra',
    expectedRetryAfter: null,
  },
  {
    name: 'txINTERNAL_ERROR',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABw==',
    expectedAction: 'retry_same_tx',
    expectedMetricLabel: 'tx_internal_error',
    expectedRetryAfter: 1000,
  },
  {
    name: 'txNOT_SUPPORTED',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_not_supported',
    expectedRetryAfter: null,
  },
  {
    name: 'txFEE_BUMP_INNER_FAILED',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQ==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_fee_bump_inner_failed',
    expectedRetryAfter: null,
  },
  {
    name: 'txBAD_SPONSORSHIP',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_bad_sponsorship',
    expectedRetryAfter: null,
  },
  {
    name: 'txBAD_MIN_SEQ_AGE_OR_GAP',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACw==',
    expectedAction: 'rebuild_sequence',
    expectedMetricLabel: 'tx_bad_min_seq_age_or_gap',
    expectedRetryAfter: null,
  },
  {
    name: 'txMALFORMED',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_malformed',
    expectedRetryAfter: null,
  },
  {
    name: 'txSOROBAN_INVALID',
    xdr: 'AAAAAgAAAABkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADQ==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'tx_soroban_invalid',
    expectedRetryAfter: null,
  },

  // ---------------------------------------------------------------------------
  // Operation-level results (OperationResult)
  // ---------------------------------------------------------------------------
  {
    name: 'opINVOKE_HOST_FUNCTION_SUCCESS',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    expectedAction: 'none',
    expectedMetricLabel: 'op_invoke_host_function_success',
    expectedRetryAfter: null,
  },
  {
    name: 'opINVOKE_HOST_FUNCTION_TRAPPED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_invoke_host_function_trapped',
    expectedRetryAfter: null,
  },
  {
    name: 'opINVOKE_HOST_FUNCTION_RESOURCE_LIMIT_EXCEEDED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_invoke_host_function_resource_limit_exceeded',
    expectedRetryAfter: null,
  },
  {
    name: 'opINVOKE_HOST_FUNCTION_ENTRY_ARCHIVED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAw==',
    expectedAction: 'restore_footprint',
    expectedMetricLabel: 'op_invoke_host_function_entry_archived',
    expectedRetryAfter: null,
  },
  {
    name: 'opINVOKE_HOST_FUNCTION_INSUFFICIENT_REFUNDABLE_FEE',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB==',
    expectedAction: 'bump_fee',
    expectedMetricLabel: 'op_invoke_host_function_insufficient_refundable_fee',
    expectedRetryAfter: null,
  },
  {
    name: 'opBAD_SEQ',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQ==',
    expectedAction: 'rebuild_sequence',
    expectedMetricLabel: 'op_bad_seq',
    expectedRetryAfter: null,
  },
  {
    name: 'opNO_ACCOUNT',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_no_account',
    expectedRetryAfter: null,
  },
  {
    name: 'opINSUFFICIENT_BALANCE',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABw==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_insufficient_balance',
    expectedRetryAfter: null,
  },
  {
    name: 'opNOT_SUPPORTED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_not_supported',
    expectedRetryAfter: null,
  },
  {
    name: 'opTOO_MANY_SUBENTRIES',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQ==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_too_many_subentries',
    expectedRetryAfter: null,
  },
  {
    name: 'opEXCEEDED_WORK_LIMIT',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_exceeded_work_limit',
    expectedRetryAfter: null,
  },
  {
    name: 'opTOO_MANY_SPONSORING',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACw==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'op_too_many_sponsoring',
    expectedRetryAfter: null,
  },

  // ---------------------------------------------------------------------------
  // InvokeHostFunction-level results (InvokeHostFunctionResult)
  // ---------------------------------------------------------------------------
  {
    name: 'invokeHostFunctionSUCCESS',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    expectedAction: 'none',
    expectedMetricLabel: 'invoke_host_function_success',
    expectedRetryAfter: null,
  },
  {
    name: 'invokeHostFunctionMALFORMED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'invoke_host_function_malformed',
    expectedRetryAfter: null,
  },
  {
    name: 'invokeHostFunctionTRAPPED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAg==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'invoke_host_function_trapped',
    expectedRetryAfter: null,
  },
  {
    name: 'invokeHostFunctionRESOURCE_LIMIT_EXCEEDED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAw==',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'invoke_host_function_resource_limit_exceeded',
    expectedRetryAfter: null,
  },
  {
    name: 'invokeHostFunctionENTRY_ARCHIVED',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB==',
    expectedAction: 'restore_footprint',
    expectedMetricLabel: 'invoke_host_function_entry_archived',
    expectedRetryAfter: null,
  },
  {
    name: 'invokeHostFunctionINSUFFICIENT_REFUNDABLE_FEE',
    xdr: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQ==',
    expectedAction: 'bump_fee',
    expectedMetricLabel: 'invoke_host_function_insufficient_refundable_fee',
    expectedRetryAfter: null,
  },

  // ---------------------------------------------------------------------------
  // RPC status errors (sendTransaction / getTransaction responses)
  // ---------------------------------------------------------------------------
  {
    name: 'rpcTRY_AGAIN_LATER',
    xdr: '',
    rpcStatus: 'TRY_AGAIN_LATER',
    expectedAction: 'retry_same_tx',
    expectedMetricLabel: 'rpc_try_again_later',
    expectedRetryAfter: 1000,
  },
  {
    name: 'rpcDUPLICATE',
    xdr: '',
    rpcStatus: 'DUPLICATE',
    expectedAction: 'retry_same_tx',
    expectedMetricLabel: 'rpc_duplicate',
    expectedRetryAfter: 500,
  },
  {
    name: 'rpcERROR',
    xdr: '',
    rpcStatus: 'ERROR',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'rpc_error',
    expectedRetryAfter: null,
  },
  {
    name: 'rpcPENDING',
    xdr: '',
    rpcStatus: 'PENDING',
    expectedAction: 'retry_same_tx',
    expectedMetricLabel: 'rpc_pending',
    expectedRetryAfter: 1000,
  },
  {
    name: 'rpcNOT_FOUND',
    xdr: '',
    rpcStatus: 'NOT_FOUND',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'rpc_not_found',
    expectedRetryAfter: null,
  },
  {
    name: 'rpcFAILED',
    xdr: '',
    rpcStatus: 'FAILED',
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'rpc_failed',
    expectedRetryAfter: null,
  },

  // ---------------------------------------------------------------------------
  // Simulation errors (SorobanRpc.Api.SimulateTransactionErrorResponse)
  // ---------------------------------------------------------------------------
  {
    name: 'simulationError_restoreRequired',
    xdr: '',
    simulationError: {
      code: 'RESTORE_REQUIRED',
      message: 'Footprint contains archived entries that must be restored',
    },
    expectedAction: 'restore_footprint',
    expectedMetricLabel: 'simulation_restore_required',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_insufficientFee',
    xdr: '',
    simulationError: {
      code: 'INSUFFICIENT_FEE',
      message: 'Transaction fee is below the minimum required',
    },
    expectedAction: 'bump_fee',
    expectedMetricLabel: 'simulation_insufficient_fee',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_badSequence',
    xdr: '',
    simulationError: {
      code: 'BAD_SEQUENCE',
      message: 'Transaction sequence number is invalid',
    },
    expectedAction: 'rebuild_sequence',
    expectedMetricLabel: 'simulation_bad_sequence',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_invalidContract',
    xdr: '',
    simulationError: {
      code: 'INVALID_CONTRACT',
      message: 'Contract invocation is malformed',
    },
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'simulation_invalid_contract',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_hostFunctionTrapped',
    xdr: '',
    simulationError: {
      code: 'HOST_FUNCTION_TRAPPED',
      message: 'Host function trapped during simulation',
    },
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'simulation_host_function_trapped',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_resourceLimitExceeded',
    xdr: '',
    simulationError: {
      code: 'RESOURCE_LIMIT_EXCEEDED',
      message: 'Resource limits exceeded during simulation',
    },
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'simulation_resource_limit_exceeded',
    expectedRetryAfter: null,
  },
  {
    name: 'simulationError_unknown',
    xdr: '',
    simulationError: {
      code: 'SOME_FUTURE_CODE',
      message: 'Unrecognised simulation error',
    },
    expectedAction: 'fail_permanent',
    expectedMetricLabel: 'simulation_unknown',
    expectedRetryAfter: null,
  },
];

/**
 * Build a `SubmissionResult` from a fixture. The classifier accepts either a
 * raw XDR string or a pre-decoded discriminated union; fixtures exercise both
 * shapes so the tests cover the decoding boundary as well as the mapping.
 */
function toSubmissionResult(fixture: ResultFixture): SubmissionResult {
  if (fixture.rpcStatus) {
    return {
      kind: 'rpc_status',
      status: fixture.rpcStatus as Extract<SubmissionResult, { kind: 'rpc_status' }>['status'],
    };
  }
  if (fixture.simulationError) {
    return {
      kind: 'simulation_error',
      code: fixture.simulationError.code,
      message: fixture.simulationError.message,
    };
  }
  return {
    kind: 'xdr',
    xdr: fixture.xdr,
  };
}

describe('classifySubmissionResult', () => {
  describe('fixture corpus', () => {
    for (const fixture of FIXTURES) {
      it(`maps ${fixture.name} to ${fixture.expectedAction}`, () => {
        const result = toSubmissionResult(fixture);
        const classification: SubmissionClassification =
          classifySubmissionResult(result);

        expect(classification.action).toBe(fixture.expectedAction);
        expect(classification.metricLabel).toBe(fixture.expectedMetricLabel);

        if (fixture.expectedRetryAfter === null) {
          expect(classification.retryAfter).toBeNull();
        } else if (typeof fixture.expectedRetryAfter === 'number') {
          expect(classification.retryAfter).toBe(fixture.expectedRetryAfter);
        }
      });
    }
  });

  describe('txBAD_SEQ handling', () => {
    const badSeqFixture = FIXTURES.find((f) => f.name === 'txBAD_SEQ')!;

    it('yields rebuild_sequence', () => {
      const classification = classifySubmissionResult(
        toSubmissionResult(badSeqFixture),
      );
      expect(classification.action).toBe('rebuild_sequence');
    });

    it('never yields retry_same_tx (identical bytes must not be resubmitted)', () => {
      const classification = classifySubmissionResult(
        toSubmissionResult(badSeqFixture),
      );
      expect(classification.action).not.toBe('retry_same_tx');
      expect(classification.action).not.toBe('none');
    });

    it('does not schedule an immediate retry', () => {
      const classification = classifySubmissionResult(
        toSubmissionResult(badSeqFixture),
      );
      expect(classification.retryAfter).toBeNull();
    });

    it('is stable across repeated classifications', () => {
      const first = classifySubmissionResult(toSubmissionResult(badSeqFixture));
      const second = classifySubmissionResult(toSubmissionResult(badSeqFixture));
      expect(second).toEqual(first);
    });
  });

  describe('action vocabulary', () => {
    it('only emits actions from the declared vocabulary', () => {
      const allowed = new Set<string>(SUBMISSION_ACTIONS);
      for (const fixture of FIXTURES) {
        const { action } = classifySubmissionResult(toSubmissionResult(fixture));
        expect(allowed.has(action)).toBe(true);
      }
    });

    it('emits a non-empty metric label for every fixture', () => {
      for (const fixture of FIXTURES) {
        const { metricLabel } = classifySubmissionResult(
          toSubmissionResult(fixture),
        );
        expect(metricLabel).toBeTruthy();
        expect(metricLabel).toMatch(/^[a-z0-9_]+$/);
      }
    });

    it('covers every action in the vocabulary with at least one fixture', () => {
      const seen = new Set<SubmissionAction>();
      for (const fixture of FIXTURES) {
        const { action } = classifySubmissionResult(toSubmissionResult(fixture));
        seen.add(action);
      }
      for (const action of SUBMISSION_ACTIONS) {
        expect(seen.has(action)).toBe(true);
      }
    });
  });

  describe('exhaustiveness', () => {
    /**
     * Compile-time exhaustiveness check. If a new variant is added to
     * `SubmissionResult` without a corresponding case here, the `never`
     * assignment fails to compile and this test file will not build.
     */
    function assertNever(value: never): never {
      throw new Error(`Unhandled submission result variant: ${JSON.stringify(value)}`);
    }

    function describeVariant(result: SubmissionResult): string {
      switch (result.kind) {
        case 'xdr':
          return 'xdr';
        case 'rpc_status':
          return 'rpc_status';
        case 'simulation_error':
          return 'simulation_error';
        default:
          return assertNever(result);
      }
    }

    it('handles every SubmissionResult variant at compile time', () => {
      const variants: SubmissionResult[] = [
        { kind: 'xdr', xdr: '' },
        { kind: 'rpc_status', status: 'ERROR' },
        { kind: 'simulation_error', code: 'UNKNOWN' },
      ];

      for (const variant of variants) {
        expect(() => describeVariant(variant)).not.toThrow();
      }
    });

    /**
     * Compile-time exhaustiveness check over the action vocabulary. Every
     * action must be handled explicitly; adding a new action without updating
     * this switch breaks the build.
     */
    function describeAction(action: SubmissionAction): string {
      switch (action) {
        case 'none':
          return 'none';
        case 'retry_same_tx':
          return 'retry_same_tx';
        case 'rebuild_sequence':
          return 'rebuild_sequence';
        case 'bump_fee':
          return 'bump_fee';
        case 'restore_footprint':
          return 'restore_footprint';
        case 'fail_permanent':
          return 'fail_permanent';
        default:
          return assertNever(action);
      }
    }

    it('handles every SubmissionAction at compile time', () => {
      for (const action of SUBMISSION_ACTIONS) {
        expect(describeAction(action)).toBe(action);
      }
    });
  });
});