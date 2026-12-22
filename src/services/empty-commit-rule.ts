import type { ValidationIssue } from '../types/output.js';
import { DECISION_TRAILER_KEYS, type DecisionTrailerKey } from '../util/constants.js';

/**
 * The `empty-commit-trailers` rule: a commit that changes no files never
 * shows up in path queries, so the Constraint, Rejected and Directive values
 * it carries are invisible to `lore context <path>` and the narrow verbs.
 * Supersedes is fine there (supersession resolves HEAD-wide), which is why
 * empty commits are meant for retiring atoms.
 *
 * `countOf` returns how many values the message has for a decision trailer.
 * Shared, like `trailer-count-rule.ts`, so `lore commit` (`CommitBuilder`)
 * and `lore validate` (`Validator`) report the same warning for the same message.
 */
export function findEmptyCommitTrailerIssues(
  countOf: (key: DecisionTrailerKey) => number,
): ValidationIssue[] {
  const carried = DECISION_TRAILER_KEYS
    .map((key) => ({ key, count: countOf(key) }))
    .filter(({ count }) => count > 0);
  if (carried.length === 0) {
    return [];
  }
  const listed = carried.map(({ key, count }) => `${key} (${count})`).join(', ');
  return [{
    severity: 'warning',
    rule: 'empty-commit-trailers',
    message:
      `Commit changes no files, so path queries (context, constraints, rejected, directives) never show its ${listed}. ` +
      'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.',
  }];
}
