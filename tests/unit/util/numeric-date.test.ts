import { describe, it, expect } from 'vitest';
import { isNumericCalendarDate } from '../../../src/util/numeric-date.js';

/**
 * Measured with `git rev-parse --since=<v>` (git 2.39.5, TZ=UTC): the value
 * and the day git filters from. Each row backs a rule in numeric-date.ts.
 *
 *   value                     git reads as          lore
 *   2026-01-31                2026-01-31            date
 *   2026/01/31                2026-01-31            date
 *   2026.1.5                  2026-01-05            date
 *   2024-02-29                2024-02-29            date (leap day)
 *   2025-02-29                2025-03-01            lookup (day does not exist)
 *   2026-02-31                2026-03-03            lookup
 *   1970-01-01                1970-01-01            date
 *   1969-12-31                2012-12-31            lookup (year < 1970)
 *   0000-01-01                2026-01-01            lookup
 *   2099-12-31                2099-12-31            date
 *   2100-01-01                2026-01-01            lookup (year > 2099)
 *   2026-01-31T10:00          2026-01-31 10:00      date
 *   2026-01-31T10:00:00Z      2026-01-31 10:00      date
 *   2026-01-31T10:00:00+14:00 2026-01-30 20:00      date
 *   2026-01-31T99:99          time ignored          lookup (hour 0-23)
 *   2026-01-31T24:00          2026-02-01 00:00      lookup
 *   2026-01-31T10:00:60       2026-01-31 10:01      lookup (seconds 0-59)
 *   2026-01-31T10:00:00+99:99 offset ignored        lookup (offset <= 14h)
 */
describe('isNumericCalendarDate', () => {
  it.each([
    '2026-01-31', '2026/01/31', '2026.01.31', '2026.1.5', '2026-1-31', '2024-02-29', '1970-01-01', '2099-12-31',
    '2027-01-01', '2024/01/01', '2024.01.01',
    '2026-01-31T10:00', '2026-01-31T7:05', '2026-01-31T23:59:59', '2026-01-31T00:00', '2026-01-31T10:00:00Z',
    '2026-01-31T10:00:00.123', '2026-01-31T10:00:00+14:00', '2026-01-31T10:00:00-0800', '2026.01.31T10:00',
  ])('should treat %j as a date', (value) => {
    expect(isNumericCalendarDate(value)).toBe(true);
  });

  it.each([
    // days that do not exist, years git rejects
    '2025-02-29', '2026-02-31', '2026-04-31', '2026.02.29', '1969-12-31', '0000-01-01', '2100-01-01', '9999-12-31',
    '2024/00/10', '2024.13.01',
    // year last: git's day/month order depends on the separator and the date
    '01/01/2024', '31/12/2026', '31.12.2026', '05/06/2025', '05.06.2025', '1-31-2026', '12/31/2026',
    // times git ignores or rolls over
    '2026-01-31T99:99', '2026-01-31T24:00', '2026-01-31T10:60', '2026-01-31T10:00:60', '2026-01-31T10:00:00+99:99',
    '2026-01-31T10',
    // not a whole date
    '2024.1.0', '2026.01.31-rc1', '2026/01/31-hotfix', '2026-01-31-hotfix', '2026-01', '2026.01/31', '1.2.3',
    'v2026.01.31', '20260131', '',
  ])('should not treat %j as a date', (value) => {
    expect(isNumericCalendarDate(value)).toBe(false);
  });
});
