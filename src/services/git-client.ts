import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  IGitClient,
  RawCommit,
  BlameLine,
  CommitResult,
  CommitOptions,
  LogOptions,
  DriftQuery,
} from '../interfaces/git-client.js';
import { driftQueryKey } from '../interfaces/git-client.js';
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
 * Fields: hash, ISO date, author email, subject, body, trailers.
 * Fields separated by Unit Separator (1F), records by Record Separator (1E).
 */
const LOG_FORMAT = '%H%x1F%aI%x1F%ae%x1F%s%x1F%b%x1F%(trailers:only,unfold)%x1E';

/** `git config --get` exits 1 when the key is not set. */
const GIT_CONFIG_KEY_NOT_SET_EXIT_CODE = 1;

/**
 * Global option pinning porcelain diff output (log --name-only, diff) to
 * repository-relative paths. A user's `diff.relative = true` would otherwise
 * make those paths cwd-relative and drop files outside cwd when run from a
 * subdirectory. `-c` works on every git version, unlike `--no-relative`.
 */
const REPO_RELATIVE_DIFF = ['-c', 'diff.relative=false'] as const;

/**
 * `git log` options that decide which commits count as drift, shared by
 * countCommitsSinceBatch and countCommitsSince so the two cannot disagree.
 * This `-c` follows the `log` subcommand: it is the combined-diff option,
 * which lists a merge's file only when the result differs from every parent.
 */
const DRIFT_DIFF_ARGS = ['-c', '--name-only', '--no-renames'] as const;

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
    const hasLFlag = effectiveArgs.some(arg => arg.startsWith('-L'));

    const baseArgs = hasLFlag
      ? ['log', ...effectiveArgs]
      : ['log', `--format=${LOG_FORMAT}`, ...effectiveArgs];

    const stdout = await this.exec(baseArgs);

    const commits = hasLFlag
      ? this.parseLFlagOutput(stdout)
      : this.parseLogOutput(stdout);

    if (options?.skipFilesChanged) {
      return commits;
    }

    return this.withFilesChanged(commits, effectiveArgs, hasLFlag);
  }

  async blame(file: string, lineStart: number, lineEnd: number): Promise<readonly BlameLine[]> {
    const lineRange = lineEnd === -1
      ? `${lineStart},`
      : `${lineStart},${lineEnd}`;

    const stdout = await this.exec([
      'blame',
      '--porcelain',
      `-L`,
      lineRange,
      file,
    ]);

    return this.parseBlameOutput(stdout);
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
      const stdout = await this.exec([...REPO_RELATIVE_DIFF, 'diff', '--cached', '--name-only']);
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
      '-r',
      // A root commit has no parent to diff against: without --root it
      // would list no files and read as an empty commit.
      '--root',
      commitHash,
    ]);
    return stdout.trim().split('\n').filter(line => line.length > 0);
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
   * The -L flag does not support --format, so there the already-parsed
   * hashes are queried via --no-walk instead.
   */
  private async withFilesChanged(
    commits: readonly RawCommit[],
    args: readonly string[],
    hasLFlag: boolean,
  ): Promise<readonly RawCommit[]> {
    if (commits.length === 0) {
      return commits;
    }

    const nameArgs = hasLFlag
      ? ['--name-only', '--no-renames', `--format=%x1E%H`, '--no-walk', ...commits.map(c => c.hash)]
      : ['--name-only', '--no-renames', '--full-diff', `--format=%x1E%H`, ...args];

    const stdout = await this.exec([...REPO_RELATIVE_DIFF, 'log', ...nameArgs]);
    const filesByHash = this.parseFilesChangedOutput(stdout);

    return commits.map(commit => ({
      ...commit,
      filesChanged: filesByHash.get(commit.hash) ?? [],
    }));
  }

  /**
   * Parse `git log --name-only --format=%x1E%H` output into a hash -> files map.
   * Each record is "<hash>\n\n<file per line>"; commits without a diff (merges)
   * emit only the hash line. Paths cannot contain \n and a 0x1E byte in a
   * path is pathological, so the split is unambiguous.
   */
  private parseFilesChangedOutput(stdout: string): Map<string, readonly string[]> {
    const map = new Map<string, readonly string[]>();
    if (!stdout.trim()) {
      return map;
    }

    for (const chunk of stdout.split(RECORD_SEP)) {
      if (!chunk.trim()) continue;
      const separatorIndex = chunk.indexOf('\n\n');
      if (separatorIndex === -1) {
        map.set(chunk.trim(), []);
        continue;
      }
      const hash = chunk.slice(0, separatorIndex).trim();
      const files = chunk
        .slice(separatorIndex + 2)
        .split('\n')
        .filter(line => line.length > 0);
      map.set(hash, files);
    }

    return map;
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
    const stdout = await this.exec([
      ...REPO_RELATIVE_DIFF,
      'log',
      '--full-history',
      ...DRIFT_DIFF_ARGS,
      '--format=%x1E',
      `${sinceCommitHash}..HEAD`,
      '--',
      `:(top)${path}`,
    ], HISTORY_WALK_MAX_BUFFER);
    return stdout
      .split(RECORD_SEP)
      .filter((record) => record.split(/\r?\n/).some((line) => line.trim() === path))
      .length;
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
      ...REPO_RELATIVE_DIFF,
      'log',
      `--format=%x1E%H%x1F%P`,
      ...DRIFT_DIFF_ARGS,
      'HEAD',
    ], HISTORY_WALK_MAX_BUFFER);

    const parentsByHash = new Map<string, readonly string[]>();
    const commitsByFile = new Map<string, string[]>();

    for (const chunk of stdout.split(RECORD_SEP)) {
      if (!chunk.trim()) continue;
      const newlineIndex = chunk.indexOf('\n');
      const header = (newlineIndex === -1 ? chunk : chunk.slice(0, newlineIndex)).trim();
      const [hash, parentsStr] = header.split(FIELD_SEP);
      if (!hash) continue;

      const parents = (parentsStr ?? '').trim().split(' ').filter(Boolean);
      parentsByHash.set(hash, parents);

      if (newlineIndex !== -1) {
        const fileLines = chunk.slice(newlineIndex + 1).split(/\r?\n/);
        for (const rawLine of fileLines) {
          const filePath = rawLine.trim();
          if (!filePath || !wantedPaths.has(filePath)) continue;
          let list = commitsByFile.get(filePath);
          if (!list) {
            list = [];
            commitsByFile.set(filePath, list);
          }
          list.push(hash);
        }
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

  async listHeadFiles(): Promise<ReadonlySet<string>> {
    // --full-tree: repo-relative paths from any subdirectory, like log
    // --name-only. No -z, so non-ASCII paths are quoted (core.quotePath)
    // exactly as filesChanged entries are.
    const stdout = await this.exec(
      ['ls-tree', '-r', '--name-only', '--full-tree', 'HEAD'],
      HISTORY_WALK_MAX_BUFFER,
    );
    return new Set(stdout.split('\n').filter((line) => line.length > 0));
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
      });
    }

    return commits;
  }

  /**
   * Parse git log -L output, which uses a different format.
   * The -L flag does not support --format, so we parse the default output.
   */
  private parseLFlagOutput(stdout: string): readonly RawCommit[] {
    if (!stdout.trim()) {
      return [];
    }

    const commits: RawCommit[] = [];
    // Split on commit lines -- each commit starts with "commit <hash>"
    const commitBlocks = stdout.split(/(?=^commit [0-9a-f]{40})/m);

    for (const block of commitBlocks) {
      if (!block.trim()) continue;

      const commitMatch = /^commit ([0-9a-f]{40})/.exec(block);
      if (!commitMatch) continue;

      const hash = commitMatch[1];

      const authorMatch = /^Author:\s+.*<(.+?)>/m.exec(block);
      const author = authorMatch ? authorMatch[1] : '';

      const dateMatch = /^Date:\s+(.+)$/m.exec(block);
      const date = dateMatch ? dateMatch[1].trim() : '';

      // The message starts after the header block (after the first blank line)
      const headerEndIndex = block.indexOf('\n\n');
      let subject = '';
      let body = '';
      let trailers = '';

      if (headerEndIndex !== -1) {
        // Everything after the header, but before the diff section
        const diffStart = block.indexOf('\ndiff --git');
        const messageEnd = diffStart !== -1 ? diffStart : block.length;
        const rawMessage = block.slice(headerEndIndex + 2, messageEnd).trim();

        // Undo the 4-space indent git applies to log messages
        const dedented = rawMessage.split('\n').map(l => l.replace(/^ {4}/, '')).join('\n');

        const msgLines = dedented.split('\n');
        subject = msgLines[0] ?? '';

        // Find the trailer block at the end
        const paragraphs = dedented.split(/\n\n+/);
        if (paragraphs.length > 1) {
          const lastParagraph = paragraphs[paragraphs.length - 1];
          const trailerLinePattern = /^[A-Za-z][A-Za-z0-9-]*:\s+/;
          const lastParaLines = lastParagraph.split('\n');
          const hasTrailers = lastParaLines.some(l => trailerLinePattern.test(l));

          if (hasTrailers) {
            trailers = lastParagraph;
            body = paragraphs.slice(1, -1).join('\n\n');
          } else {
            body = paragraphs.slice(1).join('\n\n');
          }
        }
      }

      commits.push({ hash, date, author, subject, body, trailers, filesChanged: [] });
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
   * Execute a git command and return stdout.
   * Throws GitError on non-zero exit or other errors.
   */
  private async exec(args: readonly string[], maxBuffer: number = DEFAULT_MAX_BUFFER): Promise<string> {
    try {
      const { stdout } = await execFile('git', args as string[], {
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
