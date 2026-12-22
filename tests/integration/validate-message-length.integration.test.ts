import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { registerValidateCommand } from '../../src/commands/validate.js';
import { GitClient } from '../../src/services/git-client.js';
import { TrailerParser } from '../../src/services/trailer-parser.js';
import { PendingCommitMessageParser } from '../../src/services/pending-commit-message-parser.js';
import { PendingCommitReader } from '../../src/services/pending-commit-reader.js';
import { AtomRepository } from '../../src/services/atom-repository.js';
import { Validator } from '../../src/services/validator.js';
import { JsonFormatter } from '../../src/formatters/json-formatter.js';
import { DEFAULT_CONFIG, type LoreConfig } from '../../src/types/config.js';

/**
 * Real-git integration for validator Rule 7 (message-length) in both hook mode
 * (`--commit-msg-file`) and range mode (`--last 1`). Previously hook mode
 * counted the entire file plus subject/separators/trailers again, and range
 * mode counted `%b` (which already contains trailers) plus `%(trailers)` again,
 * rejecting 37-47 line messages under the default 50-line budget.
 */

interface JsonValidationIssue {
  readonly severity: string;
  readonly rule: string;
  readonly message: string;
}

interface JsonValidationOutput {
  readonly valid: boolean;
  readonly results: readonly { readonly issues: readonly JsonValidationIssue[] }[];
}

function makeMessage(bodyLineCount: number, trailerCount: number): string {
  const subject = 'feat(validate): verify exact message line counting';
  const bodyLines = Array.from({ length: bodyLineCount }, (_, i) => `Body line ${i + 1}`);
  const trailerLines = [
    'Lore-id: abcd1234',
    ...Array.from({ length: trailerCount - 1 }, (_, i) => `Constraint: c${i + 1}`),
  ];
  const parts =
    bodyLineCount > 0
      ? [subject, '', ...bodyLines, '', ...trailerLines]
      : [subject, '', ...trailerLines];
  return `${parts.join('\n')}\n`;
}

describe('lore validate message-length (real git integration)', () => {
  let root: string;
  let env: Record<string, string>;
  let savedEnv: Record<string, string | undefined>;
  let counter = 0;

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: root, env, encoding: 'utf-8' });

  const commitFromFile = (message: string): string => {
    counter += 1;
    const msgFile = join(root, `MSG-${counter}`);
    writeFileSync(msgFile, message);
    writeFileSync(join(root, `file-${counter}.txt`), `v${counter}\n`);
    git(['add', `file-${counter}.txt`]);
    git(['commit', '-q', '--cleanup=verbatim', '-F', msgFile]);
    return msgFile;
  };

  const runValidate = async (
    args: readonly string[],
    config: LoreConfig = DEFAULT_CONFIG,
  ): Promise<JsonValidationOutput> => {
    const gitClient = new GitClient(root);
    const trailerParser = new TrailerParser();
    const atomRepository = new AtomRepository(gitClient, trailerParser);
    const program = new Command();
    registerValidateCommand(program, {
      validator: new Validator(trailerParser, atomRepository, config),
      gitClient,
      pendingCommitReader: new PendingCommitReader(gitClient, new PendingCommitMessageParser(trailerParser), undefined),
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
    root = mkdtempSync(join(tmpdir(), 'lore-validate-lines-'));
    savedEnv = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    writeFileSync(join(root, 'empty.gitconfig'), '');
    process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_NOSYSTEM = env.GIT_CONFIG_NOSYSTEM;
    git(['init', '-q']);
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  afterAll(() => {
    if (savedEnv.GIT_CONFIG_GLOBAL === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = savedEnv.GIT_CONFIG_GLOBAL;
    }
    if (savedEnv.GIT_CONFIG_NOSYSTEM === undefined) {
      delete process.env.GIT_CONFIG_NOSYSTEM;
    } else {
      process.env.GIT_CONFIG_NOSYSTEM = savedEnv.GIT_CONFIG_NOSYSTEM;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts a 47-line message (14 trailers) in both hook mode and range mode', async () => {
    // 1 subject + 1 blank + 30 body + 1 blank + 14 trailers = 47 lines
    const msg = makeMessage(30, 14);
    const msgFile = commitFromFile(msg);

    const hookResult = await runValidate(['--strict', '--commit-msg-file', msgFile]);
    const rangeResult = await runValidate(['--strict', '--last', '1']);

    expect(hookResult.results[0].issues.filter((i) => i.rule === 'message-length')).toEqual([]);
    expect(rangeResult.results[0].issues.filter((i) => i.rule === 'message-length')).toEqual([]);
  });

  it('enforces the exact 50/51 line boundary identically in hook mode (LF and CRLF) and range mode', async () => {
    // 1 + 1 + 33 + 1 + 14 = 50 lines
    const msg50 = makeMessage(33, 14);
    const file50 = commitFromFile(msg50);
    const file50Crlf = join(root, 'MSG-50-CRLF');
    writeFileSync(file50Crlf, msg50.replace(/\n/g, '\r\n'));

    expect(
      (await runValidate(['--commit-msg-file', file50])).results[0].issues.find(
        (i) => i.rule === 'message-length',
      ),
    ).toBeUndefined();
    expect(
      (await runValidate(['--commit-msg-file', file50Crlf])).results[0].issues.find(
        (i) => i.rule === 'message-length',
      ),
    ).toBeUndefined();
    expect(
      (await runValidate(['--last', '1'])).results[0].issues.find(
        (i) => i.rule === 'message-length',
      ),
    ).toBeUndefined();

    // 1 + 1 + 34 + 1 + 14 = 51 lines
    const msg51 = makeMessage(34, 14);
    const file51 = commitFromFile(msg51);
    const file51Crlf = join(root, 'MSG-51-CRLF');
    writeFileSync(file51Crlf, msg51.replace(/\n/g, '\r\n'));

    const hook51 = (await runValidate(['--commit-msg-file', file51])).results[0].issues.find(
      (i) => i.rule === 'message-length',
    );
    const hook51Crlf = (
      await runValidate(['--commit-msg-file', file51Crlf])
    ).results[0].issues.find((i) => i.rule === 'message-length');
    const range51 = (await runValidate(['--last', '1'])).results[0].issues.find(
      (i) => i.rule === 'message-length',
    );

    expect(hook51?.message).toBe('Message exceeds 50 lines (got 51)');
    expect(hook51Crlf?.message).toBe('Message exceeds 50 lines (got 51)');
    expect(range51?.message).toBe('Message exceeds 50 lines (got 51)');
  });

  it('counts a trailers-only message (no body) identically in hook mode and range mode', async () => {
    // 1 subject + 1 blank + 14 trailers = 16 lines
    const msg = makeMessage(0, 14);
    const msgFile = commitFromFile(msg);

    const limit16: LoreConfig = {
      ...DEFAULT_CONFIG,
      validation: { ...DEFAULT_CONFIG.validation, maxMessageLines: 16 },
    };
    const limit15: LoreConfig = {
      ...DEFAULT_CONFIG,
      validation: { ...DEFAULT_CONFIG.validation, maxMessageLines: 15 },
    };

    expect(
      (await runValidate(['--commit-msg-file', msgFile], limit16)).results[0].issues.find(
        (i) => i.rule === 'message-length',
      ),
    ).toBeUndefined();
    expect(
      (await runValidate(['--last', '1'], limit16)).results[0].issues.find(
        (i) => i.rule === 'message-length',
      ),
    ).toBeUndefined();

    const hookOver = (
      await runValidate(['--commit-msg-file', msgFile], limit15)
    ).results[0].issues.find((i) => i.rule === 'message-length');
    const rangeOver = (await runValidate(['--last', '1'], limit15)).results[0].issues.find(
      (i) => i.rule === 'message-length',
    );
    expect(hookOver?.message).toBe('Message exceeds 15 lines (got 16)');
    expect(rangeOver?.message).toBe('Message exceeds 15 lines (got 16)');
  });
});
