import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { SupersessionResolver } from '../../src/services/supersession-resolver.js';
import { PathResolver } from '../../src/services/path-resolver.js';
import { SearchFilter } from '../../src/services/search-filter.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';
import { registerConstraintsCommand } from '../../src/commands/constraints.js';
import { registerSearchCommand } from '../../src/commands/search.js';
import { registerLogCommand } from '../../src/commands/log.js';
import { registerWhyCommand } from '../../src/commands/why.js';

/**
 * Issue #123: two atoms supersede the same atom, and every command must
 * report the same `superseded_by`, the earliest superseder by author date.
 */

let baseEnv: NodeJS.ProcessEnv;
const repoRoots: string[] = [];

interface ResultRow {
  readonly lore_id: string;
  readonly superseded_by: string | null;
}

interface CommitSpec {
  readonly file: string;
  readonly content: string;
  readonly message: string;
  readonly authorDate: string;
  readonly committerDate?: string;
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  execFileSync('git', args, { cwd, env, encoding: 'utf-8' });
}

function createRepo(prefix: string, commits: readonly CommitSpec[]): string {
  const repoRoot = mkdtempSync(join(tmpdir(), prefix));
  repoRoots.push(repoRoot);
  git(repoRoot, baseEnv, 'init', '-q', '-b', 'main');
  for (const spec of commits) {
    const env = {
      ...baseEnv,
      GIT_AUTHOR_DATE: spec.authorDate,
      GIT_COMMITTER_DATE: spec.committerDate ?? spec.authorDate,
    };
    writeFileSync(join(repoRoot, spec.file), spec.content);
    git(repoRoot, env, 'add', '-A');
    git(repoRoot, env, 'commit', '-q', '-m', spec.message);
  }
  return repoRoot;
}

async function runCli(repoRoot: string, argv: string[]): Promise<{ results: ResultRow[] }> {
  const gitClient = new GitClient(repoRoot);
  const atomRepository = new AtomRepository(gitClient, new TrailerParser());
  const supersessionResolver = new SupersessionResolver();
  const pathResolver = new PathResolver();
  const formatter = new JsonFormatter();
  const getFormatter = () => formatter;

  const program = new Command();
  program.exitOverride();
  registerConstraintsCommand(program, {
    atomRepository,
    supersessionResolver,
    pathResolver,
    getFormatter,
    config: DEFAULT_CONFIG,
  });
  registerSearchCommand(program, {
    atomRepository,
    supersessionResolver,
    searchFilter: new SearchFilter(),
    getFormatter,
  });
  registerLogCommand(program, { atomRepository, supersessionResolver, getFormatter });
  registerWhyCommand(program, {
    atomRepository,
    supersessionResolver,
    gitClient,
    pathResolver,
    getFormatter,
  });

  const outputs: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', ...argv]);
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(outputs.join('\n')) as { results: ResultRow[] };
}

beforeAll(() => {
  const configDir = mkdtempSync(join(tmpdir(), 'lore-superseded-by-config-'));
  repoRoots.push(configDir);
  const emptyConfig = join(configDir, '.empty-gitconfig');
  writeFileSync(emptyConfig, '');
  baseEnv = {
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
  for (const repoRoot of repoRoots) {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

function supersededByOf(results: readonly ResultRow[], loreId: string): string | null | undefined {
  return results.find((row) => row.lore_id === loreId)?.superseded_by;
}

/**
 * - aaaaaaaa (Jan, touches a.ts): the superseded atom
 * - 11111111 (Feb, touches a.ts): Supersedes aaaaaaaa
 * - 22222222 (Mar, touches only b.ts): Supersedes aaaaaaaa
 */
describe('superseded_by is the same in every command (#123)', () => {
  let repoRoot: string;

  beforeAll(() => {
    repoRoot = createRepo('lore-superseded-by-', [
      {
        file: 'a.ts',
        content: 'export const a = 1;\n',
        message: 'feat: original rule\n\nLore-id: aaaaaaaa\nConstraint: a stays 1',
        authorDate: '2026-01-15T10:00:00Z',
      },
      {
        file: 'a.ts',
        content: 'export const a = 1;\nexport const x = 2;\n',
        message: 'feat: replace rule on a.ts\n\nLore-id: 11111111\nConstraint: a may change\nSupersedes: aaaaaaaa',
        authorDate: '2026-02-15T10:00:00Z',
      },
      {
        file: 'b.ts',
        content: 'export const b = 1;\n',
        message: 'feat: replace rule from b.ts\n\nLore-id: 22222222\nConstraint: b owns the rule\nSupersedes: aaaaaaaa',
        authorDate: '2026-03-15T10:00:00Z',
      },
    ]);
  });

  it.each([
    ['log', ['log']],
    ['log a.ts', ['log', 'a.ts']],
    ['why a.ts:1', ['why', 'a.ts:1']],
    ['constraints a.ts --all', ['constraints', 'a.ts', '--all']],
    ['search --all', ['search', '--all']],
    ['search --all --until', ['search', '--all', '--until', '2026-02-01']],
  ])('%s reports the earliest superseder', async (_label, argv) => {
    const { results } = await runCli(repoRoot, argv);

    expect(supersededByOf(results, 'aaaaaaaa')).toBe('11111111');
  });
});

/**
 * Author and committer dates disagree, as after a rebase. The walk order
 * (committer date) puts 33333333 first, but 44444444 was authored earlier.
 *
 * - aaaaaaaa (author Jan, committer Jan, touches a.ts): the superseded atom
 * - 33333333 (author Mar, committer Feb, touches a.ts): Supersedes aaaaaaaa
 * - 44444444 (author Feb, committer Apr, touches only b.ts): Supersedes aaaaaaaa
 */
describe('superseded_by follows the author date when committer dates differ', () => {
  let repoRoot: string;

  beforeAll(() => {
    repoRoot = createRepo('lore-superseded-by-rebased-', [
      {
        file: 'a.ts',
        content: 'export const a = 1;\n',
        message: 'feat: original rule\n\nLore-id: aaaaaaaa\nConstraint: a stays 1',
        authorDate: '2026-01-15T10:00:00Z',
      },
      {
        file: 'a.ts',
        content: 'export const a = 1;\nexport const x = 2;\n',
        message: 'feat: replace rule on a.ts\n\nLore-id: 33333333\nSupersedes: aaaaaaaa',
        authorDate: '2026-03-15T10:00:00Z',
        committerDate: '2026-02-15T10:00:00Z',
      },
      {
        file: 'b.ts',
        content: 'export const b = 1;\n',
        message: 'feat: replace rule from b.ts\n\nLore-id: 44444444\nSupersedes: aaaaaaaa',
        authorDate: '2026-02-01T10:00:00Z',
        committerDate: '2026-04-15T10:00:00Z',
      },
    ]);
  });

  it.each([
    ['log', ['log']],
    ['log a.ts', ['log', 'a.ts']],
    ['search --all', ['search', '--all']],
  ])('%s reports the superseder with the earliest author date', async (_label, argv) => {
    const { results } = await runCli(repoRoot, argv);

    expect(supersededByOf(results, 'aaaaaaaa')).toBe('44444444');
  });
});
