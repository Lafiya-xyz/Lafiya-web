import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  LEDGER_LAG_BUDGET_MS,
  SKEW_BUDGET_MS,
  evaluateAttestationFreshness,
  type AttestationFreshnessInput,
  type AttestationFreshnessResult,
} from './freshness';
import { createClock, type Clock } from './clock';

/**
 * #1055 — ledger close-time versus wall-clock skew in freshness and expiry decisions.
 *
 * These tests pin the single time authority per decision:
 *   - on-chain validity is judged by ledger close time,
 *   - off-chain policy is judged by server time with an explicit skew budget,
 *   - a lagging RPC (latest ledger older than the lag budget) fails closed.
 */

const REPO_ROOT = join(__dirname, '..', '..');

/** Deterministic, injectable clock used to simulate server wall-clock drift. */
function fixedClock(nowMs: number): Clock {
  return createClock(() => nowMs);
}

function makeInput(overrides: Partial<AttestationFreshnessInput> = {}): AttestationFreshnessInput {
  const serverNowMs = overrides.serverNowMs ?? 1_700_000_000_000;
  return {
    serverNowMs,
    clock: overrides.clock ?? fixedClock(serverNowMs),
    latestLedgerCloseTimeMs: overrides.latestLedgerCloseTimeMs ?? serverNowMs,
    expiresAtMs: overrides.expiresAtMs ?? serverNowMs + 60_000,
    ...overrides,
  };
}

/** The UI badge and the audit decision must be derived from the same evaluation. */
function uiBadge(result: AttestationFreshnessResult): string {
  return result.status;
}

function auditDecision(result: AttestationFreshnessResult): string {
  return result.auditDecision;
}

describe('ledger-time consistency (#1055)', () => {
  describe('boundary behaviour with skewed clocks', () => {
    it('treats an attestation expiring exactly at ledger close time as expired', () => {
      const serverNowMs = 1_700_000_000_000;
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs: serverNowMs,
          expiresAtMs: serverNowMs,
        }),
      );

      expect(result.status).not.toBe('verified');
      expect(result.expired).toBe(true);
    });

    it('keeps an attestation valid one millisecond before ledger-time expiry', () => {
      const serverNowMs = 1_700_000_000_000;
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs: serverNowMs,
          expiresAtMs: serverNowMs + 1,
        }),
      );

      expect(result.status).toBe('verified');
      expect(result.expired).toBe(false);
    });

    it('uses ledger time, not server time, for on-chain expiry', () => {
      const serverNowMs = 1_700_000_000_000;
      // Server clock is 2 minutes ahead of the ledger; ledger time still says valid.
      const latestLedgerCloseTimeMs = serverNowMs - 120_000;
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs,
          expiresAtMs: latestLedgerCloseTimeMs + 60_000,
        }),
      );

      expect(result.status).toBe('verified');
      expect(result.expired).toBe(false);
    });

    it('fails closed when the ledger is behind the server clock beyond the skew budget', () => {
      const serverNowMs = 1_700_000_000_000;
      const latestLedgerCloseTimeMs = serverNowMs - (SKEW_BUDGET_MS + 1);
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs,
          expiresAtMs: latestLedgerCloseTimeMs + 60_000,
        }),
      );

      expect(result.status).not.toBe('verified');
      expect(result.reason).toBe('ledger-behind-skew-budget');
    });

    it('accepts a ledger exactly at the skew budget boundary', () => {
      const serverNowMs = 1_700_000_000_000;
      const latestLedgerCloseTimeMs = serverNowMs - SKEW_BUDGET_MS;
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs,
          expiresAtMs: latestLedgerCloseTimeMs + 60_000,
        }),
      );

      expect(result.status).toBe('verified');
    });
  });

  describe('lagging RPC', () => {
    it('never yields "verified" for an attestation within the skew window of expiry when the RPC lags > 30s', () => {
      const serverNowMs = 1_700_000_000_000;
      const laggingLedgerCloseTimeMs = serverNowMs - (LEDGER_LAG_BUDGET_MS + 1_000);

      // Sweep the whole skew window around expiry.
      for (let offset = -SKEW_BUDGET_MS; offset <= SKEW_BUDGET_MS; offset += 250) {
        const expiresAtMs = serverNowMs + offset;
        const result = evaluateAttestationFreshness(
          makeInput({
            serverNowMs,
            clock: fixedClock(serverNowMs),
            latestLedgerCloseTimeMs: laggingLedgerCloseTimeMs,
            expiresAtMs,
          }),
        );

        expect(result.status).not.toBe('verified');
        expect(result.auditDecision).not.toBe('verified');
      }
    });

    it('fails closed with a checking state when the RPC is more than 30s behind', () => {
      const serverNowMs = 1_700_000_000_000;
      const result = evaluateAttestationFreshness(
        makeInput({
          serverNowMs,
          clock: fixedClock(serverNowMs),
          latestLedgerCloseTimeMs: serverNowMs - (LEDGER_LAG_BUDGET_MS + 30_000),
          expiresAtMs: serverNowMs + 60_000,
        }),
      );

      expect(result.status).toBe('unverified-checking');
      expect(result.auditDecision).not.toBe('verified');
    });
  });

  describe('property: UI badge and audit decision always agree', () => {
    it('agrees across a grid of skewed clocks, ledger lags and expiry offsets', () => {
      const base = 1_700_000_000_000;
      const serverSkews = [-120_000, -30_000, -1_000, 0, 1_000, 30_000, 120_000];
      const ledgerLags = [0, 1_000, 15_000, LEDGER_LAG_BUDGET_MS, LEDGER_LAG_BUDGET_MS + 1, 90_000];
      const expiryOffsets = [
        -SKEW_BUDGET_MS - 1,
        -SKEW_BUDGET_MS,
        -1_000,
        0,
        1_000,
        SKEW_BUDGET_MS,
        SKEW_BUDGET_MS + 1,
      ];

      for (const serverSkew of serverSkews) {
        const serverNowMs = base + serverSkew;
        for (const ledgerLag of ledgerLags) {
          const latestLedgerCloseTimeMs = serverNowMs - ledgerLag;
          for (const expiryOffset of expiryOffsets) {
            const input = makeInput({
              serverNowMs,
              clock: fixedClock(serverNowMs),
              latestLedgerCloseTimeMs,
              expiresAtMs: serverNowMs + expiryOffset,
            });

            const result = evaluateAttestationFreshness(input);

            expect(uiBadge(result)).toBe(auditDecision(result));
            expect(result.status).toBe(result.auditDecision);
          }
        }
      }
    });

    it('is deterministic for identical inputs', () => {
      const input = makeInput({
        serverNowMs: 1_700_000_000_000,
        latestLedgerCloseTimeMs: 1_699_999_990_000,
        expiresAtMs: 1_700_000_030_000,
      });

      const first = evaluateAttestationFreshness(input);
      const second = evaluateAttestationFreshness(input);

      expect(first).toEqual(second);
    });
  });

  describe('no raw Date.now() in lib/attestation and lib/stellar', () => {
    const RAW_DATE_NOW = /\bDate\s*\.\s*now\s*\(/;

    function collectSourceFiles(dir: string): string[] {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const stats = statSync(full);
        if (stats.isDirectory()) {
          out.push(...collectSourceFiles(full));
        } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
          out.push(full);
        }
      }
      return out;
    }

    it('has no raw Date.now() calls in lib/attestation', () => {
      const dir = join(REPO_ROOT, 'lib', 'attestation');
      const offenders = collectSourceFiles(dir)
        .filter((file) => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'))
        .filter((file) => RAW_DATE_NOW.test(readFileSync(file, 'utf8')))
        .map((file) => relative(REPO_ROOT, file));

      expect(offenders).toEqual([]);
    });

    it('has no raw Date.now() calls in lib/stellar', () => {
      const dir = join(REPO_ROOT, 'lib', 'stellar');
      const offenders = collectSourceFiles(dir)
        .filter((file) => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'))
        .filter((file) => RAW_DATE_NOW.test(readFileSync(file, 'utf8')))
        .map((file) => relative(REPO_ROOT, file));

      expect(offenders).toEqual([]);
    });
  });
});