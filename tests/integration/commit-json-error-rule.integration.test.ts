import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * #143: a failing `lore commit --json` prints its validation issues with their
 * `rule` id, like success warnings and `lore validate --json`. Runs the built
 * CLI (dist/main.js, built before `npm test` in CI) against a scratch repo
 * under `[validation] strict = true`, where an over-long intent fails.
 */

const DIST_MAIN = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
const LONG_INTENT = `feat: ${'x'.repeat(80)}`;

describe('lore commit --json errors carry the rule id (#143)', () => {
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf-8' });

  const lore = (...args: string[]) =>
    spawnSync(process.execPath, [DIST_MAIN, ...args], { cwd: repo, env, encoding: 'utf-8' });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lore-commit-json-error-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
    const emptyConfig = join(root, 'empty.gitconfig');
    writeFileSync(emptyConfig, '');
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Lore Test',
      GIT_AUTHOR_EMAIL: 'lore@example.com',
      GIT_COMMITTER_NAME: 'Lore Test',
      GIT_COMMITTER_EMAIL: 'lore@example.com',
      LORE_NO_UPDATE_CHECK: '1',
    };
    git('init', '-q', '-b', 'main');
    mkdirSync(join(repo, '.lore'));
    writeFileSync(join(repo, '.lore', 'config.toml'), '[validation]\nstrict = true\n');
    writeFileSync(join(repo, 'app.js'), 'v1\n');
    git('add', '-A');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('prints rule ids in the JSON error document and commits nothing', () => {
    const result = lore('commit', '--intent', LONG_INTENT, '--json');

    expect(result.status).toBe(1);
    const document = JSON.parse(result.stderr) as { error: boolean; messages: unknown[] };
    expect(document.error).toBe(true);
    expect(document.messages).toEqual([
      {
        severity: 'error',
        rule: 'intent-length',
        field: null,
        message: `Intent exceeds 72 characters (got ${LONG_INTENT.length})`,
      },
    ]);
    expect(spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: repo, env }).status).not.toBe(0);
  });

  it('keeps the text error output unchanged', () => {
    const result = lore('commit', '--intent', LONG_INTENT);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      `error: Intent exceeds 72 characters (got ${LONG_INTENT.length})\n(exit code 1)\n`,
    );
  });
});
