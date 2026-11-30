import { describe, it, expect } from 'vitest';
import { findTrailerCountIssues } from '../../../src/services/trailer-count-rule.js';
import { ARRAY_TRAILER_KEYS, MAX_TRAILER_VALUES } from '../../../src/util/constants.js';
import type { ArrayTrailerKey } from '../../../src/types/domain.js';

describe('findTrailerCountIssues', () => {
  it('should return no issues at exactly MAX_TRAILER_VALUES values', () => {
    expect(findTrailerCountIssues(() => MAX_TRAILER_VALUES)).toEqual([]);
  });

  it('should warn once per array trailer over the limit, in ARRAY_TRAILER_KEYS order', () => {
    const counts: Partial<Record<ArrayTrailerKey, number>> = { Related: 6, Constraint: 7 };

    const issues = findTrailerCountIssues((key) => counts[key] ?? 0);

    expect(issues).toEqual([
      { severity: 'warning', rule: 'trailer-count', message: 'More than 5 values for Constraint (got 7)' },
      { severity: 'warning', rule: 'trailer-count', message: 'More than 5 values for Related (got 6)' },
    ]);
  });

  it('should ask for the count of every array trailer', () => {
    const asked: ArrayTrailerKey[] = [];

    findTrailerCountIssues((key) => {
      asked.push(key);
      return 0;
    });

    expect(asked).toEqual([...ARRAY_TRAILER_KEYS]);
  });
});
