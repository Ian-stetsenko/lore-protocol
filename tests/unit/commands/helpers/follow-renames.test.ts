import { describe, it, expect, vi } from 'vitest';
import { resolveFollowRenamesArgs } from '../../../../src/commands/helpers/follow-renames.js';
import type { HeadObjectType } from '../../../../src/interfaces/git-client.js';
import { PathResolver } from '../../../../src/services/path-resolver.js';
import { LoreError } from '../../../../src/util/errors.js';

const pathResolver = new PathResolver();

function depsReturning(type: HeadObjectType | null) {
  return { pathResolver, gitClient: { getHeadPathType: vi.fn(async () => type) } };
}

async function expectDirectoryError(promise: Promise<unknown>, raw: string): Promise<void> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LoreError);
  expect((error as LoreError).exitCode).toBe(1);
  expect((error as LoreError).message).toBe(
    `--follow-renames needs one file; "${raw}" is a directory. git can only follow renames of a single file.`,
  );
}

describe('resolveFollowRenamesArgs', () => {
  it('follows a file HEAD knows as a blob', async () => {
    const deps = depsReturning('blob');

    const args = await resolveFollowRenamesArgs(pathResolver.parseTarget('src/main.ts'), deps);

    expect(args).toEqual(['--follow', '--', 'src/main.ts']);
    expect(deps.gitClient.getHeadPathType).toHaveBeenCalledWith('src/main.ts');
  });

  it('rejects a file target that HEAD knows as a directory', async () => {
    await expectDirectoryError(
      resolveFollowRenamesArgs(pathResolver.parseTarget('src/services'), depsReturning('tree')),
      'src/services',
    );
  });

  it.each<[string, HeadObjectType | null]>([
    ['a submodule', 'commit'],
    ['a path HEAD does not have (deleted or an earlier name)', null],
  ])('follows %s', async (_label, type) => {
    await expect(
      resolveFollowRenamesArgs(pathResolver.parseTarget('src/old-name.ts'), depsReturning(type)),
    ).resolves.toEqual(['--follow', '--', 'src/old-name.ts']);
  });

  it('rejects a trailing-slash directory without asking HEAD', async () => {
    const deps = depsReturning('blob');

    await expectDirectoryError(resolveFollowRenamesArgs(pathResolver.parseTarget('src/'), deps), 'src/');
    expect(deps.gitClient.getHeadPathType).not.toHaveBeenCalled();
  });

  it('leaves a line range unchanged without asking HEAD', async () => {
    const deps = depsReturning('tree');

    const args = await resolveFollowRenamesArgs(pathResolver.parseTarget('src/main.ts:10'), deps);

    expect(args).toEqual(['-L', '10,10:src/main.ts']);
    expect(deps.gitClient.getHeadPathType).not.toHaveBeenCalled();
  });
});
