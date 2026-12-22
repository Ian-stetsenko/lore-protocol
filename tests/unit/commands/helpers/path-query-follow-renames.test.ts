import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import type { PathQueryDeps } from '../../../../src/commands/helpers/path-query.js';
import type { HeadObjectType } from '../../../../src/interfaces/git-client.js';
import { registerContextCommand } from '../../../../src/commands/context.js';
import { registerConstraintsCommand } from '../../../../src/commands/constraints.js';
import { PathResolver } from '../../../../src/services/path-resolver.js';
import { DEFAULT_CONFIG } from '../../../../src/types/config.js';
import { LoreError } from '../../../../src/util/errors.js';

/**
 * `--follow-renames` on the path-query pipeline (issue #108), driven through
 * Commander with a real PathResolver and mocked repository and git client.
 */

type Register = (program: Command, deps: PathQueryDeps) => void;

function buildHarness(register: Register, headType: HeadObjectType | null = 'blob') {
  const findByTarget = vi.fn().mockResolvedValue([]);
  const findByScope = vi.fn().mockResolvedValue([]);
  const findSupersedingAtoms = vi.fn().mockResolvedValue([]);
  const getHeadPathType = vi.fn(async () => headType);
  const deps = {
    atomRepository: { findByTarget, findByScope, findSupersedingAtoms, resolveFollowLinks: vi.fn() },
    supersessionResolver: {
      resolve: vi.fn(() => new Map()),
      filterActive: vi.fn((atoms: readonly unknown[]) => atoms),
    },
    pathResolver: new PathResolver(),
    gitClient: { getHeadPathType },
    getFormatter: () => ({ formatQueryResult: vi.fn(() => '') }),
    config: DEFAULT_CONFIG,
  } as unknown as PathQueryDeps;

  vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command();
  program.exitOverride();
  register(program, deps);
  return { program, findByTarget, findByScope, findSupersedingAtoms, getHeadPathType };
}

async function runExpectingError(program: Command, argv: string[]): Promise<LoreError> {
  const error = await program.parseAsync(['node', 'lore', ...argv]).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LoreError);
  expect((error as LoreError).exitCode).toBe(1);
  return error as LoreError;
}

describe.each<[string, Register]>([
  ['context', registerContextCommand],
  ['constraints', registerConstraintsCommand],
])('lore %s --follow-renames', (name, register) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes --follow to git for a file target', async () => {
    const harness = buildHarness(register);

    await harness.program.parseAsync(['node', 'lore', name, 'src/main.js', '--follow-renames']);

    expect(harness.getHeadPathType).toHaveBeenCalledWith('src/main.js');
    expect(harness.findByTarget).toHaveBeenCalledWith(
      ['--follow', '--', 'src/main.js'],
      expect.objectContaining({ follow: false }),
    );
  });

  it('combines with --follow (link following) without mixing the two up', async () => {
    const harness = buildHarness(register);

    await harness.program.parseAsync(['node', 'lore', name, 'src/main.js', '--follow-renames', '--follow']);

    expect(harness.findByTarget).toHaveBeenCalledWith(
      ['--follow', '--', 'src/main.js'],
      expect.objectContaining({ follow: true }),
    );
  });

  it('leaves the git args unchanged without the flag and never asks HEAD', async () => {
    const harness = buildHarness(register);

    await harness.program.parseAsync(['node', 'lore', name, 'src/main.js']);

    expect(harness.findByTarget).toHaveBeenCalledWith(['--', 'src/main.js'], expect.anything());
    expect(harness.getHeadPathType).not.toHaveBeenCalled();
  });

  it('rejects --scope before any git walk starts', async () => {
    const harness = buildHarness(register);

    const error = await runExpectingError(
      harness.program,
      [name, 'src/main.js', '--scope', 'auth', '--follow-renames'],
    );

    expect(error.message).toBe('--follow-renames needs a file target; --scope replaces the target.');
    expect(harness.findByScope).not.toHaveBeenCalled();
    expect(harness.findSupersedingAtoms).not.toHaveBeenCalled();
  });

  it.each([
    ['src/', 'a directory'],
    ['src/*.js', 'a glob pattern'],
  ])('rejects %s before any git walk starts', async (target, kind) => {
    const harness = buildHarness(register);

    const error = await runExpectingError(harness.program, [name, target, '--follow-renames']);

    expect(error.message).toBe(
      `--follow-renames needs one file; "${target}" is ${kind}. git can only follow renames of a single file.`,
    );
    expect(harness.findByTarget).not.toHaveBeenCalled();
    expect(harness.findSupersedingAtoms).not.toHaveBeenCalled();
  });

  it('rejects a directory written without a trailing slash, found through HEAD', async () => {
    const harness = buildHarness(register, 'tree');

    const error = await runExpectingError(harness.program, [name, 'src', '--follow-renames']);

    expect(error.message).toBe(
      '--follow-renames needs one file; "src" is a directory. git can only follow renames of a single file.',
    );
    expect(harness.findByTarget).not.toHaveBeenCalled();
    expect(harness.findSupersedingAtoms).not.toHaveBeenCalled();
  });

  it('follows a path HEAD no longer has', async () => {
    const harness = buildHarness(register, null);

    await harness.program.parseAsync(['node', 'lore', name, 'src/app.js', '--follow-renames']);

    expect(harness.findByTarget).toHaveBeenCalledWith(['--follow', '--', 'src/app.js'], expect.anything());
  });

  it('treats a line range as a plain line-range query (git -L already follows renames)', async () => {
    const harness = buildHarness(register, 'tree');

    await harness.program.parseAsync(['node', 'lore', name, 'src/main.js:3', '--follow-renames']);

    expect(harness.getHeadPathType).not.toHaveBeenCalled();
    expect(harness.findByTarget).toHaveBeenCalledWith(['-L', '3,3:src/main.js'], expect.anything());
  });
});
