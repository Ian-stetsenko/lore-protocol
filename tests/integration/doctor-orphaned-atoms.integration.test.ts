import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { registerDoctorCommand } from '../../src/commands/doctor.js';
import { SupersessionResolver } from '../../src/services/supersession-resolver.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { HookInstaller } from '../../src/services/hook-installer.js';
import { HookScriptGenerator } from '../../src/services/hook-script-generator.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';

/**
 * Real-git proof of the orphaned-atoms doctor check: HEAD tree paths and
 * `filesChanged` must compare in the same form (repo-relative, same
 * quoting) from any working directory.
 */

let root: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' });
}

function writeFile(file: string, content: string): void {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitAll(message: string): void {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lore-doctor-orphans-'));
  const emptyConfig = join(root, '.empty-gitconfig');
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
  writeFile('.gitignore', '.empty-gitconfig\n');
  commitAll('chore: initial commit');

  // Deleted file: its atom becomes orphaned.
  writeFile('src/deleted.ts', 'export const deleted = 1;\n');
  commitAll('feat: add deleted\n\nLore-id: aaaa1111\nConstraint: deleted must stay pure');
  // Renamed file: renamed-away counts as gone.
  writeFile('src/old-name.ts', 'export const renamed = 1;\n');
  commitAll('feat: add old name\n\nLore-id: bbbb2222\nDirective: keep renamed small');
  // Kept file: never orphaned.
  writeFile('src/kept.ts', 'export const kept = 1;\n');
  commitAll('feat: add kept\n\nLore-id: cccc3333\nRejected: a class | overkill');
  // Non-ASCII path kept at HEAD: git quotes it the same way in both listings.
  writeFile('docs/café.md', 'menu\n');
  commitAll('docs: add café\n\nLore-id: dddd4444\nConstraint: keep the accent');
  // Non-ASCII path later deleted: orphaned.
  writeFile('docs/naïve.md', 'gone\n');
  commitAll('docs: add naive\n\nLore-id: eeee5555\nConstraint: keep it naive');

  git('rm', '-q', 'src/deleted.ts', 'docs/naïve.md');
  commitAll('chore: remove files');
  git('mv', 'src/old-name.ts', 'src/new-name.ts');
  commitAll('refactor: rename');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function runDoctor(cwd: string) {
  const gitClient = new GitClient(cwd);
  const outputs: string[] = [];
  const log = console.log;
  console.log = (out: string) => outputs.push(out);
  try {
    const program = new Command();
    registerDoctorCommand(program, {
      atomRepository: new AtomRepository(gitClient, new TrailerParser()),
      configLoader: {
        loadForPath: async () => ({}),
        loadFromFile: async () => ({}),
        findConfigPath: async () => null,
      },
      getFormatter: () => new JsonFormatter(),
      supersessionResolver: new SupersessionResolver(),
      hookInstaller: new HookInstaller(new HookScriptGenerator(), DEFAULT_CONFIG.hooks),
      gitClient,
    });
    await program.parseAsync(['node', 'lore', 'doctor']);
  } finally {
    console.log = log;
  }
  const checks: Array<{ name: string; status: string; message: string; details: string[] }> =
    JSON.parse(outputs.join('\n')).checks;
  return checks.find((check) => check.name === 'Orphaned atoms');
}

const EXPECTED_DETAILS = [
  'Atom eeee5555 (docs: add naive): "docs/na\\303\\257ve.md"',
  'Atom bbbb2222 (feat: add old name): src/old-name.ts',
  'Atom aaaa1111 (feat: add deleted): src/deleted.ts',
];

describe('lore doctor orphaned atoms (real git)', () => {
  it('flags deleted and renamed-away files, not kept or quoted non-ASCII ones', async () => {
    const check = await runDoctor(root);

    expect(check).toEqual({
      name: 'Orphaned atoms',
      status: 'info',
      message:
        '3 active atom(s) with constraints, rejected alternatives or directives only touch files no longer at HEAD',
      details: EXPECTED_DETAILS,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('gives the same result from a subdirectory', async () => {
    const check = await runDoctor(join(root, 'src'));

    expect(check?.details).toEqual(EXPECTED_DETAILS);
  });

  it('lists repo-relative HEAD paths from a subdirectory', async () => {
    const files = await new GitClient(join(root, 'src')).listHeadFiles();

    expect(files).toEqual(
      new Set([
        '.gitignore',
        '"docs/caf\\303\\251.md"',
        'src/kept.ts',
        'src/new-name.ts',
      ]),
    );
  });
});

describe('lore doctor orphaned atoms under diff.relative = true (real git)', () => {
  beforeAll(() => {
    git('config', 'diff.relative', 'true');
  });

  afterAll(() => {
    git('config', '--unset', 'diff.relative');
  });

  it('still compares repo-relative paths when run from a subdirectory', async () => {
    const check = await runDoctor(join(root, 'src'));

    expect(check?.details).toEqual(EXPECTED_DETAILS);
  });
});
