import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { SupersessionResolver } from '../../src/services/supersession-resolver.js';
import { PathResolver } from '../../src/services/path-resolver.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';
import { registerContextCommand } from '../../src/commands/context.js';
import { registerConstraintsCommand } from '../../src/commands/constraints.js';
import { registerLogCommand } from '../../src/commands/log.js';
import { LoreError } from '../../src/util/errors.js';

/**
 * Real-git integration tests for `--follow-renames` on path queries (#108).
 *
 * Each scenario builds its own repository:
 * - aaaa1111 (src/app.js, src/util.js): Constraint on the original name
 * - a plain `git mv src/app.js src/main.js` commit WITHOUT a Lore-id
 * - bbbb2222 (src/main.js): Tested only, no Constraint
 */

interface Row {
  readonly lore_id: string;
  readonly superseded: boolean;
  readonly superseded_by: string | null;
}

let env: NodeJS.ProcessEnv;
const roots: string[] = [];

const ORIGINAL_CONTENT = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function writeFile(root: string, file: string, content: string): void {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitAll(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
}

/** Atom on src/app.js, then a rename to src/main.js with `newContent`. */
function makeRepo(newContent: string): string {
  const root = mkdtempSync(join(tmpdir(), 'lore-follow-renames-'));
  roots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  writeFile(root, 'src/app.js', ORIGINAL_CONTENT);
  writeFile(root, 'src/util.js', 'util\n');
  commitAll(root, 'feat: original app\n\nLore-id: aaaa1111\nConstraint: app.js must stay dependency-free');
  git(root, 'mv', 'src/app.js', 'src/main.js');
  writeFile(root, 'src/main.js', newContent);
  commitAll(root, 'chore: rename app.js to main.js');
  writeFile(root, 'src/main.js', `${newContent}appended\n`);
  commitAll(root, 'feat: edit main\n\nLore-id: bbbb2222\nTested: main starts');
  return root;
}

async function runCli(cwd: string, argv: readonly string[]): Promise<Row[]> {
  const gitClient = new GitClient(cwd);
  const formatter = new JsonFormatter();
  const deps = {
    atomRepository: new AtomRepository(gitClient, new TrailerParser()),
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    gitClient,
    getFormatter: () => formatter,
    config: DEFAULT_CONFIG,
  };
  const program = new Command();
  program.exitOverride();
  registerContextCommand(program, deps);
  registerConstraintsCommand(program, deps);
  registerLogCommand(program, deps);

  const outputs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', ...argv]);
  } finally {
    console.log = origLog;
  }
  return (JSON.parse(outputs.join('\n')) as { results: Row[] }).results;
}

function ids(rows: readonly Row[]): string[] {
  return rows.map((row) => row.lore_id);
}

beforeAll(() => {
  const configDir = mkdtempSync(join(tmpdir(), 'lore-follow-renames-config-'));
  roots.push(configDir);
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
});

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('--follow-renames on a pure rename (real git)', () => {
  let root: string;

  beforeAll(() => {
    root = makeRepo(ORIGINAL_CONTENT);
  });

  it('finds nothing under the new name without the flag', async () => {
    expect(ids(await runCli(root, ['constraints', 'src/main.js']))).toEqual([]);
  });

  it('finds the constraint recorded under the old name with the flag', async () => {
    expect(ids(await runCli(root, ['constraints', 'src/main.js', '--follow-renames']))).toEqual(['aaaa1111']);
  });

  it('lists atoms from both names on context, newest first', async () => {
    expect(ids(await runCli(root, ['context', 'src/main.js', '--follow-renames']))).toEqual([
      'bbbb2222',
      'aaaa1111',
    ]);
  });

  it('counts --max-commits in atoms, not in the rename commit', async () => {
    expect(ids(await runCli(root, ['context', 'src/main.js', '--follow-renames', '--max-commits', '1']))).toEqual([
      'bbbb2222',
    ]);
  });

  it('works from a subdirectory with a cwd-relative target', async () => {
    expect(ids(await runCli(join(root, 'src'), ['constraints', 'main.js', '--follow-renames']))).toEqual([
      'aaaa1111',
    ]);
  });

  it('follows the file in lore log', async () => {
    expect(ids(await runCli(root, ['log', 'src/main.js']))).toEqual(['bbbb2222']);
    expect(ids(await runCli(root, ['log', 'src/main.js', '--follow-renames']))).toEqual(['bbbb2222', 'aaaa1111']);
  });

  it('rejects two paths in lore log', async () => {
    const error = await runCli(root, ['log', 'src/main.js', 'src/util.js', '--follow-renames'])
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).message).toBe('--follow-renames takes exactly one path (git can follow one file).');
  });

  it.each(['src/', 'src'])('rejects the directory %s with exit code 1', async (target) => {
    const error = await runCli(root, ['context', target, '--follow-renames']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).exitCode).toBe(1);
    expect((error as LoreError).message).toBe(
      `--follow-renames needs one file; "${target}" is a directory. git can only follow renames of a single file.`,
    );
  });
});

describe('--follow-renames and supersession (real git)', () => {
  let root: string;

  beforeAll(() => {
    root = makeRepo(ORIGINAL_CONTENT);
    // A decision-only retirement: an empty commit that supersedes the atom.
    commitAll(root, 'chore(lore): retire app constraint\n\nLore-id: dddd4444\nSupersedes: aaaa1111');
  });

  it('hides an atom retired by an empty commit', async () => {
    expect(ids(await runCli(root, ['constraints', 'src/main.js', '--follow-renames']))).toEqual([]);
  });

  it('shows it as superseded with --all', async () => {
    const rows = await runCli(root, ['constraints', 'src/main.js', '--follow-renames', '--all']);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lore_id: 'aaaa1111', superseded: true, superseded_by: 'dddd4444' });
  });
});

describe('--follow-renames on a rename with a rewrite (real git)', () => {
  it('does not follow a file whose content changed by more than half in the rename commit', async () => {
    const rewritten = Array.from({ length: 20 }, (_, i) => `rewritten ${i + 1}`).join('\n') + '\n';
    const root = makeRepo(rewritten);

    // git's rename detection needs at least 50% similarity; below that the
    // rename is a delete plus an add, and there is nothing to follow.
    expect(ids(await runCli(root, ['constraints', 'src/main.js', '--follow-renames']))).toEqual([]);
  });
});
