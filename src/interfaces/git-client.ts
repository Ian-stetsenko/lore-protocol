export interface RawCommit {
  readonly hash: string;
  readonly date: string;
  readonly author: string;
  readonly subject: string;
  readonly body: string;
  readonly trailers: string;
  /** Files changed in this commit, collected in bulk by GitClient.log. A merge commit lists none. */
  readonly filesChanged: readonly string[];
  /**
   * True when the commit has more than one parent. GitClient.log always sets
   * it; a source that cannot know (a pending commit in the commit-msg hook)
   * leaves it out.
   */
  readonly isMerge?: boolean;
}

export interface BlameLine {
  readonly commitHash: string;
  readonly lineNumber: number;
  readonly content: string;
}

export interface CommitResult {
  readonly hash: string;
  readonly success: boolean;
}

export interface CommitOptions {
  readonly amend?: boolean;
  readonly noEdit?: boolean;
  /** Pass --allow-empty: record a commit that changes no files (decision-only / retirement). */
  readonly allowEmpty?: boolean;
}

/**
 * git log's rename-following flag. Callers put it in IGitClient.log args
 * (PathResolver does for --follow-renames); only GitClient interprets it.
 */
export const GIT_FOLLOW_ARG = '--follow';

/** Object type of a path in the HEAD tree. */
export type HeadObjectType = 'blob' | 'tree' | 'commit';

export interface DriftQuery {
  readonly path: string;
  readonly sinceCommitHash: string;
}

export function driftQueryKey(sinceCommitHash: string, path: string): string {
  return `${sinceCommitHash}\0${path}`;
}

export interface LogOptions {
  /**
   * Pre-filter at the git level to commits that carry a Lore-id trailer line.
   * Lets git skip non-Lore history natively (million-commit repositories stay
   * usable); the trailer parser remains the authority on what is an atom.
   */
  readonly loreOnly?: boolean;
  /**
   * Push a conventional-commit scope pre-filter to the git layer as a
   * case-insensitive `--grep=\\(<scope>\\)` ANDed with the Lore-id pre-filter
   * via --all-match. Coarse by design (substring over the whole message);
   * the parser-level scope filter stays authoritative. It cannot drop an
   * atom with an ASCII single-line subject; wrapped multi-line subjects and
   * non-ASCII case folding are the documented residuals. Callers must not pass
   * their own --grep in args alongside this (git would AND it under
   * --all-match, silently narrowing their query); author patterns in args
   * also become case-insensitive while this is set, which matches the
   * parser-level author refinement; and the Lore-id pre-filter itself
   * case-folds while this is set (over-match only; the trailer parser stays
   * authoritative).
   */
  readonly scope?: string;
  /**
   * Pre-filter at the git level to commits carrying a `Supersedes:` trailer line;
   * `--all-match` ANDs it with `loreOnly` or `scope` when either is also set.
   * Used to build the HEAD supersession graph without scanning non-superseding
   * commits.
   */
  readonly supersedesOnly?: boolean;
  /**
   * Skip the bulk `--name-only` pass when the caller does not need `filesChanged`
   * (e.g., supersession edge collection). Leaves `filesChanged` empty and avoids
   * a second git process spawn.
   */
  readonly skipFilesChanged?: boolean;
}

export interface IGitClient {
  /**
   * Commits that `git log args` selects. With no revision in `args` (git's
   * implicit HEAD), an unborn HEAD yields `[]`. Explicit revisions
   * (`<a>..<b>`, a hash, `--all`, `--not`) are passed to git as given, and a
   * failure stays a `GitError`. Known residual: on an unborn HEAD, an
   * implicit-HEAD query whose pathspec git would reject (`-- ../outside`)
   * also yields `[]`, because git reports both errors in one failure.
   */
  log(args: readonly string[], options?: LogOptions): Promise<readonly RawCommit[]>;
  /**
   * Blame lines for a line range at HEAD. An unborn HEAD yields `[]`: no line
   * has a commit. Known residual, as for `log`: on an unborn HEAD a path or
   * line range git would reject also yields `[]`, because HEAD fails first.
   */
  blame(file: string, lineStart: number, lineEnd: number): Promise<readonly BlameLine[]>;
  commit(message: string, options?: CommitOptions): Promise<CommitResult>;
  hasStagedChanges(): Promise<boolean>;
  getRepoRoot(): Promise<string>;
  isInsideRepo(): Promise<boolean>;
  /**
   * Files one commit changes. A root commit lists every file it adds; a merge
   * commit lists none (no combined diff), as path queries see it.
   */
  getFilesChanged(commitHash: string): Promise<readonly string[]>;
  /**
   * Drift for one file: commits since `sinceCommitHash` that touched `path`,
   * on every branch; a merge counts when its result differs from each parent.
   * Must agree with `countCommitsSinceBatch`. `path` is a real repo-relative
   * path, as in `RawCommit.filesChanged`.
   */
  countCommitsSince(path: string, sinceCommitHash: string): Promise<number>;
  /**
   * Batch variant of `countCommitsSince` for staleness drift checks.
   * Returns a map keyed by `driftQueryKey(sinceCommitHash, path)` -> commit count,
   * omitting entries whose commit is not reachable from HEAD.
   */
  countCommitsSinceBatch?(queries: readonly DriftQuery[]): Promise<ReadonlyMap<string, number>>;
  resolveRef(ref: string): Promise<string>;
  /**
   * True when HEAD is unborn: a symbolic ref to a branch that has no commit
   * yet (a fresh `git init`, or `git checkout --orphan`). HEAD then names an
   * empty history, and log (with no revision of its own) and blame return no
   * commits instead of failing. False for a born HEAD, a detached HEAD, a
   * corrupt branch ref (the ref exists but its object is missing) and
   * outside a repository. Never throws.
   */
  isHeadUnborn(): Promise<boolean>;
  getHeadMessage(): Promise<string>;
  /**
   * Every file path in the HEAD tree, repo-relative and unquoted (real file
   * names, as in `RawCommit.filesChanged`), so the set compares directly
   * with `filesChanged` (which is repo-relative even under a user's
   * `diff.relative = true`). Same result from any subdirectory.
   */
  listHeadFiles(): Promise<ReadonlySet<string>>;
  /**
   * Object type of `path` in the HEAD tree: 'blob' for a file, 'tree' for a
   * directory, 'commit' for a submodule. git resolves the path as a pathspec
   * (relative to cwd, or absolute, through symlinks, with either separator on
   * Windows). null when HEAD has no such path (deleted, renamed away, unborn
   * HEAD, outside the repository).
   */
  getHeadPathType(path: string): Promise<HeadObjectType | null>;
}
