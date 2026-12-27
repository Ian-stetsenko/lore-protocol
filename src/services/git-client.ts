import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  IGitClient,
  RawCommit,
  BlameLine,
  CommitResult,
  CommitOptions,
  HeadObjectType,
  LogOptions,
  DriftQuery,
} from '../interfaces/git-client.js';
import { driftQueryKey, GIT_FOLLOW_ARG } from '../interfaces/git-client.js';
import type { IGitConfigReader } from '../interfaces/git-config-reader.js';
import { GitError } from '../util/errors.js';

const execFile = promisify(execFileCb);

/** Default stdout buffer for git commands. */
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Buffer for history-length `--name-only` walks (countCommitsSinceBatch and
 * its per-file fallback countCommitsSince), whose output grows with history
 * size (roughly 50 bytes per commit plus one line per changed file).
 */
const HISTORY_WALK_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Field separator: ASCII Unit Separator (0x1F).
 * Used to delimit fields within a single commit record.
 * Note: We use %x1F in git format strings (not \x1F in the JS string passed to exec).
 */
const FIELD_SEP = '\x1F';

/**
 * Record separator: ASCII Record Separator (0x1E).
 * Used to delimit separate commit records in git log output.
 */
const RECORD_SEP = '\x1E';

/**
 * Git log format string using git's %xNN hex escape syntax.
 * Fields: hash, ISO date, author email, subject, body, trailers, parent hashes.
 * Fields separated by Unit Separator (1F), records by Record Separator (1E).
 */
const LOG_FORMAT = '%H%x1F%aI%x1F%ae%x1F%s%x1F%b%x1F%(trailers:only,unfold)%x1F%P%x1E';

/** `git config --get` exits 1 when the key is not set. */
const GIT_CONFIG_KEY_NOT_SET_EXIT_CODE = 1;

/** `git rev-parse --verify --quiet <ref>` exits 1 when the ref does not exist. */
const GIT_VERIFY_NOT_FOUND_EXIT_CODE = 1;

/** Appended to a revision-naming git failure while HEAD is unborn. */
const UNBORN_HEAD_HINT = 'The current branch has no commits yet.';

/**
 * Config pinned on the git calls whose output GitClient parses (see
 * PINNED_SUBCOMMANDS), as leading `-c` pairs, which work on every git
 * version, so a user's settings cannot change that output:
 * - diff.relative=false: a user's `diff.relative = true` would make
 *   --name-only paths cwd-relative and drop files outside cwd when run from
 *   a subdirectory.
 * - log.follow=false: `log.follow = true` turns every single-path log into
 *   --follow, which rejects --full-diff and silently follows renames.
 *   An explicit --follow (--follow-renames) still works.
 * - log.showRoot=true: with `false`, a root commit lists no changed files.
 * - log.showSignature=false: signature checks print gpg lines between the
 *   formatted records.
 * - i18n.logOutputEncoding=UTF-8: output is decoded as UTF-8.
 * Settings that only shape git's default, human-facing output (log.date,
 * format.pretty, log.abbrevCommit, log.decorate, notes, color.*) need no pin
 * because every log call passes an explicit --format, -L included.
 */
const PINNED_CONFIG: readonly string[] = [
  'diff.relative=false',
  'log.follow=false',
  'log.showRoot=true',
  'log.showSignature=false',
  'i18n.logOutputEncoding=UTF-8',
].flatMap((setting) => ['-c', setting]);

/**
 * Subcommands that get PINNED_CONFIG: the read commands whose output is
 * parsed. `commit` is deliberately absent: git exports `-c` settings to the
 * hooks it runs (GIT_CONFIG_PARAMETERS), so pinning it would change the
 * config a user's pre-commit or commit-msg hook sees.
 */
const PINNED_SUBCOMMANDS: ReadonlySet<string> = new Set(['log', 'diff', 'diff-tree', 'ls-tree', 'blame']);

/** A full SHA-1 or SHA-256 commit hash. */
const FULL_HASH_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * `git log` options that decide which commits count as drift, shared by
 * countCommitsSinceBatch and countCommitsSince so the two cannot disagree.
 * This `-c` follows the `log` subcommand: it is the combined-diff option,
 * which lists a merge's file only when the result differs from every parent.
 */
const DRIFT_DIFF_ARGS = ['-c', '--name-only', '--no-renames'] as const;

/**
 * Path listings are read NUL-terminated (`-z`): git then prints every path
 * as is, with no core.quotePath C-quoting of non-ASCII bytes, tabs, quotes
 * or newlines, so stored paths are the real file names.
 */
const NUL = '\0';

/** One `--format=%x1E<header> -z --name-only` record: its header and its files. */
interface PathRecord {
  readonly header: string;
  readonly files: readonly string[];
}

/**
 * Parse `git log -z --name-only --format=%x1E<header>` output. With -z git
 * ends each header and each path with NUL and puts one newline before a
 * commit's first path, so the stream splits into NUL-separated tokens where
 * a token starting with 0x1E opens a record. Commits without files (merges,
 * empty commits) are records with no files.
 */
function parsePathRecords(stdout: string): PathRecord[] {
  const records: { header: string; files: string[] }[] = [];
  for (const token of stdout.split(NUL)) {
    if (token.startsWith(RECORD_SEP)) {
      records.push({ header: token.slice(RECORD_SEP.length), files: [] });
      continue;
    }
    const current = records[records.length - 1];
    if (!current || token.length === 0) continue;
    current.files.push(current.files.length === 0 && token.startsWith('\n') ? token.slice(1) : token);
  }
  return records;
}

/** Split NUL-terminated `-z` path output into paths. */
function splitNulPaths(stdout: string): string[] {
  return stdout.split(NUL).filter(path => path.length > 0);
}

/** The git subcommand in an argument list, skipping leading `-c <name=value>` pairs. */
function subcommandOf(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === '-c') {
    index += 2;
  }
  return args[index];
}

/**
 * Blame porcelain line pattern.
 * Matches the commit hash at the start of each blame output block.
 */
const BLAME_HASH_PATTERN = /^([0-9a-f]{40})\s/;

/**
 * Git-level pre-filter for Lore commits (LogOptions.loreOnly).
 * `--grep` is line-oriented, so the pattern anchors on a trailer-looking line.
 * Whitespace after the colon is optional because git accepts and normalises
 * `Lore-id:abcd1234`; the parser stays authoritative and still rejects
 * commits where the line sits in the body rather than the trailer block.
 * Combining with another --grep requires --all-match (git ORs patterns by
 * default); LogOptions.scope composes exactly that way below.
 */
const LORE_ONLY_ARGS: readonly string[] = ['--extended-regexp', '--grep=^Lore-id:[[:space:]]*[0-9a-f]{8}'];

/**
 * Git-level pre-filter for the HEAD supersession walk: commits carrying a
 * `Supersedes:` trailer key. The match stops at the colon because git's
 * trailer parser also accepts a value folded onto its own line and a space
 * before the colon; the parser stays authoritative for the value. Combined
 * with another --grep it needs --all-match (log() adds it).
 */
const SUPERSEDES_ONLY_PATTERN = '^Supersedes[[:space:]]*:';

/**
 * Hashes per `git log --no-walk` call in the by-hash passes. 500 hashes of
 * 41 characters stay well under the 32,767-character Windows command line.
 */
const NO_WALK_HASH_CHUNK = 500;

/**
 * git log options that select commits by message or identity. git applies
 * them before --follow tracks a rename, so under --follow they move from the
 * rename walk to the --no-walk pass over its hashes (see logFollowingRenames).
 */
const COMMIT_FILTER_OPTIONS: ReadonlySet<string> = new Set([
  '--all-match',
  '--invert-grep',
  '--extended-regexp',
  '-E',
  '--regexp-ignore-case',
  '-i',
  '--fixed-strings',
  '-F',
  '--basic-regexp',
  '--perl-regexp',
  '-P',
]);
const COMMIT_FILTER_PREFIXES: readonly string[] = ['--grep=', '--author=', '--committer='];

/** `--max-count=<n>` and `-n<n>`; `-n <n>` is handled as a pair. */
const MAX_COUNT_PATTERN = /^(?:--max-count=|-n)(\d+)$/;

/** Rename-walk arguments split from the commit filters git must not see first. */
interface FollowQuery {
  readonly walkArgs: readonly string[];
  readonly filterArgs: readonly string[];
  readonly maxCount: number | null;
}

/**
 * Whether `flag` appears among the options of a git argument list, i.e.
 * before any `--` pathspec separator. Matches the bare flag and its stuck
 * value forms (`--flag=x`, `-Lx`).
 */
function hasGitFlag(args: readonly string[], flag: string): boolean {
  const separatorIndex = args.indexOf('--');
  const options = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
  const stuckPrefix = flag.startsWith('--') ? `${flag}=` : flag;
  return options.some(arg => arg === flag || arg.startsWith(stuckPrefix));
}

/**
 * Split `--follow` log args into the rename walk (revisions, dates,
 * pathspec), the commit filters (--grep, --author, their modifiers) and
 * --max-count, which counts commits that pass the filters.
 */
function splitFollowArgs(args: readonly string[]): FollowQuery {
  const separatorIndex = args.indexOf('--');
  const options = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
  const pathspec = separatorIndex === -1 ? [] : args.slice(separatorIndex);
  const walkArgs: string[] = [];
  const filterArgs: string[] = [];
  let maxCount: number | null = null;

  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    const pairedCount = arg === '-n' ? options[index + 1] : undefined;
    const countMatch = MAX_COUNT_PATTERN.exec(pairedCount === undefined ? arg : `-n${pairedCount}`);
    if (countMatch) {
      maxCount = parseInt(countMatch[1], 10);
      if (pairedCount !== undefined) index += 1;
    } else if (COMMIT_FILTER_OPTIONS.has(arg) || COMMIT_FILTER_PREFIXES.some(prefix => arg.startsWith(prefix))) {
      filterArgs.push(arg);
    } else {
      walkArgs.push(arg);
    }
  }

  return { walkArgs: [...walkArgs, ...pathspec], filterArgs, maxCount };
}

/**
 * Options whose value is the next argument, as Lore passes them:
 * PathResolver emits `['-L', 'a,b:file']`, and `-n <n>` is the pair
 * splitFollowArgs accepts. Their value is never a revision.
 */
const PAIRED_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-L', '-n']);

/**
 * Options that select the commits to walk from refs other than HEAD. A new
 * ref-selecting option a caller passes (e.g. --reflog, --stdin, --bisect,
 * --alternate-refs) must be added here; otherwise an unborn-HEAD failure of
 * that call would be masked as [].
 */
const REF_SELECTING_OPTIONS: readonly string[] = ['--all', '--branches', '--tags', '--remotes', '--glob', '--not'];

/**
 * Whether a git log argument list names a revision of its own, so git does
 * not fall back to its implicit HEAD: a positional token before any `--`
 * (a hash, a ref, a range) or a ref-selecting option (--all, --branches,
 * --tags, --remotes, --glob=, --not). Assumes Lore's convention of passing
 * every other valued option in stuck form (`--since=`, `--author=`,
 * `--max-count=`, `--grep=`, `-1`); an unstuck value reads as a revision,
 * which fails safe (the git error stays loud).
 */
export function namesRevision(args: readonly string[]): boolean {
  if (REF_SELECTING_OPTIONS.some(flag => hasGitFlag(args, flag))) {
    return true;
  }
  const separatorIndex = args.indexOf('--');
  const options = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    if (PAIRED_VALUE_OPTIONS.has(arg)) {
      index += 1;
    } else if (!arg.startsWith('-')) {
      return true;
    }
  }
  return false;
}

/** Path spellings that always name a directory: `.`, `..` or ending in one. */
const DOT_DIRECTORY_PATTERN = /(^|[\\/])\.\.?[\\/]?$/;

/** Split a list into consecutive chunks of at most `size` items. */
function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push(items.slice(offset, offset + size));
  }
  return chunks;
}

/**
 * Escape regex metacharacters for a POSIX ERE --grep pattern. Escaping any
 * other character is undefined behaviour in POSIX, so only these are escaped.
 */
function escapeEre(value: string): string {
  return value.replace(/[.^$*+?()[\]{}|\\]/g, (ch) => `\\${ch}`);
}

/**
 * Real git interaction layer using child_process.execFile.
 *
 * GoF: Adapter -- adapts the volatile git CLI to a stable domain interface.
 * SOLID: DIP -- services depend on IGitClient, not child_process.
 */
export class GitClient implements IGitClient, IGitConfigReader {
  private readonly cwd: string;

  constructor(cwd?: string) {
    this.cwd = cwd ?? process.cwd();
  }

  async log(args: readonly string[], options?: LogOptions): Promise<readonly RawCommit[]> {
    const effectiveArgs = this.withMessagePreFilters(args, options);
    const isFollow = hasGitFlag(effectiveArgs, GIT_FOLLOW_ARG);
    const hasLFlag = hasGitFlag(effectiveArgs, '-L');

    const commits = await this.orEmptyWhenUnborn(
      () => this.readCommits(effectiveArgs, isFollow, hasLFlag),
      [],
      namesRevision(effectiveArgs),
    );

    if (options?.skipFilesChanged) {
      return commits;
    }

    // -L and --follow cannot be re-run with --full-diff, so their files are
    // listed by hash.
    return this.withFilesChanged(commits, effectiveArgs, hasLFlag || isFollow);
  }

  /** Prepend the git-level message pre-filters LogOptions asks for. */
  private withMessagePreFilters(args: readonly string[], options?: LogOptions): readonly string[] {
    let effectiveArgs: readonly string[] = options?.loreOnly ? [...LORE_ONLY_ARGS, ...args] : args;
    if (options?.scope) {
      // Conventional-commit scope pushdown: git skips commits whose message
      // never mentions "(scope)" at all. Coarse by design (case-insensitive
      // substring over the whole message). For ASCII single-line subjects it
      // cannot drop an atom the parser-level filter would keep; wrapped
      // multi-line subjects and non-ASCII case folding are the known
      // exceptions. --all-match ANDs it with the Lore-id pre-filter instead
      // of git's default OR.
      effectiveArgs = [
        '--all-match',
        '--extended-regexp',
        '--regexp-ignore-case',
        `--grep=\\(${escapeEre(options.scope)}\\)`,
        ...effectiveArgs,
      ];
    }
    if (options?.supersedesOnly) {
      effectiveArgs = [
        '--all-match',
        '--extended-regexp',
        `--grep=${SUPERSEDES_ONLY_PATTERN}`,
        ...effectiveArgs,
      ];
    }
    return effectiveArgs;
  }

  private async readCommits(
    effectiveArgs: readonly string[],
    isFollow: boolean,
    hasLFlag: boolean,
  ): Promise<readonly RawCommit[]> {
    if (isFollow) {
      return this.logFollowingRenames(effectiveArgs);
    }
    if (hasLFlag) {
      return this.logLineRange(effectiveArgs);
    }
    return this.parseLogOutput(await this.exec(['log', `--format=${LOG_FORMAT}`, ...effectiveArgs]));
  }

  /**
   * `git log --follow` in two steps. git applies --grep and --author before
   * --follow tracks a rename, so a rename commit they drop (a plain `git mv`
   * without a Lore-id, say) hides every commit made under the file's earlier
   * names. The walk therefore lists hashes with no commit filters, and a
   * --no-walk=unsorted pass over those hashes applies the filters in walk
   * order; --max-count then counts the commits that passed, as it would
   * without --follow.
   */
  private async logFollowingRenames(args: readonly string[]): Promise<readonly RawCommit[]> {
    const { walkArgs, filterArgs, maxCount } = splitFollowArgs(args);
    const walkOutput = await this.exec(['log', '--format=%H', ...walkArgs], HISTORY_WALK_MAX_BUFFER);
    const hashes = walkOutput.split('\n').filter(line => line.length > 0);
    return this.readCommitsByHash(hashes, filterArgs, maxCount);
  }

  /**
   * `git log -L` in two steps: the -L walk prints only a hash record per
   * commit (`-s` drops the patch), and the commits are read by hash with
   * LOG_FORMAT. git's default -L output follows user settings (log.date,
   * format.pretty, log.abbrevCommit, notes), so it is never parsed.
   */
  private async logLineRange(args: readonly string[]): Promise<readonly RawCommit[]> {
    const stdout = await this.exec(['log', '-s', '--format=%x1E%H', ...args]);
    // Each record starts with its hash line; anything after it (a patch, on a
    // git that ignores -s with -L) is skipped.
    const hashes = stdout
      .split(RECORD_SEP)
      .map((record) => record.split('\n', 1)[0].trim())
      .filter((line) => FULL_HASH_PATTERN.test(line));
    return this.readCommitsByHash(hashes);
  }

  /**
   * Read commits by hash with LOG_FORMAT, in the given order, NO_WALK_HASH_CHUNK
   * hashes per `git log --no-walk=unsorted` call. filterArgs (--grep,
   * --author, ...) drop commits; maxCount caps the commits that pass.
   */
  private async readCommitsByHash(
    hashes: readonly string[],
    filterArgs: readonly string[] = [],
    maxCount: number | null = null,
  ): Promise<readonly RawCommit[]> {
    const commits: RawCommit[] = [];
    for (const chunk of chunked(hashes, NO_WALK_HASH_CHUNK)) {
      if (maxCount !== null && commits.length >= maxCount) break;
      const stdout = await this.exec([
        'log', '--no-walk=unsorted', `--format=${LOG_FORMAT}`, ...filterArgs, ...chunk,
      ]);
      commits.push(...this.parseLogOutput(stdout));
    }
    return maxCount === null ? commits : commits.slice(0, maxCount);
  }

  async blame(file: string, lineStart: number, lineEnd: number): Promise<readonly BlameLine[]> {
    const lineRange = lineEnd === -1
      ? `${lineStart},`
      : `${lineStart},${lineEnd}`;

    // blame always reads HEAD, so it never names a revision of its own.
    return this.orEmptyWhenUnborn(
      async () => this.parseBlameOutput(await this.exec(['blame', '--porcelain', '-L', lineRange, file])),
      [],
      false,
    );
  }

  /**
   * Run a HEAD reader and answer an unborn HEAD with `empty`. Only a GitError
   * is considered, and the repository is probed only after git has failed,
   * so born repositories pay no extra spawn. A call that names a revision of
   * its own is never answered as empty: its error stays, with a hint when
   * HEAD is unborn.
   */
  private async orEmptyWhenUnborn<T>(
    run: () => Promise<T>,
    empty: T,
    namesOwnRevision: boolean,
  ): Promise<T> {
    try {
      return await run();
    } catch (error: unknown) {
      if (!(error instanceof GitError) || !(await this.isHeadUnborn())) {
        throw error;
      }
      if (namesOwnRevision) {
        throw new GitError(`${error.message.trimEnd()}\n${UNBORN_HEAD_HINT}`);
      }
      return empty;
    }
  }

  async getConfig(key: string): Promise<string | null> {
    try {
      const { stdout } = await execFile('git', ['config', '--get', key], {
        cwd: this.cwd,
        encoding: 'utf-8',
      });
      return stdout.replace(/\n$/, '');
    } catch (error: unknown) {
      if ((error as { code?: unknown }).code === GIT_CONFIG_KEY_NOT_SET_EXIT_CODE) {
        return null;
      }
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      throw new GitError(`git config failed: ${stderr}`);
    }
  }

  async commit(message: string, options?: CommitOptions): Promise<CommitResult> {
    const args = ['commit'];
    if (options?.amend) args.push('--amend');
    if (options?.allowEmpty) args.push('--allow-empty');
    if (options?.noEdit) {
      args.push('--no-edit');
    } else {
      args.push('-m', message);
    }
    await this.exec(args);

    // Ask git for the new HEAD instead of scraping the `[branch hash]`
    // summary line, whose shape varies (root commits, detached HEAD,
    // branch names with dots). --short uses the same abbreviation.
    const hash = (await this.exec(['rev-parse', '--short', 'HEAD'])).trim();

    return { hash, success: true };
  }

  async getHeadMessage(): Promise<string> {
    const stdout = await this.exec(['log', '-1', '--format=%B']);
    return stdout.trimEnd();
  }

  async hasStagedChanges(): Promise<boolean> {
    try {
      const stdout = await this.exec(['diff', '--cached', '--name-only']);
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  async getRepoRoot(): Promise<string> {
    const stdout = await this.exec(['rev-parse', '--show-toplevel']);
    return stdout.trim();
  }

  async isInsideRepo(): Promise<boolean> {
    try {
      await this.exec(['rev-parse', '--is-inside-work-tree']);
      return true;
    } catch {
      return false;
    }
  }

  async getFilesChanged(commitHash: string): Promise<readonly string[]> {
    const stdout = await this.exec([
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-z',
      '-r',
      // A root commit has no parent to diff against: without --root it
      // would list no files and read as an empty commit.
      '--root',
      commitHash,
    ]);
    return splitNulPaths(stdout);
  }

  /**
   * Attach each commit's changed files in bulk.
   *
   * One extra `git log --name-only` pass over the same range replaces one
   * `git diff-tree` spawn per commit, which dominates query time on large
   * lore corpora and on platforms with expensive process spawns (Windows:
   * ~100ms per child process; 800+ atoms made every `lore log` take minutes).
   *
   * Parity notes vs the former per-commit `diff-tree --name-only -r`:
   * `--full-diff` keeps the whole file list when the query carries a pathspec
   * (plain `log --name-only -- <path>` would list only files under <path>);
   * `--no-renames` matches diff-tree plumbing, which lists both sides of a rename;
   * merge commits list no files either way; root commits now list their
   * files (diff-tree without --root always showed none).
   *
   * -L cannot be re-run with --name-only (its diff is the line range), and
   * --follow needs exactly one pathspec and rejects --full-diff, so for both
   * the already-parsed hashes are listed via --no-walk instead, in chunks of
   * NO_WALK_HASH_CHUNK hashes.
   */
  private async withFilesChanged(
    commits: readonly RawCommit[],
    args: readonly string[],
    listByHash: boolean,
  ): Promise<readonly RawCommit[]> {
    if (commits.length === 0) {
      return commits;
    }

    const filesByHash = listByHash
      ? await this.listFilesByHash(commits.map(c => c.hash))
      : await this.listFilesByRange(args);

    return commits.map(commit => ({
      ...commit,
      filesChanged: filesByHash.get(commit.hash) ?? [],
    }));
  }

  /** Changed files of every commit the log args select, in one pass. */
  private async listFilesByRange(args: readonly string[]): Promise<Map<string, readonly string[]>> {
    const stdout = await this.exec([
      'log', '-z', '--name-only', '--no-renames', '--full-diff', `--format=%x1E%H`, ...args,
    ]);
    return this.parseFilesChangedOutput(stdout);
  }

  /**
   * Changed files of the given commits, one `git log --no-walk` per chunk of
   * NO_WALK_HASH_CHUNK hashes so the command line stays within OS limits.
   */
  private async listFilesByHash(hashes: readonly string[]): Promise<Map<string, readonly string[]>> {
    const filesByHash = new Map<string, readonly string[]>();
    for (const chunk of chunked(hashes, NO_WALK_HASH_CHUNK)) {
      const stdout = await this.exec([
        'log', '-z', '--name-only', '--no-renames', `--format=%x1E%H`, '--no-walk', ...chunk,
      ]);
      for (const [hash, files] of this.parseFilesChangedOutput(stdout)) {
        filesByHash.set(hash, files);
      }
    }
    return filesByHash;
  }

  /**
   * Parse `git log -z --name-only --format=%x1E%H` output into a hash -> files
   * map. Commits without a diff (merges) map to no files.
   */
  private parseFilesChangedOutput(stdout: string): Map<string, readonly string[]> {
    return new Map(parsePathRecords(stdout).map(record => [record.header.trim(), record.files]));
  }

  /**
   * Drift for one file: commits in `<since>..HEAD` whose drift listing names
   * `path`, the same rule as countCommitsSinceBatch, so the per-file fallback
   * agrees with the batch pass on merged histories (#124).
   *
   * Only this query adds `--full-history`: its pathspec would otherwise turn
   * on TREESAME pruning and drop side-branch commits whose change a merge
   * discarded or a later commit reverted (plain `rev-list --count -- <path>`
   * undercounts those). The batch walk has no pathspec, so git never prunes
   * it. The exact-path check keeps glob characters in `path` from matching
   * other files, as the batch's exact lookup does. Each record is only a
   * separator plus the file name, so output stays small.
   */
  async countCommitsSince(path: string, sinceCommitHash: string): Promise<number> {
    // Paths stored in atoms are repository-relative (as git reports them),
    // while this client may run from a subdirectory. The `:(top)` pathspec
    // magic anchors the path at the repository root regardless of cwd, so
    // `lore stale` no longer reports zero drift from nested directories (#60).
    // `literal` matches the stored path itself, never as a glob.
    const stdout = await this.exec([
      'log',
      '--full-history',
      '-z',
      ...DRIFT_DIFF_ARGS,
      '--format=%x1E',
      `${sinceCommitHash}..HEAD`,
      '--',
      `:(top,literal)${path}`,
    ], HISTORY_WALK_MAX_BUFFER);
    return parsePathRecords(stdout).filter((record) => record.files.includes(path)).length;
  }

  /**
   * Compute drift counts for many `(sinceCommitHash, path)` pairs in a single
   * `git log --name-only --no-renames -c` pass over HEAD.
   *
   * Replaces O(atoms * files) serial per-file `countCommitsSince` spawns, which take
   * minutes on Windows and large lore corpora. Paths from `--name-only` are
   * always repository-relative regardless of cwd (preserving #60).
   *
   * Drift is the number of commits reachable from HEAD but not from the atom's
   * commit that touched the file, on every branch: a walk without a pathspec
   * does no history simplification, so side-branch commits count even when a
   * merge kept the other side or a later commit reverted them. `-c` lists a
   * merge only when its result differs from every parent (for example a
   * conflict resolution). countCommitsSince applies the same rule to one file.
   */
  async countCommitsSinceBatch(
    queries: readonly DriftQuery[],
  ): Promise<ReadonlyMap<string, number>> {
    const counts = new Map<string, number>();
    if (queries.length === 0) {
      return counts;
    }

    const wantedPaths = new Set(queries.map((q) => q.path));
    const stdout = await this.exec([
      'log',
      '-z',
      `--format=%x1E%H%x1F%P`,
      ...DRIFT_DIFF_ARGS,
      'HEAD',
    ], HISTORY_WALK_MAX_BUFFER);

    const parentsByHash = new Map<string, readonly string[]>();
    const commitsByFile = new Map<string, string[]>();

    for (const record of parsePathRecords(stdout)) {
      const [hash, parentsStr] = record.header.trim().split(FIELD_SEP);
      if (!hash) continue;

      const parents = (parentsStr ?? '').trim().split(' ').filter(Boolean);
      parentsByHash.set(hash, parents);

      for (const filePath of record.files) {
        if (!wantedPaths.has(filePath)) continue;
        let list = commitsByFile.get(filePath);
        if (!list) {
          list = [];
          commitsByFile.set(filePath, list);
        }
        list.push(hash);
      }
    }

    const resolveFullHash = (inputHash: string): string | null => {
      if (parentsByHash.has(inputHash)) {
        return inputHash;
      }
      let match: string | null = null;
      for (const fullHash of parentsByHash.keys()) {
        if (fullHash.startsWith(inputHash)) {
          if (match !== null) {
            return null; // ambiguous prefix
          }
          match = fullHash;
        }
      }
      return match;
    };

    // Index commits so an ancestor walk marks a flat byte array instead of
    // building a Set of hash strings. Walks are grouped by since-commit and run
    // one at a time, so memory stays O(history) however many atoms are queried.
    const indexByHash = new Map<string, number>();
    for (const hash of parentsByHash.keys()) {
      indexByHash.set(hash, indexByHash.size);
    }
    const parentIndexes: number[][] = [];
    for (const parents of parentsByHash.values()) {
      const indexes: number[] = [];
      for (const parent of parents) {
        const index = indexByHash.get(parent);
        if (index !== undefined) indexes.push(index);
      }
      parentIndexes.push(indexes);
    }

    const queriesBySince = new Map<number, DriftQuery[]>();
    for (const query of queries) {
      const fullHash = resolveFullHash(query.sinceCommitHash);
      if (fullHash === null) {
        continue;
      }
      const sinceIndex = indexByHash.get(fullHash)!;
      let group = queriesBySince.get(sinceIndex);
      if (!group) {
        group = [];
        queriesBySince.set(sinceIndex, group);
      }
      group.push(query);
    }

    const isAncestor = new Uint8Array(indexByHash.size);
    for (const [sinceIndex, group] of queriesBySince) {
      isAncestor.fill(0);
      const stack = [sinceIndex];
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (isAncestor[current] === 1) continue;
        isAncestor[current] = 1;
        for (const parent of parentIndexes[current]) {
          if (isAncestor[parent] === 0) stack.push(parent);
        }
      }

      for (const query of group) {
        let count = 0;
        for (const commitHash of commitsByFile.get(query.path) ?? []) {
          if (isAncestor[indexByHash.get(commitHash)!] === 0) {
            count += 1;
          }
        }
        counts.set(driftQueryKey(query.sinceCommitHash, query.path), count);
      }
    }

    return counts;
  }

  async resolveRef(ref: string): Promise<string> {
    const stdout = await this.exec(['rev-parse', ref]);
    return stdout.trim();
  }

  /**
   * Structural check, independent of git's localised messages: HEAD must be
   * a symbolic ref (a detached HEAD is never unborn) to a branch ref that
   * does not exist. `rev-parse --verify` without peeling finds a corrupt ref
   * (its object missing), so corruption is not reported as unborn. Neither
   * command's output depends on user config, so no PINNED_CONFIG is needed.
   * Not memoised: the first `lore commit` in a process makes HEAD born.
   */
  async isHeadUnborn(): Promise<boolean> {
    try {
      const branchRef = (await this.exec(['symbolic-ref', '--quiet', 'HEAD'])).trim();
      const exitCode = await this.execExitCode(['rev-parse', '--verify', '--quiet', branchRef]);
      return exitCode === GIT_VERIFY_NOT_FOUND_EXIT_CODE;
    } catch (error: unknown) {
      if (error instanceof GitError) {
        return false;
      }
      throw error;
    }
  }

  async listHeadFiles(): Promise<ReadonlySet<string>> {
    // --full-tree: repo-relative paths from any subdirectory, like log
    // --name-only. -z prints real paths, as filesChanged entries are.
    const stdout = await this.exec(
      ['ls-tree', '-r', '--name-only', '-z', '--full-tree', 'HEAD'],
      HISTORY_WALK_MAX_BUFFER,
    );
    return new Set(splitNulPaths(stdout));
  }

  async getHeadPathType(path: string): Promise<HeadObjectType | null> {
    if (DOT_DIRECTORY_PATTERN.test(path)) {
      return 'tree';
    }
    // ls-tree takes the path as a literal pathspec, so git resolves it the
    // same way `git log -- <path>` will: relative to cwd or absolute, through
    // symlinks, with either separator. Each line is
    // "<mode> <type> <object>\t<path>"; a file matches one entry and a
    // directory its own tree entry. `.` and `..` list the directory's
    // contents instead, so they are answered above.
    let stdout: string;
    try {
      stdout = await this.exec(['ls-tree', 'HEAD', '--', `:(literal)${path}`]);
    } catch (error: unknown) {
      if (error instanceof GitError) {
        return null;
      }
      throw error;
    }
    const entries = stdout.split('\n').filter(line => line.length > 0);
    if (entries.length === 0) {
      return null;
    }
    return entries.length === 1 ? (entries[0].split(' ')[1] as HeadObjectType) : 'tree';
  }

  /**
   * Parse the standard git log output with our custom format.
   * Records are separated by double null bytes; fields within a record
   * by single null bytes.
   */
  private parseLogOutput(stdout: string): readonly RawCommit[] {
    if (!stdout.trim()) {
      return [];
    }

    const records = stdout.split(RECORD_SEP).filter(r => r.trim().length > 0);
    const commits: RawCommit[] = [];

    for (const record of records) {
      const fields = record.split(FIELD_SEP);
      if (fields.length < 6) {
        continue;
      }

      commits.push({
        filesChanged: [],
        hash: fields[0].trim(),
        date: fields[1].trim(),
        author: fields[2].trim(),
        subject: fields[3].trim(),
        body: fields[4].trim(),
        trailers: fields[5].trim(),
        isMerge: (fields[6] ?? '').trim().split(/\s+/).filter(Boolean).length > 1,
      });
    }

    return commits;
  }

  /**
   * Parse git blame --porcelain output into BlameLine entries.
   */
  private parseBlameOutput(stdout: string): readonly BlameLine[] {
    if (!stdout.trim()) {
      return [];
    }

    const lines = stdout.split('\n');
    const results: BlameLine[] = [];
    let currentHash: string | null = null;
    let currentLineNumber: number | null = null;

    for (const line of lines) {
      // Lines starting with a hash (40 hex chars) start a new blame block
      const hashMatch = BLAME_HASH_PATTERN.exec(line);
      if (hashMatch) {
        currentHash = hashMatch[1];
        // The line format is: <hash> <orig-line> <final-line> [<num-lines>]
        const parts = line.split(/\s+/);
        currentLineNumber = parseInt(parts[2], 10);
        continue;
      }

      // Content line starts with a tab
      if (line.startsWith('\t') && currentHash !== null && currentLineNumber !== null) {
        results.push({
          commitHash: currentHash,
          lineNumber: currentLineNumber,
          content: line.slice(1), // remove leading tab
        });
        currentHash = null;
        currentLineNumber = null;
      }
    }

    return results;
  }

  /**
   * Execute a git command and return its exit code. Throws GitError only when
   * git could not run (no exit code).
   */
  private async execExitCode(args: readonly string[]): Promise<number> {
    try {
      await execFile('git', [...args], { cwd: this.cwd, encoding: 'utf-8' });
      return 0;
    } catch (error: unknown) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') {
        return code;
      }
      throw new GitError(`git ${subcommandOf(args)} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /**
   * Execute a git command and return stdout.
   * Throws GitError on non-zero exit or other errors.
   */
  private async exec(args: readonly string[], maxBuffer: number = DEFAULT_MAX_BUFFER): Promise<string> {
    try {
      const pins = PINNED_SUBCOMMANDS.has(subcommandOf(args) ?? '') ? PINNED_CONFIG : [];
      const { stdout } = await execFile('git', [...pins, ...args], {
        cwd: this.cwd,
        maxBuffer,
        encoding: 'utf-8',
      });
      return stdout;
    } catch (error: unknown) {
      if (error instanceof Error) {
        const execError = error as { stderr?: string; code?: number };
        const stderr = execError.stderr ?? error.message;
        throw new GitError(`git ${subcommandOf(args)} failed: ${stderr}`);
      }
      throw new GitError(`git ${subcommandOf(args)} failed: unknown error`);
    }
  }
}
