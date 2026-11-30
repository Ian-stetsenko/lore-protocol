import { describe, it, expect } from 'vitest';
import { isNumericCalendarDate } from '../../../src/util/numeric-date.js';

/**
 * Measured with `git rev-parse --since=<v>` (git 2.39.5, TZ=UTC, run on
 * 2026-11-30): the value -> the day git filters from. Rows that depend on
 * "now" are tested with a fixed NOW; tests that use the real clock use 2098.
 *
 *   value                 git reads as        lore
 *   2026-01-31            2026-01-31          date
 *   2026/01/31            2026-01-31          date
 *   2026.1.5              2026-01-05          date
 *   2024-02-29            2024-02-29          date
 *   2025-02-29            2025-03-01          lookup (day does not exist)
 *   2026-02-31            2026-03-03          lookup
 *   1969-12-31            2012-12-31          lookup (year < 1970)
 *   0000-01-01            2026-01-01          lookup
 *   2100-01-01            2026-01-01          lookup (year > 2099)
 *   2099-12-31            2099-12-31          date
 *   05/06/2025            2025-05-06          date (slash: month first)
 *   05-06-2025            2025-05-06          date (dash: month first)
 *   05.06.2025            2025-06-05          date (dot: day first)
 *   31/12/2026            2026-12-31          date (month 31 invalid -> day first)
 *   12.25.2025            2025-12-25          date (day 12/month 25 invalid -> month first)
 *   12/31/2026            2031-11-12          lookup (month first is >10 days ahead; git refuses it)
 *   12.31.2026            2031-11-12          lookup (same, after day first fails)
 *   12/15/2026            2015-11-12          lookup
 *   12/05/2026            2026-12-05          lookup (git keeps it, 5 days ahead; lore treats future month-first as uncertain)
 *   01/02/2027            2027-02-01          lookup (git refuses month first, falls back to day first)
 *   31/12/2098            2098-12-31          date (day first is never refused)
 *   13.13.2025            2013-11-13          lookup
 *   2026-01-31T10:00      2026-01-31 10:00    date
 *   2026-01-31T10:00:00Z  2026-01-31 10:00    date
 *   ...T10:00:00+14:00    2026-01-30 20:00    date
 *   2026-01-31T99:99      time ignored        lookup
 *   2026-01-31T24:00      2026-02-01 00:00    lookup
 *   2026-01-31T10:00:60   2026-01-31 10:01    lookup
 *   ...T10:00:00+99:99    offset ignored      lookup
 */
const NOW = new Date('2026-11-30T12:00:00Z');

describe('isNumericCalendarDate', () => {
  it.each([
    '2026-01-31', '2026/01/31', '2026.01.31', '2026.1.5', '2026-1-31', '2024-02-29', '1970-01-01', '2099-12-31',
    '2027-01-01', '05/06/2025', '05-06-2025', '05.06.2025', '1-31-2026', '01.31.2026', '31/12/2026',
    '31-12-2026', '12.25.2025', '12/25/2025', '31/12/2098', '31.12.2098', '02/29/2024', '29.02.2024',
    '2026-11-30', '11/30/2026',
    '2026-01-31T10:00', '2026-01-31T7:05', '2026-01-31T23:59:59', '2026-01-31T00:00', '2026-01-31T10:00:00Z',
    '2026-01-31T10:00:00.123', '2026-01-31T10:00:00+14:00', '2026-01-31T10:00:00-0800', '31/01/2026T10:00',
  ])('should treat %j as a date', (value) => {
    expect(isNumericCalendarDate(value, NOW)).toBe(true);
  });

  it.each([
    // days that do not exist, years git rejects
    '2025-02-29', '2026-02-31', '2026-04-31', '2026.02.29', '1969-12-31', '0000-01-01', '2100-01-01', '9999-12-31',
    '2024/00/10', '2024.13.01', '13.13.2025', '00/01/2026',
    // month-first readings in the future: git refuses them (or might)
    '12/31/2026', '12.31.2026', '12-31-2026', '12/15/2026', '12/05/2026', '01/02/2027', '12/31/2098', '12.31.2098',
    // times git ignores or rolls over
    '2026-01-31T99:99', '2026-01-31T24:00', '2026-01-31T10:60', '2026-01-31T10:00:60', '2026-01-31T10:00:00+99:99',
    '2026-01-31T10',
    // not a whole date
    '2024.1.0', '2026.01.31-rc1', '2026/01/31-hotfix', '2026-01-31-hotfix', '2026-01', '2026.01/31', '1.2.3',
    'v2026.01.31', '20260131', '',
  ])('should not treat %j as a date', (value) => {
    expect(isNumericCalendarDate(value, NOW)).toBe(false);
  });

  it('should judge a month-first reading against the given now', () => {
    expect(isNumericCalendarDate('12/31/2026', new Date('2027-01-01T00:00:00Z'))).toBe(true);
  });
});
