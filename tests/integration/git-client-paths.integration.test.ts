import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { GitClient } from '../../src/services/git-client.js';
import { driftQueryKey } from '../../src/interfaces/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { SupersessionResolver } from '../../src/services/supersession-resolver.js';
import { PathResolver } from '../../src/services/path-resolver.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { registerLogCommand } from '../../src/commands/log.js';

/**
 * Real-git tests for file names git would C-quote under its default
 * core.quotePath = true (issue #134): non-ASCII bytes, a tab, a double quote,
 * plus glob characters, which per-file drift must match literally.
 * GitClient must store and compare the real names. A space is never quoted
 * and guards the parser against trimming.
 */

const IS_WINDOWS = process.platform === 'win32';
const PORTABLE_NAMES = ['café.ts', 'a b.ts', '[x].ts'];
// Windows file systems reject control characters and double quotes in names.
const POSIX_ONLY_NAMES = ['tab\there.ts', 'q"uote.ts', 'new\nline.ts'];
const NAMES = IS_WINDOWS ? PORTABLE_NAMES : [...PORTABLE_NAMES, ...POSIX_ONLY_NAMES];

let root: string;
let configDir: string;
let env: NodeJS.ProcessEnv;
const hashes: Record<string, string> = {};

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function commitAll(message: string): string {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

async function runLogJson(argv: readonly string[]): Promise<Array<{ lore_id: string; files_changed: string[] }>> {
  const gitClient = new GitClient(root);
  const formatter = new JsonFormatter();
  const program = new Command();
  program.exitOverride();
  registerLogCommand(program, {
    atomRepository: new AtomRepository(gitClient, new TrailerParser()),
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    gitClient,
    getFormatter: () => formatter,
  });
  const outputs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', 'log', ...argv]);
  } finally {
    console.log = origLog;
  }
  return (JSON.parse(outputs.join('\n')) as { results: Array<{ lore_id: string; files_changed: string[] }> }).results;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-paths-'));
  configDir = mkdtempSync(join(tmpdir(), 'lore-paths-config-'));
  const emptyConfig = join(configDir, '.gitconfig');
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
  git('init', '-q', '-b', 'main');
  for (const name of NAMES) {
    writeFileSync(join(root, name), 'one\ntwo\n');
  }
  hashes.root = commitAll('feat: add files\n\nLore-id: aaaa1111\nConstraint: keep names');
  for (const name of NAMES) {
    appendFileSync(join(root, name), 'three\n');
  }
  hashes.second = commitAll('feat: grow files\n\nLore-id: bbbb2222');
  for (const name of NAMES) {
    appendFileSync(join(root, name), 'four\n');
  }
  hashes.third = commitAll('chore: grow files again');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

const sorted = (paths: Iterable<string>): string[] => [...paths].sort();

describe('GitClient path listings with names git would quote (#134)', () => {
  it('stores real names in filesChanged on a range log', async () => {
    const commits = await new GitClient(root).log([], { loreOnly: true });

    expect(commits.map((c) => sorted(c.filesChanged))).toEqual([sorted(NAMES), sorted(NAMES)]);
  });

  it.each(NAMES)('finds commits on %j and lists real names for a path query', async (name) => {
    const commits = await new GitClient(root).log(['--', name], { loreOnly: true });

    expect(commits.map((c) => c.hash)).toEqual([hashes.second, hashes.root]);
    expect(sorted(commits[0].filesChanged)).toEqual(sorted(NAMES));
  });

  it('stores real names in filesChanged on a line-range query (by-hash listing)', async () => {
    const commits = await new GitClient(root).log(['-L', '1,1:café.ts'], { loreOnly: true });

    expect(commits.map((c) => c.hash)).toEqual([hashes.root]);
    expect(sorted(commits[0].filesChanged)).toEqual(sorted(NAMES));
  });

  it('lists real names from getFilesChanged and listHeadFiles', async () => {
    const client = new GitClient(root);

    expect(sorted(await client.getFilesChanged(hashes.root))).toEqual(sorted(NAMES));
    expect(sorted(await client.listHeadFiles())).toEqual(sorted(NAMES));
  });

  it.each(NAMES)('counts drift on %j per file exactly as the batch does', async (name) => {
    const client = new GitClient(root);

    const perFile = await client.countCommitsSince(name, hashes.root);
    const batch = await client.countCommitsSinceBatch([{ path: name, sinceCommitHash: hashes.root }]);

    expect(perFile).toBe(2);
    expect(batch.get(driftQueryKey(hashes.root, name))).toBe(perFile);
  });

  it('shows the real names in lore log JSON output', async () => {
    const results = await runLogJson([]);

    expect(results.map((r) => r.lore_id)).toEqual(['bbbb2222', 'aaaa1111']);
    expect(results[1].files_changed).toContain('café.ts');
    expect(sorted(results[1].files_changed)).toEqual(sorted(NAMES));
  });
});
