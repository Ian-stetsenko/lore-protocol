import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerLogCommand } from '../../../src/commands/log.js';
import type { HeadObjectType } from '../../../src/interfaces/git-client.js';
import { PathResolver } from '../../../src/services/path-resolver.js';
import { LoreError } from '../../../src/util/errors.js';

/**
 * `lore log --follow-renames <path>` (issue #108), driven through Commander
 * with a real PathResolver and mocked repository and git client.
 */

function buildHarness(headType: HeadObjectType | null = 'blob') {
  const findAll = vi.fn().mockResolvedValue([]);
  const findByTarget = vi.fn().mockResolvedValue([]);
  const findSupersedingAtoms = vi.fn().mockResolvedValue([]);
  const getHeadPathType = vi.fn(async () => headType);
  vi.spyOn(console, 'log').mockImplementation(() => {});

  const program = new Command();
  program.exitOverride();
  registerLogCommand(program, {
    atomRepository: { findAll, findByTarget, findSupersedingAtoms },
    supersessionResolver: { resolve: vi.fn(() => new Map()) },
    pathResolver: new PathResolver(),
    gitClient: { getHeadPathType },
    getFormatter: () => ({ formatQueryResult: vi.fn(() => '') }),
  } as unknown as Parameters<typeof registerLogCommand>[1]);
  return { program, findAll, findByTarget, findSupersedingAtoms, getHeadPathType };
}

async function expectUsageError(argv: readonly string[], message: string, headType: HeadObjectType | null = 'blob') {
  const harness = buildHarness(headType);

  const error = await harness.program.parseAsync(['node', 'lore', 'log', ...argv]).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(LoreError);
  expect((error as LoreError).exitCode).toBe(1);
  expect((error as LoreError).message).toBe(message);
  expect(harness.findAll).not.toHaveBeenCalled();
  expect(harness.findByTarget).not.toHaveBeenCalled();
  expect(harness.findSupersedingAtoms).not.toHaveBeenCalled();
}

describe('lore log --follow-renames', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('follows one file through git log --follow', async () => {
    const harness = buildHarness();

    await harness.program.parseAsync(['node', 'lore', 'log', 'src/main.js', '--follow-renames', '--max-commits', '3']);

    expect(harness.getHeadPathType).toHaveBeenCalledWith('src/main.js');
    expect(harness.findByTarget).toHaveBeenCalledWith(
      ['--follow', '--', 'src/main.js'],
      expect.objectContaining({ maxCommits: 3 }),
    );
    expect(harness.findSupersedingAtoms).toHaveBeenCalledTimes(1);
  });

  it('passes paths through unchanged without the flag', async () => {
    const harness = buildHarness();

    await harness.program.parseAsync(['node', 'lore', 'log', 'src/a.js', 'src/b.js']);

    expect(harness.findByTarget).toHaveBeenCalledWith(['--', 'src/a.js', 'src/b.js'], expect.anything());
    expect(harness.getHeadPathType).not.toHaveBeenCalled();
  });

  it.each([
    [[] as string[]],
    [['src/a.js', 'src/b.js']],
  ])('rejects %j: exactly one path is required', async (paths) => {
    await expectUsageError(
      [...paths, '--follow-renames'],
      '--follow-renames takes exactly one path (git can follow one file).',
    );
  });

  it('rejects a line range', async () => {
    await expectUsageError(['src/main.js:3', '--follow-renames'], 'lore log takes paths; use lore context <file:line>');
  });

  it.each([
    ['src/', 'a directory'],
    ['src/*.js', 'a glob pattern'],
  ])('rejects %s as %s', async (path, kind) => {
    await expectUsageError(
      [path, '--follow-renames'],
      `--follow-renames needs one file; "${path}" is ${kind}. git can only follow renames of a single file.`,
    );
  });

  it('rejects a directory without a trailing slash, found through HEAD', async () => {
    await expectUsageError(
      ['src', '--follow-renames'],
      '--follow-renames needs one file; "src" is a directory. git can only follow renames of a single file.',
      'tree',
    );
  });
});
