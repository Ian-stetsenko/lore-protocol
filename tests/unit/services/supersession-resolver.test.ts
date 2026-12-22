import { describe, it, expect } from 'vitest';
import { SupersessionResolver } from '../../../src/services/supersession-resolver.js';
import type { LoreAtom, LoreTrailers } from '../../../src/types/domain.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';

function makeAtom(options: {
  loreId: string;
  supersedes?: string[];
  dependsOn?: string[];
  related?: string[];
  date?: string;
}): LoreAtom {
  return {
    loreId: options.loreId,
    commitHash: `hash-${options.loreId}`,
    date: new Date(options.date ?? '2025-01-15T10:00:00Z'),
    author: 'dev@example.com',
    intent: 'test commit',
    body: '',
    trailers: {
      'Lore-id': options.loreId,
      Constraint: [],
      Rejected: [],
      Confidence: null,
      'Scope-risk': null,
      Reversibility: null,
      Directive: [],
      Tested: [],
      'Not-tested': [],
      Supersedes: options.supersedes ?? [],
      'Depends-on': options.dependsOn ?? [],
      Related: options.related ?? [],
      custom: CustomTrailerCollection.empty(),
    } as LoreTrailers,
    filesChanged: [],
  };
}

describe('SupersessionResolver', () => {
  let resolver: SupersessionResolver;

  beforeEach(() => {
    resolver = new SupersessionResolver();
  });

  describe('resolve', () => {
    it('should return all atoms as active when no supersession exists', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111' }),
        makeAtom({ loreId: 'bbbb2222' }),
        makeAtom({ loreId: 'cccc3333' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.size).toBe(3);
      for (const [, status] of result) {
        expect(status.superseded).toBe(false);
        expect(status.supersededBy).toBeNull();
      }
    });

    it('should mark a directly superseded atom', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')!.superseded).toBe(false);
      expect(result.get('bbbb2222')!.superseded).toBe(true);
      expect(result.get('bbbb2222')!.supersededBy).toBe('aaaa1111');
    });

    it('should apply Supersedes from every copy of a duplicated Lore-id', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111' }),
        makeAtom({ loreId: 'bbbb2222' }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['aaaa1111'] }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')!.superseded).toBe(true);
      expect(result.get('aaaa1111')!.supersededBy).toBe('bbbb2222');
    });

    it('should handle multiple atoms superseded by one', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222', 'cccc3333'] }),
        makeAtom({ loreId: 'bbbb2222' }),
        makeAtom({ loreId: 'cccc3333' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')!.superseded).toBe(false);
      expect(result.get('bbbb2222')!.superseded).toBe(true);
      expect(result.get('bbbb2222')!.supersededBy).toBe('aaaa1111');
      expect(result.get('cccc3333')!.superseded).toBe(true);
      expect(result.get('cccc3333')!.supersededBy).toBe('aaaa1111');
    });

    it('should report each atom\'s immediate superseder in a chain: A supersedes B, B supersedes C', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['cccc3333'] }),
        makeAtom({ loreId: 'cccc3333' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')).toEqual({ superseded: false, supersededBy: null });
      expect(result.get('bbbb2222')).toEqual({ superseded: true, supersededBy: 'aaaa1111' });
      expect(result.get('cccc3333')).toEqual({ superseded: true, supersededBy: 'bbbb2222' });
    });

    it('should report the same chain whatever the input order', () => {
      const atoms = [
        makeAtom({ loreId: 'cccc3333' }),
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['cccc3333'] }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')).toEqual({ superseded: false, supersededBy: null });
      expect(result.get('bbbb2222')).toEqual({ superseded: true, supersededBy: 'aaaa1111' });
      expect(result.get('cccc3333')).toEqual({ superseded: true, supersededBy: 'bbbb2222' });
    });

    it('should not retire the tail of a chain whose middle link is in neither input', () => {
      // aaaa1111 supersedes bbbb2222, which superseded cccc3333, but bbbb2222
      // is not passed: only its own Supersedes edge could retire cccc3333.
      const atoms = [makeAtom({ loreId: 'cccc3333' })];
      const supersedingAtoms = [makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] })];

      const result = resolver.resolve(atoms, supersedingAtoms);

      expect(result.get('cccc3333')).toEqual({ superseded: false, supersededBy: null });
    });

    it('should handle circular references without infinite loop', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['aaaa1111'] }),
      ];

      const result = resolver.resolve(atoms);

      // Both should be marked as superseded since each supersedes the other
      expect(result.get('aaaa1111')!.superseded).toBe(true);
      expect(result.get('bbbb2222')!.superseded).toBe(true);
    });

    it('should handle supersession of atoms not in the set', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['zzzz9999'] }),
      ];

      const result = resolver.resolve(atoms);

      // aaaa1111 should be active
      expect(result.get('aaaa1111')!.superseded).toBe(false);
      // zzzz9999 should not be in the map since it's not in the atom set
      expect(result.has('zzzz9999')).toBe(false);
    });

    it('should handle empty atom list', () => {
      const result = resolver.resolve([]);

      expect(result.size).toBe(0);
    });

    it('should handle single atom with no supersession', () => {
      const atoms = [makeAtom({ loreId: 'aaaa1111' })];

      const result = resolver.resolve(atoms);

      expect(result.size).toBe(1);
      expect(result.get('aaaa1111')!.superseded).toBe(false);
    });

    it('should report each immediate superseder in a deep chain: A -> B -> C -> D', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['cccc3333'] }),
        makeAtom({ loreId: 'cccc3333', supersedes: ['dddd4444'] }),
        makeAtom({ loreId: 'dddd4444' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')).toEqual({ superseded: false, supersededBy: null });
      expect(result.get('bbbb2222')).toEqual({ superseded: true, supersededBy: 'aaaa1111' });
      expect(result.get('cccc3333')).toEqual({ superseded: true, supersededBy: 'bbbb2222' });
      expect(result.get('dddd4444')).toEqual({ superseded: true, supersededBy: 'cccc3333' });
    });

    it('should skip invalid Lore-id references', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['not-valid', 'bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('bbbb2222')!.superseded).toBe(true);
      expect(result.get('aaaa1111')!.superseded).toBe(false);
    });

    it('should handle diamond supersession pattern', () => {
      // A supersedes B, A supersedes C, both B and C supersede D
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222', 'cccc3333'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['dddd4444'] }),
        makeAtom({ loreId: 'cccc3333', supersedes: ['dddd4444'] }),
        makeAtom({ loreId: 'dddd4444' }),
      ];

      const result = resolver.resolve(atoms);

      expect(result.get('aaaa1111')).toEqual({ superseded: false, supersededBy: null });
      expect(result.get('bbbb2222')).toEqual({ superseded: true, supersededBy: 'aaaa1111' });
      expect(result.get('cccc3333')).toEqual({ superseded: true, supersededBy: 'aaaa1111' });
      // Same date: the lower Lore-id of the two direct superseders wins
      expect(result.get('dddd4444')).toEqual({ superseded: true, supersededBy: 'bbbb2222' });
    });

    it('should resolve a chain whose links come from external supersedingAtoms', () => {
      const targetAtoms = [
        makeAtom({ loreId: 'cccc3333' }),
        makeAtom({ loreId: 'eeee5555' }),
      ];
      const externalSuperseding = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['cccc3333'] }),
      ];

      const result = resolver.resolve(targetAtoms, externalSuperseding);

      expect(result.get('cccc3333')).toEqual({ superseded: true, supersededBy: 'bbbb2222' });
      expect(result.get('eeee5555')).toEqual({ superseded: false, supersededBy: null });
      // External atoms not in targetAtoms should not pollute statusMap
      expect(result.has('aaaa1111')).toBe(false);
      expect(result.has('bbbb2222')).toBe(false);
    });

    it('should mark cross-file superseded Depends-on targets for staleness checks', () => {
      const targetAtoms = [
        makeAtom({ loreId: 'aaaa1111', dependsOn: ['dddd4444'] }),
      ];
      const externalSuperseding = [
        makeAtom({ loreId: 'eeee5555', supersedes: ['dddd4444'] }),
        makeAtom({ loreId: 'ffff6666', supersedes: ['99990000'] }),
      ];

      const result = resolver.resolve(targetAtoms, externalSuperseding);

      expect(result.get('aaaa1111')).toEqual({ superseded: false, supersededBy: null });
      expect(result.get('dddd4444')).toEqual({ superseded: true, supersededBy: 'eeee5555' });
      // Unrelated superseded ids remain absent
      expect(result.has('99990000')).toBe(false);
    });
  });

  describe('filterActive', () => {
    it('should return only active (non-superseded) atoms', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222' }),
        makeAtom({ loreId: 'cccc3333' }),
      ];

      const supersessionMap = resolver.resolve(atoms);
      const active = resolver.filterActive(atoms, supersessionMap);

      expect(active).toHaveLength(2);
      const activeIds = active.map((a) => a.loreId);
      expect(activeIds).toContain('aaaa1111');
      expect(activeIds).toContain('cccc3333');
      expect(activeIds).not.toContain('bbbb2222');
    });

    it('should return all atoms when none are superseded', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111' }),
        makeAtom({ loreId: 'bbbb2222' }),
      ];

      const supersessionMap = resolver.resolve(atoms);
      const active = resolver.filterActive(atoms, supersessionMap);

      expect(active).toHaveLength(2);
    });

    it('should return empty array when all atoms are superseded', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111', supersedes: ['bbbb2222'] }),
        makeAtom({ loreId: 'bbbb2222', supersedes: ['aaaa1111'] }),
      ];

      const supersessionMap = resolver.resolve(atoms);
      const active = resolver.filterActive(atoms, supersessionMap);

      expect(active).toHaveLength(0);
    });

    it('should handle atoms not in the supersession map', () => {
      const atoms = [
        makeAtom({ loreId: 'aaaa1111' }),
      ];

      // Empty map -- atom not found means active by default
      const supersessionMap = new Map<string, { superseded: boolean; supersededBy: string | null }>();
      const active = resolver.filterActive(atoms, supersessionMap);

      expect(active).toHaveLength(1);
    });

    it('should handle empty atom list', () => {
      const supersessionMap = new Map<string, { superseded: boolean; supersededBy: string | null }>();
      const active = resolver.filterActive([], supersessionMap);

      expect(active).toHaveLength(0);
    });
  });

  describe('several superseders of one atom (#123)', () => {
    const target = makeAtom({ loreId: 'aaaaaaaa', date: '2026-01-10T10:00:00Z' });
    const earlier = makeAtom({
      loreId: '11111111',
      supersedes: ['aaaaaaaa'],
      date: '2026-02-10T10:00:00Z',
    });
    const later = makeAtom({
      loreId: '22222222',
      supersedes: ['aaaaaaaa'],
      date: '2026-03-10T10:00:00Z',
    });

    function permutations<T>(items: readonly T[]): T[][] {
      if (items.length <= 1) {
        return [[...items]];
      }
      return items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
          item,
          ...rest,
        ]),
      );
    }

    it('reports the earliest superseder for every input order', () => {
      for (const order of permutations([target, earlier, later])) {
        const result = resolver.resolve(order);
        expect(result.get('aaaaaaaa')).toEqual({ superseded: true, supersededBy: '11111111' });
      }
    });

    it('reports the earliest superseder for every split between atoms and supersedingAtoms', () => {
      const splits: Array<[LoreAtom[], LoreAtom[]]> = [
        [[target, earlier, later], []],
        [[later, target], [earlier]],
        [[target, earlier], [later]],
        [[target], [later, earlier]],
        [[target], [earlier, later]],
        [[later, earlier, target], [later, earlier]],
      ];
      for (const [atoms, supersedingAtoms] of splits) {
        expect(resolver.resolve(atoms, supersedingAtoms).get('aaaaaaaa')).toEqual({
          superseded: true,
          supersededBy: '11111111',
        });
      }
    });

    it('breaks a date tie by Lore-id', () => {
      const sameDate = '2026-02-10T10:00:00Z';
      const lowId = makeAtom({ loreId: '0000beef', supersedes: ['aaaaaaaa'], date: sameDate });
      const highId = makeAtom({ loreId: 'ffff0000', supersedes: ['aaaaaaaa'], date: sameDate });

      for (const order of permutations([target, lowId, highId])) {
        expect(resolver.resolve(order).get('aaaaaaaa')?.supersededBy).toBe('0000beef');
      }
    });

    it('keeps the earliest superseder at each link of a chain for every input order', () => {
      const middleOld = makeAtom({ loreId: 'b0000001', supersedes: ['aaaaaaaa'], date: '2026-02-01T00:00:00Z' });
      const headOld = makeAtom({ loreId: 'c0000001', supersedes: ['b0000001'], date: '2026-02-05T00:00:00Z' });
      const headNew = makeAtom({ loreId: 'c0000002', supersedes: ['b0000001'], date: '2026-04-01T00:00:00Z' });

      for (const order of permutations([target, middleOld, headOld, headNew])) {
        const result = resolver.resolve(order);
        expect(result.get('aaaaaaaa')?.supersededBy).toBe('b0000001');
        expect(result.get('b0000001')?.supersededBy).toBe('c0000001');
      }
    });

    it('does not reorder the caller\'s arrays', () => {
      const atoms = [later, target, earlier];
      const supersedingAtoms = [later, earlier];

      resolver.resolve(atoms, supersedingAtoms);

      expect(atoms.map((atom) => atom.loreId)).toEqual(['22222222', 'aaaaaaaa', '11111111']);
      expect(supersedingAtoms.map((atom) => atom.loreId)).toEqual(['22222222', '11111111']);
    });
  });
});
