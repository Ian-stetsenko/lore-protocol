import type { IGitClient } from '../../interfaces/git-client.js';
import type { PathResolver } from '../../services/path-resolver.js';
import type { QueryTarget } from '../../types/query.js';
import { unfollowableTargetError } from '../../services/path-resolver.js';

/** What resolveFollowRenamesArgs needs: target resolution and a HEAD probe. */
export interface FollowRenamesDeps {
  readonly pathResolver: Pick<PathResolver, 'toGitLogArgs'>;
  readonly gitClient: Pick<IGitClient, 'getHeadPathType'>;
}

/**
 * git log arguments for a `--follow-renames` query on `target`.
 *
 * PathResolver rejects directories and globs it can recognise and leaves a
 * line range unchanged (git -L already follows renames). A file target is
 * then checked against HEAD: `src/services` (no trailing slash) classifies
 * as a file, and `git log --follow` on a directory silently returns wrong
 * results. A path HEAD does not have (deleted, or an earlier name of a
 * renamed file) is followed: that is what the flag is for.
 */
export async function resolveFollowRenamesArgs(
  target: QueryTarget,
  deps: FollowRenamesDeps,
): Promise<readonly string[]> {
  const gitLogArgs = deps.pathResolver.toGitLogArgs(target, { followRenames: true });
  if (target.type === 'file' && (await deps.gitClient.getHeadPathType(target.filePath)) === 'tree') {
    throw unfollowableTargetError(target.raw, 'directory');
  }
  return gitLogArgs;
}
