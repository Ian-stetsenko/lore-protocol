import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executePathQuery } from '../../../../src/commands/helpers/path-query.js';
import type { PathQueryDeps, PathQueryCommandOptions } from '../../../../src/commands/helpers/path-query.js';
import type { LoreAtom, LoreTrailers, TrailerKey } from '../../../../src/types/domain.js';
import type { FormattableQueryResult } from '../../../../src/types/output.js';
import { SupersessionResolver } from '../../../../src/services/supersession-resolver.js';
import { DEFAULT_CONFIG } from '../../../../src/types/config.js';
import { CustomTrailerCollection } from '../../../../src/types/custom-trailer-collection.js';

function makeAtom(id: string, trailers: Partial<LoreTrailers> = {}): LoreAtom {
  return {
    loreId: id,
    commitHash: `hash_${id}`,
    date: new Date('2025-01-01'),
    author: 'test@example.com',
    intent: `feat: ${id}`,
    body: '',
    trailers: {
      'Lore-id': id,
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
      ...trailers,
    },
    filesChanged: ['src/test.ts'],
  };
}

describe('executePathQuery: relevance filter on narrow verbs', () => {
  let findByTarget: ReturnType<typeof vi.fn>;
  let captured: FormattableQueryResult | undefined;
  let deps: PathQueryDeps;

  beforeEach(() => {
    findByTarget = vi.fn();
    captured = undefined;
    deps = {
      atomRepository: {
        findByTarget,
        findByScope: vi.fn(),
        resolveFollowLinks: vi.fn(),
        findSupersedingAtoms: vi.fn().mockResolvedValue([]),
      } as unknown as PathQueryDeps['atomRepository'],
      supersessionResolver: new SupersessionResolver(),
      pathResolver: {
        parseTarget: vi.fn().mockReturnValue({
          raw: 'src/test.ts',
          type: 'file',
          filePath: 'src/test.ts',
          lineStart: null,
          lineEnd: null,
        }),
        toGitLogArgs: vi.fn().mockReturnValue(['--', 'src/test.ts']),
      } as unknown as PathQueryDeps['pathResolver'],
      getFormatter: () =>
        ({
          formatQueryResult: (data: FormattableQueryResult) => {
            captured = data;
            return '';
          },
        }) as unknown as ReturnType<PathQueryDeps['getFormatter']>,
      config: DEFAULT_CONFIG,
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function run(
    visibleTrailers: readonly TrailerKey[] | 'all',
    options: PathQueryCommandOptions = {},
  ): Promise<FormattableQueryResult> {
    await executePathQuery('src/test.ts', options, deps, 'test', visibleTrailers);
    if (!captured) throw new Error('formatter was not called');
    return captured;
  }

  const ids = (result: FormattableQueryResult): string[] =>
    result.result.atoms.map((atom) => atom.loreId);

  it.each([
    ['constraints', ['Constraint'], { Constraint: ['c'] }],
    ['rejected', ['Rejected'], { Rejected: ['r | why'] }],
    ['directives', ['Directive'], { Directive: ['d'] }],
  ] as const)('%s drops atoms without the trailer', async (_verb, keys, trailers) => {
    findByTarget.mockResolvedValue([
      makeAtom('aaaa1111', trailers),
      makeAtom('bbbb2222', { Confidence: 'high' }),
    ]);

    expect(ids(await run(keys))).toEqual(['aaaa1111']);
  });

  it('tested keeps an atom that has only Not-tested', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('aaaa1111', { 'Not-tested': ['gap'] }),
      makeAtom('bbbb2222', { Tested: ['ok'] }),
      makeAtom('cccc3333'),
    ]);

    expect(ids(await run(['Tested', 'Not-tested']))).toEqual(['aaaa1111', 'bbbb2222']);
  });

  it('a superseding atom without the trailer still retires a constrained atom', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('bbbb2222', { Supersedes: ['aaaa1111'] }),
      makeAtom('aaaa1111', { Constraint: ['old rule'] }),
      makeAtom('cccc3333', { Constraint: ['live rule'] }),
    ]);

    const result = await run(['Constraint']);

    expect(ids(result)).toEqual(['cccc3333']);
    expect(result.supersessionMap.get('aaaa1111')?.superseded).toBe(true);
  });

  it('--all returns relevant atoms, superseded ones included', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('bbbb2222', { Supersedes: ['aaaa1111'] }),
      makeAtom('aaaa1111', { Constraint: ['old rule'] }),
      makeAtom('cccc3333', { Constraint: ['live rule'] }),
    ]);

    const result = await run(['Constraint'], { all: true });

    expect(ids(result)).toEqual(['aaaa1111', 'cccc3333']);
    expect(result.result.meta.totalAtoms).toBe(2);
    expect(result.result.meta.filteredAtoms).toBe(2);
  });

  it('--limit counts relevant atoms only', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('aaaa1111'),
      makeAtom('bbbb2222', { Constraint: ['one'] }),
      makeAtom('cccc3333'),
      makeAtom('dddd4444', { Constraint: ['two'] }),
      makeAtom('eeee5555', { Constraint: ['three'] }),
    ]);

    const result = await run(['Constraint'], { limit: 2 });

    expect(ids(result)).toEqual(['bbbb2222', 'dddd4444']);
  });

  it('meta.total_atoms counts relevant atoms before supersession and --limit', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('aaaa1111', { Constraint: ['old'] }),
      makeAtom('bbbb2222', { Supersedes: ['aaaa1111'] }),
      makeAtom('cccc3333', { Constraint: ['x'] }),
      makeAtom('dddd4444', { Constraint: ['y'] }),
    ]);

    const result = await run(['Constraint'], { limit: 1 });

    expect(result.result.meta.totalAtoms).toBe(3);
    expect(result.result.meta.filteredAtoms).toBe(1);
  });

  it('custom trailers never make an atom relevant', async () => {
    const custom = new CustomTrailerCollection(new Map([['Co-Authored-By', ['x <x@example.com>']]]));
    findByTarget.mockResolvedValue([makeAtom('aaaa1111', { custom })]);

    expect(ids(await run(['Constraint']))).toEqual([]);
  });

  it('context (all trailers visible) keeps every atom', async () => {
    findByTarget.mockResolvedValue([
      makeAtom('aaaa1111'),
      makeAtom('bbbb2222', { Constraint: ['c'] }),
    ]);

    const result = await run('all');

    expect(ids(result)).toEqual(['aaaa1111', 'bbbb2222']);
    expect(result.result.meta.totalAtoms).toBe(2);
  });
});
