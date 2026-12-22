import { describe, it, expect } from 'vitest';
import { findEmptyCommitTrailerIssues } from '../../../src/services/empty-commit-rule.js';
import { DECISION_TRAILER_KEYS, type DecisionTrailerKey } from '../../../src/util/constants.js';

describe('findEmptyCommitTrailerIssues', () => {
  it('should return no issues when the commit carries no decision trailers', () => {
    expect(findEmptyCommitTrailerIssues(() => 0)).toEqual([]);
  });

  it('should warn once, naming each decision trailer it carries with its count, in DECISION_TRAILER_KEYS order', () => {
    const counts: Partial<Record<DecisionTrailerKey, number>> = { Directive: 1, Constraint: 2 };

    const issues = findEmptyCommitTrailerIssues((key) => counts[key] ?? 0);

    expect(issues).toEqual([
      {
        severity: 'warning',
        rule: 'empty-commit-trailers',
        message:
          'Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (2), Directive (1). ' +
          'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.',
      },
    ]);
  });

  it('should name a lone Rejected value', () => {
    const issues = findEmptyCommitTrailerIssues((key) => (key === 'Rejected' ? 1 : 0));

    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('never show its Rejected (1). ');
  });

  it('should ask only for the decision trailers', () => {
    const asked: DecisionTrailerKey[] = [];

    findEmptyCommitTrailerIssues((key) => {
      asked.push(key);
      return 0;
    });

    expect(asked).toEqual([...DECISION_TRAILER_KEYS]);
  });
});
