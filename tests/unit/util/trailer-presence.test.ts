import { describe, it, expect } from 'vitest';
import { hasTrailer, hasAnyTrailer } from '../../../src/util/trailer-presence.js';
import type { LoreAtom, LoreTrailers, TrailerKey } from '../../../src/types/domain.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';

function makeTrailers(overrides: Partial<LoreTrailers> = {}): LoreTrailers {
  return {
    'Lore-id': 'a1b2c3d4',
    Constraint: [],
    Rejected: [],
    Confidence: null,
    'Scope-risk': null,
    Reversibility: null,
    Directive: [],
    Tested: [],
    'Not-tested': [],
    Supersedes: [],
    'Depends-on': [],
    Related: [],
    custom: CustomTrailerCollection.empty(),
    ...overrides,
  };
}

function makeAtom(trailers: LoreTrailers): LoreAtom {
  return {
    loreId: trailers['Lore-id'],
    commitHash: 'abc123',
    date: new Date('2025-01-01'),
    author: 'dev@example.com',
    intent: 'feat: x',
    body: '',
    trailers,
    filesChanged: [],
  };
}

describe('hasTrailer', () => {
  it('is true for an array trailer with a value and false when empty', () => {
    expect(hasTrailer(makeTrailers({ Constraint: ['must hold'] }), 'Constraint')).toBe(true);
    expect(hasTrailer(makeTrailers(), 'Constraint')).toBe(false);
    expect(hasTrailer(makeTrailers({ 'Not-tested': ['gap'] }), 'Not-tested')).toBe(true);
    expect(hasTrailer(makeTrailers({ Related: ['bbbb2222'] }), 'Related')).toBe(true);
  });

  it('is true for an enum trailer that is set and false when null', () => {
    expect(hasTrailer(makeTrailers({ Confidence: 'low' }), 'Confidence')).toBe(true);
    expect(hasTrailer(makeTrailers(), 'Confidence')).toBe(false);
    expect(hasTrailer(makeTrailers({ 'Scope-risk': 'wide' }), 'Scope-risk')).toBe(true);
    expect(hasTrailer(makeTrailers(), 'Reversibility')).toBe(false);
  });

  it('is true for a non-empty Lore-id and false for an empty one', () => {
    expect(hasTrailer(makeTrailers(), 'Lore-id')).toBe(true);
    expect(hasTrailer(makeTrailers({ 'Lore-id': '' }), 'Lore-id')).toBe(false);
  });

  it('is false for an unknown key such as an unvalidated --has value', () => {
    expect(hasTrailer(makeTrailers({ Confidence: 'high' }), 'Bogus' as TrailerKey)).toBe(false);
  });

  it('ignores custom trailers', () => {
    const custom = new CustomTrailerCollection(new Map([['Co-Authored-By', ['x <x@example.com>']]]));
    expect(hasTrailer(makeTrailers({ custom }), 'Constraint')).toBe(false);
  });
});

describe('hasAnyTrailer', () => {
  it('is true when at least one key has a value', () => {
    const atom = makeAtom(makeTrailers({ 'Not-tested': ['gap'] }));
    expect(hasAnyTrailer(atom, ['Tested', 'Not-tested'])).toBe(true);
  });

  it('is false when none of the keys has a value or the list is empty', () => {
    const atom = makeAtom(makeTrailers({ Directive: ['do x'] }));
    expect(hasAnyTrailer(atom, ['Constraint', 'Rejected'])).toBe(false);
    expect(hasAnyTrailer(atom, [])).toBe(false);
  });
});
