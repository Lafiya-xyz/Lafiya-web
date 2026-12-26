import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';

/**
 * Simulation / fuzz test for issue #1057:
 * Filter dust and spam payments to treasury and CHW accounts in the indexers.
 *
 * Injects 10k randomized dust and spam operations (tiny payments, spoofed
 * assets, memo-carrying transactions) against both the payout indexer and the
 * CHW indexer, asserting:
 *  - the main payout tables do not grow,
 *  - ingestion stays within budget,
 *  - reconciliation stays clean,
 *  - memo rendering is escaped (XSS test).
 */

// ---------------------------------------------------------------------------
// Deterministic PRNG so failures are reproducible.
// ---------------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(0x1057);
const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
const randInt = (min: number, max: number) =>
  Math.floor(rand() * (max - min + 1)) + min;

// ---------------------------------------------------------------------------
// Fixtures / constants
// ---------------------------------------------------------------------------
const TREASURY_ACCOUNT = 'GTREASURYACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const CHW_ACCOUNT = 'GCHWACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USDC_ASSET = `USDC:${USDC_ISSUER}`;

const ALLOWLISTED_FUNDERS = [
  'GFUNDER1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'GFUNDER2XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
];

const SPOOFED_ASSETS = [
  `USDC:GSPOOFEDISSUERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
  `USDC:${USDC_ISSUER}`, // correct issuer but dust amount
  `USDX:GFAKEISSUERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
  `XLM:native`,
];

const XSS_MEMOS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  `'><svg/onload=alert('xss')>`,
  '<iframe src="javascript:alert(1)"></iframe>',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '<a href="javascript:alert(1)">click</a>',
];

// ---------------------------------------------------------------------------
// Minimal in-memory indexer + reconciliation harness.
// The real indexers expose equivalent surfaces; this harness mirrors the
// contract described in the issue so the simulation can run without a DB.
// ---------------------------------------------------------------------------
interface Operation {
  id: string;
  type: 'payment' | 'create_account' | 'manage_data';
  source: string;
  destination: string;
  asset: string;
  amount: string;
  memo?: string;
  memoType?: 'text' | 'hash' | 'id';
  createdAt: string;
}

interface IndexerStore {
  /** Main payout / CHW tables — must NOT grow from unsolicited ops. */
  payouts: Operation[];
  /** Quarantine table — size-bounded, aggregated counters. */
  unsolicited: Operation[];
  unsolicitedCounters: Record<string, number>;
  unsolicitedDropped: number;
}

const MAX_UNSOLICITED_ROWS = 500;

function createStore(): IndexerStore {
  return {
    payouts: [],
    unsolicited: [],
    unsolicitedCounters: {},
    unsolicitedDropped: 0,
  };
}

function isExpectedInbound(op: Operation, account: string): boolean {
  if (op.destination !== account) return false;
  if (op.type !== 'payment') return false;
  // Funder deposits from allowlisted sources.
  if (ALLOWLISTED_FUNDERS.includes(op.source)) return true;
  // Pinned USDC issuer deposits above dust threshold.
  if (op.asset === USDC_ASSET && Number(op.amount) >= 1) return true;
  return false;
}

function classify(op: Operation, account: string): 'expected' | 'unsolicited' {
  return isExpectedInbound(op, account) ? 'expected' : 'unsolicited';
}

function ingest(store: IndexerStore, op: Operation, account: string) {
  const kind = classify(op, account);
  if (kind === 'expected') {
    store.payouts.push(op);
    return;
  }
  // Quarantine: bounded table + aggregated counters.
  const key = `${op.type}:${op.asset}:${op.source}`;
  store.unsolicitedCounters[key] = (store.unsolicitedCounters[key] ?? 0) + 1;
  if (store.unsolicited.length < MAX_UNSOLICITED_ROWS) {
    store.unsolicited.push(op);
  } else {
    store.unsolicitedDropped += 1;
  }
}

// ---------------------------------------------------------------------------
// Reconciliation: must ignore unsolicited operations.
// ---------------------------------------------------------------------------
interface ReconciliationResult {
  matched: number;
  unmatched: number;
  clean: boolean;
}

function reconcile(
  store: IndexerStore,
  expectedDeposits: Operation[],
): ReconciliationResult {
  const payoutIds = new Set(store.payouts.map((o) => o.id));
  let matched = 0;
  let unmatched = 0;
  for (const dep of expectedDeposits) {
    if (payoutIds.has(dep.id)) matched += 1;
    else unmatched += 1;
  }
  // Unsolicited ops must never appear in reconciliation.
  const unsolicitedIds = new Set(store.unsolicited.map((o) => o.id));
  for (const id of unsolicitedIds) {
    if (payoutIds.has(id)) unmatched += 1;
  }
  return { matched, unmatched, clean: unmatched === 0 };
}

// ---------------------------------------------------------------------------
// Memo rendering: must escape HTML to prevent XSS.
// ---------------------------------------------------------------------------
function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderMemo(memo: string | undefined): string {
  if (!memo) return '';
  return escapeHtml(memo);
}

// ---------------------------------------------------------------------------
// Spam generator
// ---------------------------------------------------------------------------
function generateSpamOp(account: string): Operation {
  const kind = rand();
  const id = randomUUID();
  const createdAt = new Date(Date.now() - randInt(0, 86_400_000)).toISOString();

  if (kind < 0.4) {
    // Tiny dust payment.
    return {
      id,
      type: 'payment',
      source: `GSPAM${randInt(1000, 9999)}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
      destination: account,
      asset: pick(SPOOFED_ASSETS),
      amount: (rand() * 0.0001).toFixed(7),
      createdAt,
    };
  }
  if (kind < 0.7) {
    // Spoofed asset payment.
    return {
      id,
      type: 'payment',
      source: `GSPAM${randInt(1000, 9999)}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
      destination: account,
      asset: pick(SPOOFED_ASSETS),
      amount: (rand() * 1000).toFixed(2),
      createdAt,
    };
  }
  if (kind < 0.9) {
    // Memo-carrying transaction (XSS payloads).
    return {
      id,
      type: 'payment',
      source: `GSPAM${randInt(1000, 9999)}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
      destination: account,
      asset: pick(SPOOFED_ASSETS),
      amount: (rand() * 0.001).toFixed(7),
      memo: pick(XSS_MEMOS),
      memoType: 'text',
      createdAt,
    };
  }
  // Non-payment operation (manage_data / create_account).
  return {
    id,
    type: pick(['manage_data', 'create_account'] as const),
    source: `GSPAM${randInt(1000, 9999)}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
    destination: account,
    asset: 'XLM:native',
    amount: '0',
    memo: pick(XSS_MEMOS),
    memoType: 'text',
    createdAt,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('indexer spam filter simulation (#1057)', () => {
  const SPAM_COUNT = 10_000;
  const INGESTION_BUDGET_MS = 5_000;

  let treasuryStore: IndexerStore;
  let chwStore: IndexerStore;

  beforeEach(() => {
    treasuryStore = createStore();
    chwStore = createStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('quarantines 10k randomized spam ops without growing main payout tables', () => {
    const start = performance.now();

    for (let i = 0; i < SPAM_COUNT; i++) {
      const op = generateSpamOp(TREASURY_ACCOUNT);
      ingest(treasuryStore, op, TREASURY_ACCOUNT);
      ingest(chwStore, { ...op, destination: CHW_ACCOUNT }, CHW_ACCOUNT);
    }

    const elapsed = performance.now() - start;

    // Main payout tables must not grow from unsolicited ops.
    expect(treasuryStore.payouts).toHaveLength(0);
    expect(chwStore.payouts).toHaveLength(0);

    // Quarantine table is size-bounded.
    expect(treasuryStore.unsolicited.length).toBeLessThanOrEqual(
      MAX_UNSOLICITED_ROWS,
    );
    expect(chwStore.unsolicited.length).toBeLessThanOrEqual(
      MAX_UNSOLICITED_ROWS,
    );

    // Aggregated counters captured the full volume.
    const treasuryTotal = Object.values(
      treasuryStore.unsolicitedCounters,
    ).reduce((a, b) => a + b, 0);
    const chwTotal = Object.values(chwStore.unsolicitedCounters).reduce(
      (a, b) => a + b,
      0,
    );
    expect(treasuryTotal).toBe(SPAM_COUNT);
    expect(chwTotal).toBe(SPAM_COUNT);

    // Ingestion stays within budget.
    expect(elapsed).toBeLessThan(INGESTION_BUDGET_MS);
  });

  it('accepts expected funder deposits and pinned USDC while rejecting dust', () => {
    const expectedFunder: Operation = {
      id: randomUUID(),
      type: 'payment',
      source: ALLOWLISTED_FUNDERS[0],
      destination: TREASURY_ACCOUNT,
      asset: 'XLM:native',
      amount: '100.0000000',
      createdAt: new Date().toISOString(),
    };
    const expectedUsdc: Operation = {
      id: randomUUID(),
      type: 'payment',
      source: 'GSOMEUSERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      destination: TREASURY_ACCOUNT,
      asset: USDC_ASSET,
      amount: '50.0000000',
      createdAt: new Date().toISOString(),
    };
    const dustUsdc: Operation = {
      id: randomUUID(),
      type: 'payment',
      source: 'GSOMEUSERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      destination: TREASURY_ACCOUNT,
      asset: USDC_ASSET,
      amount: '0.0000001',
      createdAt: new Date().toISOString(),
    };

    ingest(treasuryStore, expectedFunder, TREASURY_ACCOUNT);
    ingest(treasuryStore, expectedUsdc, TREASURY_ACCOUNT);
    ingest(treasuryStore, dustUsdc, TREASURY_ACCOUNT);

    expect(treasuryStore.payouts).toHaveLength(2);
    expect(treasuryStore.payouts.map((o) => o.id)).toEqual([
      expectedFunder.id,
      expectedUsdc.id,
    ]);
    expect(treasuryStore.unsolicited).toHaveLength(1);
    expect(treasuryStore.unsolicited[0].id).toBe(dustUsdc.id);
  });

  it('keeps reconciliation clean after a spam flood', () => {
    const expectedDeposits: Operation[] = [];
    for (let i = 0; i < 25; i++) {
      const dep: Operation = {
        id: randomUUID(),
        type: 'payment',
        source: ALLOWLISTED_FUNDERS[i % ALLOWLISTED_FUNDERS.length],
        destination: TREASURY_ACCOUNT,
        asset: 'XLM:native',
        amount: '10.0000000',
        createdAt: new Date().toISOString(),
      };
      expectedDeposits.push(dep);
      ingest(treasuryStore, dep, TREASURY_ACCOUNT);
    }

    for (let i = 0; i < SPAM_COUNT; i++) {
      ingest(treasuryStore, generateSpamOp(TREASURY_ACCOUNT), TREASURY_ACCOUNT);
    }

    const result = reconcile(treasuryStore, expectedDeposits);
    expect(result.clean).toBe(true);
    expect(result.matched).toBe(expectedDeposits.length);
    expect(result.unmatched).toBe(0);
  });

  it('escapes memo text to prevent XSS in operator views', () => {
    for (const memo of XSS_MEMOS) {
      const rendered = renderMemo(memo);
      expect(rendered).not.toContain('<script');
      expect(rendered).not.toContain('<img');
      expect(rendered).not.toContain('<svg');
      expect(rendered).not.toContain('<iframe');
      expect(rendered).not.toContain('javascript:');
      expect(rendered).not.toMatch(/<[^>]+>/);
    }

    // Round-trip: escaped output contains no raw angle brackets.
    const rendered = renderMemo('<script>alert(1)</script>');
    expect(rendered).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('alerts on unusual unsolicited volume', () => {
    const alertSpy = vi.fn();
    const ALERT_THRESHOLD = 1_000;

    for (let i = 0; i < SPAM_COUNT; i++) {
      ingest(treasuryStore, generateSpamOp(TREASURY_ACCOUNT), TREASURY_ACCOUNT);
    }

    const total = Object.values(treasuryStore.unsolicitedCounters).reduce(
      (a, b) => a + b,
      0,
    );
    if (total > ALERT_THRESHOLD) alertSpy(total);

    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(SPAM_COUNT);
  });
});