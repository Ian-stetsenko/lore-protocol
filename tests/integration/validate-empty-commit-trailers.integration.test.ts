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
import { DEFAULT_CONFIG } from '../../src/types/config.js';

/**
 * Real-git integration for validator Rule 11 (`empty-commit-trailers`):
 * range mode flags Constraint / Rejected / Directive on a commit that changes
 * no files (exit 2, or 1 with --strict) but never a merge commit (clean or
 * conflict-resolving); a
 * Supersedes-only empty commit is clean; hook mode never raises the rule.
 */

interface JsonValidationOutput {
  readonly valid: boolean;
  readonly results: readonly {
    readonly issues: readonly { readonly severity: string; readonly rule: string; readonly message: string }[];
  }[];
}

const RULE = 'empty-commit-trailers';
const CONSTRAINT_MESSAGE =
  'Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (1). ' +
  'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.';

describe('lore validate empty-commit-trailers (real git integration)', () => {
  let root: string;
  let env: Record<string, string>;
  const savedEnv: Record<string, string | undefined> = {};

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: root, env, encoding: 'utf-8' });

  const writeMessage = (name: string, message: string): string => {
    const file = join(root, name);
    writeFileSync(file, message);
    return file;
  };

  const runValidate = async (
    args: readonly string[],
  ): Promise<{ output: JsonValidationOutput; exitCode: number | undefined }> => {
    const gitClient = new GitClient(root);
    const trailerParser = new TrailerParser();
    const program = new Command();
    registerValidateCommand(program, {
      validator: new Validator(trailerParser, new AtomRepository(gitClient, trailerParser), DEFAULT_CONFIG),
      gitClient,
      pendingCommitReader: new PendingCommitReader(gitClient, new PendingCommitMessageParser(trailerParser), undefined),
      getFormatter: () => new JsonFormatter(),
      configStrict: false,
    });
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      await program.parseAsync(['node', 'lore', 'validate', ...args]);
    } finally {
      console.log = originalLog;
    }
    const exitCode = process.exitCode === undefined ? undefined : Number(process.exitCode);
    process.exitCode = undefined;
    return { output: JSON.parse(lines.join('\n')) as JsonValidationOutput, exitCode };
  };

  const ruleIssues = (output: JsonValidationOutput, index = 0) =>
    output.results[index].issues.filter((issue) => issue.rule === RULE);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lore-validate-empty-'));
    const emptyConfig = join(root, 'empty.gitconfig');
    writeFileSync(emptyConfig, '');
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    } as Record<string, string>;
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const) {
      savedEnv[key] = process.env[key];
      process.env[key] = env[key];
    }
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(root, 'app.js'), 'v1\n');
    git(['add', 'app.js']);
    git(['commit', '-q', '-m', 'feat: app\n\nLore-id: aaaa1111\nConstraint: keep it small']);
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

  it('accepts a Supersedes-only empty commit', async () => {
    git(['commit', '-q', '--allow-empty', '-m', 'chore(lore): retire\n\nLore-id: bbbb2222\nSupersedes: aaaa1111']);

    const { output, exitCode } = await runValidate(['--last', '1']);

    expect(ruleIssues(output)).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  it('warns (exit 2) on an empty commit carrying a Constraint, and --strict makes it an error (exit 1)', async () => {
    const message = 'chore: decide without files\n\nLore-id: cccc3333\nConstraint: must stay synchronous\n';
    const msgFile = writeMessage('MSG-EMPTY', message);
    git(['commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', msgFile]);

    const range = await runValidate(['--last', '1']);
    expect(ruleIssues(range.output)).toEqual([{ severity: 'warning', rule: RULE, message: CONSTRAINT_MESSAGE }]);
    expect(range.exitCode).toBe(2);

    const strict = await runValidate(['--last', '1', '--strict']);
    expect(ruleIssues(strict.output)).toEqual([{ severity: 'error', rule: RULE, message: CONSTRAINT_MESSAGE }]);
    expect(strict.exitCode).toBe(1);

    // Hook mode on the same message: the commit's files are unknown, so no issue.
    const hook = await runValidate(['--commit-msg-file', msgFile, '--strict']);
    expect(ruleIssues(hook.output)).toEqual([]);
    expect(hook.exitCode).toBeUndefined();
  });

  it('does not warn when the commit changes files', async () => {
    writeFileSync(join(root, 'app.js'), 'v2\n');
    git(['add', 'app.js']);
    git(['commit', '-q', '-m', 'feat: change app\n\nLore-id: dddd4444\nConstraint: must stay synchronous']);

    const { output } = await runValidate(['--last', '1']);

    expect(ruleIssues(output)).toEqual([]);
  });

  it('does not flag a clean merge that carries a decision trailer', async () => {
    // A clean merge is invisible to path queries too, but telling it apart
    // from a conflict-resolving merge needs a diff per merge: err toward no warning.
    git(['checkout', '-q', '-b', 'side']);
    writeFileSync(join(root, 'side.js'), 'side\n');
    git(['add', 'side.js']);
    git(['commit', '-q', '-m', 'feat: side']);
    git(['checkout', '-q', 'main']);
    git(['merge', '-q', '--no-ff', 'side', '-m', 'merge: side\n\nLore-id: eeee5555\nConstraint: must stay synchronous']);

    const { output, exitCode } = await runValidate(['--last', '1', '--strict']);

    expect(ruleIssues(output)).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  it('does not flag a conflict-resolving merge (path queries do show it)', async () => {
    git(['checkout', '-q', '-b', 'conflict']);
    writeFileSync(join(root, 'app.js'), 'from conflict branch\n');
    git(['commit', '-q', '-am', 'feat: conflict side']);
    git(['checkout', '-q', 'main']);
    writeFileSync(join(root, 'app.js'), 'from main\n');
    git(['commit', '-q', '-am', 'feat: main side']);
    expect(() => git(['merge', '-q', 'conflict'])).toThrow();
    writeFileSync(join(root, 'app.js'), 'resolved\n');
    git(['add', 'app.js']);
    git(['commit', '-q', '-m', 'merge: conflict\n\nLore-id: ffff6666\nConstraint: resolved by hand']);
    expect(git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ')).toHaveLength(3);

    const { output, exitCode } = await runValidate(['--last', '1', '--strict']);

    expect(ruleIssues(output)).toEqual([]);
    expect(exitCode).toBeUndefined();
  });
});
