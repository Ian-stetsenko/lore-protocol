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
 * Real-git test for the Supersedes forms git's trailer parser accepts.
 *
 * The HEAD-wide supersession walk pre-filters with --grep on the raw message,
 * so its pattern must match every form that `%(trailers:only,unfold)` turns
 * into a normal trailer: a value folded onto its own line, and a space before
 * the colon. The parser accepts all three; a pattern that misses one leaves
 * the retired atom active in every narrowed query.
 *
 * Commit graph on main:
 * - 11111111, 22222222, 33333333, 44444444 (each touches src/app.js)
 * - aaaa1111 (touches docs/folded.md): Supersedes 22222222, value on a folded line
 * - bbbb2222 (touches docs/spaced.md): Supersedes 33333333, space before the colon
 * - cccc3333 (touches docs/plain.md): Supersedes 44444444, plain form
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

async function runCli(argv: string[]): Promise<Record<string, unknown>> {
  const gitClient = new GitClient(root);
  const atomRepository = new AtomRepository(gitClient, new TrailerParser());
  const formatter = new JsonFormatter();

  const program = new Command();
  program.exitOverride();
  registerContextCommand(program, {
    atomRepository,
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    getFormatter: () => formatter,
    config: DEFAULT_CONFIG,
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
  root = mkdtempSync(join(tmpdir(), 'lore-supersedes-forms-'));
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
    'export const version = 1;\n',
    'feat: app v1\n\nLore-id: 11111111\nConfidence: high',
  );
  commitFile(
    'src/app.js',
    'export const version = 2;\n',
    'feat: app v2\n\nLore-id: 22222222\nConfidence: high',
  );
  commitFile(
    'src/app.js',
    'export const version = 3;\n',
    'feat: app v3\n\nLore-id: 33333333\nConfidence: high',
  );
  commitFile(
    'src/app.js',
    'export const version = 4;\n',
    'feat: app v4\n\nLore-id: 44444444\nConfidence: high',
  );
  commitFile(
    'docs/folded.md',
    '# folded\n',
    'docs: retire app v2\n\nLore-id: aaaa1111\nSupersedes:\n  22222222\nConfidence: high',
  );
  commitFile(
    'docs/spaced.md',
    '# spaced\n',
    'docs: retire app v3\n\nLore-id: bbbb2222\nSupersedes : 33333333\nConfidence: high',
  );
  commitFile(
    'docs/plain.md',
    '# plain\n',
    'docs: retire app v4\n\nLore-id: cccc3333\nSupersedes: 44444444\nConfidence: high',
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('Supersedes trailer forms in the superseding-atom walk (real git)', () => {
  it('hides atoms retired by a folded, a spaced and a plain Supersedes trailer in a path query', async () => {
    const res = await runCli(['context', 'src/app.js']);
    const ids = (res.results as Array<{ lore_id: string }>).map((r) => r.lore_id);
    expect(ids).toEqual(['11111111']);
  });

  it('names the superseding atom for each form with --all', async () => {
    const res = await runCli(['context', '--all', 'src/app.js']);
    const rows = res.results as Array<{
      lore_id: string;
      superseded: boolean;
      superseded_by: string | null;
    }>;
    const by = new Map(rows.map((r) => [r.lore_id, r.superseded ? r.superseded_by : null]));
    expect(by.get('22222222')).toBe('aaaa1111');
    expect(by.get('33333333')).toBe('bbbb2222');
    expect(by.get('44444444')).toBe('cccc3333');
    expect(by.get('11111111')).toBeNull();
  });
});
