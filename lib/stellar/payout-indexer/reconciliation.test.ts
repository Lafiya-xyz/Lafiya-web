import { describe, it, expect, beforeEach } from 'vitest';
import {
  reconcileThreeWay,
  classifyBreak,
  BreakCategory,
  type LedgerEntry,
  type OnChainTransaction,
  type AnchorTransaction,
  type ReconciliationBreak,
  type ReconciliationInput,
} from './reconciliation';

/**
 * Fixture-based tests for three-way reconciliation break categories (issue #1062).
 *
 * Sources reconciled:
 *   1. Internal payout ledger entry
 *   2. On-chain Stellar transaction
 *   3. Anchor off-ramp transaction / settlement statement
 */

const FX_TOLERANCE_BPS = 50; // 0.5%
const ANCHOR_PENDING_SLA_MS = 24 * 60 * 60 * 1000; // 24h

const NOW = new Date('2025-01-15T12:00:00.000Z');

function makeLedgerEntry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id: 'ledger-1',
    chwId: 'chw-1',
    payoutId: 'payout-1',
    amount: '100.00',
    currency: 'USDC',
    stellarTxHash: 'hash-1',
    createdAt: new Date('2025-01-14T10:00:00.000Z'),
    ...overrides,
  };
}

function makeOnChainTx(overrides: Partial<OnChainTransaction> = {}): OnChainTransaction {
  return {
    hash: 'hash-1',
    amount: '100.00',
    asset: 'USDC',
    destination: 'anchor-account-1',
    memo: 'payout-1',
    createdAt: new Date('2025-01-14T10:05:00.000Z'),
    successful: true,
    ...overrides,
  };
}

function makeAnchorTx(overrides: Partial<AnchorTransaction> = {}): AnchorTransaction {
  return {
    anchorTransactionId: 'anchor-tx-1',
    stellarTxHash: 'hash-1',
    status: 'completed',
    amountIn: '100.00',
    amountInAsset: 'USDC',
    amountOut: '150000.00',
    amountOutAsset: 'NGN',
    fxRate: '1500.00',
    updatedAt: new Date('2025-01-14T11:00:00.000Z'),
    ...overrides,
  };
}

function makeInput(overrides: Partial<ReconciliationInput> = {}): ReconciliationInput {
  return {
    ledgerEntries: [makeLedgerEntry()],
    onChainTransactions: [makeOnChainTx()],
    anchorTransactions: [makeAnchorTx()],
    now: NOW,
    fxToleranceBps: FX_TOLERANCE_BPS,
    anchorPendingSlaMs: ANCHOR_PENDING_SLA_MS,
    ...overrides,
  };
}

describe('three-way reconciliation break categories', () => {
  let result: ReturnType<typeof reconcileThreeWay>;

  describe('happy path (no breaks)', () => {
    beforeEach(() => {
      result = reconcileThreeWay(makeInput());
    });

    it('reconciles a fully matched payout with no breaks', () => {
      expect(result.breaks).toHaveLength(0);
      expect(result.matched).toHaveLength(1);
    });

    it('marks the matched payout as reconciled across all three sources', () => {
      const match = result.matched[0];
      expect(match.ledgerEntryId).toBe('ledger-1');
      expect(match.stellarTxHash).toBe('hash-1');
      expect(match.anchorTransactionId).toBe('anchor-tx-1');
    });
  });

  describe('on-chain without anchor record', () => {
    beforeEach(() => {
      result = reconcileThreeWay(
        makeInput({
          anchorTransactions: [],
        }),
      );
    });

    it('detects a break when the on-chain leg has no anchor record', () => {
      expect(result.breaks).toHaveLength(1);
      const brk = result.breaks[0];
      expect(brk.category).toBe(BreakCategory.ON_CHAIN_WITHOUT_ANCHOR_RECORD);
    });

    it('classifies the break with the on-chain hash and ledger reference', () => {
      const brk = result.breaks[0];
      expect(brk.stellarTxHash).toBe('hash-1');
      expect(brk.ledgerEntryId).toBe('ledger-1');
      expect(brk.anchorTransactionId).toBeUndefined();
    });

    it('classifyBreak returns the same category for the raw break', () => {
      const brk = result.breaks[0];
      expect(classifyBreak(brk, makeInput({ anchorTransactions: [] }))).toBe(
        BreakCategory.ON_CHAIN_WITHOUT_ANCHOR_RECORD,
      );
    });
  });

  describe('anchor pending beyond SLA', () => {
    beforeEach(() => {
      result = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({
              status: 'pending',
              // 48h before NOW -> beyond the 24h SLA
              updatedAt: new Date('2025-01-13T12:00:00.000Z'),
            }),
          ],
        }),
      );
    });

    it('detects a break when the anchor transaction is pending beyond the SLA', () => {
      expect(result.breaks).toHaveLength(1);
      const brk = result.breaks[0];
      expect(brk.category).toBe(BreakCategory.ANCHOR_PENDING_BEYOND_SLA);
    });

    it('records the ageing of the pending break', () => {
      const brk = result.breaks[0];
      expect(brk.ageMs).toBeGreaterThanOrEqual(ANCHOR_PENDING_SLA_MS);
      expect(brk.ageMs).toBe(48 * 60 * 60 * 1000);
    });

    it('does not flag an anchor transaction pending within the SLA', () => {
      const withinSla = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({
              status: 'pending',
              // 2h before NOW -> within the 24h SLA
              updatedAt: new Date('2025-01-15T10:00:00.000Z'),
            }),
          ],
        }),
      );
      expect(withinSla.breaks).toHaveLength(0);
    });
  });

  describe('amount mismatch beyond FX tolerance', () => {
    beforeEach(() => {
      result = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({
              // Expected 100 USDC * 1500 = 150000 NGN; received 140000 NGN (~6.7% off)
              amountOut: '140000.00',
            }),
          ],
        }),
      );
    });

    it('detects a break when the anchor amount is outside the FX tolerance', () => {
      expect(result.breaks).toHaveLength(1);
      const brk = result.breaks[0];
      expect(brk.category).toBe(BreakCategory.AMOUNT_MISMATCH_BEYOND_FX_TOLERANCE);
    });

    it('records the expected and actual amounts on the break', () => {
      const brk = result.breaks[0];
      expect(brk.expectedAmount).toBe('150000.00');
      expect(brk.actualAmount).toBe('140000.00');
    });

    it('does not flag an amount mismatch within the FX tolerance', () => {
      const withinTolerance = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({
              // 150000 * (1 - 0.005) = 149250 -> within 50 bps tolerance
              amountOut: '149250.00',
            }),
          ],
        }),
      );
      expect(withinTolerance.breaks).toHaveLength(0);
    });
  });

  describe('refunded', () => {
    beforeEach(() => {
      result = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({
              status: 'refunded',
            }),
          ],
        }),
      );
    });

    it('detects a break when the anchor transaction was refunded', () => {
      expect(result.breaks).toHaveLength(1);
      const brk = result.breaks[0];
      expect(brk.category).toBe(BreakCategory.REFUNDED);
    });

    it('links the refunded break to the anchor transaction', () => {
      const brk = result.breaks[0];
      expect(brk.anchorTransactionId).toBe('anchor-tx-1');
      expect(brk.stellarTxHash).toBe('hash-1');
    });
  });

  describe('duplicate', () => {
    beforeEach(() => {
      result = reconcileThreeWay(
        makeInput({
          anchorTransactions: [
            makeAnchorTx({ anchorTransactionId: 'anchor-tx-1' }),
            makeAnchorTx({ anchorTransactionId: 'anchor-tx-2' }),
          ],
        }),
      );
    });

    it('detects a break when multiple anchor records map to the same on-chain hash', () => {
      const duplicates = result.breaks.filter(
        (b) => b.category === BreakCategory.DUPLICATE,
      );
      expect(duplicates.length).toBeGreaterThanOrEqual(1);
    });

    it('classifies the duplicate break with the shared stellar hash', () => {
      const dup = result.breaks.find(
        (b) => b.category === BreakCategory.DUPLICATE,
      ) as ReconciliationBreak;
      expect(dup).toBeDefined();
      expect(dup.stellarTxHash).toBe('hash-1');
    });

    it('does not flag a duplicate when anchor records are distinct', () => {
      const distinct = reconcileThreeWay(
        makeInput({
          ledgerEntries: [
            makeLedgerEntry({ id: 'ledger-1', stellarTxHash: 'hash-1' }),
            makeLedgerEntry({ id: 'ledger-2', stellarTxHash: 'hash-2' }),
          ],
          onChainTransactions: [
            makeOnChainTx({ hash: 'hash-1' }),
            makeOnChainTx({ hash: 'hash-2' }),
          ],
          anchorTransactions: [
            makeAnchorTx({ anchorTransactionId: 'anchor-tx-1', stellarTxHash: 'hash-1' }),
            makeAnchorTx({ anchorTransactionId: 'anchor-tx-2', stellarTxHash: 'hash-2' }),
          ],
        }),
      );
      const duplicates = distinct.breaks.filter(
        (b) => b.category === BreakCategory.DUPLICATE,
      );
      expect(duplicates).toHaveLength(0);
    });
  });

  describe('multiple break categories in one run', () => {
    it('classifies each break independently', () => {
      const multi = reconcileThreeWay(
        makeInput({
          ledgerEntries: [
            makeLedgerEntry({ id: 'ledger-1', stellarTxHash: 'hash-1' }),
            makeLedgerEntry({ id: 'ledger-2', stellarTxHash: 'hash-2' }),
            makeLedgerEntry({ id: 'ledger-3', stellarTxHash: 'hash-3' }),
            makeLedgerEntry({ id: 'ledger-4', stellarTxHash: 'hash-4' }),
          ],
          onChainTransactions: [
            makeOnChainTx({ hash: 'hash-1' }),
            makeOnChainTx({ hash: 'hash-2' }),
            makeOnChainTx({ hash: 'hash-3' }),
            makeOnChainTx({ hash: 'hash-4' }),
          ],
          anchorTransactions: [
            // hash-1: no anchor record -> ON_CHAIN_WITHOUT_ANCHOR_RECORD
            // hash-2: pending beyond SLA
            makeAnchorTx({
              anchorTransactionId: 'anchor-tx-2',
              stellarTxHash: 'hash-2',
              status: 'pending',
              updatedAt: new Date('2025-01-13T12:00:00.000Z'),
            }),
            // hash-3: amount mismatch beyond FX tolerance
            makeAnchorTx({
              anchorTransactionId: 'anchor-tx-3',
              stellarTxHash: 'hash-3',
              amountOut: '100000.00',
            }),
            // hash-4: refunded
            makeAnchorTx({
              anchorTransactionId: 'anchor-tx-4',
              stellarTxHash: 'hash-4',
              status: 'refunded',
            }),
          ],
        }),
      );

      const categories = multi.breaks.map((b) => b.category);
      expect(categories).toContain(BreakCategory.ON_CHAIN_WITHOUT_ANCHOR_RECORD);
      expect(categories).toContain(BreakCategory.ANCHOR_PENDING_BEYOND_SLA);
      expect(categories).toContain(BreakCategory.AMOUNT_MISMATCH_BEYOND_FX_TOLERANCE);
      expect(categories).toContain(BreakCategory.REFUNDED);
    });
  });
});