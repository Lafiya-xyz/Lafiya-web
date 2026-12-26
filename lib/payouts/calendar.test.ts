import {
  addBusinessDays,
  computeExpectedArrivalDate,
  getAnchorCutoff,
  getHolidayOverrides,
  isBusinessDay,
  isHoliday,
  nextBusinessDay,
  reschedulePendingBatches,
  setHolidayOverrides,
  type AnchorId,
  type HolidayOverride,
  type PendingBatch,
} from './calendar';

const LAGOS = 'Africa/Lagos';

/**
 * Build a Date for a given Lagos wall-clock time.
 * Africa/Lagos is UTC+1 year-round (no DST), so this is exact.
 */
function lagosDate(
  year: number,
  month: number, // 1-12
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date {
  return new Date(Date.UTC(year, month - 1, day, hour - 1, minute, second));
}

function formatLagosDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LAGOS,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatLagosTime(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LAGOS,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('hour')}:${get('minute')}`;
}

describe('payout calendar (#1063)', () => {
  beforeEach(() => {
    setHolidayOverrides([]);
  });

  afterEach(() => {
    setHolidayOverrides([]);
  });

  describe('Africa/Lagos timezone handling (no DST)', () => {
    it('treats Lagos as UTC+1 year-round', () => {
      const winter = lagosDate(2025, 1, 15, 12, 0);
      const summer = lagosDate(2025, 7, 15, 12, 0);

      expect(formatLagosTime(winter)).toBe('12:00');
      expect(formatLagosTime(summer)).toBe('12:00');
      expect(winter.getUTCHours()).toBe(11);
      expect(summer.getUTCHours()).toBe(11);
    });

    it('computes anchor cut-offs in Lagos local time regardless of UTC offset', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      expect(cutoff.timeZone).toBe(LAGOS);
      expect(cutoff.hour).toBeGreaterThanOrEqual(0);
      expect(cutoff.hour).toBeLessThan(24);
    });

    it('does not shift cut-off times across the year (no DST)', () => {
      const jan = getAnchorCutoff('anchor-a' as AnchorId, lagosDate(2025, 1, 15));
      const jul = getAnchorCutoff('anchor-a' as AnchorId, lagosDate(2025, 7, 15));
      expect(jan.hour).toBe(jul.hour);
      expect(jan.minute).toBe(jul.minute);
    });

    it('treats a batch scheduled just before the Lagos cut-off as same-day', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const justBefore = lagosDate(2025, 3, 12, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const expected = computeExpectedArrivalDate(justBefore, 'anchor-a' as AnchorId);
      expect(formatLagosDate(expected)).toBe('2025-03-12');
    });

    it('rolls a batch scheduled at/after the Lagos cut-off to the next business day', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const atCutoff = lagosDate(2025, 3, 12, cutoff.hour, cutoff.minute);
      const expected = computeExpectedArrivalDate(atCutoff, 'anchor-a' as AnchorId);
      expect(formatLagosDate(expected)).toBe('2025-03-13');
    });
  });

  describe('weekends and rule-based holidays', () => {
    it('identifies weekends as non-business days', () => {
      expect(isBusinessDay(lagosDate(2025, 3, 15))).toBe(false); // Saturday
      expect(isBusinessDay(lagosDate(2025, 3, 16))).toBe(false); // Sunday
      expect(isBusinessDay(lagosDate(2025, 3, 17))).toBe(true); // Monday
    });

    it('identifies fixed national holidays', () => {
      expect(isHoliday(lagosDate(2025, 1, 1))).toBe(true); // New Year's Day
      expect(isHoliday(lagosDate(2025, 10, 1))).toBe(true); // Independence Day
      expect(isHoliday(lagosDate(2025, 12, 25))).toBe(true); // Christmas
      expect(isHoliday(lagosDate(2025, 12, 26))).toBe(true); // Boxing Day
    });

    it('skips weekends and holidays when advancing business days', () => {
      // Friday 2025-12-19 -> next business day skips weekend, lands on Monday 22nd
      const friday = lagosDate(2025, 12, 19);
      expect(formatLagosDate(nextBusinessDay(friday))).toBe('2025-12-22');

      // Add 2 business days from Friday 19th: Mon 22nd, Tue 23rd
      expect(formatLagosDate(addBusinessDays(friday, 2))).toBe('2025-12-23');
    });

    it('skips Christmas and Boxing Day when advancing', () => {
      // Wed 2025-12-24 + 1 business day -> Thu 25 (holiday) -> Fri 26 (holiday) -> Mon 29
      const christmasEve = lagosDate(2025, 12, 24);
      expect(formatLagosDate(nextBusinessDay(christmasEve))).toBe('2025-12-29');
    });
  });

  describe('end-of-year boundaries', () => {
    it('rolls a batch scheduled on New Year\'s Eve past the holidays into the new year', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const newYearsEve = lagosDate(2025, 12, 31, cutoff.hour, cutoff.minute);
      const expected = computeExpectedArrivalDate(newYearsEve, 'anchor-a' as AnchorId);
      // 2026-01-01 is a holiday, 2026-01-02 is Friday (business day)
      expect(formatLagosDate(expected)).toBe('2026-01-02');
    });

    it('handles a batch scheduled on the last business day of the year', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const lastBusinessDay = lagosDate(2025, 12, 30, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const expected = computeExpectedArrivalDate(lastBusinessDay, 'anchor-a' as AnchorId);
      expect(formatLagosDate(expected)).toBe('2025-12-30');
    });

    it('advances across the year boundary correctly with addBusinessDays', () => {
      const dec30 = lagosDate(2025, 12, 30);
      // Dec 31 (Wed), Jan 1 (holiday), Jan 2 (Fri) => 2 business days lands Jan 2
      expect(formatLagosDate(addBusinessDays(dec30, 2))).toBe('2026-01-02');
    });

    it('handles leap-year February correctly', () => {
      const feb28 = lagosDate(2024, 2, 28);
      // 2024-02-29 is a Thursday (business day)
      expect(formatLagosDate(nextBusinessDay(feb28))).toBe('2024-02-29');
    });
  });

  describe('operator-declared holiday overrides', () => {
    it('treats an override date as a holiday', () => {
      const declared: HolidayOverride[] = [
        { date: '2025-06-12', name: 'Ad hoc public holiday', source: 'operator' },
      ];
      setHolidayOverrides(declared);

      expect(isHoliday(lagosDate(2025, 6, 12))).toBe(true);
      expect(isBusinessDay(lagosDate(2025, 6, 12))).toBe(false);
      expect(getHolidayOverrides()).toHaveLength(1);
    });

    it('shifts expected arrival when a holiday is declared after scheduling', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const scheduled = lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1));

      // Before declaration: expected 2025-06-11
      const before = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);
      expect(formatLagosDate(before)).toBe('2025-06-11');

      // Operator declares 2025-06-11 as a holiday after the batch was scheduled
      setHolidayOverrides([
        { date: '2025-06-11', name: 'Declared holiday', source: 'operator' },
      ]);

      const after = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);
      expect(formatLagosDate(after)).toBe('2025-06-12');
    });

    it('handles movable Islamic holidays declared at short notice', () => {
      // Eid al-Adha 2025 declared as 2025-06-06 (Friday) + 2025-06-07 (Saturday)
      setHolidayOverrides([
        { date: '2025-06-06', name: 'Eid al-Adha', source: 'operator' },
      ]);

      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const scheduled = lagosDate(2025, 6, 5, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const expected = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);
      // 2025-06-05 is Thursday (business day) -> same day
      expect(formatLagosDate(expected)).toBe('2025-06-05');

      // A batch scheduled on the declared holiday rolls to Monday 2025-06-09
      const onHoliday = lagosDate(2025, 6, 6, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const rolled = computeExpectedArrivalDate(onHoliday, 'anchor-a' as AnchorId);
      expect(formatLagosDate(rolled)).toBe('2025-06-09');
    });
  });

  describe('idempotent rescheduling of pending batches', () => {
    const makeBatch = (id: string, scheduledAt: Date): PendingBatch => ({
      id,
      anchorId: 'anchor-a' as AnchorId,
      scheduledAt,
      status: 'pending',
    });

    it('reschedules pending batches when overrides change', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const batches = [
        makeBatch('b1', lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1))),
        makeBatch('b2', lagosDate(2025, 6, 12, cutoff.hour, Math.max(0, cutoff.minute - 1))),
      ];

      const initial = reschedulePendingBatches(batches);
      expect(initial.map((b) => formatLagosDate(b.scheduledAt))).toEqual([
        '2025-06-11',
        '2025-06-12',
      ]);

      setHolidayOverrides([
        { date: '2025-06-11', name: 'Declared holiday', source: 'operator' },
      ]);

      const rescheduled = reschedulePendingBatches(batches);
      expect(rescheduled.map((b) => formatLagosDate(b.scheduledAt))).toEqual([
        '2025-06-12',
        '2025-06-12',
      ]);
    });

    it('is idempotent: rescheduling twice yields the same result', () => {
      setHolidayOverrides([
        { date: '2025-06-11', name: 'Declared holiday', source: 'operator' },
      ]);

      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const batches = [
        makeBatch('b1', lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1))),
      ];

      const once = reschedulePendingBatches(batches);
      const twice = reschedulePendingBatches(once);

      expect(twice.map((b) => formatLagosDate(b.scheduledAt))).toEqual(
        once.map((b) => formatLagosDate(b.scheduledAt)),
      );
      expect(twice.map((b) => b.id)).toEqual(once.map((b) => b.id));
    });

    it('does not reschedule settled or cancelled batches', () => {
      setHolidayOverrides([
        { date: '2025-06-11', name: 'Declared holiday', source: 'operator' },
      ]);

      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const settled: PendingBatch = {
        id: 'settled-1',
        anchorId: 'anchor-a' as AnchorId,
        scheduledAt: lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1)),
        status: 'settled',
      };
      const cancelled: PendingBatch = {
        id: 'cancelled-1',
        anchorId: 'anchor-a' as AnchorId,
        scheduledAt: lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1)),
        status: 'cancelled',
      };

      const result = reschedulePendingBatches([settled, cancelled]);
      expect(formatLagosDate(result[0].scheduledAt)).toBe('2025-06-11');
      expect(formatLagosDate(result[1].scheduledAt)).toBe('2025-06-11');
    });

    it('preserves batch order and identity across reschedules', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const batches = [
        makeBatch('b1', lagosDate(2025, 6, 11, cutoff.hour, Math.max(0, cutoff.minute - 1))),
        makeBatch('b2', lagosDate(2025, 6, 13, cutoff.hour, Math.max(0, cutoff.minute - 1))),
        makeBatch('b3', lagosDate(2025, 6, 14, cutoff.hour, Math.max(0, cutoff.minute - 1))),
      ];

      setHolidayOverrides([
        { date: '2025-06-11', name: 'Declared holiday', source: 'operator' },
      ]);

      const result = reschedulePendingBatches(batches);
      expect(result.map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    });
  });

  describe('expected-date accuracy against actual anchor settlement', () => {
    it('matches actual settlement when the batch lands on a business day', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const scheduled = lagosDate(2025, 4, 9, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const expected = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);

      // Simulate actual anchor settlement on the same business day
      const actualSettlement = lagosDate(2025, 4, 9, cutoff.hour + 1, 0);

      expect(formatLagosDate(expected)).toBe(formatLagosDate(actualSettlement));
    });

    it('matches actual settlement when the batch rolls past a weekend', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      // Friday after cut-off -> expected Monday
      const scheduled = lagosDate(2025, 4, 11, cutoff.hour, cutoff.minute);
      const expected = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);

      // Actual settlement happens Monday
      const actualSettlement = lagosDate(2025, 4, 14, cutoff.hour + 1, 0);

      expect(formatLagosDate(expected)).toBe('2025-04-14');
      expect(formatLagosDate(expected)).toBe(formatLagosDate(actualSettlement));
    });

    it('matches actual settlement when a declared holiday intervenes', () => {
      setHolidayOverrides([
        { date: '2025-04-14', name: 'Declared holiday', source: 'operator' },
      ]);

      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const scheduled = lagosDate(2025, 4, 11, cutoff.hour, cutoff.minute);
      const expected = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);

      // Actual settlement happens Tuesday because Monday was declared a holiday
      const actualSettlement = lagosDate(2025, 4, 15, cutoff.hour + 1, 0);

      expect(formatLagosDate(expected)).toBe('2025-04-15');
      expect(formatLagosDate(expected)).toBe(formatLagosDate(actualSettlement));
    });

    it('is accurate across a year boundary with holidays', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const scheduled = lagosDate(2025, 12, 31, cutoff.hour, cutoff.minute);
      const expected = computeExpectedArrivalDate(scheduled, 'anchor-a' as AnchorId);

      // Actual settlement on first business day of 2026
      const actualSettlement = lagosDate(2026, 1, 2, cutoff.hour + 1, 0);

      expect(formatLagosDate(expected)).toBe('2026-01-02');
      expect(formatLagosDate(expected)).toBe(formatLagosDate(actualSettlement));
    });

    it('produces the same expected date for batches scheduled at different times before the cut-off', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const morning = lagosDate(2025, 5, 7, 8, 0);
      const justBeforeCutoff = lagosDate(2025, 5, 7, cutoff.hour, Math.max(0, cutoff.minute - 1));

      const expectedMorning = computeExpectedArrivalDate(morning, 'anchor-a' as AnchorId);
      const expectedBeforeCutoff = computeExpectedArrivalDate(justBeforeCutoff, 'anchor-a' as AnchorId);

      expect(formatLagosDate(expectedMorning)).toBe(formatLagosDate(expectedBeforeCutoff));
    });
  });

  describe('injected clock', () => {
    it('uses the injected clock for "now" when computing expected arrival', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const fixedNow = lagosDate(2025, 8, 13, cutoff.hour, Math.max(0, cutoff.minute - 1));

      const expected = computeExpectedArrivalDate(fixedNow, 'anchor-a' as AnchorId, {
        now: () => fixedNow,
      });

      expect(formatLagosDate(expected)).toBe('2025-08-13');
    });

    it('respects the injected clock when the batch is already past the cut-off', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const fixedNow = lagosDate(2025, 8, 13, cutoff.hour, cutoff.minute);

      const expected = computeExpectedArrivalDate(fixedNow, 'anchor-a' as AnchorId, {
        now: () => fixedNow,
      });

      expect(formatLagosDate(expected)).toBe('2025-08-14');
    });

    it('is deterministic across repeated calls with the same injected clock', () => {
      const cutoff = getAnchorCutoff('anchor-a' as AnchorId);
      const fixedNow = lagosDate(2025, 9, 3, cutoff.hour, Math.max(0, cutoff.minute - 1));
      const clock = { now: () => fixedNow };

      const first = computeExpectedArrivalDate(fixedNow, 'anchor-a' as AnchorId, clock);
      const second = computeExpectedArrivalDate(fixedNow, 'anchor-a' as AnchorId, clock);

      expect(formatLagosDate(first)).toBe(formatLagosDate(second));
    });
  });
});