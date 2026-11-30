import type { ArrayTrailerKey } from '../types/domain.js';
import type { ValidationIssue } from '../types/output.js';
import { ARRAY_TRAILER_KEYS, MAX_TRAILER_VALUES } from '../util/constants.js';

/**
 * The `trailer-count` rule, shared by `CommitBuilder` (before the commit) and
 * `Validator` (on history) so both report the same warning for the same message.
 * `countOf` returns how many values the message has for an array trailer.
 */
export function findTrailerCountIssues(
  countOf: (key: ArrayTrailerKey) => number,
): ValidationIssue[] {
  return ARRAY_TRAILER_KEYS.flatMap((key): ValidationIssue[] => {
    const count = countOf(key);
    return count > MAX_TRAILER_VALUES
      ? [{
        severity: 'warning',
        rule: 'trailer-count',
        message: `More than ${MAX_TRAILER_VALUES} values for ${key} (got ${count})`,
      }]
      : [];
  });
}
