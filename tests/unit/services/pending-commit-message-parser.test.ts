import { describe, it, expect } from 'vitest';
import { PendingCommitMessageParser, type PendingMessageSettings } from '../../../src/services/pending-commit-message-parser.js';
import { TrailerParser } from '../../../src/services/trailer-parser.js';
import { Validator } from '../../../src/services/validator.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import { DEFAULT_CONFIG } from '../../../src/types/config.js';

/**
 * PendingCommitMessageParser mirrors git's cleanup of COMMIT_EDITMSG (#122).
 * The expected results were checked against git 2.39 by committing the same
 * files and reading them back with `git log --format=%s / %b / %(trailers)`.
 */

const FIXED_DATE = new Date('2026-12-21T00:00:00Z');
const parser = new PendingCommitMessageParser(new TrailerParser(), () => FIXED_DATE);

/** An editor was used: git leaves GIT_EDITOR as the user's editor (or unset). */
const EDITOR: PendingMessageSettings = { commentChar: null, cleanupMode: null, gitEditor: undefined };
/** -m / -F / --no-edit: git sets GIT_EDITOR=':' for the hook. */
const NO_EDITOR: PendingMessageSettings = { commentChar: null, cleanupMode: null, gitEditor: ':' };

const SCISSORS = '------------------------ >8 ------------------------';

const gitTemplate = (commentChar = '#'): string =>
  [
    '',
    `${commentChar} Please enter the commit message for your changes. Lines starting`,
    `${commentChar} with '${commentChar}' will be ignored, and an empty message aborts the commit.`,
    commentChar,
    `${commentChar} On branch main`,
    `${commentChar} Changes to be committed:`,
    `${commentChar}\tmodified:   f`,
    commentChar,
    '',
  ].join('\n');

const verboseTail = (commentChar = '#'): string =>
  [
    `${commentChar} ${SCISSORS}`,
    `${commentChar} Do not modify or remove the line above.`,
    `${commentChar} Everything below it will be ignored.`,
    'diff --git a/f b/f',
    '--- a/f',
    '+++ b/f',
    '@@ -1 +1 @@',
    '-Lore-id: 11111111',
    '+Confidence: bogus',
    '',
  ].join('\n');

const issuesFor = async (content: string, settings: PendingMessageSettings = NO_EDITOR) => {
  const trailerParser = new TrailerParser();
  const validator = new Validator(trailerParser, {} as AtomRepository, DEFAULT_CONFIG);
  const [result] = await validator.validate([parser.parse(content, settings)]);
  return result.issues;
};

describe('PendingCommitMessageParser', () => {
  describe('RawCommit shape', () => {
    it('produces a pending RawCommit with subject, body and trailers split like %s / %b / %(trailers)', () => {
      const commit = parser.parse('feat: x\n\nBody line.\n\nLore-id: abcd1234\nConfidence: high\n', NO_EDITOR);
      expect(commit).toEqual({
        hash: '(pending)',
        date: FIXED_DATE.toISOString(),
        author: '',
        subject: 'feat: x',
        body: 'Body line.\n\nLore-id: abcd1234\nConfidence: high',
        trailers: 'Lore-id: abcd1234\nConfidence: high',
        filesChanged: [],
      });
    });

    it('joins a multi-line first paragraph into one subject with spaces, like %s', () => {
      const commit = parser.parse('feat: first\nsecond line  \n\nLore-id: abcd1234\n', NO_EDITOR);
      expect(commit.subject).toBe('feat: first second line');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('returns an empty subject and body for an empty file', () => {
      const commit = parser.parse('\n\n', EDITOR);
      expect(commit.subject).toBe('');
      expect(commit.body).toBe('');
      expect(commit.trailers).toBe('');
    });

    it('treats CRLF like LF', () => {
      const commit = parser.parse('feat: x\r\n\r\nLore-id: abcd1234\r\n', EDITOR);
      expect(commit.subject).toBe('feat: x');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });
  });

  describe('comment lines', () => {
    it('strips # lines when an editor was used (default cleanup)', () => {
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate()}`, EDITOR);
      expect(commit.body).toBe('Lore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('strips only lines that start with the comment char, not indented ones', () => {
      const commit = parser.parse('feat: x\n\nbody\n  # indented\n# gone\n', EDITOR);
      expect(commit.body).toBe('body\n  # indented');
    });

    it("honours core.commentChar=';' and keeps # lines", () => {
      const settings = { ...EDITOR, commentChar: ';' };
      const commit = parser.parse(`feat: x\n\n# kept\n\nLore-id: abcd1234\n${gitTemplate(';')}`, settings);
      expect(commit.body).toBe('# kept\n\nLore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('keeps # lines for -m (GIT_EDITOR=":") as git does, but skips them when finding trailers', () => {
      const commit = parser.parse('feat: m\n\n# note\nLore-id: abcd1234\n', NO_EDITOR);
      expect(commit.body).toBe('# note\nLore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('strips comments for -m under commit.cleanup=strip', () => {
      const commit = parser.parse('feat: m\n\n# note\n\nLore-id: abcd1234\n', { ...NO_EDITOR, cleanupMode: 'strip' });
      expect(commit.body).toBe('Lore-id: abcd1234');
    });

    it('keeps the template under commit.cleanup=whitespace, and still finds the trailers above it', () => {
      const settings = { ...EDITOR, cleanupMode: 'whitespace' };
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate()}`, settings);
      expect(commit.body).toContain('# On branch main');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('treats an unknown commit.cleanup value as the default mode', () => {
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate()}`, { ...EDITOR, cleanupMode: 'bogus' });
      expect(commit.body).toBe('Lore-id: abcd1234');
    });
  });

  describe('scissors line (git commit -v)', () => {
    it('drops the scissors line and the diff below it, including trailer-like diff lines', () => {
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate()}${verboseTail()}`, EDITOR);
      expect(commit.body).toBe('Lore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('cuts at the scissors line under commit.cleanup=scissors but keeps comments above it', () => {
      const settings = { ...EDITOR, cleanupMode: 'scissors' };
      const commit = parser.parse(`feat: x\n\n# kept\n\nLore-id: abcd1234\n\n${verboseTail()}`, settings);
      expect(commit.body).toBe('# kept\n\nLore-id: abcd1234');
    });

    it('cuts at the scissors line written with the configured comment char', () => {
      const settings = { ...EDITOR, commentChar: ';' };
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate(';')}${verboseTail(';')}`, settings);
      expect(commit.body).toBe('Lore-id: abcd1234');
    });

    it('cuts and strips comments with GIT_EDITOR=":" too, as for an exported GIT_EDITOR=: and commit --amend -v', () => {
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate()}${verboseTail()}`, NO_EDITOR);
      expect(commit.body).toBe('Lore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });

    it('does not cut at a CRLF scissors line, because git only cuts at one ending in a bare LF', () => {
      const crlf = `feat: x\n\nLore-id: abcd1234\n${gitTemplate()}${verboseTail()}`.replace(/\n/g, '\r\n');
      const commit = parser.parse(crlf, EDITOR);
      expect(commit.body).toContain('diff --git a/f b/f');
      expect(commit.trailers).toBe('');
    });

    it('keeps a scissors line in a -m message, as git does without -v', () => {
      const commit = parser.parse(`feat: x\n\n# ${SCISSORS}\nafter\n`, NO_EDITOR);
      expect(commit.body).toBe(`# ${SCISSORS}\nafter`);
    });
  });

  describe('core.commentChar=auto', () => {
    it('takes the comment char from the scissors line', () => {
      const settings = { ...EDITOR, commentChar: 'auto' };
      const commit = parser.parse(`feat: x\n\nLore-id: abcd1234\n${gitTemplate(';')}${verboseTail(';')}`, settings);
      expect(commit.body).toBe('Lore-id: abcd1234');
    });

    it('takes the comment char from the template when there is no scissors line', () => {
      const settings = { ...EDITOR, commentChar: 'auto' };
      const commit = parser.parse(`feat: x\n\n# kept\n\nLore-id: abcd1234\n${gitTemplate(';')}`, settings);
      expect(commit.body).toBe('# kept\n\nLore-id: abcd1234');
    });

    it('strips nothing without an editor, since git picks a char no line starts with', () => {
      const settings = { ...NO_EDITOR, commentChar: 'auto', cleanupMode: 'strip' };
      const commit = parser.parse('feat: x\n\n# kept\n\nLore-id: abcd1234\n', settings);
      expect(commit.body).toBe('# kept\n\nLore-id: abcd1234');
    });
  });

  describe('whitespace cleanup', () => {
    it('strips trailing whitespace, collapses blank lines and trims leading and trailing blanks', () => {
      const commit = parser.parse('\n\nfeat: x  \n\n\n\nbody \t\n   \n\n\nLore-id: abcd1234   \n\n', EDITOR);
      expect(commit.subject).toBe('feat: x');
      expect(commit.body).toBe('body\n\nLore-id: abcd1234');
    });

    it('collapses the blank lines around a stripped comment block', () => {
      const commit = parser.parse('feat: x\n\nbody\n\n# comment\n\nLore-id: abcd1234\n', EDITOR);
      expect(commit.body).toBe('body\n\nLore-id: abcd1234');
    });

    it('leaves the message alone under commit.cleanup=verbatim apart from trimming %s / %b', () => {
      const settings = { ...EDITOR, cleanupMode: 'verbatim' };
      const commit = parser.parse('feat: x\n\n\n# kept\nbody  \n\nLore-id: abcd1234\n', settings);
      expect(commit.subject).toBe('feat: x');
      expect(commit.body).toBe('# kept\nbody  \n\nLore-id: abcd1234');
      expect(commit.trailers).toBe('Lore-id: abcd1234');
    });
  });

  describe('subject is never a trailer (agrees with range mode)', () => {
    it('counts a subject-only message as one line with no trailers', async () => {
      const commit = parser.parse('feat: subject only\n', EDITOR);
      expect(commit.body).toBe('');
      expect(commit.trailers).toBe('');
      const issues = await issuesFor('feat: subject only\n');
      expect(issues.map((issue) => issue.rule)).toEqual(['lore-id-present']);
    });

    it('does not report invalid-enum for a "Confidence: bogus" subject', async () => {
      const issues = await issuesFor('Confidence: bogus\n');
      expect(issues.map((issue) => issue.rule)).toEqual(['lore-id-present']);
    });

    it('reports lore-id-present for a subject-only "Lore-id: deadbeef"', async () => {
      const issues = await issuesFor('Lore-id: deadbeef\n');
      expect(issues.map((issue) => issue.rule)).toEqual(['lore-id-present']);
    });

    it('reports lore-id-present when the Lore-id line has no blank line before it', async () => {
      const commit = parser.parse('feat: x\nLore-id: abcd1234\n', NO_EDITOR);
      expect(commit.subject).toBe('feat: x Lore-id: abcd1234');
      const issues = await issuesFor('feat: x\nLore-id: abcd1234\n');
      expect(issues.map((issue) => issue.rule)).toEqual(['lore-id-present']);
    });

    it('counts the cleaned message for message-length, not the template', async () => {
      const longTemplate = Array.from({ length: 60 }, (_, index) => `# template line ${index}`).join('\n');
      const issues = await issuesFor(`feat: x\n\nLore-id: abcd1234\n${longTemplate}\n`, EDITOR);
      expect(issues).toEqual([]);
    });
  });
});
