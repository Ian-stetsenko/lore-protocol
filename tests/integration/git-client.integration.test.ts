import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitClient } from '../../src/services/git-client.js';
import { driftQueryKey } from '../../src/interfaces/git-client.js';

/**
 * Runs the real git binary against a throwaway repository in the OS temp
 * directory. Covers behaviour that cannot be asserted through a mocked
 * IGitClient: how git itself interprets the arguments GitClient builds.
 */

let root: string;
let env: NodeJS.ProcessEnv;
const hashes: Record<string, string> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf-8' });
}

function commit(file: string, message: string): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${message}\n${Date.now()}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD').trim();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-git-client-'));
  // Isolate from the developer's global config (signing, hooks, templates).
  const emptyConfig = join(root, '.empty-gitconfig');
  writeFileSync(emptyConfig, '');
  env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Lore Test',
    GIT_AUTHOR_EMAIL: 'lore@example.com',
    GIT_COMMITTER_NAME: 'Lore Test',
    GIT_COMMITTER_EMAIL: 'lore@example.com',
  };
  git(root, 'init', '-q', '-b', 'main');

  hashes.initial = commit('README.md', 'chore: initial commit');
  hashes.atom = commit(
    'project/src/file.ts',
    'feat: first atom\n\nLore-id: aaaa1111\nConfidence: high',
  );
  hashes.noSpace = commit('project/src/other.ts', 'feat: no-space trailer\n\nLore-id:bbbb2222');
  hashes.bodyMention = commit(
    'project/src/file.ts',
    'docs: mentions an id in the body\n\nLore-id: cccc3333 appears here but this paragraph is not the trailer block.\n\nSigned-off-by: Lore Test <lore@example.com>',
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('GitClient.log loreOnly pre-filter', () => {
  it('returns every commit without the option', async () => {
    const client = new GitClient(root);
    const commits = await client.log([]);
    expect(commits).toHaveLength(4);
  });

  it('skips commits with no Lore-id line and keeps trailers written without a space after the colon', async () => {
    const client = new GitClient(root);
    const commits = await client.log([], { loreOnly: true });
    const subjects = commits.map((c) => c.subject);

    expect(subjects).toContain('feat: first atom');
    expect(subjects).toContain('feat: no-space trailer');
    expect(subjects).not.toContain('chore: initial commit');
  });

  it('is only a coarse filter: a body mention is a candidate, but its trailer block has no Lore-id', async () => {
    const client = new GitClient(root);
    const commits = await client.log([], { loreOnly: true });
    const candidate = commits.find((c) => c.hash === hashes.bodyMention);

    expect(candidate).toBeDefined();
    expect(candidate!.trailers).not.toContain('Lore-id');
  });

  it('applies the pre-filter to the bulk file pass as well, so filesChanged stays populated', async () => {
    const client = new GitClient(root);
    const commits = await client.log([], { loreOnly: true });
    const atom = commits.find((c) => c.hash === hashes.atom);

    expect(atom!.filesChanged).toEqual(['project/src/file.ts']);
  });
});

describe('GitClient.log scope pushdown (LogOptions.scope)', () => {
  let scopeRoot: string;

  beforeAll(() => {
    scopeRoot = mkdtempSync(join(tmpdir(), 'lore-git-scope-'));
    git(scopeRoot, 'init', '-q', '-b', 'main');
    const commitHere = (file: string, message: string): string => {
      const full = join(scopeRoot, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `${message}\n${Date.now()}\n`);
      git(scopeRoot, 'add', '-A');
      git(scopeRoot, 'commit', '-q', '-m', message);
      return git(scopeRoot, 'rev-parse', 'HEAD').trim();
    };
    commitHere('src/a.ts', 'feat(api): scoped atom\n\nLore-id: dddd4444\nConfidence: high');
    commitHere('src/b.ts', 'fix(API): mixed-case scope\n\nLore-id: eeee5555');
    commitHere('src/c.ts', 'feat(other): different scope\n\nLore-id: ffff6666');
    commitHere('src/d.ts', 'chore(api): no trailers here');
    commitHere('src/e.ts', 'feat(a.b): dotted scope\n\nLore-id: abab1212');
    commitHere('src/f.ts', 'feat(axb): dot lookalike\n\nLore-id: cdc12121');
  });

  afterAll(() => {
    rmSync(scopeRoot, { recursive: true, force: true });
  });

  it('ANDs a coarse case-insensitive "(scope)" grep with the Lore-id pre-filter', async () => {
    const client = new GitClient(scopeRoot);
    const commits = await client.log([], { loreOnly: true, scope: 'api' });
    const subjects = commits.map((c) => c.subject);

    expect(subjects).toContain('feat(api): scoped atom');
    expect(subjects).toContain('fix(API): mixed-case scope');
    expect(subjects).not.toContain('feat(other): different scope');
    expect(subjects).not.toContain('chore(api): no trailers here');
  });

  it('escapes regex metacharacters in the scope so a dot stays a dot', async () => {
    const client = new GitClient(scopeRoot);
    const commits = await client.log([], { loreOnly: true, scope: 'a.b' });
    const subjects = commits.map((c) => c.subject);

    expect(subjects).toContain('feat(a.b): dotted scope');
    expect(subjects).not.toContain('feat(axb): dot lookalike');
  });

  it('keeps author patterns working alongside the scope grep, case-insensitively', async () => {
    const client = new GitClient(scopeRoot);
    const commits = await client.log(['--author=LORE TEST'], { loreOnly: true, scope: 'api' });
    const subjects = commits.map((c) => c.subject);

    // --regexp-ignore-case is global: it also case-folds author patterns while
    // scope is set. That matches the parser-level author refinement (already
    // case-insensitive), so an author the refinement would keep can no longer
    // be dropped at the git level in a combined query.
    expect(subjects).toContain('feat(api): scoped atom');
    expect(subjects).toContain('fix(API): mixed-case scope');
  });
});

describe('GitClient.countCommitsSince from a subdirectory (issue #60)', () => {
  it('counts commits touching a repository-relative path even when cwd is nested', async () => {
    // After hashes.atom, exactly one commit (bodyMention) touched project/src/file.ts.
    const fromRoot = new GitClient(root);
    const fromSubdir = new GitClient(join(root, 'project'));

    expect(await fromRoot.countCommitsSince('project/src/file.ts', hashes.atom)).toBe(1);
    expect(await fromSubdir.countCommitsSince('project/src/file.ts', hashes.atom)).toBe(1);
  });
});

describe('GitClient.commit hash', () => {
  const HERMETIC_KEYS = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
  ] as const;
  const savedEnv: Partial<Record<(typeof HERMETIC_KEYS)[number], string | undefined>> = {};
  let commitRoot: string;

  /** Stage a fresh change so the next GitClient.commit has something to record. */
  const stage = (file: string): void => {
    writeFileSync(join(commitRoot, file), `${file}\n${Date.now()}\n`);
    git(commitRoot, 'add', '-A');
  };

  const shortHead = (): string => git(commitRoot, 'rev-parse', '--short', 'HEAD').trim();

  beforeAll(() => {
    // GitClient.exec inherits process.env (only cwd is pinned), so the
    // hermetic identity must hold for GitClient-driven commits too.
    for (const key of HERMETIC_KEYS) {
      savedEnv[key] = process.env[key];
      process.env[key] = env[key];
    }
    commitRoot = mkdtempSync(join(tmpdir(), 'lore-git-commit-'));
    git(commitRoot, 'init', '-q', '-b', 'main');
  });

  afterAll(() => {
    for (const key of HERMETIC_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    rmSync(commitRoot, { recursive: true, force: true });
  });

  // Tests run in order: each builds on the history the previous one left.
  it('returns the hash of a root commit ("[main (root-commit) abc1234]")', async () => {
    stage('root.txt');

    const result = await new GitClient(commitRoot).commit('chore: root commit');

    expect(result.hash).not.toBe('');
    expect(result.hash).toBe(shortHead());
  });

  it('returns the hash on a branch whose name contains a dot', async () => {
    git(commitRoot, 'checkout', '-q', '-b', 'release/v0.8.1');
    stage('release.txt');

    const result = await new GitClient(commitRoot).commit('chore: release prep');

    expect(result.hash).not.toBe('');
    expect(result.hash).toBe(shortHead());
  });

  it('returns the hash on a detached HEAD', async () => {
    git(commitRoot, 'checkout', '-q', '--detach');
    stage('detached.txt');

    const result = await new GitClient(commitRoot).commit('chore: detached commit');

    expect(result.hash).not.toBe('');
    expect(result.hash).toBe(shortHead());
  });

  it('returns the rewritten hash after --amend --no-edit', async () => {
    const before = shortHead();
    stage('amended.txt');

    const result = await new GitClient(commitRoot).commit('', { amend: true, noEdit: true });

    expect(result.hash).toBe(shortHead());
    expect(result.hash).not.toBe(before);
  });

  it('records a commit that changes no files with allowEmpty (and git refuses it without)', async () => {
    const client = new GitClient(commitRoot);
    const before = shortHead();

    await expect(client.commit('chore(lore): retire without the flag')).rejects.toThrow();
    expect(shortHead()).toBe(before);

    const result = await client.commit('chore(lore): retire obsolete atoms', { allowEmpty: true });

    expect(result.hash).toBe(shortHead());
    expect(result.hash).not.toBe(before);
    expect(await client.getFilesChanged('HEAD')).toEqual([]);
  });
});

describe('GitClient.log isMerge', () => {
  it('marks merge commits and only them', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'lore-git-client-merge-'));
    try {
      const run = (...args: string[]): string => git(repo, ...args);
      run('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'a.txt'), 'a\n');
      run('add', '-A');
      run('commit', '-q', '-m', 'chore: a');
      run('checkout', '-q', '-b', 'side');
      writeFileSync(join(repo, 'b.txt'), 'b\n');
      run('add', '-A');
      run('commit', '-q', '-m', 'chore: b');
      run('checkout', '-q', 'main');
      run('merge', '-q', '--no-ff', 'side', '-m', 'merge: side');

      const commits = await new GitClient(repo).log(['-3']);

      // Commits share a timestamp, so compare by subject rather than order.
      expect(Object.fromEntries(commits.map((c) => [c.subject, c.isMerge]))).toEqual({
        'merge: side': true,
        'chore: b': false,
        'chore: a': false,
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('GitClient.getFilesChanged', () => {
  it('lists the files a root commit adds', async () => {
    // The harness's .empty-gitconfig is committed with it, so assert containment.
    expect(await new GitClient(root).getFilesChanged(hashes.initial)).toContain('README.md');
  });
});

describe('GitClient.countCommitsSinceBatch', () => {
  it('matches countCommitsSince from both repo root and a subdirectory, supports short hashes, and omits unknown hashes', async () => {
    const fromRoot = new GitClient(root);
    const fromSubdir = new GitClient(join(root, 'project', 'src'));
    const shortAtom = hashes.atom.slice(0, 8);

    const queries = [
      { path: 'project/src/file.ts', sinceCommitHash: hashes.atom },
      { path: 'project/src/other.ts', sinceCommitHash: hashes.atom },
      { path: 'project/src/file.ts', sinceCommitHash: shortAtom },
      { path: 'project/src/file.ts', sinceCommitHash: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
    ];

    const rootCounts = await fromRoot.countCommitsSinceBatch(queries);
    const subdirCounts = await fromSubdir.countCommitsSinceBatch(queries);

    expect(rootCounts.get(driftQueryKey(hashes.atom, 'project/src/file.ts'))).toBe(1);
    expect(rootCounts.get(driftQueryKey(hashes.atom, 'project/src/other.ts'))).toBe(1);
    expect(rootCounts.get(driftQueryKey(shortAtom, 'project/src/file.ts'))).toBe(1);
    expect(rootCounts.has(driftQueryKey('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'project/src/file.ts'))).toBe(false);
    expect(subdirCounts).toEqual(rootCounts);
  });

  it('returns an empty map for empty queries without spawning git', async () => {
    const client = new GitClient(root);
    const counts = await client.countCommitsSinceBatch([]);
    expect(counts.size).toBe(0);
  });
});

describe('GitClient.countCommitsSinceBatch on merged history', () => {
  let mergeRoot: string;
  const ids: Record<string, string> = {};

  function mgit(...args: string[]): string {
    return execFileSync('git', args, { cwd: mergeRoot, env, encoding: 'utf-8' });
  }

  function mcommit(file: string, content: string, message: string): string {
    writeFileSync(join(mergeRoot, file), content);
    mgit('add', '-A');
    mgit('commit', '-q', '-m', message);
    return mgit('rev-parse', 'HEAD').trim();
  }

  beforeAll(() => {
    mergeRoot = mkdtempSync(join(tmpdir(), 'lore-git-merge-'));
    mgit('init', '-q', '-b', 'main');
    ids.base = mcommit('shared.ts', 'base\n', 'chore: base');
    mcommit('other.ts', 'x\n', 'chore: unrelated');

    mgit('checkout', '-q', '-b', 'side');
    ids.side1 = mcommit('shared.ts', 'side\n', 'feat: side change');
    ids.side2 = mcommit('side-only.ts', 's\n', 'feat: side-only file');

    mgit('checkout', '-q', 'main');
    ids.main1 = mcommit('shared.ts', 'main\n', 'feat: main change');
    // Conflicting merge, resolved by hand: the resolution touches shared.ts
    try {
      mgit('merge', '-q', '--no-edit', 'side');
    } catch {
      writeFileSync(join(mergeRoot, 'shared.ts'), 'resolved\n');
      mgit('add', '-A');
      mgit('commit', '-q', '--no-edit');
    }
    ids.after = mcommit('shared.ts', 'after\n', 'feat: after merge');
  });

  afterAll(() => {
    rmSync(mergeRoot, { recursive: true, force: true });
  });

  it('matches countCommitsSince for every (commit, path) pair across both branches', async () => {
    const client = new GitClient(mergeRoot);
    const paths = ['shared.ts', 'other.ts', 'side-only.ts'];
    const queries = Object.values(ids).flatMap((sinceCommitHash) =>
      paths.map((path) => ({ path, sinceCommitHash })),
    );

    const batch = await client.countCommitsSinceBatch(queries);

    for (const query of queries) {
      const expected = await client.countCommitsSince(query.path, query.sinceCommitHash);
      expect({ ...query, count: batch.get(driftQueryKey(query.sinceCommitHash, query.path)) })
        .toEqual({ ...query, count: expected });
    }
  });
});

describe('GitClient under diff.relative = true, run from a subdirectory', () => {
  let relRoot: string;
  const ids: Record<string, string> = {};

  function rgit(...args: string[]): string {
    return execFileSync('git', args, { cwd: relRoot, env, encoding: 'utf-8' });
  }

  function rcommit(file: string, message: string): string {
    const full = join(relRoot, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${message}\n${Date.now()}\n`);
    rgit('add', '-A');
    rgit('commit', '-q', '-m', message);
    return rgit('rev-parse', 'HEAD').trim();
  }

  beforeAll(() => {
    relRoot = mkdtempSync(join(tmpdir(), 'lore-git-relative-'));
    rgit('init', '-q', '-b', 'main');
    ids.initial = rcommit('README.md', 'chore: initial commit');
    ids.atom = rcommit('pkg/a.ts', 'feat: pkg atom\n\nLore-id: aaaa1111');
    ids.outside = rcommit('other/b.ts', 'feat: outside atom\n\nLore-id: bbbb2222');
    // Repository config, as a user would set it; GitClient must override it.
    rgit('config', 'diff.relative', 'true');
  });

  afterAll(() => {
    rmSync(relRoot, { recursive: true, force: true });
  });

  it('log lists repo-relative changed files, including files outside cwd', async () => {
    const client = new GitClient(join(relRoot, 'pkg'));

    const commits = await client.log([], { loreOnly: true });

    expect(commits.map((c) => c.filesChanged)).toEqual([['other/b.ts'], ['pkg/a.ts']]);
  });

  it('countCommitsSinceBatch counts a path outside cwd', async () => {
    const client = new GitClient(join(relRoot, 'pkg'));

    const counts = await client.countCommitsSinceBatch([
      { path: 'other/b.ts', sinceCommitHash: ids.atom },
    ]);

    expect(counts.get(driftQueryKey(ids.atom, 'other/b.ts'))).toBe(1);
  });

  it('countCommitsSince counts a path outside cwd', async () => {
    const client = new GitClient(join(relRoot, 'pkg'));

    expect(await client.countCommitsSince('other/b.ts', ids.atom)).toBe(1);
  });

  it('hasStagedChanges sees a staged file outside cwd', async () => {
    const client = new GitClient(join(relRoot, 'pkg'));
    writeFileSync(join(relRoot, 'other', 'b.ts'), 'changed\n');
    rgit('add', 'other/b.ts');
    try {
      expect(await client.hasStagedChanges()).toBe(true);
    } finally {
      rgit('reset', '-q');
    }
  });

  it('names the git subcommand, not -c, when a guarded command fails', async () => {
    const client = new GitClient(join(relRoot, 'pkg'));

    await expect(client.log(['--not-a-real-option'])).rejects.toThrow(/^git log failed/);
  });
});

describe('GitClient drift counts agree on a five-scenario merge history (#124)', () => {
  let scenarioRoot: string;
  let atomHash: string;
  const expectedDrift: Record<string, number> = {
    'ours.txt': 2, // side change, merge kept main's version
    'theirs.txt': 2, // side change, merge took the side's version
    'same.txt': 2, // identical change on both branches
    'revert.txt': 2, // change then revert on the side branch
    'mixed.txt': 3, // both branches change it, merge resolves to a third version
  };
  const files = Object.keys(expectedDrift);

  function sgit(...args: string[]): string {
    return execFileSync('git', args, { cwd: scenarioRoot, env, encoding: 'utf-8' });
  }

  function writeFiles(contents: Record<string, string>): void {
    for (const [file, content] of Object.entries(contents)) {
      writeFileSync(join(scenarioRoot, file), `${content}\n`);
    }
  }

  function commitAll(message: string): void {
    sgit('add', '-A');
    sgit('commit', '-q', '-m', message);
  }

  beforeAll(() => {
    scenarioRoot = mkdtempSync(join(tmpdir(), 'lore-git-drift-'));
    sgit('init', '-q', '-b', 'main');
    writeFiles(Object.fromEntries(files.map((file) => [file, 'base'])));
    commitAll('chore: base');
    atomHash = sgit('rev-parse', 'HEAD').trim();

    sgit('checkout', '-q', '-b', 'side');
    writeFiles({ 'ours.txt': 'side', 'theirs.txt': 'side', 'same.txt': 'both', 'revert.txt': 'tmp' });
    commitAll('feat: side changes');
    writeFiles({ 'revert.txt': 'base', 'mixed.txt': 'side' });
    commitAll('fix: revert side change, change mixed');

    sgit('checkout', '-q', 'main');
    writeFiles({ 'ours.txt': 'main', 'theirs.txt': 'main', 'same.txt': 'both', 'mixed.txt': 'main' });
    commitAll('feat: main changes');

    try {
      sgit('merge', '-q', '--no-edit', 'side');
    } catch {
      // Conflicts are expected; resolve each scenario by hand.
    }
    writeFiles({ 'ours.txt': 'main', 'theirs.txt': 'side', 'mixed.txt': 'merged' });
    commitAll('merge: side into main');
  });

  afterAll(() => {
    rmSync(scenarioRoot, { recursive: true, force: true });
  });

  it('counts the same drift per file in the batch pass and the per-file fallback', async () => {
    const client = new GitClient(scenarioRoot);
    const batch = await client.countCommitsSinceBatch(
      files.map((path) => ({ path, sinceCommitHash: atomHash })),
    );

    for (const file of files) {
      const fallback = await client.countCommitsSince(file, atomHash);
      const batchCount = batch.get(driftQueryKey(atomHash, file));
      expect({ file, batchCount, fallback }).toEqual({
        file,
        batchCount: expectedDrift[file],
        fallback: expectedDrift[file],
      });
    }
  });

  it('counts the same drift from a subdirectory of the repository', async () => {
    mkdirSync(join(scenarioRoot, 'nested'), { recursive: true });
    const fromSubdir = new GitClient(join(scenarioRoot, 'nested'));

    for (const file of files) {
      expect(await fromSubdir.countCommitsSince(file, atomHash)).toBe(expectedDrift[file]);
    }
  });
});
