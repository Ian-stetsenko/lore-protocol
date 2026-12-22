import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import { registerValidateCommand } from '../../../src/commands/validate.js';
import type { Validator } from '../../../src/services/validator.js';
import type { IGitClient, RawCommit } from '../../../src/interfaces/git-client.js';
import type { IOutputFormatter } from '../../../src/interfaces/output-formatter.js';
import { TrailerParser } from '../../../src/services/trailer-parser.js';
import { PendingCommitMessageParser } from '../../../src/services/pending-commit-message-parser.js';
import { PendingCommitReader } from '../../../src/services/pending-commit-reader.js';
import type { CommitValidationResult, ValidationIssue } from '../../../src/types/output.js';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockResolvedValue('feat: hook commit\n\nLore-id: abcd1234'),
}));

/**
 * Tests for issue #69: `lore validate` takes `--from <ref>` for revision
 * ranges (`<ref>..HEAD`). The deprecated `--since <ref>` alias (0.7.x) was
 * removed in 0.8.0 and is now rejected as an unknown option.
 *
 * Driven through Commander's parseAsync with mocked services.
 */

function makeRawCommit(hash: string): RawCommit {
  return {
    hash,
    date: new Date('2026-01-01T00:00:00Z').toISOString(),
    author: 'Tester <tester@example.com>',
    subject: 'fix: example',
    body: 'fix: example',
    trailers: 'Lore-id: abcd1234',
    filesChanged: [],
  };
}

interface Harness {
  program: Command;
  validate: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  consoleLogSpy: ReturnType<typeof vi.spyOn>;
  consoleErrorSpy: ReturnType<typeof vi.spyOn>;
}

function buildHarness(
  commits: readonly RawCommit[] = [],
  validationResults: readonly CommitValidationResult[] = [],
  configStrict = false,
): Harness {
  const validate = vi.fn().mockResolvedValue(validationResults);
  const validator = { validate } as unknown as Validator;

  const log = vi.fn().mockResolvedValue(commits);
  const gitClient = { log } as unknown as IGitClient;

  const pendingMessageParser = new PendingCommitMessageParser(new TrailerParser());

  const formatter = {
    formatQueryResult: vi.fn(),
    formatValidationResult: vi.fn(() => ''),
    formatStalenessResult: vi.fn(),
    formatTraceResult: vi.fn(),
    formatDoctorResult: vi.fn(),
    formatSuccess: vi.fn(),
    formatError: vi.fn(
      (_code: number, messages: readonly { severity: string; message: string }[]) =>
        messages.map((m) => `${m.severity}: ${m.message}`).join('\n'),
    ),
    formatWarnings: vi.fn(() => ''),
  } as IOutputFormatter;

  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  const program = new Command();
  program.exitOverride();
  registerValidateCommand(program, {
    validator,
    gitClient,
    pendingCommitReader: new PendingCommitReader({ getConfig: vi.fn().mockResolvedValue(null) }, pendingMessageParser, undefined),
    getFormatter: () => formatter,
    configStrict,
  });

  return { program, validate, log, consoleLogSpy, consoleErrorSpy };
}

describe('registerValidateCommand (issue #69 --from; --since removed in 0.8.0)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes --from to the <ref>..HEAD range and feeds the result to the validator', async () => {
    const commits = [makeRawCommit('a'.repeat(40))];
    const h = buildHarness(commits);

    await h.program.parseAsync(['node', 'lore', 'validate', '--from', 'main']);

    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith(['main..HEAD']);
    expect(h.validate).toHaveBeenCalledWith(commits, { filesKnown: true });
  });

  it('validates the same commits as the equivalent positional range', async () => {
    const commits = [makeRawCommit('b'.repeat(40))];
    const positional = buildHarness(commits);
    const fromFlag = buildHarness(commits);

    await positional.program.parseAsync(['node', 'lore', 'validate', 'main..HEAD']);
    await fromFlag.program.parseAsync(['node', 'lore', 'validate', '--from', 'main']);

    expect(fromFlag.log).toHaveBeenCalledWith(...positional.log.mock.calls[0]);
    expect(fromFlag.validate).toHaveBeenCalledWith(...positional.validate.mock.calls[0]);
  });

  it('keeps the positional range working unchanged', async () => {
    const h = buildHarness();

    await h.program.parseAsync(['node', 'lore', 'validate', 'main..feature']);

    expect(h.log).toHaveBeenCalledWith(['main..feature']);
  });

  it('rejects a positional range combined with --from', async () => {
    const h = buildHarness();

    await expect(
      h.program.parseAsync(['node', 'lore', 'validate', 'main..feature', '--from', 'main']),
    ).rejects.toThrow(/Conflicting range specifiers.*--from/);

    expect(h.log).not.toHaveBeenCalled();
    expect(h.validate).not.toHaveBeenCalled();
  });

  it('prints nothing on stderr when --from is used', async () => {
    const h = buildHarness();

    await h.program.parseAsync(['node', 'lore', 'validate', '--from', 'main']);

    expect(h.consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('rejects --since as an unknown option (removed in 0.8.0; use --from)', async () => {
    const h = buildHarness();

    await expect(
      h.program.parseAsync(['node', 'lore', 'validate', '--since', 'main']),
    ).rejects.toMatchObject({ code: 'commander.unknownOption' });

    expect(h.log).not.toHaveBeenCalled();
    expect(h.validate).not.toHaveBeenCalled();
  });

  it('keeps the default (last commit) and --last behavior', async () => {
    const defaults = buildHarness();
    await defaults.program.parseAsync(['node', 'lore', 'validate']);
    expect(defaults.log).toHaveBeenCalledWith(['-1']);

    const last = buildHarness();
    await last.program.parseAsync(['node', 'lore', 'validate', '--last', '3']);
    expect(last.log).toHaveBeenCalledWith(['-3']);
  });
});

function makeResult(issues: readonly ValidationIssue[]): CommitValidationResult {
  return {
    commit: '(pending)',
    loreId: 'abcd1234',
    valid: !issues.some((issue) => issue.severity === 'error'),
    issues,
  };
}

const WARNING: ValidationIssue = {
  severity: 'warning',
  rule: 'missing-lore-id',
  message: 'example warning',
};

const ERROR: ValidationIssue = {
  severity: 'error',
  rule: 'invalid-enum',
  message: 'example error',
};

describe('registerValidateCommand exit codes', () => {
  beforeEach(() => {
    vi.mocked(readFile).mockResolvedValue('feat: hook commit\n\nLore-id: abcd1234');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('exits 0 in hook mode when there are only warnings (warnings are advisory)', async () => {
    const h = buildHarness([], [makeResult([WARNING])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', 'MSG']);

    expect(process.exitCode).toBeUndefined();
    expect(h.consoleLogSpy).toHaveBeenCalledTimes(1);
  });

  it('exits 1 in hook mode when there are errors', async () => {
    const h = buildHarness([], [makeResult([ERROR, WARNING])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', 'MSG']);

    expect(process.exitCode).toBe(1);
  });

  it('exits 1 in hook mode with --strict when there are only warnings', async () => {
    const h = buildHarness([], [makeResult([WARNING])]);

    await h.program.parseAsync([
      'node', 'lore', 'validate', '--commit-msg-file', 'MSG', '--strict',
    ]);

    expect(process.exitCode).toBe(1);
  });

  it('exits 1 in hook mode under [validation] strict = true when there are only warnings (#112)', async () => {
    const h = buildHarness([], [makeResult([WARNING])], true);

    await h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', 'MSG']);

    expect(process.exitCode).toBe(1);
  });

  it('keeps range-mode exit 2 on warnings under [validation] strict = true (only hook mode reads it)', async () => {
    const h = buildHarness([makeRawCommit('f'.repeat(40))], [makeResult([WARNING])], true);

    await h.program.parseAsync(['node', 'lore', 'validate', '--last', '1']);

    expect(process.exitCode).toBe(2);
  });

  it('tells the validator the file list is unknown in hook mode', async () => {
    const h = buildHarness([], [makeResult([])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', 'MSG']);

    expect(h.validate).toHaveBeenCalledWith([expect.anything()], { filesKnown: false });
  });

  it('exits 0 in hook mode when clean', async () => {
    const h = buildHarness([], [makeResult([])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', 'MSG']);

    expect(process.exitCode).toBeUndefined();
  });

  it('rejects an empty --commit-msg-file instead of falling back to range mode', async () => {
    const h = buildHarness([makeRawCommit('e'.repeat(40))], [makeResult([])]);

    await expect(
      h.program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', '']),
    ).rejects.toThrow('Expected a file path, got an empty value');

    expect(readFile).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
    expect(h.validate).not.toHaveBeenCalled();
    expect(h.consoleLogSpy).not.toHaveBeenCalled();
  });

  it('still exits 2 in range mode when there are only warnings', async () => {
    const h = buildHarness([makeRawCommit('c'.repeat(40))], [makeResult([WARNING])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--from', 'main']);

    expect(process.exitCode).toBe(2);
  });

  it('still exits 1 in range mode when there are errors', async () => {
    const h = buildHarness([makeRawCommit('d'.repeat(40))], [makeResult([ERROR])]);

    await h.program.parseAsync(['node', 'lore', 'validate', '--last', '2']);

    expect(process.exitCode).toBe(1);
  });
});
