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

/**
 * Real-git end-to-end test of the one-call agent pre-query:
 * `lore context <file> --only constraint,rejected,directive --compact --json`.
 *
 * Commits on src/app.js, oldest first:
 * - aaaa1111: Constraint, a body and a Co-Authored-By custom trailer
 * - bbbb2222: Rejected only
 * - cccc3333: Confidence only (no selected trailer, dropped)
 * - dddd4444: Directive
 * - eeee5555: Supersedes bbbb2222, no selected trailer (dropped, still retires bbbb2222)
 */

let root: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function commitFile(file: string, content: string, message: string): void {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

async function runContext(argv: string[]): Promise<string> {
  const gitClient = new GitClient(root);
  const formatter = new JsonFormatter();
  const program = new Command();
  program.exitOverride();
  registerContextCommand(program, {
    atomRepository: new AtomRepository(gitClient, new TrailerParser()),
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    getFormatter: () => formatter,
    config: DEFAULT_CONFIG,
  });

  const outputs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', 'context', ...argv]);
  } finally {
    console.log = origLog;
  }
  return outputs.join('\n');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-context-only-'));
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
    'v1\n',
    'feat: app v1\n\nA long body that compact output leaves out.\n\nLore-id: aaaa1111\nConstraint: app must stay stateless\nConfidence: high\nCo-Authored-By: Pair <pair@example.com>',
  );
  commitFile('src/app.js', 'v2\n', 'feat: app v2\n\nLore-id: bbbb2222\nRejected: global cache | stale reads');
  commitFile('src/app.js', 'v3\n', 'chore: app v3\n\nLore-id: cccc3333\nConfidence: low');
  commitFile('src/app.js', 'v4\n', 'feat: app v4\n\nLore-id: dddd4444\nDirective: keep handlers pure');
  commitFile('src/app.js', 'v5\n', 'refactor: app v5\n\nLore-id: eeee5555\nSupersedes: bbbb2222');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('context --only constraint,rejected,directive --compact (real git)', () => {
  it('returns only active atoms with a selected trailer, compact and on one line', async () => {
    const output = await runContext([
      'src/app.js',
      '--only',
      'constraint,rejected,directive',
      '--compact',
    ]);

    expect(output).not.toContain('\n');
    const parsed = JSON.parse(output);
    expect(parsed.meta).toMatchObject({ total_atoms: 3, filtered_atoms: 2, compact: true });

    const results = parsed.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.lore_id)).toEqual(['dddd4444', 'aaaa1111']);
    for (const result of results) {
      expect(Object.keys(result)).toEqual([
        'lore_id',
        'date',
        'intent',
        'trailers',
        'superseded',
        'superseded_by',
      ]);
    }
    expect(results[1].trailers).toEqual({
      lore_id: 'aaaa1111',
      constraint: ['app must stay stateless'],
      co_authored_by: ['Pair <pair@example.com>'],
    });
  });

  it('rejects an unknown key before touching git', async () => {
    await expect(runContext(['src/app.js', '--only', 'constraint,lore-id'])).rejects.toThrow(
      'got "lore-id"',
    );
  });
});
