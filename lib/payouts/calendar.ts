/**
 * Business-day payout calendar for Nigeria (issue #1063).
 *
 * Provides:
 *  - Rule-based Nigerian public holidays (fixed + movable Islamic holidays).
 *  - An operator-editable override table for ad hoc government-declared holidays.
 *  - Timezone-correct (Africa/Lagos) per-anchor cut-off logic.
 *  - Helpers to determine the next valid payout window and compute an
 *    expected-arrival date.
 *
 * Everything is driven by an injectable clock so behaviour is deterministic
 * in tests.
 */

export type ISODate = string; // YYYY-MM-DD
export type ISODateTime = string; // ISO-8601 with offset

/** A single holiday entry. */
export interface HolidayEntry {
  /** Calendar date in Africa/Lagos (YYYY-MM-DD). */
  date: ISODate;
  /** Human-readable name. */
  name: string;
  /** Where the entry came from. */
  source: 'rule' | 'override';
  /** Optional note (e.g. "declared by FG on 2024-06-10"). */
  note?: string;
}

/** Operator-editable override table for ad hoc declared holidays. */
export interface HolidayOverride {
  date: ISODate;
  name: string;
  /** When the override was recorded (for audit / idempotency). */
  declaredAt?: ISODateTime;
  note?: string;
}

export interface HolidayOverrideTable {
  overrides: HolidayOverride[];
  /**
   * Optional list of dates that were previously treated as holidays but are
   * no longer (e.g. a declared holiday was cancelled). Overrides the rule set.
   */
  cancelled?: ISODate[];
}

/** Per-anchor cut-off configuration. */
export interface AnchorCutoff {
  /** Anchor identifier (e.g. "anchor-1"). */
  anchorId: string;
  /** Local time (Africa/Lagos) after which a batch rolls to the next window. HH:MM (24h). */
  cutoffTime: string;
  /**
   * Days of the week the anchor settles on. 0 = Sunday ... 6 = Saturday.
   * Defaults to Monday–Friday.
   */
  settlementDays?: number[];
}

/** Result of resolving the next valid payout window. */
export interface PayoutWindow {
  /** The business day the batch will settle on (Africa/Lagos). */
  settlementDate: ISODate;
  /** The cut-off instant for that window (ISO-8601 with +01:00 offset). */
  cutoffAt: ISODateTime;
  /** True if the requested time was already past the cut-off and rolled forward. */
  rolledForward: boolean;
  /** Number of calendar days the batch was shifted from the requested date. */
  shiftedDays: number;
}

export interface CalendarOptions {
  /** Injectable clock. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Operator-editable override table. */
  overrides?: HolidayOverrideTable;
  /** Per-anchor cut-off configuration. */
  anchors?: AnchorCutoff[];
}

const LAGOS_TZ = 'Africa/Lagos';
const LAGOS_OFFSET_MINUTES = 60; // UTC+1, no DST.

const DEFAULT_SETTLEMENT_DAYS = [1, 2, 3, 4, 5]; // Mon–Fri

/* -------------------------------------------------------------------------- */
/* Timezone helpers (Africa/Lagos is fixed UTC+1, no DST)                      */
/* -------------------------------------------------------------------------- */

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/**
 * Convert an instant to the Africa/Lagos wall-clock components.
 * Lagos is UTC+1 year-round (no DST), so this is a fixed offset.
 */
export function toLagosParts(date: Date): {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
} {
  const utcMs = date.getTime();
  const lagosMs = utcMs + LAGOS_OFFSET_MINUTES * 60 * 1000;
  const d = new Date(lagosMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

/** Format a Date as an Africa/Lagos ISO date (YYYY-MM-DD). */
export function toLagosISODate(date: Date): ISODate {
  const p = toLagosParts(date);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** Build the UTC instant for a Lagos wall-clock date/time. */
export function lagosToInstant(
  date: ISODate,
  time = '00:00',
): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const utcMs =
    Date.UTC(y, m - 1, d, hh, mm, 0, 0) - LAGOS_OFFSET_MINUTES * 60 * 1000;
  return new Date(utcMs);
}

/** Format a Date as an ISO-8601 string with the Lagos (+01:00) offset. */
export function toLagosISOString(date: Date): ISODateTime {
  const p = toLagosParts(date);
  return (
    `${p.year}-${pad2(p.month)}-${pad2(p.day)}` +
    `T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}+01:00`
  );
}

/* -------------------------------------------------------------------------- */
/* Date arithmetic (date-only, timezone-agnostic)                             */
/* -------------------------------------------------------------------------- */

function parseISODate(date: ISODate): { y: number; m: number; d: number } {
  const [y, m, d] = date.split('-').map(Number);
  return { y, m, d };
}

function formatISODate(y: number, m: number, d: number): ISODate {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** Add days to an ISO date string. */
export function addDays(date: ISODate, days: number): ISODate {
  const { y, m, d } = parseISODate(date);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatISODate(
    dt.getUTCFullYear(),
    dt.getUTCMonth() + 1,
    dt.getUTCDate(),
  );
}

/** Weekday (0 = Sunday) for an ISO date string. */
export function weekdayOf(date: ISODate): number {
  const { y, m, d } = parseISODate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/* -------------------------------------------------------------------------- */
/* Rule-based Nigerian public holidays                                        */
/* -------------------------------------------------------------------------- */

/**
 * Gregorian Easter Sunday (anonymous Gregorian algorithm / Meeus-Jones-Butcher).
 * Returns an ISO date.
 */
export function easterSunday(year: number): ISODate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return formatISODate(year, month, day);
}

/**
 * Convert a Julian Day Number to a Gregorian ISO date.
 */
function jdnToISODate(jdn: number): ISODate {
  const a = jdn + 32044;
  const b = Math.floor((4 * a + 3) / 146097);
  const c = a - Math.floor((146097 * b) / 4);
  const d = Math.floor((4 * c + 3) / 1461);
  const e = c - Math.floor((1461 * d) / 4);
  const m = Math.floor((5 * e + 2) / 153);
  const day = e - Math.floor((153 * m + 2) / 5) + 1;
  const month = m + 3 - 12 * Math.floor(m / 10);
  const year = 100 * b + d - 4800 + Math.floor(m / 10);
  return formatISODate(year, month, day);
}

/**
 * Approximate Gregorian date of 1 Muharram (Islamic New Year) for a given
 * Gregorian year, using the tabular Islamic calendar. Islamic holidays drift
 * ~11 days earlier each Gregorian year, so a Gregorian year can contain two
 * occurrences; we return the one(s) that fall in that Gregorian year.
 *
 * NOTE: Real-world dates are subject to moon sighting and are announced at
 * short notice. Those adjustments belong in the override table.
 */
function islamicNewYearDatesInGregorianYear(year: number): ISODate[] {
  // Tabular Islamic epoch: 1 Muharram 1 AH = 622-07-16 (Julian) ≈ JDN 1948440.
  const ISLAMIC_EPOCH_JDN = 1948440;
  const results: ISODate[] = [];
  // Estimate the Hijri year(s) overlapping this Gregorian year.
  const approxHijri = Math.floor(((year - 622) * 33) / 32) + 1;
  for (const hijri of [approxHijri - 1, approxHijri, approxHijri + 1]) {
    // Days from epoch to 1 Muharram of `hijri` (tabular: 354/355 day years).
    const days =
      Math.floor((hijri - 1) * 354.367) + 1;
    const jdn = ISLAMIC_EPOCH_JDN + days;
    const iso = jdnToISODate(jdn);
    if (iso.startsWith(`${year}-`)) {
      results.push(iso);
    }
  }
  return results;
}

/**
 * Rule-based Nigerian public holidays for a given Gregorian year.
 * Includes fixed national holidays, Easter-derived holidays, and movable
 * Islamic holidays (approximate; refine via overrides).
 */
export function ruleBasedHolidays(year: number): HolidayEntry[] {
  const entries: HolidayEntry[] = [];
  const add = (date: ISODate, name: string) =>
    entries.push({ date, name, source: 'rule' });

  // Fixed national holidays.
  add(`${year}-01-01`, "New Year's Day");
  add(`${year}-05-01`, "Workers' Day");
  add(`${year}-06-12`, 'Democracy Day');
  add(`${year}-10-01`, 'Independence Day');
  add(`${year}-12-25`, 'Christmas Day');
  add(`${year}-12-26`, 'Boxing Day');

  // Easter-derived holidays.
  const easter = easterSunday(year);
  add(addDays(easter, -2), 'Good Friday');
  add(addDays(easter, -1), 'Holy Saturday');
  add(addDays(easter, 1), 'Easter Monday');

  // Movable Islamic holidays (approximate, tabular calendar).
  for (const ny of islamicNewYearDatesInGregorianYear(year)) {
    add(ny, 'Islamic New Year');
  }

  return entries;
}

/* -------------------------------------------------------------------------- */
/* Holiday resolution                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Build the full holiday map for a given year, combining rule-based holidays
 * with the operator-editable override table.
 *
 * Overrides always win over rules. Dates listed in `cancelled` are removed.
 */
export function holidaysForYear(
  year: number,
  overrides?: HolidayOverrideTable,
): Map<ISODate, HolidayEntry> {
  const map = new Map<ISODate, HolidayEntry>();

  for (const entry of ruleBasedHolidays(year)) {
    map.set(entry.date, entry);
  }

  if (overrides?.overrides) {
    for (const o of overrides.overrides) {
      if (!o.date.startsWith(`${year}-`)) continue;
      map.set(o.date, {
        date: o.date,
        name: o.name,
        source: 'override',
        note: o.note,
      });
    }
  }

  if (overrides?.cancelled) {
    for (const date of overrides.cancelled) {
      if (!date.startsWith(`${year}-`)) continue;
      map.delete(date);
    }
  }

  return map;
}

/** True if the given ISO date is a holiday (rule or override). */
export function isHoliday(
  date: ISODate,
  overrides?: HolidayOverrideTable,
): boolean {
  const year = Number(date.slice(0, 4));
  return holidaysForYear(year, overrides).has(date);
}

/** True if the given ISO date is a weekend (Sat/Sun). */
export function isWeekend(date: ISODate): boolean {
  const wd = weekdayOf(date);
  return wd === 0 || wd === 6;
}

/**
 * True if the given ISO date is a valid settlement day for the anchor:
 * not a weekend, not a holiday, and within the anchor's settlement days.
 */
export function isBusinessDay(
  date: ISODate,
  overrides?: HolidayOverrideTable,
  settlementDays: number[] = DEFAULT_SETTLEMENT_DAYS,
): boolean {
  const wd = weekdayOf(date);
  if (!settlementDays.includes(wd)) return false;
  if (isHoliday(date, overrides)) return false;
  return true;
}

/**
 * Return the next business day on or after `date` (inclusive).
 * If `date` is already a business day, returns `date`.
 */
export function nextBusinessDay(
  date: ISODate,
  overrides?: HolidayOverrideTable,
  settlementDays: number[] = DEFAULT_SETTLEMENT_DAYS,
): ISODate {
  let cursor = date;
  // Guard against pathological configs (e.g. empty settlementDays).
  for (let i = 0; i < 366; i++) {
    if (isBusinessDay(cursor, overrides, settlementDays)) return cursor;
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

/* -------------------------------------------------------------------------- */
/* Anchor cut-off logic                                                       */
/* -------------------------------------------------------------------------- */

function findAnchor(
  anchorId: string,
  anchors?: AnchorCutoff[],
): AnchorCutoff | undefined {
  return anchors?.find((a) => a.anchorId === anchorId);
}

/**
 * Resolve the next valid payout window for an anchor given a requested
 * instant.
 *
 * Rules:
 *  - Convert the requested instant to Africa/Lagos wall-clock time.
 *  - If the requested date is not a business day for the anchor, roll forward
 *    to the next business day (cut-off applies to that day).
 *  - If the requested date is a business day but the local time is at or past
 *    the anchor cut-off, roll forward to the next business day.
 *  - The returned `cutoffAt` is the cut-off instant of the settlement day.
 */
export function resolvePayoutWindow(
  requestedAt: Date,
  anchorId: string,
  options: CalendarOptions = {},
): PayoutWindow {
  const { overrides, anchors } = options;
  const anchor = findAnchor(anchorId, anchors);
  const cutoffTime = anchor?.cutoffTime ?? '17:00';
  const settlementDays = anchor?.settlementDays ?? DEFAULT_SETTLEMENT_DAYS;

  const parts = toLagosParts(requestedAt);
  const requestedDate = formatISODate(parts.year, parts.month, parts.day);
  const requestedMinutes = parts.hour * 60 + parts.minute;

  const [cutH, cutM] = cutoffTime.split(':').map(Number);
  const cutoffMinutes = cutH * 60 + cutM;

  let settlementDate = requestedDate;
  let rolledForward = false;

  if (!isBusinessDay(settlementDate, overrides, settlementDays)) {
    settlementDate = nextBusinessDay(settlementDate, overrides, settlementDays);
    rolledForward = true;
  } else if (requestedMinutes >= cutoffMinutes) {
    settlementDate = nextBusinessDay(
      addDays(settlementDate, 1),
      overrides,
      settlementDays,
    );
    rolledForward = true;
  }

  const cutoffAt = toLagosISOString(lagosToInstant(settlementDate, cutoffTime));

  // Compute shifted days.
  const req = parseISODate(requestedDate);
  const set = parseISODate(settlementDate);
  const reqUtc = Date.UTC(req.y, req.m - 1, req.d);
  const setUtc = Date.UTC(set.y, set.m - 1, set.d);
  const shiftedDays = Math.round((setUtc - reqUtc) / (24 * 60 * 60 * 1000));

  return {
    settlementDate,
    cutoffAt,
    rolledForward,
    shiftedDays,
  };
}

/* -------------------------------------------------------------------------- */
/* Expected-arrival date                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Compute the "expected in your account by" date for a payout.
 *
 * The expected arrival is the settlement date plus an optional settlement
 * lag (in business days) to account for on-chain confirmation. By default the
 * arrival is the settlement day itself (end of day, Africa/Lagos).
 */
export function expectedArrivalDate(
  settlementDate: ISODate,
  options: {
    overrides?: HolidayOverrideTable;
    settlementDays?: number[];
    /** Additional business days after settlement before funds are available. */
    settlementLagBusinessDays?: number;
  } = {},
): ISODate {
  const {
    overrides,
    settlementDays = DEFAULT_SETTLEMENT_DAYS,
    settlementLagBusinessDays = 0,
  } = options;

  let date = nextBusinessDay(settlementDate, overrides, settlementDays);
  for (let i = 0; i < settlementLagBusinessDays; i++) {
    date = nextBusinessDay(addDays(date, 1), overrides, settlementDays);
  }
  return date;
}

/**
 * Convenience: compute the expected-arrival date for a requested instant and
 * anchor, returning both the window and the expected arrival date.
 */
export function expectedArrivalForRequest(
  requestedAt: Date,
  anchorId: string,
  options: CalendarOptions & { settlementLagBusinessDays?: number } = {},
): { window: PayoutWindow; expectedArrival: ISODate } {
  const window = resolvePayoutWindow(requestedAt, anchorId, options);
  const expectedArrival = expectedArrivalDate(window.settlementDate, {
    overrides: options.overrides,
    settlementDays:
      findAnchor(anchorId, options.anchors)?.settlementDays ??
      DEFAULT_SETTLEMENT_DAYS,
    settlementLagBusinessDays: options.settlementLagBusinessDays,
  });
  return { window, expectedArrival };
}

/* -------------------------------------------------------------------------- */
/* Default export                                                             */
/* -------------------------------------------------------------------------- */

export const PayoutCalendar = {
  LAGOS_TZ,
  toLagosParts,
  toLagosISODate,
  toLagosISOString,
  lagosToInstant,
  addDays,
  weekdayOf,
  easterSunday,
  ruleBasedHolidays,
  holidaysForYear,
  isHoliday,
  isWeekend,
  isBusinessDay,
  nextBusinessDay,
  resolvePayoutWindow,
  expectedArrivalDate,
  expectedArrivalForRequest,
};

export default PayoutCalendar;