import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { GitClient } from '../../src/services/git-client.js';
import { GitError } from '../../src/util/errors.js';

/**
 * An unborn HEAD (a branch with no commits: fresh `git init`, or
 * `git checkout --orphan`) names an empty history. Runs the real git binary
 * and the built CLI (dist/main.js) against throwaway repositories: implicit
 * HEAD queries return no commits, explicit revisions keep failing with a
 * hint, and real corruption still raises GitError.
 */

const DIST_MAIN = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
const UNBORN_HINT = 'The current branch has no commits yet.';
const MISSING_OBJECT = 'deadbeef'.repeat(5);
const ATOM_MESSAGE = 'feat: first atom\n\nLore-id: aaaa1111\nConstraint: keep it small';

let root: string;
let env: NodeJS.ProcessEnv;
let savedEnv: Record<string, string | undefined>;
let repoCounter = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf-8' });
}

/** A fresh repository on `main` with an untracked `src/x.ts`. */
function freshRepo(): string {
  repoCounter += 1;
  const repo = join(root, `repo-${repoCounter}`);
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'src', 'x.ts'), 'export const x = 1;\n');
  return repo;
}

/** A repository whose `main` holds one Lore atom touching `src/x.ts`. */
function bornRepo(): string {
  const repo = freshRepo();
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', ATOM_MESSAGE);
  return repo;
}

function lore(cwd: string, ...args: string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(process.execPath, [DIST_MAIN, ...args], { cwd, env, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

beforeAll(() => {
  if (!existsSync(DIST_MAIN)) {
    throw new Error(`${DIST_MAIN} is missing: run npm run build before the tests`);
  }
  root = mkdtempSync(join(tmpdir(), 'lore-unborn-head-'));
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const loreShim = join(binDir, 'lore');
  writeFileSync(loreShim, `#!/bin/sh\nexec "${process.execPath}" "${DIST_MAIN}" "$@"\n`);
  chmodSync(loreShim, 0o755);

  // Isolate from the developer's global config (signing, hooks, templates).
  const emptyConfig = join(root, 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  env = {
    ...process.env,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Lore Test',
    GIT_AUTHOR_EMAIL: 'lore@example.com',
    GIT_COMMITTER_NAME: 'Lore Test',
    GIT_COMMITTER_EMAIL: 'lore@example.com',
    LORE_NO_UPDATE_CHECK: '1',
  };
  // GitClient inherits process.env.
  savedEnv = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe('GitClient on a fresh repository (unborn main)', () => {
  let client: GitClient;

  beforeAll(() => {
    client = new GitClient(freshRepo());
  });

  it('reports HEAD as unborn', async () => {
    expect(await client.isHeadUnborn()).toBe(true);
  });

  it.each<[string, readonly string[], Parameters<GitClient['log']>[1]]>([
    ['no args', [], undefined],
    ['-1', ['-1'], undefined],
    ['stuck options', ['--max-count=3', '--since=2020-01-01', '--author=lore@example.com'], undefined],
    ['-L line range', ['-L', '1,1:src/x.ts'], undefined],
    ['--follow', ['--follow', '--', 'src/x.ts'], undefined],
    ['a pathspec', ['--', 'src/x.ts'], { loreOnly: true }],
    ['the supersession walk', [], { loreOnly: true, supersedesOnly: true, skipFilesChanged: true }],
    ['a scope query', [], { loreOnly: true, scope: 'cli' }],
  ])('log with %s returns no commits', async (_label, args, options) => {
    expect(await client.log(args, options)).toEqual([]);
  });

  it('log --all succeeds with no commits (git itself has nothing to walk)', async () => {
    expect(await client.log(['--all'], { loreOnly: true })).toEqual([]);
  });

  it('blame returns no lines', async () => {
    expect(await client.blame('src/x.ts', 1, 1)).toEqual([]);
    expect(await client.blame('src/x.ts', 1, -1)).toEqual([]);
  });

  it.each([['main..HEAD'], [MISSING_OBJECT]])('log %s still fails, with the unborn hint', async (revision) => {
    const error = await rejection(client.log([revision]));
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).message).toMatch(/^git log failed: /);
    expect((error as GitError).message.endsWith(`\n${UNBORN_HINT}`)).toBe(true);
  });
});

describe('GitClient on an orphan branch of a repository with history', () => {
  let client: GitClient;

  beforeAll(() => {
    const repo = bornRepo();
    git(repo, 'checkout', '-q', '--orphan', 'fresh');
    client = new GitClient(repo);
  });

  it('reports HEAD as unborn', async () => {
    expect(await client.isHeadUnborn()).toBe(true);
  });

  it('answers implicit-HEAD queries with no commits', async () => {
    expect(await client.log([], { loreOnly: true })).toEqual([]);
    expect(await client.blame('src/x.ts', 1, 1)).toEqual([]);
  });

  it('still reads other branches through explicit revisions', async () => {
    const viaAll = await client.log(['--all'], { loreOnly: true });
    const viaMain = await client.log(['main']);
    expect(viaAll.map((commit) => commit.subject)).toEqual(['feat: first atom']);
    expect(viaMain.map((commit) => commit.subject)).toEqual(['feat: first atom']);
    expect(viaAll[0].filesChanged).toEqual(['src/x.ts']);
  });
});

describe('GitClient when HEAD is not unborn', () => {
  it('is false for a born HEAD', async () => {
    const client = new GitClient(bornRepo());
    expect(await client.isHeadUnborn()).toBe(false);
    expect(await client.log([])).toHaveLength(1);
  });

  it('is false for a detached born HEAD', async () => {
    const repo = bornRepo();
    git(repo, 'checkout', '-q', '--detach');
    const client = new GitClient(repo);
    expect(await client.isHeadUnborn()).toBe(false);
    expect(await client.log([])).toHaveLength(1);
  });

  it('is false for a corrupt branch ref (ref exists, object missing), and log still fails', async () => {
    const repo = freshRepo();
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), `${MISSING_OBJECT}\n`);
    const client = new GitClient(repo);

    expect(await client.isHeadUnborn()).toBe(false);
    const logError = await rejection(client.log([]));
    expect(logError).toBeInstanceOf(GitError);
    expect((logError as GitError).message).not.toContain(UNBORN_HINT);
    expect(await rejection(client.blame('src/x.ts', 1, 1))).toBeInstanceOf(GitError);
  });

  it('is false outside a repository, and log still fails', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'lore-unborn-not-a-repo-'));
    try {
      const client = new GitClient(outside);
      expect(await client.isHeadUnborn()).toBe(false);
      expect(await rejection(client.log([]))).toBeInstanceOf(GitError);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('treats a branch that is a dangling symref as unborn, as git does', async () => {
    // git resolves HEAD -> main -> missing and itself reports
    // "your current branch 'missing' does not have any commits yet".
    const repo = freshRepo();
    git(repo, 'symbolic-ref', 'refs/heads/main', 'refs/heads/missing');
    const client = new GitClient(repo);

    expect(await client.isHeadUnborn()).toBe(true);
    expect(await client.log([])).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('lore CLI on an unborn HEAD', () => {
  describe.each([
    ['a fresh repository', (): string => freshRepo()],
    [
      'an orphan branch',
      (): string => {
        const repo = bornRepo();
        git(repo, 'checkout', '-q', '--orphan', 'fresh');
        return repo;
      },
    ],
  ])('%s', (_label, makeRepo) => {
    let repo: string;

    beforeAll(() => {
      repo = makeRepo();
      expect(lore(repo, 'init').status).toBe(0);
    });

    it('context --compact --json returns an empty results document', () => {
      const result = lore(repo, 'context', 'src/x.ts', '--only', 'constraint,rejected,directive', '--compact', '--json');
      expect(result.status).toBe(0);
      const document = JSON.parse(result.stdout);
      expect(document.results).toEqual([]);
      expect(document.meta.total_atoms).toBe(0);
    });

    it('log --json prints results, not the error envelope', () => {
      const result = lore(repo, 'log', '--json');
      expect(result.status).toBe(0);
      const document = JSON.parse(result.stdout);
      expect(document.error).toBeUndefined();
      expect(document.results).toEqual([]);
    });

    it('why --json returns an empty result', () => {
      const result = lore(repo, 'why', 'src/x.ts:1', '--json');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).results).toEqual([]);
    });

    it.each([
      [['constraints', 'src/x.ts']],
      [['context', 'src/x.ts:1-1']],
      [['context', 'src/x.ts', '--follow-renames']],
      [['coverage', 'src/x.ts']],
      [['search', '--text', 'foo']],
      [['log']],
      [['stale']],
      [['why', 'src/x.ts:1']],
    ])('%j exits 0', (args) => {
      const result = lore(repo, ...args);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    });

    it.each([[[]], [['--last', '3']]])('validate %j checks 0 commits and exits 0', (args) => {
      const result = lore(repo, 'validate', ...args);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('0 commits checked, all valid');
    });

    it('validate --from <missing ref> exits 2 with the unborn hint', () => {
      const result = lore(repo, 'validate', '--from', 'HEAD~1');
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(UNBORN_HINT);
    });

    it('doctor reports the INFO check and exits 0', () => {
      const result = lore(repo, 'doctor', '--json');
      expect(result.status).toBe(0);
      const checks = JSON.parse(result.stdout).checks as { name: string; status: string }[];
      expect(checks.filter((check) => check.name === 'Atom retrieval')).toEqual([
        expect.objectContaining({ status: 'info' }),
      ]);
    });
  });

  it('doctor --all on an orphan branch still scans the other branch for duplicate Lore-ids', () => {
    const repo = bornRepo();
    git(repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'src', 'y.ts'), 'export const y = 1;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: duplicate id\n\nLore-id: aaaa1111');
    git(repo, 'checkout', '-q', '--orphan', 'fresh');

    const result = lore(repo, 'doctor', '--all', '--json');
    const checks = JSON.parse(result.stdout).checks as { name: string; status: string }[];
    expect(checks.find((check) => check.name === 'Atom retrieval')?.status).toBe('info');
    expect(checks.find((check) => check.name === 'Lore-id uniqueness (all refs)')?.status).toBe('warning');
    expect(result.status).toBe(0);
  });

  describe('commit-msg hook on the first commit', () => {
    let repo: string;

    beforeAll(() => {
      repo = freshRepo();
      expect(lore(repo, 'hooks', 'install').status).toBe(0);
      git(repo, 'add', '-A');
    });

    const commitWithMessage = (message: string): { readonly status: number | null; readonly output: string } => {
      const result = spawnSync('git', ['commit', '-q', '-m', message], { cwd: repo, env, encoding: 'utf-8' });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };

    it('blocks an invalid first commit', () => {
      const result = commitWithMessage('feat: bad id\n\nLore-id: zz');
      expect(result.status).not.toBe(0);
      expect(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repo, env }).status).not.toBe(0);
    });

    it('accepts a valid first commit', () => {
      const result = commitWithMessage(ATOM_MESSAGE);
      expect(result.status).toBe(0);
      expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('feat: first atom');
    });
  });

  it('lore commit makes the first commit and context then finds its atom', () => {
    const repo = freshRepo();
    git(repo, 'add', '-A');
    const commit = spawnSync(process.execPath, [DIST_MAIN, 'commit'], {
      cwd: repo,
      env,
      encoding: 'utf-8',
      input: JSON.stringify({ intent: 'feat: first lore commit', trailers: { Constraint: ['first constraint'] } }),
    });
    expect(commit.status).toBe(0);

    const result = lore(repo, 'context', 'src/x.ts', '--json');
    expect(result.status).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document.results).toHaveLength(1);
    expect(document.results[0].intent).toBe('feat: first lore commit');
  });
});
