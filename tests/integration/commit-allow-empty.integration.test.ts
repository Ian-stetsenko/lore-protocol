import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { registerCommitCommand } from '../../src/commands/commit.js';
import { registerConstraintsCommand } from '../../src/commands/constraints.js';
import { registerContextCommand } from '../../src/commands/context.js';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { SupersessionResolver } from '../../src/services/supersession-resolver.js';
import { PathResolver } from '../../src/services/path-resolver.js';
import { CommitBuilder } from '../../src/services/commit-builder.js';
import { LoreIdGenerator } from '../../src/services/lore-id-generator.js';
import { CommitInputResolver } from '../../src/services/commit-input-resolver.js';
import { HeadLoreIdReader } from '../../src/services/head-lore-id-reader.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';
import { NoStagedChangesError } from '../../src/util/errors.js';
import type { IPrompt } from '../../src/interfaces/prompt.js';

/**
 * Real-git story for #108: an atom on src/app.js is retired by a
 * `lore commit --allow-empty --supersedes <id>` that changes no files.
 * Supersession resolves HEAD-wide, so the path query stops listing the atom,
 * and `--all` names the retirement commit as its superseder.
 */
const ATOM_ID = 'aaaa1111';
const HERMETIC_KEYS = [
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
] as const;

/** Flags mode never prompts; the resolver constructor still needs a prompt. */
const noopPrompt: IPrompt = {
  askText: async () => '',
  askMultiline: async () => '',
  askChoice: async <T extends string>(_message: string, choices: readonly T[]): Promise<T> => choices[0],
  askConfirm: async () => false,
  close: () => {},
};

let root: string;
const savedEnv: Partial<Record<(typeof HERMETIC_KEYS)[number], string | undefined>> = {};

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf-8' });
}

function commitFile(file: string, content: string, message: string): void {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

/** Run one lore command in-process with real services; returns its JSON stdout. */
async function runLore(argv: readonly string[]): Promise<Record<string, unknown>> {
  const gitClient = new GitClient(root);
  const trailerParser = new TrailerParser();
  const atomRepository = new AtomRepository(gitClient, trailerParser);
  const formatter = new JsonFormatter();
  const getFormatter = () => formatter;
  const pathDeps = {
    atomRepository,
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    getFormatter,
    config: DEFAULT_CONFIG,
  };

  const program = new Command();
  program.exitOverride();
  registerContextCommand(program, pathDeps);
  registerConstraintsCommand(program, pathDeps);
  registerCommitCommand(program, {
    commitBuilder: new CommitBuilder(trailerParser, new LoreIdGenerator(), DEFAULT_CONFIG),
    gitClient,
    getFormatter,
    commitInputResolver: new CommitInputResolver(noopPrompt),
    headLoreIdReader: new HeadLoreIdReader(gitClient, trailerParser),
    atomRepository,
  });

  const outputs: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', ...argv]);
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(outputs.join('\n')) as Record<string, unknown>;
}

function resultIds(document: Record<string, unknown>): string[] {
  return (document.results as Array<{ lore_id: string }>).map((row) => row.lore_id);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-commit-allow-empty-'));
  const emptyConfig = join(root, '.empty-gitconfig');
  writeFileSync(emptyConfig, '');
  // GitClient inherits process.env, so lore-driven commits need the same
  // hermetic identity as the seeding git calls.
  for (const key of HERMETIC_KEYS) {
    savedEnv[key] = process.env[key];
  }
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Lore Test',
    GIT_AUTHOR_EMAIL: 'lore@example.com',
    GIT_COMMITTER_NAME: 'Lore Test',
    GIT_COMMITTER_EMAIL: 'lore@example.com',
  });
  git('init', '-q', '-b', 'main');
  commitFile(
    'src/app.js',
    'export const mode = "monolithic";\n',
    `feat: monolithic app\n\nLore-id: ${ATOM_ID}\nConstraint: app must stay monolithic\nConfidence: high`,
  );
});

afterAll(() => {
  for (const key of HERMETIC_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe('lore commit --allow-empty retires atoms (real git)', () => {
  it('refuses the retirement without --allow-empty when nothing is staged', async () => {
    await expect(
      runLore(['commit', '--intent', 'chore(lore): retire monolith rule', '--supersedes', ATOM_ID]),
    ).rejects.toBeInstanceOf(NoStagedChangesError);
    expect(resultIds(await runLore(['constraints', 'src/app.js']))).toEqual([ATOM_ID]);
  });

  it('records a file-less retirement that hides the atom from path queries', async () => {
    const headBefore = git('rev-parse', 'HEAD').trim();

    const success = await runLore([
      'commit', '--allow-empty', '--intent', 'chore(lore): retire monolith rule', '--supersedes', ATOM_ID,
    ]);

    expect(success.warnings).toEqual([]);
    expect(git('rev-parse', 'HEAD~1').trim()).toBe(headBefore);
    expect(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim()).toBe('');
    const retirementId = /^Lore-id: ([0-9a-f]{8})$/m.exec(git('log', '-1', '--format=%B'))?.[1];
    expect(retirementId).toBeDefined();

    expect(resultIds(await runLore(['constraints', 'src/app.js']))).toEqual([]);

    const all = await runLore(['context', 'src/app.js', '--all']);
    const rows = all.results as Array<{ lore_id: string; superseded: boolean; superseded_by: string | null }>;
    expect(rows).toEqual([
      expect.objectContaining({ lore_id: ATOM_ID, superseded: true, superseded_by: retirementId }),
    ]);
  });

  it('does not treat amending a root commit that adds files as an empty commit', async () => {
    const repoRoot = root;
    root = mkdtempSync(join(tmpdir(), 'lore-commit-allow-empty-root-'));
    try {
      git('init', '-q', '-b', 'main');
      commitFile('src/app.js', 'export {};\n', 'feat: first file');

      const success = await runLore([
        'commit', '--amend', '--allow-empty', '--intent', 'feat: first file', '--constraint', 'keep it small',
      ]);

      expect(success.warnings).toEqual([]);
      expect(git('rev-list', '--count', 'HEAD').trim()).toBe('1');
    } finally {
      rmSync(root, { recursive: true, force: true });
      root = repoRoot;
    }
  });
});
