import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AtomRepository } from '../../../src/services/atom-repository.js';
import type { IGitClient, RawCommit } from '../../../src/interfaces/git-client.js';
import type { PathQueryOptions } from '../../../src/types/query.js';
import type { LoreTrailers } from '../../../src/types/domain.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';
import { GitError, LoreError } from '../../../src/util/errors.js';

/**
 * Minimal TrailerParser mock that satisfies the AtomRepository's usage.
 */
function createMockTrailerParser() {
  return {
    containsLoreTrailers: vi.fn((text: string) => text.includes('Lore-id')),
    parse: vi.fn((rawTrailers: string, _customKeys: readonly string[]): LoreTrailers => {
      const trailers = parseTrailersFromText(rawTrailers);
      return trailers;
    }),
    serialize: vi.fn(() => ''),
    extractTrailerBlock: vi.fn(() => ''),
  };
}

/**
 * Simple trailer text parser for tests.
 * Extracts key: value pairs from a multi-line trailer block.
 */
function parseTrailersFromText(raw: string): LoreTrailers {
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  let loreId = '';
  const constraints: string[] = [];
  const rejected: string[] = [];
  let confidence: LoreTrailers['Confidence'] = null;
  let scopeRisk: LoreTrailers['Scope-risk'] = null;
  let reversibility: LoreTrailers['Reversibility'] = null;
  const directives: string[] = [];
  const tested: string[] = [];
  const notTested: string[] = [];
  const supersedes: string[] = [];
  const dependsOn: string[] = [];
  const related: string[] = [];

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.substring(0, colonIdx).trim();
    const value = line.substring(colonIdx + 1).trim();

    switch (key) {
      case 'Lore-id': loreId = value; break;
      case 'Constraint': constraints.push(value); break;
      case 'Rejected': rejected.push(value); break;
      case 'Confidence': confidence = value as LoreTrailers['Confidence']; break;
      case 'Scope-risk': scopeRisk = value as LoreTrailers['Scope-risk']; break;
      case 'Reversibility': reversibility = value as LoreTrailers['Reversibility']; break;
      case 'Directive': directives.push(value); break;
      case 'Tested': tested.push(value); break;
      case 'Not-tested': notTested.push(value); break;
      case 'Supersedes': supersedes.push(value); break;
      case 'Depends-on': dependsOn.push(value); break;
      case 'Related': related.push(value); break;
    }
  }

  return {
    'Lore-id': loreId,
    Constraint: constraints,
    Rejected: rejected,
    Confidence: confidence,
    'Scope-risk': scopeRisk,
    Reversibility: reversibility,
    Directive: directives,
    Tested: tested,
    'Not-tested': notTested,
    Supersedes: supersedes,
    'Depends-on': dependsOn,
    Related: related,
    custom: CustomTrailerCollection.empty(),
  };
}

function createMockGitClient(overrides: Partial<IGitClient> = {}): IGitClient {
  return {
    log: vi.fn(async () => []),
    blame: vi.fn(async () => []),
    commit: vi.fn(async () => ({ hash: 'abc123', success: true })),
    hasStagedChanges: vi.fn(async () => false),
    getRepoRoot: vi.fn(async () => '/repo'),
    isInsideRepo: vi.fn(async () => true),
    getFilesChanged: vi.fn(async () => []),
    countCommitsSince: vi.fn(async () => 0),
    resolveRef: vi.fn(async () => 'abc123'),
    isHeadUnborn: vi.fn(async () => false),
    ...overrides,
  };
}

function makeLoreCommit(options: {
  hash?: string;
  date?: string;
  author?: string;
  subject?: string;
  body?: string;
  loreId?: string;
  trailerExtras?: string;
  filesChanged?: readonly string[];
}): RawCommit {
  const loreId = options.loreId ?? 'a1b2c3d4';
  const extras = options.trailerExtras ?? '';
  return {
    hash: options.hash ?? 'abc12345',
    date: options.date ?? '2025-01-15T10:00:00Z',
    author: options.author ?? 'dev@example.com',
    subject: options.subject ?? 'feat(auth): add login',
    body: options.body ?? 'Implemented login flow.',
    trailers: `Lore-id: ${loreId}\n${extras}`.trim(),
    filesChanged: options.filesChanged ?? ['src/auth.ts'],
  };
}

function makeGitLogArgs(filePath: string = 'src/auth.ts'): readonly string[] {
  return ['--', filePath];
}

function makeQueryOptions(overrides: Partial<PathQueryOptions> = {}): PathQueryOptions {
  return {
    scope: null,
    follow: false,
    all: false,
    author: null,
    limit: null,
    maxCommits: null,
    since: null,
    ...overrides,
  };
}

describe('AtomRepository', () => {
  let gitClient: IGitClient;
  let trailerParser: ReturnType<typeof createMockTrailerParser>;
  let repo: AtomRepository;

  beforeEach(() => {
    gitClient = createMockGitClient();
    trailerParser = createMockTrailerParser();
    repo = new AtomRepository(gitClient, trailerParser as any);
  });

  describe('findByTarget', () => {
    it('should return atoms for a file target', async () => {
      const commit = makeLoreCommit({ loreId: 'a1b2c3d4' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const gitLogArgs = makeGitLogArgs();
      const options = makeQueryOptions();
      const result = await repo.findByTarget(gitLogArgs, options);

      expect(result).toHaveLength(1);
      expect(result[0].loreId).toBe('a1b2c3d4');
      expect(result[0].commitHash).toBe('abc12345');
      expect(result[0].author).toBe('dev@example.com');
      expect(result[0].filesChanged).toEqual(['src/auth.ts']);
    });

    it('should filter out non-Lore commits', async () => {
      const loreCommit = makeLoreCommit({ loreId: 'a1b2c3d4' });
      const nonLoreCommit: RawCommit = {
        hash: 'def456',
        date: '2025-01-16T10:00:00Z',
        author: 'dev@example.com',
        subject: 'chore: update deps',
        body: '',
        trailers: '',
        filesChanged: [],
      };

      vi.mocked(gitClient.log).mockResolvedValue([loreCommit, nonLoreCommit]);

      const result = await repo.findByTarget(makeGitLogArgs(), makeQueryOptions());

      expect(result).toHaveLength(1);
      expect(result[0].loreId).toBe('a1b2c3d4');
    });

    it('should pass author filter to git log args', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const options = makeQueryOptions({ author: 'alice@example.com' });
      await repo.findByTarget(makeGitLogArgs(), options);

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--author=alice@example.com');
    });

    it('should pass since filter to git log args', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const options = makeQueryOptions({ since: '2025-01-01' });
      await repo.findByTarget(makeGitLogArgs(), options);

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--since=2025-01-01');
    });

    it('should pass maxCommits to git log args', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const options = makeQueryOptions({ maxCommits: 5 });
      await repo.findByTarget(makeGitLogArgs(), options);

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--max-count=5');
    });

    it('should return empty array when no commits match', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const result = await repo.findByTarget(makeGitLogArgs(), makeQueryOptions());

      expect(result).toEqual([]);
    });

    it('should apply author filter at the application level', async () => {
      const commit1 = makeLoreCommit({ hash: 'aaa', author: 'alice@example.com', loreId: 'aaaa1111' });
      const commit2 = makeLoreCommit({ hash: 'bbb', author: 'bob@example.com', loreId: 'bbbb2222' });
      vi.mocked(gitClient.log).mockResolvedValue([commit1, commit2]);

      const options = makeQueryOptions({ author: 'alice' });
      const result = await repo.findByTarget(makeGitLogArgs(), options);

      expect(result).toHaveLength(1);
      expect(result[0].author).toBe('alice@example.com');
    });

    it('should not apply limit at the repository level (caller responsibility)', async () => {
      const commits = [
        makeLoreCommit({ hash: 'aaa', loreId: 'aaaa1111' }),
        makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222' }),
        makeLoreCommit({ hash: 'ccc', loreId: 'cccc3333' }),
      ];
      vi.mocked(gitClient.log).mockResolvedValue(commits);

      const options = makeQueryOptions({ limit: 2 });
      const result = await repo.findByTarget(makeGitLogArgs(), options);

      expect(result).toHaveLength(3);
    });
  });

  describe('findByLoreId', () => {
    it('should find an atom by its Lore-id', async () => {
      const commit = makeLoreCommit({ loreId: 'deadbeef' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findByLoreId('deadbeef');

      expect(result).not.toBeNull();
      expect(result!.loreId).toBe('deadbeef');
    });

    it('should prefer a HEAD-reachable atom and skip other refs on a hit (issue #57)', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'deadbeef' });
      const poisonAtom = makeLoreCommit({
        hash: 'poison',
        loreId: 'deadbeef',
        date: '2030-01-01T00:00:00Z',
      });
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all') ? [poisonAtom] : [headAtom],
      );

      const result = await repo.findByLoreId('deadbeef');

      expect(result!.commitHash).toBe('head');
      // Found on HEAD: the --all fallback pass never runs.
      expect(gitClient.log).toHaveBeenCalledTimes(1);
      expect(vi.mocked(gitClient.log).mock.calls[0][0]).not.toContain('--all');
    });

    it('should fall back to --all when the Lore-id exists only off the current branch', async () => {
      const sideAtom = makeLoreCommit({ hash: 'side', loreId: 'deadbeef' });
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all') ? [sideAtom] : [],
      );

      const result = await repo.findByLoreId('deadbeef');

      expect(result!.commitHash).toBe('side');
      expect(gitClient.log).toHaveBeenCalledTimes(2);
      expect(vi.mocked(gitClient.log).mock.calls[1][0]).toContain('--all');
    });

    it('should fall back to --all when the HEAD pass fails on an unborn branch', async () => {
      const sideAtom = makeLoreCommit({ hash: 'side', loreId: 'deadbeef' });
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all')
          ? [sideAtom]
          : Promise.reject(new Error('fatal: unborn HEAD')),
      );

      const result = await repo.findByLoreId('deadbeef');

      expect(result!.commitHash).toBe('side');
    });

    it('should return null if no atom matches the Lore-id', async () => {
      const commit = makeLoreCommit({ loreId: 'a1b2c3d4' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findByLoreId('deadbeef');

      expect(result).toBeNull();
    });

    it('should return null for invalid Lore-id format', async () => {
      const result = await repo.findByLoreId('not-valid');

      expect(result).toBeNull();
      expect(gitClient.log).not.toHaveBeenCalled();
    });

    it('should return null for empty Lore-id', async () => {
      const result = await repo.findByLoreId('');

      expect(result).toBeNull();
    });
  });

  describe('findAll', () => {
    it('should return all Lore atoms', async () => {
      const commits = [
        makeLoreCommit({ hash: 'aaa', loreId: 'aaaa1111' }),
        makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222' }),
      ];
      vi.mocked(gitClient.log).mockResolvedValue(commits);

      const result = await repo.findAll();

      expect(result).toHaveLength(2);
    });

    it('should strip trailers from body when body is exactly the trailer block', async () => {
      const trailersRaw = 'Lore-id: aaaa1111\nDirective: keep simple';
      const commit: RawCommit = {
        hash: 'aaa',
        date: '2025-01-15T10:00:00Z',
        author: 'dev@example.com',
        subject: 'feat: no body',
        body: trailersRaw,
        trailers: trailersRaw,
        filesChanged: [],
      };
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findAll();

      expect(result).toHaveLength(1);
      expect(result[0].body).toBe('');
    });

    it('should pass since option to git log', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll({ since: '2025-01-01' });

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--since=2025-01-01');
    });

    it('should pass until option to git log', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll({ until: '2025-06-01' });

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--until=2025-06-01');
    });

    it('should pass maxCommits option to git log', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll({ maxCommits: 10 });

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--max-count=10');
    });

    it('should pass allRefs option to git log', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll({ allRefs: true });

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--all');
    });

    it('should scan only the current branch by default', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll();

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).not.toContain('--all');
    });

    it('should return empty array when no Lore commits exist', async () => {
      const nonLoreCommit: RawCommit = {
        hash: 'abc',
        date: '2025-01-15T10:00:00Z',
        author: 'dev@example.com',
        subject: 'chore: update deps',
        body: '',
        trailers: '',
        filesChanged: [],
      };
      vi.mocked(gitClient.log).mockResolvedValue([nonLoreCommit]);

      const result = await repo.findAll();

      expect(result).toEqual([]);
    });
  });

  describe('findByScope', () => {
    it('should find atoms matching the scope', async () => {
      const authCommit = makeLoreCommit({ subject: 'feat(auth): add login', loreId: 'aaaa1111' });
      const dbCommit = makeLoreCommit({ subject: 'fix(database): fix query', loreId: 'bbbb2222' });
      vi.mocked(gitClient.log).mockResolvedValue([authCommit, dbCommit]);

      const result = await repo.findByScope('auth', makeQueryOptions());

      expect(result).toHaveLength(1);
      expect(result[0].loreId).toBe('aaaa1111');
      // Scope pushes to the git layer as a coarse "(scope)" grep; the exact
      // conventional-commit filter above stays authoritative.
      expect(gitClient.log).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ loreOnly: true, scope: 'auth' }),
      );
    });

    it('should match scope case-insensitively', async () => {
      const commit = makeLoreCommit({ subject: 'feat(Auth): add login', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findByScope('auth', makeQueryOptions());

      expect(result).toHaveLength(1);
    });

    it('should return empty array when no scope matches', async () => {
      const commit = makeLoreCommit({ subject: 'feat(auth): add login', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findByScope('payments', makeQueryOptions());

      expect(result).toEqual([]);
    });

    it('should handle commits without scope in subject', async () => {
      const commit = makeLoreCommit({ subject: 'fix: typo', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockResolvedValue([commit]);

      const result = await repo.findByScope('auth', makeQueryOptions());

      expect(result).toEqual([]);
    });
  });

  describe('resolveFollowLinks', () => {
    it('should resolve atoms referenced by Related trailers', async () => {
      const commit1 = makeLoreCommit({ hash: 'aaa', loreId: 'aaaa1111', trailerExtras: 'Related: bbbb2222' });
      const commit2 = makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222' });

      // First call for initial atoms, second call for findByLoreId
      vi.mocked(gitClient.log).mockResolvedValue([commit1, commit2]);

      // Parse the initial atoms ourselves
      const initialAtoms = [{
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date('2025-01-15T10:00:00Z'),
        author: 'dev@example.com',
        intent: 'feat(auth): add login',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
          Related: ['bbbb2222'],
          custom: CustomTrailerCollection.empty(),
        } as LoreTrailers,
        filesChanged: [],
      }];

      const result = await repo.resolveFollowLinks(initialAtoms, 2);

      expect(result).toHaveLength(2);
      const ids = result.map((a) => a.loreId);
      expect(ids).toContain('aaaa1111');
      expect(ids).toContain('bbbb2222');
    });

    it('should return original atoms when maxDepth is 0', async () => {
      const atoms = [{
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
          Related: ['bbbb2222'],
          custom: CustomTrailerCollection.empty(),
        } as LoreTrailers,
        filesChanged: [],
      }];

      const result = await repo.resolveFollowLinks(atoms, 0);

      expect(result).toHaveLength(1);
      expect(result[0].loreId).toBe('aaaa1111');
    });

    it('should return original atoms when no follow links exist', async () => {
      const atoms = [{
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
        } as LoreTrailers,
        filesChanged: [],
      }];

      const result = await repo.resolveFollowLinks(atoms, 3);

      expect(result).toHaveLength(1);
    });

    it('should handle circular references without infinite loop', async () => {
      // Atom A references B, Atom B references A
      const commitA = makeLoreCommit({ hash: 'aaa', loreId: 'aaaa1111', trailerExtras: 'Related: bbbb2222' });
      const commitB = makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222', trailerExtras: 'Related: aaaa1111' });

      vi.mocked(gitClient.log).mockResolvedValue([commitA, commitB]);

      const atomA = {
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
          Related: ['bbbb2222'],
          custom: CustomTrailerCollection.empty(),
        } as LoreTrailers,
        filesChanged: [],
      };

      const result = await repo.resolveFollowLinks([atomA], 5);

      expect(result).toHaveLength(2);
    });

    it('should not exceed maxDepth in transitive resolution', async () => {
      // Chain: A -> B -> C -> D, but maxDepth = 1
      const commitB = makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222', trailerExtras: 'Related: cccc3333' });
      const commitC = makeLoreCommit({ hash: 'ccc', loreId: 'cccc3333', trailerExtras: 'Related: dddd4444' });
      const commitD = makeLoreCommit({ hash: 'ddd', loreId: 'dddd4444' });

      // findByLoreId will search all commits
      vi.mocked(gitClient.log).mockResolvedValue([commitB, commitC, commitD]);

      const atomA = {
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
          Related: ['bbbb2222'],
          custom: CustomTrailerCollection.empty(),
        } as LoreTrailers,
        filesChanged: [],
      };

      const result = await repo.resolveFollowLinks([atomA], 1);

      // Should find A and B only (depth 1), not C or D
      expect(result).toHaveLength(2);
      const ids = result.map((a) => a.loreId);
      expect(ids).toContain('aaaa1111');
      expect(ids).toContain('bbbb2222');
    });

    it('should return empty array for empty input', async () => {
      const result = await repo.resolveFollowLinks([], 3);
      expect(result).toEqual([]);
    });
  });

  describe('getLoreIdIndex', () => {
    it('should index atoms by Lore-id from a HEAD pass followed by an --all pass', async () => {
      const commits = [
        makeLoreCommit({ hash: 'aaa', loreId: 'aaaa1111', trailerExtras: 'Related: bbbb2222' }),
        makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222' }),
      ];
      vi.mocked(gitClient.log).mockResolvedValue(commits);
      vi.mocked(gitClient.resolveRef).mockResolvedValue('aaa');

      const index = await repo.getLoreIdIndex();

      expect(index.size).toBe(2);
      expect(index.get('aaaa1111')?.commitHash).toBe('aaa');
      expect(gitClient.log).toHaveBeenCalledTimes(2);
      // The first pass walks the pinned HEAD commit; the second walks only
      // the delta (follow-up on PR #74). The hash, not the ref, keeps a
      // concurrent branch move or landing commit consistent between passes.
      expect(vi.mocked(gitClient.log).mock.calls[0][0]).toEqual(['aaa']);
      expect(vi.mocked(gitClient.log).mock.calls[1][0]).toEqual(['--all', '--not', 'aaa']);
    });

    it('should keep the newest atom when a Lore-id appears twice', async () => {
      const commits = [
        makeLoreCommit({ hash: 'newest', loreId: 'aaaa1111' }),
        makeLoreCommit({ hash: 'older', loreId: 'aaaa1111' }),
      ];
      vi.mocked(gitClient.log).mockResolvedValue(commits);

      const index = await repo.getLoreIdIndex();

      expect(index.size).toBe(1);
      expect(index.get('aaaa1111')?.commitHash).toBe('newest');
    });

    it('should keep the HEAD-reachable atom when a side branch shares the Lore-id (issue #57)', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'deadbeef' });
      const poisonAtom = makeLoreCommit({
        hash: 'poison',
        loreId: 'deadbeef',
        date: '2030-01-01T00:00:00Z',
      });
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all') ? [poisonAtom] : [headAtom],
      );

      const index = await repo.getLoreIdIndex();

      expect(index.size).toBe(1);
      expect(index.get('deadbeef')?.commitHash).toBe('head');
    });

    it('should still index a Lore-id that exists only off the current branch', async () => {
      const sideAtom = makeLoreCommit({ hash: 'side', loreId: 'bbbb2222' });
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all') ? [sideAtom] : [],
      );

      const index = await repo.getLoreIdIndex();

      expect(index.get('bbbb2222')?.commitHash).toBe('side');
    });

    it('should build from --all alone when HEAD cannot be resolved (unborn branch)', async () => {
      const atom = makeLoreCommit({ hash: 'side', loreId: 'aaaa1111' });
      vi.mocked(gitClient.resolveRef).mockRejectedValue(new Error('fatal: unborn HEAD'));
      vi.mocked(gitClient.log).mockResolvedValue([atom]);

      const index = await repo.getLoreIdIndex();

      expect(index.get('aaaa1111')?.commitHash).toBe('side');
      // Unborn HEAD: a single plain --all walk, no exclusion.
      expect(gitClient.log).toHaveBeenCalledTimes(1);
      expect(vi.mocked(gitClient.log).mock.calls[0][0]).toEqual(['--all']);
    });

    it('should fall back to plain --all when the pinned-hash walk fails after resolution', async () => {
      const atom = makeLoreCommit({ hash: 'head', loreId: 'aaaa1111' });
      vi.mocked(gitClient.resolveRef).mockResolvedValue('aaa');
      vi.mocked(gitClient.log).mockImplementation(async (args) =>
        args.includes('--all') ? [atom] : Promise.reject(new Error('git log failed')),
      );

      const index = await repo.getLoreIdIndex();

      // The --all pass is the authority; the exclusion is given up so HEAD
      // history is covered by it.
      expect(index.get('aaaa1111')?.commitHash).toBe('head');
      expect(gitClient.log).toHaveBeenCalledTimes(2);
      expect(vi.mocked(gitClient.log).mock.calls[0][0]).toEqual(['aaa']);
      expect(vi.mocked(gitClient.log).mock.calls[1][0]).toEqual(['--all']);
    });

    it('should build the index once per repository instance', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([makeLoreCommit({ loreId: 'aaaa1111' })]);

      await repo.getLoreIdIndex();
      await repo.getLoreIdIndex();

      // One build = two git passes (HEAD, then --all).
      expect(gitClient.log).toHaveBeenCalledTimes(2);
    });

    it('should rebuild after a failed build instead of memoizing the rejection', async () => {
      const atom = makeLoreCommit({ hash: 'head', loreId: 'aaaa1111' });
      let call = 0;
      vi.mocked(gitClient.log).mockImplementation(async () => {
        call += 1;
        if (call === 2) {
          throw new Error('transient git failure');
        }
        return call < 4 ? [] : [atom];
      });

      // First build: the authoritative --all pass fails; the rejection
      // reaches the caller. The slot clears, so the second call rebuilds
      // instead of returning the memoized rejection.
      await expect(repo.getLoreIdIndex()).rejects.toThrow('transient git failure');
      const index = await repo.getLoreIdIndex();

      expect(index.get('aaaa1111')?.commitHash).toBe('head');
      expect(gitClient.log).toHaveBeenCalledTimes(4);
    });
  });

  describe('reference resolution', () => {
    it('resolveReferenceIds resolves an id present on the HEAD pass', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : [headAtom],
      );

      const resolved = await repo.resolveReferenceIds(['aaaa1111']);

      expect(resolved.get('aaaa1111')?.commitHash).toBe('head');
    });

    it('resolveReferenceIds resolves an id that exists only on a non-HEAD ref', async () => {
      const sideAtom = makeLoreCommit({ hash: 'side', loreId: 'bbbb2222' });
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [sideAtom] : [],
      );

      const resolved = await repo.resolveReferenceIds(['bbbb2222']);

      expect(resolved.get('bbbb2222')?.commitHash).toBe('side');
    });

    it('resolveReferenceIds maps an id resolving on no ref to null', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : [headAtom],
      );

      const resolved = await repo.resolveReferenceIds(['aaaa1111', 'deadbeef']);

      expect(resolved.get('aaaa1111')?.commitHash).toBe('head');
      expect(resolved.get('deadbeef')).toBeNull();
    });

    it('resolveReferenceIds over an empty index reports every id unresolvable without crashing', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const resolved = await repo.resolveReferenceIds(['aaaa1111', 'bbbb2222']);

      expect(resolved.get('aaaa1111')).toBeNull();
      expect(resolved.get('bbbb2222')).toBeNull();
      // The index was still built: one HEAD pass plus one --all pass.
      expect(gitClient.log).toHaveBeenCalledTimes(2);
    });

    it('resolveReferenceIds never builds the index when handed zero ids', async () => {
      const resolved = await repo.resolveReferenceIds([]);

      expect(resolved.size).toBe(0);
      expect(gitClient.log).not.toHaveBeenCalled();
      expect(gitClient.resolveRef).not.toHaveBeenCalled();
    });

    it('findNearMatchIds over an empty index returns no candidates without crashing', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const candidates = await repo.findNearMatchIds('deadbeef');

      expect(candidates).toEqual([]);
      expect(gitClient.log).toHaveBeenCalledTimes(2);
    });

    it('findNearMatchIds returns an indexed id at Hamming distance exactly 2', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'aaaaaa11' });
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : [headAtom],
      );

      const matches = await repo.findNearMatchIds('aaaaaabb');

      expect(matches).toEqual(['aaaaaa11']);
    });

    it('findNearMatchIds returns nothing at Hamming distance 4', async () => {
      const headAtom = makeLoreCommit({ hash: 'head', loreId: 'aaaa1111' });
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : [headAtom],
      );

      const matches = await repo.findNearMatchIds('aaaaaabb');

      expect(matches).toEqual([]);
    });

    it('findNearMatchIds caps candidates at three, ties broken by index order', async () => {
      const commits = [
        makeLoreCommit({ hash: 'c1', loreId: 'aaaaaa01' }),
        makeLoreCommit({ hash: 'c2', loreId: 'aaaaaa02' }),
        makeLoreCommit({ hash: 'c3', loreId: 'aaaaaa03' }),
        makeLoreCommit({ hash: 'c4', loreId: 'aaaaaa04' }),
      ];
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : commits,
      );

      const matches = await repo.findNearMatchIds('aaaaaaaa');

      // All four sit at distance 2 (a genuine tie), so the first three in
      // index iteration order win the cap.
      expect(matches).toEqual(['aaaaaa01', 'aaaaaa02', 'aaaaaa03']);
    });

    it('findNearMatchIds orders nearer ids first within the cap', async () => {
      const commits = [
        makeLoreCommit({ hash: 'c1', loreId: 'aaaaaa01' }), // distance 2
        makeLoreCommit({ hash: 'c2', loreId: 'aaaaaaa2' }), // distance 1
        makeLoreCommit({ hash: 'c3', loreId: 'aaaaaa03' }), // distance 2
        makeLoreCommit({ hash: 'c4', loreId: 'aaaaaa04' }), // distance 2
      ];
      vi.mocked(gitClient.log).mockImplementation(async (args: readonly string[]) =>
        args.includes('--all') ? [] : commits,
      );

      const matches = await repo.findNearMatchIds('aaaaaaaa');

      // The distance-1 id leads; the remaining distance-2 ties keep index
      // order and the fourth is cut by the cap.
      expect(matches).toEqual(['aaaaaaa2', 'aaaaaa01', 'aaaaaa03']);
    });
  });

  describe('resolveFollowLinks index usage', () => {
    it('should resolve referenced ids via the HEAD-then-all index passes', async () => {
      const commitB = makeLoreCommit({ hash: 'bbb', loreId: 'bbbb2222' });
      vi.mocked(gitClient.log).mockResolvedValue([commitB]);

      const atomA = {
        loreId: 'aaaa1111',
        commitHash: 'aaa',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: {
          'Lore-id': 'aaaa1111',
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
          Related: ['bbbb2222'],
          custom: CustomTrailerCollection.empty(),
        },
        filesChanged: [],
      };

      const result = await repo.resolveFollowLinks([atomA], 3);

      expect(result).toHaveLength(2);
      expect(gitClient.log).toHaveBeenCalledTimes(2);
      expect(vi.mocked(gitClient.log).mock.calls[0][0]).not.toContain('--all');
      expect(vi.mocked(gitClient.log).mock.calls[1][0]).toContain('--all');
    });
  });

  describe('git log format', () => {
    it('should pass args to git client log (format is applied by GitClient)', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      await repo.findAll();

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      // The format string is now applied by GitClient.log(), not AtomRepository
      expect(Array.isArray(logArgs)).toBe(true);
    });

    it('should pass pre-resolved git log args including -- separator to git client', async () => {
      vi.mocked(gitClient.log).mockResolvedValue([]);

      const gitLogArgs = ['--', 'src/auth.ts'];
      await repo.findByTarget(gitLogArgs, makeQueryOptions());

      const logArgs = vi.mocked(gitClient.log).mock.calls[0][0];
      expect(logArgs).toContain('--');
      expect(logArgs).toContain('src/auth.ts');
    });
  });

  describe('bulk files', () => {
    it('should take changed files from the raw commit without per-commit git calls', async () => {
      const loreCommit = makeLoreCommit({ loreId: 'aaaa1111', filesChanged: ['src/auth.ts'] });
      const nonLoreCommit: RawCommit = {
        hash: 'non-lore',
        date: '2025-01-16T10:00:00Z',
        author: 'dev@example.com',
        subject: 'chore: deps',
        body: '',
        trailers: '',
        filesChanged: [],
      };
      vi.mocked(gitClient.log).mockResolvedValue([loreCommit, nonLoreCommit]);

      const result = await repo.findByTarget(makeGitLogArgs(), makeQueryOptions());

      expect(result).toHaveLength(1);
      expect(result[0].filesChanged).toEqual(['src/auth.ts']);
      expect(gitClient.getFilesChanged).not.toHaveBeenCalled();
    });

    it('should handle many commits without per-commit git calls', async () => {
      const commits = Array.from({ length: 25 }, (_, i) =>
        makeLoreCommit({ hash: `hash${i}`, loreId: `${String(i).padStart(8, '0')}` }),
      );
      vi.mocked(gitClient.log).mockResolvedValue(commits);

      const result = await repo.findByTarget(makeGitLogArgs(), makeQueryOptions());

      expect(result).toHaveLength(25);
      expect(gitClient.getFilesChanged).not.toHaveBeenCalled();
    });
  });

  describe('findSupersedingAtoms', () => {
    it('should query git once with loreOnly, supersedesOnly, and skipFilesChanged and filter to atoms carrying Supersedes', async () => {
      const superseder = makeLoreCommit({
        hash: 'sup1',
        loreId: 'aaaa1111',
        trailerExtras: 'Supersedes: bbbb2222',
      });
      const bodyMentionOnly = makeLoreCommit({
        hash: 'nosup',
        loreId: 'cccc3333',
      });
      vi.mocked(gitClient.log).mockResolvedValue([superseder, bodyMentionOnly]);

      const first = await repo.findSupersedingAtoms();
      const second = await repo.findSupersedingAtoms();

      expect(first).toHaveLength(1);
      expect(first[0].loreId).toBe('aaaa1111');
      expect(second).toBe(first);
      expect(gitClient.log).toHaveBeenCalledTimes(1);
      expect(gitClient.log).toHaveBeenCalledWith([], {
        loreOnly: true,
        supersedesOnly: true,
        skipFilesChanged: true,
      });
    });

    it('should clear the cache on failure so a subsequent call retries', async () => {
      vi.mocked(gitClient.log)
        .mockRejectedValueOnce(new GitError('transient failure'))
        .mockResolvedValueOnce([
          makeLoreCommit({
            hash: 'sup1',
            loreId: 'aaaa1111',
            trailerExtras: 'Supersedes: bbbb2222',
          }),
        ]);

      await expect(repo.findSupersedingAtoms()).rejects.toThrow('transient failure');
      const retried = await repo.findSupersedingAtoms();

      expect(retried).toHaveLength(1);
      expect(gitClient.log).toHaveBeenCalledTimes(2);
    });
  });
});

describe('AtomRepository lore-only discovery (git-level pre-filter)', () => {
  let gitClient: IGitClient;
  let repo: AtomRepository;

  beforeEach(() => {
    gitClient = createMockGitClient();
    repo = new AtomRepository(gitClient, createMockTrailerParser() as any);
  });

  it('asks GitClient for Lore commits only on discovery queries', async () => {
    await repo.findAll();
    await repo.findByTarget(makeGitLogArgs(), makeQueryOptions());
    await repo.findByScope('auth', makeQueryOptions());
    await repo.getLoreIdIndex();

    const calls = vi.mocked(gitClient.log).mock.calls;
    // getLoreIdIndex runs two passes: HEAD first, then --all.
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      // findByScope additionally carries its coarse scope grep (see its own
      // describe block); every discovery query is Lore-only either way.
      expect(call[1]).toMatchObject({ loreOnly: true });
    }
  });

  it('does not pre-filter single-commit lookups, where --grep would walk to an ancestor', async () => {
    await repo.findByCommitHash('abc123');
    await repo.findByRange('main..HEAD');

    for (const call of vi.mocked(gitClient.log).mock.calls) {
      expect(call[1]).toBeUndefined();
    }
  });

  it('findByLoreId greps a trailer line and tolerates missing or extra whitespace after the colon', async () => {
    await repo.findByLoreId('deadbeef');

    // HEAD pass first; the miss falls back to --all.
    const calls = vi.mocked(gitClient.log).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [args, options] of calls) {
      expect(args).toContain('--extended-regexp');
      expect(args).toContain('--grep=^Lore-id:[[:space:]]*deadbeef');
      // Its own grep must not be OR-ed with the generic Lore-id grep
      expect(options).toBeUndefined();
    }
    expect(calls[0][0]).not.toContain('--all');
    expect(calls[1][0]).toContain('--all');
  });
});

describe('AtomRepository --since / --until ref rejection', () => {
  let gitClient: IGitClient;
  let repo: AtomRepository;

  const refHint = (flag: string, value: string): string =>
    `${flag} takes a date, but "${value}" is a git ref. Pass a date such as 2026-01-31 or "2 weeks ago".`;

  beforeEach(() => {
    gitClient = createMockGitClient({
      log: vi.fn(async () => []),
      resolveRef: vi.fn(async () => 'abc123'),
      isHeadUnborn: vi.fn(async () => false),
    });
    repo = new AtomRepository(gitClient, createMockTrailerParser() as any);
  });

  it('should reject a --since value that resolves to a commit, with exit code 1', async () => {
    const error = await repo.findAll({ since: 'v1.2' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).exitCode).toBe(1);
    expect((error as LoreError).message).toBe(refHint('--since', 'v1.2'));
    expect(gitClient.resolveRef).toHaveBeenCalledWith('v1.2^{commit}');
    expect(gitClient.log).not.toHaveBeenCalled();
  });

  it('should name --until in the message for an --until ref', async () => {
    await expect(repo.findAll({ until: 'main' })).rejects.toThrow(refHint('--until', 'main'));
  });

  it('should reject a ref passed to findByTarget', async () => {
    await expect(
      repo.findByTarget(['--', 'src/'], makeQueryOptions({ since: 'HEAD~3' })),
    ).rejects.toThrow(refHint('--since', 'HEAD~3'));
  });

  it('should reject a ref passed to findByScope', async () => {
    await expect(
      repo.findByScope('auth', makeQueryOptions({ since: 'v1.2' })),
    ).rejects.toThrow(refHint('--since', 'v1.2'));
  });

  it('should treat a value as a date when the ref lookup fails with a GitError', async () => {
    vi.mocked(gitClient.resolveRef).mockRejectedValue(new GitError('git rev-parse failed'));

    await repo.findAll({ since: 'yesterday', until: 'today' });

    expect(gitClient.log).toHaveBeenCalledTimes(1);
    const [args] = vi.mocked(gitClient.log).mock.calls[0];
    expect(args).toContain('--since=yesterday');
    expect(args).toContain('--until=today');
  });

  it('should propagate non-git errors from the ref lookup', async () => {
    vi.mocked(gitClient.resolveRef).mockRejectedValue(new TypeError('boom'));

    await expect(repo.findAll({ since: 'yesterday' })).rejects.toThrow('boom');
  });

  it.each(['2026-01-31', '2026-01-31T10:00:00', '2 weeks ago', '-1', '2001', '1700000000', '20260131'])(
    'should skip the ref lookup for %j',
    async (value) => {
      await repo.findAll({ since: value, until: value });

      expect(gitClient.resolveRef).not.toHaveBeenCalled();
      expect(gitClient.log).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    '2026/01/31', '2026.01.31', '2026-1-5', '2026/01/31 10:00',
    '2026-01-31T10:00', '2026-01-31T10:00:00Z', '2026.01.31T10:00:00.123+05:00',
  ])(
    'should treat the year-first date %j as a date even when a ref of that name exists',
    async (value) => {
      // resolveRef resolves by default here, as it would for a branch or tag named like the date.
      await repo.findAll({ since: value, until: value });

      expect(gitClient.resolveRef).not.toHaveBeenCalled();
      const [args] = vi.mocked(gitClient.log).mock.calls[0];
      expect(args).toContain(`--since=${value}`);
      expect(args).toContain(`--until=${value}`);
    },
  );

  it.each([
    '1.2.3', '2026.1', 'release/2026-01-31', 'v2026.01.31', '2026-01',
    '2024.1.0', '2024.13.01', '2024/00/10', '13.13.2026', '00/01/2026',
    '2026.01.31-rc1', '2026/01/31-hotfix', '2026-01-31-hotfix', '2026-01-31T10', '2026.01/31',
    // git reads these as a different day or ignores the time (see tests/unit/util/numeric-date.test.ts)
    '2026-02-31', '1969-12-31', '0000-01-01', '2026-01-31T99:99',
    // year last: git's day/month order depends on the separator and the date
    '31/01/2026', '01.31.2026', '1-31-2026', '01/01/2024', '12/31/2026',
  ])(
    'should still look up %j, which is not a year-first calendar date',
    async (value) => {
      await expect(repo.findAll({ since: value })).rejects.toThrow(refHint('--since', value));
      expect(gitClient.resolveRef).toHaveBeenCalledWith(`${value}^{commit}`);
    },
  );

  it.each(['2001', '1700000000'])(
    'should treat digit-only %j as a date even when it would match a commit hash prefix',
    async (value) => {
      // resolveRef resolves by default here, as rev-parse does for a unique hash prefix.
      await expect(repo.findAll({ since: value })).resolves.toEqual([]);
      await repo.findByTarget(['--', 'src/'], makeQueryOptions({ since: value }));

      expect(gitClient.resolveRef).not.toHaveBeenCalled();
      const [args] = vi.mocked(gitClient.log).mock.calls[0];
      expect(args).toContain(`--since=${value}`);
    },
  );

  it('should not look anything up when no bounds are given', async () => {
    await repo.findAll();
    await repo.findByTarget(['--', 'src/'], makeQueryOptions());

    expect(gitClient.resolveRef).not.toHaveBeenCalled();
  });
});
