import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitClient } from '../../src/services/git-client.js';

/**
 * Real-git tests for GitClient.log with `--follow` in the args (issue #108).
 * git's --follow needs exactly one pathspec and rejects --full-diff, and it
 * tracks a rename only on commits that survive --grep and --author, so these
 * behaviours can only be asserted against the real binary.
 */

let env: NodeJS.ProcessEnv;
const roots: string[] = [];

function git(
  cwd: string,
  args: readonly string[],
  input?: string,
  extraEnv: NodeJS.ProcessEnv = {},
): string {
  return execFileSync('git', args as string[], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf-8', input });
}

function makeRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  return root;
}

function commitFiles(root: string, files: Record<string, string>, message: string): string {
  for (const [file, content] of Object.entries(files)) {
    const full = join(root, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

beforeAll(() => {
  const emptyConfig = join(mkdtempSync(join(tmpdir(), 'lore-follow-config-')), '.gitconfig');
  roots.push(dirname(emptyConfig));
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
});

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('GitClient.log with --follow', () => {
  let root: string;
  const hashes: Record<string, string> = {};

  beforeAll(() => {
    root = makeRepo('lore-follow-');
    hashes.original = commitFiles(
      root,
      { 'src/app.js': 'one\ntwo\nthree\nfour\nfive\n', 'src/util.js': 'util\n' },
      'feat(api): original atom\n\nLore-id: aaaa1111\nConstraint: keep app small',
    );
    git(root, ['mv', 'src/app.js', 'src/main.js']);
    // A plain rename commit without a Lore-id, by another author: neither the
    // Lore-id pre-filter nor --author may stop git from seeing it.
    git(root, ['commit', '-q', '-m', 'chore: rename app to main'], undefined, {
      GIT_AUTHOR_NAME: 'Other',
      GIT_AUTHOR_EMAIL: 'other@example.com',
    });
    hashes.renamed = commitFiles(
      root,
      { 'src/main.js': 'one\ntwo\nthree\nfour\nfive\nsix\n' },
      'feat(web): edit after rename\n\nLore-id: bbbb2222',
    );
  });

  it('finds atoms recorded under the earlier name through a rename commit without a Lore-id', async () => {
    const commits = await new GitClient(root).log(['--follow', '--', 'src/main.js'], { loreOnly: true });

    expect(commits.map((c) => c.hash)).toEqual([hashes.renamed, hashes.original]);
  });

  it('lists every file each commit changed, including the pre-rename path and its siblings', async () => {
    const commits = await new GitClient(root).log(['--follow', '--', 'src/main.js'], { loreOnly: true });
    const filesByHash = new Map(commits.map((c) => [c.hash, c.filesChanged]));

    expect(filesByHash.get(hashes.original)).toEqual(['src/app.js', 'src/util.js']);
    expect(filesByHash.get(hashes.renamed)).toEqual(['src/main.js']);
  });

  it('still drops commits without a Lore-id line when loreOnly is set', async () => {
    const commits = await new GitClient(root).log(['--follow', '--', 'src/main.js'], { loreOnly: true });

    expect(commits.map((c) => c.subject)).not.toContain('chore: rename app to main');
  });

  it('returns the rename commit too without loreOnly', async () => {
    const commits = await new GitClient(root).log(['--follow', '--', 'src/main.js']);

    expect(commits.map((c) => c.subject)).toContain('chore: rename app to main');
  });

  it('keeps following past a rename commit by another author under --author', async () => {
    const commits = await new GitClient(root).log(
      ['--author=lore@example.com', '--follow', '--', 'src/main.js'],
      { loreOnly: true },
    );

    expect(commits.map((c) => c.hash)).toEqual([hashes.renamed, hashes.original]);
  });

  it('still applies --author to the commits it returns', async () => {
    const commits = await new GitClient(root).log(['--author=other@example.com', '--follow', '--', 'src/main.js']);

    expect(commits.map((c) => c.subject)).toEqual(['chore: rename app to main']);
  });

  it.each([
    [['--max-count=2']],
    [['-n', '2']],
    [['-n2']],
  ])('counts %j among the commits that pass the filters, not the rename commit', async (maxCount) => {
    const commits = await new GitClient(root).log(
      [...maxCount, '--follow', '--', 'src/main.js'],
      { loreOnly: true },
    );

    expect(commits.map((c) => c.hash)).toEqual([hashes.renamed, hashes.original]);
  });

  it('applies the scope pre-filter, case-insensitively', async () => {
    const commits = await new GitClient(root).log(
      ['--follow', '--', 'src/main.js'],
      { loreOnly: true, scope: 'API' },
    );

    expect(commits.map((c) => c.hash)).toEqual([hashes.original]);
  });

  it('stops at the rename without --follow', async () => {
    const commits = await new GitClient(root).log(['--', 'src/main.js'], { loreOnly: true });

    expect(commits.map((c) => c.hash)).toEqual([hashes.renamed]);
  });
});

describe('GitClient.log --follow file listing in chunks', () => {
  const COMMIT_COUNT = 1001;
  let root: string;

  beforeAll(() => {
    root = makeRepo('lore-follow-chunks-');
    // fast-import writes a long single-file history in one process.
    const commands: string[] = [];
    for (let index = 1; index <= COMMIT_COUNT; index += 1) {
      const message = `feat: change ${index}\n\nLore-id: ${index.toString(16).padStart(8, '0')}\n`;
      const content = `${index}\n`;
      commands.push(
        'commit refs/heads/main',
        `committer Lore Test <lore@example.com> ${1700000000 + index} +0000`,
        `data ${Buffer.byteLength(message)}`,
        message,
        `M 100644 inline big.txt`,
        `data ${Buffer.byteLength(content)}`,
        content,
      );
    }
    git(root, ['fast-import', '--quiet'], `${commands.join('\n')}\n`);
    git(root, ['checkout', '-q', 'main']);
  });

  it('merges the file lists of every chunk (more than two chunks of hashes)', async () => {
    const commits = await new GitClient(root).log(['--follow', '--', 'big.txt'], { loreOnly: true });

    expect(commits).toHaveLength(COMMIT_COUNT);
    expect(commits.every((c) => c.filesChanged.length === 1 && c.filesChanged[0] === 'big.txt')).toBe(true);
  });
});

describe('GitClient.getHeadPathType', () => {
  let root: string;

  beforeAll(() => {
    root = makeRepo('lore-head-type-');
    commitFiles(
      root,
      { 'src/services/a.ts': 'a\n', 'src/[x].ts': 'x\n', 'src/only/one.ts': '1\n', 'README.md': 'readme\n' },
      'chore: initial',
    );
  });

  it.each([
    ['src/services/a.ts', 'blob'],
    ['src/services', 'tree'],
    ['src/missing.ts', null],
    ['src/[x].ts', 'blob'],
    ['src/*.ts', null],
    ['.', 'tree'],
  ])('reports %s as %s from the repository root', async (path, expected) => {
    expect(await new GitClient(root).getHeadPathType(path)).toBe(expected);
  });

  it('resolves relative paths against a subdirectory cwd', async () => {
    const client = new GitClient(join(root, 'src'));

    expect(await client.getHeadPathType('services')).toBe('tree');
    expect(await client.getHeadPathType('services/a.ts')).toBe('blob');
    expect(await client.getHeadPathType('../README.md')).toBe('blob');
    expect(await client.getHeadPathType('..')).toBe('tree');
  });

  it('reports a directory holding a single file as a tree, also as "." from inside it', async () => {
    expect(await new GitClient(root).getHeadPathType('src/only')).toBe('tree');
    expect(await new GitClient(join(root, 'src', 'only')).getHeadPathType('.')).toBe('tree');
  });

  it('accepts absolute paths, also through a symlinked spelling of the repository', async () => {
    const client = new GitClient(join(root, 'src'));
    const realRoot = realpathSync(root);
    const otherSpelling = realRoot === root ? join(root, 'src', '..') : root;

    expect(await client.getHeadPathType(join(realRoot, 'src', 'services'))).toBe('tree');
    expect(await client.getHeadPathType(join(otherSpelling, 'src', 'services'))).toBe('tree');
  });

  it('returns null on an unborn HEAD', async () => {
    const unborn = makeRepo('lore-head-type-unborn-');

    expect(await new GitClient(unborn).getHeadPathType('anything')).toBeNull();
  });
});
