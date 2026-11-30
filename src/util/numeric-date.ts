/**
 * Recognises year-first numeric dates that git's date parser (approxidate)
 * reads as exactly the day and time they spell, so `--since` / `--until` can
 * skip the ref lookup for them even when a ref has the same name.
 *
 * Accepted: the whole value is year-month-day with one `-`, `/` or `.`
 * separator used twice (2026-01-31, 2026/1/31, 2026.01.31), the day exists in
 * that month (leap years count), the year is 1970-2099, and an optional `T`
 * time has hours 0-23, minutes and seconds 0-59, an optional fraction, and
 * `Z` or an offset up to 14 hours. Measured with `git rev-parse --since`
 * (table in tests/unit/util/numeric-date.test.ts), git reads anything else in
 * this shape as another day or ignores the time.
 *
 * Year-last dates (31/12/2026, 01.02.2026) are not accepted: git's day/month
 * order for them depends on the separator and on the current date. Returning
 * false only means "not certainly a date": the caller checks for a ref, and
 * a value that is not a ref still reaches git as a date.
 *
 * Pure module: no I/O.
 */

const YEAR_FIRST_DATE = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:T(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const TIME_ZONE_OFFSET = /^[+-](\d{2}):?(\d{2})$/;

const MIN_YEAR = 1970;
const MAX_YEAR = 2099;
const MAX_MONTH = 12;
const MAX_HOUR = 23;
const MAX_MINUTE = 59;
const MAX_OFFSET_HOURS = 14;

export function isNumericCalendarDate(value: string): boolean {
  const match = YEAR_FIRST_DATE.exec(value);
  if (!match) {
    return false;
  }
  const [, year, , month, day, hour, minute, second, zone] = match;
  return isValidDay(Number(year), Number(month), Number(day)) && isValidTime(hour, minute, second, zone);
}

function isValidDay(year: number, month: number, day: number): boolean {
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > MAX_MONTH || day < 1) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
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
