import { describe, it, expect } from 'vitest';
import { namesRevision } from '../../../src/services/git-client.js';

/**
 * namesRevision decides whether a log call relies on git's implicit HEAD
 * (answered with [] on an unborn HEAD) or names a revision of its own
 * (whose failure stays a GitError).
 */

const PIN = 'a'.repeat(40);

describe('namesRevision', () => {
  describe('implicit HEAD (names no revision)', () => {
    it.each<[string, readonly string[]]>([
      ['no args', []],
      ['-1', ['-1']],
      ['-5', ['-5']],
      ['stuck valued options', ['--max-count=3', '--since=2026-01-01', '--until=2026-02-01', '--author=a@b']],
      ['the Lore-only pre-filter', ['--extended-regexp', '--grep=^Lore-id:[[:space:]]*[0-9a-f]{8}']],
      ['the scope pre-filter', ['--all-match', '--extended-regexp', '--regexp-ignore-case', '--grep=\\(cli\\)']],
      ['the supersedes pre-filter', ['--all-match', '--extended-regexp', '--grep=^Supersedes[[:space:]]*:']],
      ['-L with its paired value', ['-L', '1,2:src/x.ts']],
      ['-n with its paired value', ['-n', '5']],
      ['--follow with a pathspec', ['--follow', '--', 'src/x.ts']],
      ['a pathspec only', ['--', 'src/x.ts']],
      ['a pathspec that looks like a ref', ['--', 'main']],
      ['a pathspec that looks like a range', ['-1', '--', 'main..HEAD']],
    ])('%s', (_label, args) => {
      expect(namesRevision(args)).toBe(false);
    });

    it('does not read --all-match as --all', () => {
      expect(namesRevision(['--all-match', '--grep=x', '--grep=y'])).toBe(false);
    });
  });

  describe('explicit revision', () => {
    it.each<[string, readonly string[]]>([
      ['a short hash', ['abc123']],
      ['-1 with a hash', ['-1', PIN]],
      ['a bare pin', [PIN]],
      ['a range', ['main..HEAD']],
      ['a range with stuck options', ['--max-count=3', 'X..HEAD']],
      ['--all', ['--all']],
      ['--all with grep pre-filters', ['--extended-regexp', '--grep=x', '--all']],
      ['--all --not <pin>', ['--all', '--not', PIN]],
      ['--not alone', ['--not', PIN]],
      ['--branches', ['--branches']],
      ['--branches=<glob>', ['--branches=feature/*']],
      ['--tags', ['--tags']],
      ['--remotes', ['--remotes']],
      ['--glob=<pattern>', ['--glob=refs/heads/*']],
      ['a revision before a pathspec', ['main', '--', 'src/x.ts']],
      ['a revision after -L and its value', ['-L', '1,2:src/x.ts', 'main']],
    ])('%s', (_label, args) => {
      expect(namesRevision(args)).toBe(true);
    });

    it('reads an unstuck valued option as a revision (fails loud, never masks)', () => {
      expect(namesRevision(['--author', 'a@b'])).toBe(true);
    });
  });
});
