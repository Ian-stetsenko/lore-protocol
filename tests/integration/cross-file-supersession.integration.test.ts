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
import { StalenessDetector } from '../../src/services/staleness-detector.js';
import { SearchFilter } from '../../src/services/search-filter.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';
import { registerContextCommand } from '../../src/commands/context.js';
import { registerConstraintsCommand } from '../../src/commands/constraints.js';
import { registerStaleCommand } from '../../src/commands/stale.js';
import { registerSearchCommand } from '../../src/commands/search.js';
import { registerLogCommand } from '../../src/commands/log.js';
import { registerWhyCommand } from '../../src/commands/why.js';

/**
 * Real-git integration tests for cross-file and filtered supersession resolution.
 *
 * Commit graph on main:
 * - aaaa1111 (touches src/app.js): old constraint ("must stay monolithic")
 * - bbbb2222 (touches src/core.js): shared foundation constraint
 * - cccc3333 (touches src/app.js): active atom depending on bbbb2222
 * - dddd4444 (touches tools/build.js): Supersedes aaaa1111 (does NOT touch src/app.js)
 * - eeee5555 (touches src/other.js): Supersedes dddd4444 (transitive chain -> aaaa1111)
 * - ffff6666 (touches src/core-v2.js): Supersedes bbbb2222 (does NOT touch src/app.js or src/core.js)
 */

let root: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function commitFile(file: string, content: string, message: string): string {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

async function runCli(argv: string[]): Promise<Record<string, unknown>> {
  const gitClient = new GitClient(root);
  const trailerParser = new TrailerParser();
  const atomRepository = new AtomRepository(gitClient, trailerParser);
  const supersessionResolver = new SupersessionResolver();
  const pathResolver = new PathResolver();
  const stalenessDetector = new StalenessDetector(gitClient, DEFAULT_CONFIG);
  const searchFilter = new SearchFilter();
  const formatter = new JsonFormatter();
  const getFormatter = () => formatter;

  const program = new Command();
  program.exitOverride();

  const pathDeps = {
    atomRepository,
    supersessionResolver,
    pathResolver,
    getFormatter,
    config: DEFAULT_CONFIG,
  };
  registerContextCommand(program, pathDeps);
  registerConstraintsCommand(program, pathDeps);
  registerStaleCommand(program, {
    atomRepository,
    supersessionResolver,
    stalenessDetector,
    pathResolver,
    getFormatter,
  });
  registerSearchCommand(program, {
    atomRepository,
    supersessionResolver,
    searchFilter,
    getFormatter,
  });
  registerLogCommand(program, {
    atomRepository,
    supersessionResolver,
    getFormatter,
  });
  registerWhyCommand(program, {
    atomRepository,
    supersessionResolver,
    gitClient,
    pathResolver,
    getFormatter,
  });

  const outputs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', ...argv]);
  } finally {
    console.log = origLog;
  }

  return JSON.parse(outputs.join('\n')) as Record<string, unknown>;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-cross-file-sup-'));
  const emptyConfig = join(root, '.empty-gitconfig');
  writeFileSync(emptyConfig, '');
  const nowIso = new Date().toISOString();
  env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Lore Test',
    GIT_AUTHOR_EMAIL: 'lore@example.com',
    GIT_COMMITTER_NAME: 'Lore Test',
    GIT_COMMITTER_EMAIL: 'lore@example.com',
    GIT_AUTHOR_DATE: nowIso,
    GIT_COMMITTER_DATE: nowIso,
  };

  git('init', '-q', '-b', 'main');

  commitFile(
    'src/app.js',
    'export const mode = "monolithic";\n',
    'feat: initial monolithic app\n\nLore-id: aaaa1111\nConstraint: index.html must remain strictly monolithic\nConfidence: high',
  );

  commitFile(
    'src/core.js',
    'export const coreVersion = 1;\n',
    'feat: core v1 foundation\n\nLore-id: bbbb2222\nConstraint: core uses v1 wire format\nConfidence: high',
  );

  commitFile(
    'src/app.js',
    'export const mode = "monolithic";\nexport const feature = true;\n',
    'feat: app feature relying on core v1\n\nLore-id: cccc3333\nConstraint: feature depends on core v1\nDepends-on: bbbb2222\nConfidence: high',
  );

  commitFile(
    'tools/build.js',
    'export const split = true;\n',
    'refactor: split build into external assets\n\nLore-id: dddd4444\nConstraint: build emits external css and js\nSupersedes: aaaa1111\nConfidence: high',
  );

  commitFile(
    'src/other.js',
    'export const hashed = true;\n',
    'refactor: hash external asset names\n\nLore-id: eeee5555\nConstraint: external assets carry content hash\nSupersedes: dddd4444\nConfidence: high',
  );

  commitFile(
    'src/core-v2.js',
    'export const coreVersion = 2;\n',
    'feat: core v2 replaces v1\n\nLore-id: ffff6666\nConstraint: core uses v2 wire format\nSupersedes: bbbb2222\nConfidence: high',
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('cross-file and filtered supersession resolution (real git)', () => {
  it('hides cross-file superseded atoms in lore context and constraints', async () => {
    const ctx = await runCli(['context', 'src/app.js']);
    const ctxIds = (ctx.results as Array<{ lore_id: string }>).map((r) => r.lore_id);
    expect(ctxIds).toEqual(['cccc3333']);

    const cons = await runCli(['constraints', 'src/app.js']);
    const consIds = (cons.results as Array<{ lore_id: string }>).map((r) => r.lore_id);
    expect(consIds).toEqual(['cccc3333']);
  });

  it('still shows cross-file superseded atoms with --all and marks superseded_by accurately', async () => {
    const ctxAll = await runCli(['context', '--all', 'src/app.js']);
    const rows = ctxAll.results as Array<{ lore_id: string; superseded: boolean; superseded_by: string | null }>;
    const oldRow = rows.find((r) => r.lore_id === 'aaaa1111');
    expect(oldRow).toBeDefined();
    expect(oldRow!.superseded).toBe(true);
    expect(oldRow!.superseded_by).toBe('dddd4444');
  });

  it('hides superseded atoms in lore search even when the superseder does not match the search filter', async () => {
    const res = await runCli(['search', '--text', 'monolithic']);
    const ids = (res.results as Array<{ lore_id: string }>).map((r) => r.lore_id);
    expect(ids).toEqual([]);
  });

  it('marks cross-file superseded atoms truthfully in lore log <path>', async () => {
    const res = await runCli(['log', 'src/app.js']);
    const rows = res.results as Array<{ lore_id: string; superseded: boolean; superseded_by: string | null }>;
    const oldRow = rows.find((r) => r.lore_id === 'aaaa1111');
    expect(oldRow).toBeDefined();
    expect(oldRow!.superseded).toBe(true);
    expect(oldRow!.superseded_by).toBe('dddd4444');
  });

  it('retires cross-file superseded atoms and detects cross-file orphaned dependencies in lore stale <path>', async () => {
    const res = await runCli(['stale', 'src/app.js']);
    const stale = res.stale_atoms as Array<{
      lore_id: string;
      reasons: Array<{ signal: string; description: string }>;
    }>;

    // aaaa1111 is superseded across files so must not be reported as active stale
    expect(stale.some((s) => s.lore_id === 'aaaa1111')).toBe(false);

    // cccc3333 depends on bbbb2222, which was superseded by ffff6666 on src/core-v2.js
    const depReport = stale.find((s) => s.lore_id === 'cccc3333');
    expect(depReport).toBeDefined();
    expect(
      depReport!.reasons.some(
        (r) => r.signal === 'orphaned-dep' && r.description.includes('bbbb2222'),
      ),
    ).toBe(true);
  });

  it('reports truthful superseded status on lore why without hiding the blamed commit', async () => {
    const res = await runCli(['why', 'src/app.js:1']);
    const rows = res.results as Array<{ lore_id: string; superseded: boolean; superseded_by: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].lore_id).toBe('aaaa1111');
    expect(rows[0].superseded).toBe(true);
    expect(rows[0].superseded_by).toBe('dddd4444');
  });
});
