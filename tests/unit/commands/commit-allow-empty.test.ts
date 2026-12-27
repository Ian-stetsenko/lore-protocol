import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import { registerCommitCommand } from '../../../src/commands/commit.js';
import { CommitBuilder } from '../../../src/services/commit-builder.js';
import type { CommitInput } from '../../../src/services/commit-builder.js';
import type { TrailerParser } from '../../../src/services/trailer-parser.js';
import type { LoreIdGenerator } from '../../../src/services/lore-id-generator.js';
import type { IGitClient } from '../../../src/interfaces/git-client.js';
import type { IOutputFormatter } from '../../../src/interfaces/output-formatter.js';
import type { CommitInputResolver } from '../../../src/services/commit-input-resolver.js';
import type { HeadLoreIdReader } from '../../../src/services/head-lore-id-reader.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { LoreConfig } from '../../../src/types/config.js';
import { DEFAULT_CONFIG } from '../../../src/types/config.js';
import { JsonFormatter } from '../../../src/formatters/json-formatter.js';
import { NoStagedChangesError, ValidationError } from '../../../src/util/errors.js';

/**
 * `lore commit --allow-empty`: the staged-changes guard, the git option
 * passthrough, and the empty-commit context handed to CommitBuilder.validate.
 * Driven through Commander with a mocked IGitClient.
 */

const RETIRED_ID = 'a1b2c3d4';
const EMPTY_COMMIT_WARNING =
  'Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (1). ' +
  'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.';

function createMockGitClient(hasStaged: boolean): IGitClient {
  return {
    log: vi.fn().mockResolvedValue([]),
    blame: vi.fn().mockResolvedValue([]),
    commit: vi.fn().mockResolvedValue({ hash: 'abc1234', success: true }),
    hasStagedChanges: vi.fn().mockResolvedValue(hasStaged),
    getRepoRoot: vi.fn().mockResolvedValue('/repo'),
    isInsideRepo: vi.fn().mockResolvedValue(true),
    getFilesChanged: vi.fn().mockResolvedValue([]),
    countCommitsSince: vi.fn().mockResolvedValue(0),
    resolveRef: vi.fn().mockResolvedValue('abc1234'),
    isHeadUnborn: vi.fn().mockResolvedValue(false),
    getHeadMessage: vi.fn().mockResolvedValue(''),
    countAllCommits: vi.fn().mockResolvedValue(0),
    listTrackedFiles: vi.fn().mockResolvedValue([]),
  };
}

/** Real CommitBuilder: validate() runs the production rules; build() needs only these inert collaborators. */
function createBuilder(config: LoreConfig = DEFAULT_CONFIG): CommitBuilder {
  const inertParser = { serialize: vi.fn(() => `Lore-id: ${RETIRED_ID}`) } as unknown as TrailerParser;
  const inertGenerator = { generate: vi.fn(() => 'feedbeef') } as unknown as LoreIdGenerator;
  return new CommitBuilder(inertParser, inertGenerator, config);
}

function createDeps(options: {
  hasStaged: boolean;
  input?: CommitInput;
  config?: LoreConfig;
  formatter?: IOutputFormatter;
}) {
  const commitBuilder = createBuilder(options.config);
  vi.spyOn(commitBuilder, 'validate');
  return {
    commitBuilder,
    gitClient: createMockGitClient(options.hasStaged),
    getFormatter: () => options.formatter ?? new JsonFormatter(),
    commitInputResolver: {
      resolve: vi.fn().mockResolvedValue(
        options.input ?? { intent: 'chore(lore): retire', trailers: { Supersedes: [RETIRED_ID] } },
      ),
    } as unknown as CommitInputResolver,
    headLoreIdReader: { read: vi.fn().mockResolvedValue(null) } as unknown as HeadLoreIdReader,
    atomRepository: {
      resolveReferenceIds: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, {}]))),
      findNearMatchIds: vi.fn(async () => []),
    } as unknown as AtomRepository,
  };
}

async function runCommitCommand(args: string[], deps: ReturnType<typeof createDeps>): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerCommitCommand(program, deps);
  await program.parseAsync(['node', 'lore', 'commit', ...args]);
}

function lastJsonPayload(): Record<string, unknown> {
  const calls = vi.mocked(console.log).mock.calls;
  return JSON.parse(String(calls[calls.length - 1][0])) as Record<string, unknown>;
}

describe('lore commit --allow-empty', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  describe('staged-changes guard', () => {
    it('still throws NoStagedChangesError (exit 3) without the flag, before reading input', async () => {
      const deps = createDeps({ hasStaged: false });

      const run = runCommitCommand(['--intent', 'chore(lore): retire', '--supersedes', RETIRED_ID], deps);

      await expect(run).rejects.toBeInstanceOf(NoStagedChangesError);
      await expect(run).rejects.toMatchObject({
        exitCode: 3,
        message:
          'No staged changes. Stage files with `git add` before running `lore commit`, ' +
          'or pass --allow-empty for a decision-only commit (for example, one that only retires atoms with --supersedes).',
      });
      expect(deps.commitInputResolver.resolve).not.toHaveBeenCalled();
      expect(deps.atomRepository.resolveReferenceIds).not.toHaveBeenCalled();
      expect(deps.gitClient.commit).not.toHaveBeenCalled();
    });

    it('commits with nothing staged and passes allowEmpty to git', async () => {
      const deps = createDeps({ hasStaged: false });

      await runCommitCommand(['--allow-empty', '--intent', 'chore(lore): retire', '--supersedes', RETIRED_ID], deps);

      expect(deps.gitClient.commit).toHaveBeenCalledWith(expect.any(String), { allowEmpty: true });
      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: true });
      expect(lastJsonPayload().warnings).toEqual([]);
    });

    it('treats a commit with staged changes as a normal commit', async () => {
      const deps = createDeps({
        hasStaged: true,
        input: { intent: 'feat: x', trailers: { Constraint: ['keep it'] } },
      });

      await runCommitCommand(['--allow-empty', '--intent', 'feat: x'], deps);

      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: false });
      expect(deps.gitClient.commit).toHaveBeenCalledWith(expect.any(String), { allowEmpty: true });
      expect(lastJsonPayload().warnings).toEqual([]);
    });

    it('keeps the plain commit call when no mode flag is set', async () => {
      const deps = createDeps({ hasStaged: true });

      await runCommitCommand(['--intent', 'feat: x'], deps);

      expect(deps.gitClient.commit).toHaveBeenCalledWith(expect.any(String), undefined);
      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: false });
    });
  });

  describe('decision trailers on an empty commit', () => {
    const decisionInput: CommitInput = {
      intent: 'chore(lore): restate',
      trailers: { Constraint: ['must stay synchronous'], Supersedes: [RETIRED_ID] },
    };

    it('commits and carries one empty-commit-trailers warning in the JSON payload', async () => {
      const deps = createDeps({ hasStaged: false, input: decisionInput });

      await runCommitCommand(['--allow-empty'], deps);

      expect(deps.gitClient.commit).toHaveBeenCalledOnce();
      expect(lastJsonPayload().warnings).toEqual([
        { severity: 'warning', rule: 'empty-commit-trailers', message: EMPTY_COMMIT_WARNING },
      ]);
    });

    it('fails with exit 1 and commits nothing under [validation] strict = true', async () => {
      const deps = createDeps({
        hasStaged: false,
        input: decisionInput,
        config: { ...DEFAULT_CONFIG, validation: { ...DEFAULT_CONFIG.validation, strict: true } },
      });

      const run = runCommitCommand(['--allow-empty'], deps);

      await expect(run).rejects.toBeInstanceOf(ValidationError);
      await expect(run).rejects.toMatchObject({ exitCode: 1 });
      expect(deps.gitClient.commit).not.toHaveBeenCalled();
    });
  });

  describe('with --amend', () => {
    it('amends with allowEmpty and probes HEAD when nothing is staged', async () => {
      const deps = createDeps({ hasStaged: false });

      await runCommitCommand(['--amend', '--allow-empty'], deps);

      expect(deps.gitClient.getFilesChanged).toHaveBeenCalledWith('HEAD');
      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: true });
      expect(deps.gitClient.commit).toHaveBeenCalledWith(expect.any(String), { amend: true, allowEmpty: true });
    });

    it('is not an empty commit when HEAD changes files', async () => {
      const deps = createDeps({ hasStaged: false });
      vi.mocked(deps.gitClient.getFilesChanged).mockResolvedValue(['src/app.js']);

      await runCommitCommand(['--amend', '--allow-empty'], deps);

      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: false });
    });

    it('skips the HEAD probe when changes are staged', async () => {
      const deps = createDeps({ hasStaged: true });

      await runCommitCommand(['--amend', '--allow-empty'], deps);

      expect(deps.gitClient.getFilesChanged).not.toHaveBeenCalled();
      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: false });
    });

    it('never treats an amend without the flag as empty, and does not probe git', async () => {
      const deps = createDeps({ hasStaged: false });

      await runCommitCommand(['--amend'], deps);

      expect(deps.gitClient.hasStagedChanges).not.toHaveBeenCalled();
      expect(deps.gitClient.getFilesChanged).not.toHaveBeenCalled();
      expect(deps.commitBuilder.validate).toHaveBeenCalledWith(expect.anything(), { emptyCommit: false });
      expect(deps.gitClient.commit).toHaveBeenCalledWith(expect.any(String), { amend: true });
    });

    it('passes allowEmpty through --amend --no-edit without tripping the input-conflict check', async () => {
      const deps = createDeps({ hasStaged: false });

      await runCommitCommand(['--amend', '--no-edit', '--allow-empty'], deps);

      expect(deps.gitClient.commit).toHaveBeenCalledWith('', { amend: true, noEdit: true, allowEmpty: true });
      expect(deps.commitInputResolver.resolve).not.toHaveBeenCalled();
    });

    it('keeps --amend --no-edit without the flag unchanged', async () => {
      const deps = createDeps({ hasStaged: false });

      await runCommitCommand(['--amend', '--no-edit'], deps);

      expect(deps.gitClient.commit).toHaveBeenCalledWith('', { amend: true, noEdit: true });
    });
  });
});
