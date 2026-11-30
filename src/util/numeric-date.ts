/**
 * Recognises numeric dates that git's date parser (approxidate) reads as
 * exactly the calendar day and time they spell, so `--since` / `--until` can
 * skip the ref lookup for them.
 *
 * Rules mirror git's behaviour, measured with `git rev-parse --since=<v>`
 * (git 2.39; see tests/unit/util/numeric-date.test.ts for the table):
 * - Year first (2026-01-31, 2026/1/31, 2026.01.31): read as year-month-day.
 * - Year last with `/` or `-`: month-first if that is a valid date not in the
 *   future (git refuses a month-first date more than 10 days ahead), otherwise
 *   day-first. 05/06/2025 is 6 May; 31/12/2026 is 31 December.
 * - Year last with `.`: day-first if valid, otherwise month-first (again only
 *   if not in the future). 05.06.2025 is 5 June.
 * - The year must be 1970-2099 and the day must exist in that month: git
 *   reads 1969-12-31 as 2012-12-31 and rolls 2026-02-31 over to 3 March.
 * - An optional `T` time: hours 0-23, minutes and seconds 0-59, optional
 *   fraction, `Z` or an offset up to 14 hours. git ignores T99:99 and rolls
 *   T24:00 and :60 over.
 *
 * Anything else returns false, which only means "not certainly a date":
 * the caller then checks whether the value is a ref, and a value that is not
 * a ref still reaches git as a date.
 *
 * A month-first reading that git might still accept (up to 10 days ahead) is
 * treated as uncertain when it is after `now`, so lore never assumes a
 * reading git could refuse.
 *
 * Pure module: no I/O.
 */

const NUMERIC_DATE = /^(\d{1,4})([-/.])(\d{1,2})\2(\d{1,4})(?:T(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const TIME_ZONE_OFFSET = /^[+-](\d{2}):?(\d{2})$/;

const YEAR_DIGITS = 4;
const MIN_YEAR = 1970;
const MAX_YEAR = 2099;
const MAX_HOUR = 23;
const MAX_MINUTE = 59;
const MAX_OFFSET_HOURS = 14;

interface CalendarDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** A day-first or month-first reading, and whether git refuses it when in the future. */
interface Reading {
  readonly date: CalendarDay;
  readonly refusedWhenFuture: boolean;
}

export function isNumericCalendarDate(value: string, now: Date = new Date()): boolean {
  const match = NUMERIC_DATE.exec(value);
  if (!match) {
    return false;
  }
  const [, first, separator, middle, last, hour, minute, second, zone] = match;
  if (!isValidTime(hour, minute, second, zone)) {
    return false;
  }

  if (first.length === YEAR_DIGITS && last.length <= 2) {
    return isValidDay({ year: Number(first), month: Number(middle), day: Number(last) });
  }
  if (last.length === YEAR_DIGITS && first.length <= 2) {
    return gitReadsAValidDay(yearLastReadings(Number(first), Number(middle), Number(last), separator), now);
  }
  return false;
}

/** The readings git tries for a year-last date, in git's order. */
function yearLastReadings(first: number, middle: number, year: number, separator: string): readonly Reading[] {
  const monthFirst: Reading = { date: { year, month: first, day: middle }, refusedWhenFuture: true };
  const dayFirst: Reading = { date: { year, month: middle, day: first }, refusedWhenFuture: false };
  return separator === '.' ? [dayFirst, monthFirst] : [monthFirst, dayFirst];
}

/**
 * Follow git's order: the first valid reading wins. A refusable reading
 * after `now` is uncertain (git keeps it up to 10 days ahead), so it is not
 * counted as a date.
 */
function gitReadsAValidDay(readings: readonly Reading[], now: Date): boolean {
  for (const { date, refusedWhenFuture } of readings) {
    if (!isValidDay(date)) {
      continue;
    }
    return !(refusedWhenFuture && isAfter(date, now));
  }
  return false;
}

function isValidDay({ year, month, day }: CalendarDay): boolean {
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

function isAfter({ year, month, day }: CalendarDay, now: Date): boolean {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Date.UTC(year, month - 1, day) > today;
}

function isValidTime(
  hour: string | undefined,
  minute: string | undefined,
  second: string | undefined,
  zone: string | undefined,
): boolean {
  if (hour === undefined) {
    return true;
  }
  if (Number(hour) > MAX_HOUR || Number(minute) > MAX_MINUTE) {
    return false;
  }
  if (second !== undefined && Number(second) > MAX_MINUTE) {
    return false;
  }
  return zone === undefined || zone === 'Z' || isValidOffset(zone);
}

function isValidOffset(zone: string): boolean {
  const [, hours, minutes] = TIME_ZONE_OFFSET.exec(zone) ?? [];
  return hours !== undefined && Number(hours) <= MAX_OFFSET_HOURS && Number(minutes) <= MAX_MINUTE;
}
