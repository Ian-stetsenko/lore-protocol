import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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
import { DEFAULT_CONFIG } from '../../src/types/config.js';
import { registerContextCommand } from '../../src/commands/context.js';

/**
 * Real-git tests with user settings that change git's output (issue #135).
 * The repository's own config sets every one of them, so GitClient must
 * either avoid output they shape or pin them.
 */

const USER_CONFIG: Readonly<Record<string, string>> = {
  'log.date': 'relative',
  'format.pretty': 'oneline',
  'log.abbrevCommit': 'true',
  'log.decorate': 'full',
  'log.follow': 'true',
  'log.showRoot': 'false',
  'log.showSignature': 'true',
  'color.ui': 'always',
  'color.diff': 'always',
  'diff.noprefix': 'true',
  'diff.relative': 'true',
  'grep.patternType': 'fixed',
  'i18n.logOutputEncoding': 'ISO-8859-1',
};

let root: string;
let configDir: string;
let env: NodeJS.ProcessEnv;
const hashes: Record<string, string> = {};

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function commitFile(file: string, content: string, message: string): string {
  writeFileSync(join(root, file), content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

async function runContext(target: string): Promise<{ results: Array<{ lore_id: string; date: string }> }> {
  const gitClient = new GitClient(root);
  const formatter = new JsonFormatter();
  const program = new Command();
  program.exitOverride();
  registerContextCommand(program, {
    atomRepository: new AtomRepository(gitClient, new TrailerParser()),
    supersessionResolver: new SupersessionResolver(),
    pathResolver: new PathResolver(),
    gitClient,
    getFormatter: () => formatter,
    config: DEFAULT_CONFIG,
  });

  const outputs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => outputs.push(line);
  try {
    await program.parseAsync(['node', 'lore', 'context', target]);
  } finally {
    console.log = origLog;
  }
  return JSON.parse(outputs.join('\n')) as { results: Array<{ lore_id: string; date: string }> };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-user-config-'));
  configDir = mkdtempSync(join(tmpdir(), 'lore-user-config-global-'));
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
  hashes.root = commitFile('a.ts', 'one\ntwo\nthree\n', 'feat: root atom\n\nLore-id: aaaa1111\nConstraint: keep a small');
  hashes.edit = commitFile(
    'a.ts',
    'one\nTWO\nthree\n',
    'feat: café edit\n\nBody line.\n\nLore-id: bbbb2222\nConstraint: keep a typed',
  );
  // A note would show up in git's default log output, after the message.
  git('notes', 'add', '-m', 'Constraint: from a note', hashes.edit);
  for (const [key, value] of Object.entries(USER_CONFIG)) {
    git('config', key, value);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe('GitClient with output-changing user config', () => {
  it('reads line-range commits with ISO dates, full hashes and their own trailers', async () => {
    const commits = await new GitClient(root).log(['-L', '1,2:a.ts'], { loreOnly: true });

    expect(commits.map((c) => c.hash)).toEqual([hashes.edit, hashes.root]);
    for (const commit of commits) {
      expect(Number.isNaN(new Date(commit.date).getTime())).toBe(false);
      expect(commit.filesChanged).toEqual(['a.ts']);
    }
    expect(commits[0].subject).toBe('feat: café edit');
    expect(commits[0].trailers).toBe('Lore-id: bbbb2222\nConstraint: keep a typed');
  });

  it('lists a root commit\'s files and does not turn a single-path log into --follow', async () => {
    const commits = await new GitClient(root).log(['--', 'a.ts'], { loreOnly: true });

    expect(commits.map((c) => [c.hash, c.filesChanged])).toEqual([
      [hashes.edit, ['a.ts']],
      [hashes.root, ['a.ts']],
    ]);
  });

  it('keeps per-file drift, batch drift, blame and file listings unaffected', async () => {
    const client = new GitClient(root);

    expect(await client.countCommitsSince('a.ts', hashes.root)).toBe(1);
    expect(await client.countCommitsSinceBatch([{ path: 'a.ts', sinceCommitHash: hashes.root }]))
      .toEqual(new Map([[driftQueryKey(hashes.root, 'a.ts'), 1]]));
    expect(await client.getFilesChanged(hashes.root)).toEqual(['a.ts']);
    expect([...(await client.listHeadFiles())]).toEqual(['a.ts']);
    expect((await client.blame('a.ts', 2, 2)).map((line) => line.commitHash)).toEqual([hashes.edit]);
  });

  it('decodes messages as UTF-8', async () => {
    expect(await new GitClient(root).getHeadMessage()).toContain('feat: café edit');
  });

  it('serves `lore context <file>:<range> --json` (issue #135)', async () => {
    const json = await runContext('a.ts:1-2');

    expect(json.results.map((r) => r.lore_id)).toEqual(['bbbb2222', 'aaaa1111']);
    expect(json.results.every((r) => !Number.isNaN(Date.parse(r.date)))).toBe(true);
  });
});

describe('GitClient.commit and user hooks', () => {
  it('leaves the user\'s config as is for hooks git runs at commit time', async () => {
    const hookRoot = mkdtempSync(join(tmpdir(), 'lore-user-config-hook-'));
    const seenFile = join(configDir, 'hook-saw.txt');
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: hookRoot, env });
      execFileSync('git', ['config', 'diff.relative', 'true'], { cwd: hookRoot, env });
      execFileSync('git', ['config', 'log.follow', 'true'], { cwd: hookRoot, env });
      // GitClient runs git with process.env, so the repo needs its own identity on CI.
      execFileSync('git', ['config', 'user.email', 'hook@example.com'], { cwd: hookRoot, env });
      execFileSync('git', ['config', 'user.name', 'Hook Test'], { cwd: hookRoot, env });
      const hook = join(hookRoot, '.git', 'hooks', 'pre-commit');
      writeFileSync(
        hook,
        `#!/bin/sh\n{ git config --get diff.relative; git config --get log.follow; } > '${seenFile.replace(/\\/g, '/')}'\n`,
      );
      chmodSync(hook, 0o755);
      writeFileSync(join(hookRoot, 'a.ts'), 'a\n');
      execFileSync('git', ['add', '-A'], { cwd: hookRoot, env });

      await new GitClient(hookRoot).commit('feat: hooked\n\nLore-id: cccc3333');

      expect(readFileSync(seenFile, 'utf-8')).toBe('true\ntrue\n');
    } finally {
      rmSync(hookRoot, { recursive: true, force: true });
    }
  });
});
