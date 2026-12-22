import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { Command } from 'commander';
import { registerValidateCommand } from '../../src/commands/validate.js';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { PendingCommitMessageParser } from '../../src/services/pending-commit-message-parser.js';
import { PendingCommitReader } from '../../src/services/pending-commit-reader.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { Validator } from '../../src/services/validator.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG } from '../../src/types/config.js';

/**
 * #122: git runs the commit-msg hook on COMMIT_EDITMSG before its cleanup.
 * These tests install the real Lore hook (`lore hooks install`, the built
 * dist/main.js behind a `lore` shim on PATH) and commit through git itself:
 * with an editor above git's template, with `-v` (scissors and diff), and
 * with `core.commentChar=;`. They also check that hook mode reports the same
 * issues as range mode for messages whose subject looks like a trailer.
 *
 * Skipped on Windows: the editor and the shim are POSIX shell scripts.
 */

interface JsonValidationIssue {
  readonly severity: string;
  readonly rule: string;
  readonly message: string;
}

interface JsonValidationOutput {
  readonly results: readonly { readonly issues: readonly JsonValidationIssue[] }[];
}

const DIST_MAIN = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
const VALID_MESSAGE = 'feat: typed in the editor\n\nLore-id: abcd1237\n';

describe.skipIf(process.platform === 'win32')('commit-msg hook parses the message as git stores it (#122)', () => {
  let root: string;
  let repo: string;
  let editorScript: string;
  let env: NodeJS.ProcessEnv;
  let savedEnv: Record<string, string | undefined>;
  let counter = 0;

  const git = (args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): string =>
    execFileSync('git', [...args], { cwd: repo, env: { ...env, ...extraEnv }, encoding: 'utf-8' });

  const stageChange = (): void => {
    counter += 1;
    writeFileSync(join(repo, 'file.txt'), `change ${counter}\n`);
    git(['add', 'file.txt']);
  };

  /** `git [config...] commit [args...]` with an editor that writes `message` above git's template. */
  const commitWithEditor = (
    message: string,
    options: { readonly config?: readonly string[]; readonly args?: readonly string[] } = {},
  ): { readonly status: number | null; readonly output: string } => {
    stageChange();
    const messageFile = join(root, `message-${counter}`);
    writeFileSync(messageFile, message);
    const configArgs = (options.config ?? []).flatMap((entry) => ['-c', entry]);
    const result = spawnSync('git', [...configArgs, 'commit', '-q', ...(options.args ?? [])], {
      cwd: repo,
      env: { ...env, GIT_EDITOR: editorScript, LORE_TEST_MESSAGE: messageFile },
      encoding: 'utf-8',
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };

  const lastMessage = (): string => git(['log', '-1', '--format=%B']).trim();

  const runValidate = async (args: readonly string[], gitEditor?: string): Promise<JsonValidationOutput> => {
    const gitClient = new GitClient(repo);
    const trailerParser = new TrailerParser();
    const program = new Command();
    registerValidateCommand(program, {
      validator: new Validator(trailerParser, new AtomRepository(gitClient, trailerParser), DEFAULT_CONFIG),
      gitClient,
      pendingCommitReader: new PendingCommitReader(gitClient, new PendingCommitMessageParser(trailerParser), gitEditor),
      getFormatter: () => new JsonFormatter(),
      configStrict: false,
    });
    const output: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => {
      output.push(line);
    };
    try {
      await program.parseAsync(['node', 'lore', 'validate', ...args]);
    } finally {
      console.log = originalLog;
    }
    return JSON.parse(output.join('\n')) as JsonValidationOutput;
  };

  beforeAll(() => {
    if (!existsSync(DIST_MAIN)) {
      throw new Error(`${DIST_MAIN} is missing: run npm run build before the tests`);
    }
    root = mkdtempSync(join(tmpdir(), 'lore-hook-cleanup-'));
    repo = join(root, 'repo');
    const binDir = join(root, 'bin');
    mkdirSync(repo);
    mkdirSync(binDir);

    const loreShim = join(binDir, 'lore');
    writeFileSync(loreShim, `#!/bin/sh\nexec "${process.execPath}" "${DIST_MAIN}" "$@"\n`);
    chmodSync(loreShim, 0o755);

    editorScript = join(root, 'editor.sh');
    writeFileSync(
      editorScript,
      '#!/bin/sh\ncat "$LORE_TEST_MESSAGE" "$1" > "$1.lore-tmp" && mv "$1.lore-tmp" "$1"\n',
    );
    chmodSync(editorScript, 0o755);

    const emptyConfig = join(root, 'empty.gitconfig');
    writeFileSync(emptyConfig, '');
    const { GIT_EDITOR: _inheritedEditor, ...inheritedEnv } = process.env;
    env = {
      ...inheritedEnv,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Lore Test',
      GIT_AUTHOR_EMAIL: 'lore@example.com',
      GIT_COMMITTER_NAME: 'Lore Test',
      GIT_COMMITTER_EMAIL: 'lore@example.com',
      LORE_NO_UPDATE_CHECK: '1',
    };
    savedEnv = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    git(['init', '-q', '-b', 'main']);
    execFileSync('lore', ['hooks', 'install'], { cwd: repo, env, encoding: 'utf-8' });
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  describe('real git commits through the installed hook', () => {
    it('accepts a message typed above git\'s default template', () => {
      const result = commitWithEditor(VALID_MESSAGE);
      expect(result.output).toContain('1 commits checked, all valid');
      expect(result.status).toBe(0);
      expect(lastMessage()).toBe(VALID_MESSAGE.trim());
    });

    it('accepts git commit -v: the scissors line and the diff are ignored', () => {
      const result = commitWithEditor(VALID_MESSAGE, { args: ['-v'] });
      expect(result.output).toContain('1 commits checked, all valid');
      expect(result.status).toBe(0);
      expect(lastMessage()).toBe(VALID_MESSAGE.trim());
    });

    it('accepts core.commentChar=; with -v', () => {
      const result = commitWithEditor(VALID_MESSAGE, { config: ['core.commentChar=;'], args: ['-v'] });
      expect(result.output).toContain('1 commits checked, all valid');
      expect(result.status).toBe(0);
      expect(lastMessage()).toBe(VALID_MESSAGE.trim());
    });

    it('accepts commit --amend -v with GIT_EDITOR=: exported: the scissors pair is cut regardless of the editor', () => {
      stageChange();
      const result = spawnSync('git', ['commit', '-q', '--amend', '-v'], {
        cwd: repo,
        env: { ...env, GIT_EDITOR: ':' },
        encoding: 'utf-8',
      });
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain('1 commits checked, all valid');
      expect(lastMessage()).toBe(VALID_MESSAGE.trim());
    });

    it('accepts git commit -m with a # line, which git keeps in the stored message', () => {
      stageChange();
      git(['commit', '-q', '-m', 'feat: from -m\n\n# a note git keeps\nLore-id: abcd1237']);
      expect(lastMessage()).toBe('feat: from -m\n\n# a note git keeps\nLore-id: abcd1237');
    });

    it('still blocks an editor message without a Lore-id', () => {
      const result = commitWithEditor('feat: no trailers\n', { args: ['-v'] });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('lore-id-present');
    });

    it('agrees with lore validate in range mode on every commit it let through', () => {
      const output = execFileSync('lore', ['validate', '--last', '4'], { cwd: repo, env, encoding: 'utf-8' });
      expect(output).toContain('4 commits checked, all valid');
    });
  });

  describe('hook mode reports what range mode reports after the commit', () => {
    it.each([
      ['subject only', 'feat: subject only'],
      ['a Confidence subject', 'Confidence: bogus'],
      ['a Lore-id subject', 'Lore-id: deadbeef'],
      ['a Lore-id line with no blank line before it', 'feat: x\nLore-id: abcd1234'],
    ])('%s', async (_label, message) => {
      counter += 1;
      const messageFile = join(root, `parity-${counter}`);
      writeFileSync(messageFile, `${message}\n`);
      const hookMode = await runValidate(['--commit-msg-file', messageFile], ':');

      stageChange();
      git(['commit', '-q', '--no-verify', '-m', message]);
      const rangeMode = await runValidate(['--last', '1']);

      expect(hookMode.results[0].issues).toEqual(rangeMode.results[0].issues);
      expect(hookMode.results[0].issues.map((issue) => issue.rule)).toEqual(['lore-id-present']);
    });
  });

  describe('GitClient.getConfig', () => {
    it('returns the configured value', async () => {
      git(['config', 'commit.cleanup', 'strip']);
      expect(await new GitClient(repo).getConfig('commit.cleanup')).toBe('strip');
      git(['config', '--unset', 'commit.cleanup']);
    });

    it('returns null for a key that is not set', async () => {
      expect(await new GitClient(repo).getConfig('core.commentChar')).toBeNull();
    });
  });
});
