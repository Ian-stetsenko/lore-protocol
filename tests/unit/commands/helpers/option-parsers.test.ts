import { describe, it, expect } from 'vitest';
import {
  parseDurationOption,
  parseFilePath,
  parseNonNegativeInt,
  parsePositiveInt,
  trailerKeyListParser,
} from '../../../../src/commands/helpers/option-parsers.js';
import { REFERENCE_TRAILER_KEYS, SELECTABLE_TRAILER_KEYS } from '../../../../src/util/constants.js';

describe('parsePositiveInt', () => {
  it.each([
    ['1', 1],
    ['25', 25],
    ['007', 7],
  ])('should parse %j as %d', (input, expected) => {
    expect(parsePositiveInt(input)).toBe(expected);
  });

  it.each(['0', '00', 'x', '-1', '1.5', '3abc', ''])('should reject %j', (input) => {
    expect(() => parsePositiveInt(input)).toThrow(`Expected a positive integer, got "${input}"`);
  });
});

describe('parseNonNegativeInt', () => {
  it.each([
    ['0', 0],
    ['1', 1],
    ['10', 10],
    ['007', 7],
  ])('should parse %j as %d', (input, expected) => {
    expect(parseNonNegativeInt(input)).toBe(expected);
  });

  it.each(['x', '-1', '1.5', '3abc', ' 3', '+3', ''])('should reject %j', (input) => {
    expect(() => parseNonNegativeInt(input)).toThrow(
      `Expected a non-negative integer, got "${input}"`,
    );
  });
});

describe('parseDurationOption', () => {
  it.each(['30d', '2w', '6m', '1y'])('should return %j unchanged', (input) => {
    expect(parseDurationOption(input)).toBe(input);
  });

  it.each(['30', 'x', '-1d', '6M', '1.5y', ''])('should reject %j', (input) => {
    expect(() => parseDurationOption(input)).toThrow(
      `Expected a duration like 30d, 2w, 6m or 1y, got "${input}"`,
    );
  });
});

describe('parseFilePath', () => {
  it.each(['.git/COMMIT_EDITMSG', 'MSG', ' ', 'C:\\repo\\.git\\COMMIT_EDITMSG'])('should return %j unchanged', (input) => {
    expect(parseFilePath(input)).toBe(input);
  });

  it('should reject an empty value', () => {
    expect(() => parseFilePath('')).toThrow('Expected a file path, got an empty value');
  });
});

describe('trailerKeyListParser', () => {
  const parseTrailerKeys = trailerKeyListParser(SELECTABLE_TRAILER_KEYS);

  it.each([
    ['constraint,rejected,directive', ['Constraint', 'Rejected', 'Directive']],
    ['Constraint', ['Constraint']],
    ['CONSTRAINT', ['Constraint']],
    ['not-tested', ['Not-tested']],
    ['not_tested', ['Not-tested']],
    ['Not-Tested', ['Not-tested']],
    ['scope_risk', ['Scope-risk']],
    [' constraint , rejected ', ['Constraint', 'Rejected']],
  ])('should parse "%s"', (value, expected) => {
    expect(parseTrailerKeys(value)).toEqual(expected);
  });

  it('should collapse duplicates in any spelling', () => {
    expect(parseTrailerKeys('constraint,Constraint,CONSTRAINT,rejected')).toEqual([
      'Constraint',
      'Rejected',
    ]);
  });

  it.each([
    ['', ''],
    ['constraint,', ''],
    ['foo', 'foo'],
    ['constraint,bogus', 'bogus'],
    ['lore-id', 'lore-id'],
    ['Lore-id', 'Lore-id'],
  ])('should reject "%s" naming the entry and the allowed keys', (value, entry) => {
    expect(() => parseTrailerKeys(value)).toThrow(
      `Expected trailer keys from constraint, rejected, confidence, scope-risk, reversibility, directive, tested, not-tested, supersedes, depends-on, related, got "${entry}"`,
    );
  });
});

describe('trailerKeyListParser restricted to reference trailers', () => {
  const parseRelationships = trailerKeyListParser(REFERENCE_TRAILER_KEYS);

  it('should accept the three relationships in any spelling', () => {
    expect(parseRelationships('supersedes,Depends_On,RELATED')).toEqual([
      'Supersedes',
      'Depends-on',
      'Related',
    ]);
  });

  it.each(['constraint', 'directive'])('should reject the non-reference key "%s"', (value) => {
    expect(() => parseRelationships(value)).toThrow(
      `Expected trailer keys from supersedes, depends-on, related, got "${value}"`,
    );
  });
});
