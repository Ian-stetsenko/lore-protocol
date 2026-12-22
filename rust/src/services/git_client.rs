//! Real git interaction layer built on `std::process::Command`.
//!
//! Adapter: wraps the volatile git CLI behind the stable
//! [`GitClient`](crate::interfaces::GitClient) port. All git format strings
//! live here; the repository layer never builds them.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::LazyLock;

use regex::Regex;

use crate::interfaces::git_client::{
    drift_query_key, BlameLine, CommitOptions, CommitResult, DriftQuery, GitClient, HeadObjectType,
    LogOptions, RawCommit, GIT_FOLLOW_ARG,
};
use crate::interfaces::git_config_reader::GitConfigReader;
use crate::util::{LoreError, Result};

/// Field separator: ASCII Unit Separator (0x1F). Delimits fields within a
/// single commit record. The git format string spells it `%x1F`.
const FIELD_SEP: char = '\x1F';

/// Record separator: ASCII Record Separator (0x1E). Delimits commit records
/// in `git log` output. The git format string spells it `%x1E`.
const RECORD_SEP: char = '\x1E';

/// Git log format using git's `%xNN` hex escapes.
/// Fields: hash, ISO date, author email, subject, body, trailers, parents.
const LOG_FORMAT: &str = "%H%x1F%aI%x1F%ae%x1F%s%x1F%b%x1F%(trailers:only,unfold)%x1F%P%x1E";

/// `git config --get` exits 1 when the key is not set.
const GIT_CONFIG_KEY_NOT_SET_EXIT_CODE: i32 = 1;

/// Config pinned on the git calls whose output this client parses (see
/// [`PINNED_SUBCOMMANDS`]), as leading `-c` pairs, so a user's settings
/// cannot change that output:
/// - `diff.relative=false`: `diff.relative = true` would make `--name-only`
///   paths cwd-relative and drop files outside cwd from a subdirectory.
/// - `log.follow=false`: `log.follow = true` turns every single-path log
///   into `--follow`, which rejects `--full-diff` and silently follows
///   renames. An explicit `--follow` (`--follow-renames`) still works.
/// - `log.showRoot=true`: with `false`, a root commit lists no changed files.
/// - `log.showSignature=false`: signature checks print gpg lines between the
///   formatted records.
/// - `i18n.logOutputEncoding=UTF-8`: output is decoded as UTF-8.
const PINNED_CONFIG: [&str; 10] = [
    "-c",
    "diff.relative=false",
    "-c",
    "log.follow=false",
    "-c",
    "log.showRoot=true",
    "-c",
    "log.showSignature=false",
    "-c",
    "i18n.logOutputEncoding=UTF-8",
];

/// Subcommands that get [`PINNED_CONFIG`]: the read commands whose output is
/// parsed. `commit` is deliberately absent: git exports `-c` settings to the
/// hooks it runs, so pinning it would change the config a user's hooks see.
const PINNED_SUBCOMMANDS: [&str; 5] = ["log", "diff", "diff-tree", "ls-tree", "blame"];

/// `git log` options that decide which commits count as drift, shared by the
/// batch and per-file drift counts so the two cannot disagree. This `-c`
/// follows the `log` subcommand: it is the combined-diff option, which lists
/// a merge's file only when the result differs from every parent.
const DRIFT_DIFF_ARGS: [&str; 3] = ["-c", "--name-only", "--no-renames"];

/// Path listings are read NUL-terminated (`-z`): git then prints every path
/// as is, with no `core.quotePath` C-quoting, so stored paths are the real
/// file names.
const NUL: char = '\0';

/// Git-level pre-filter for Lore commits ([`LogOptions::lore_only`]).
/// `--grep` is line-oriented, so the pattern anchors on a trailer-looking
/// line. Whitespace after the colon is optional because git accepts and
/// normalises `Lore-id:abcd1234`; the parser stays authoritative and still
/// rejects commits where the line sits in the body rather than the trailer
/// block. Combining with another `--grep` requires `--all-match` (git ORs
/// patterns by default); [`LogOptions::scope`] composes exactly that way.
const LORE_ONLY_ARGS: [&str; 2] = [
    "--extended-regexp",
    "--grep=^Lore-id:[[:space:]]*[0-9a-f]{8}",
];

/// Git-level pre-filter for the HEAD supersession walk
/// ([`LogOptions::supersedes_only`]): commits carrying a `Supersedes:`
/// trailer key. The match stops at the colon because git's trailer parser
/// also accepts a value folded onto its own line and a space before the
/// colon; the parser stays authoritative for the value. Combined with
/// another `--grep` it needs `--all-match`.
const SUPERSEDES_ONLY_ARGS: [&str; 3] = [
    "--all-match",
    "--extended-regexp",
    "--grep=^Supersedes[[:space:]]*:",
];

/// Flags that AND the scope grep with the Lore-id pre-filter, case-insensitively.
const SCOPE_GREP_FLAGS: [&str; 3] = ["--all-match", "--extended-regexp", "--regexp-ignore-case"];

/// Hashes per `git log --no-walk` call in the by-hash passes. 500 hashes of
/// 41 characters stay well under the 32,767-character Windows command line.
const NO_WALK_HASH_CHUNK: usize = 500;

/// `git log` options that select commits by message or identity. git applies
/// them before `--follow` tracks a rename, so under `--follow` they move from
/// the rename walk to the `--no-walk` pass over its hashes.
const COMMIT_FILTER_OPTIONS: [&str; 11] = [
    "--all-match",
    "--invert-grep",
    "--extended-regexp",
    "-E",
    "--regexp-ignore-case",
    "-i",
    "--fixed-strings",
    "-F",
    "--basic-regexp",
    "--perl-regexp",
    "-P",
];
const COMMIT_FILTER_PREFIXES: [&str; 3] = ["--grep=", "--author=", "--committer="];

/// `--max-count=<n>` and `-n<n>`; `-n <n>` is handled as a pair.
static MAX_COUNT_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:--max-count=|-n)([0-9]+)$").expect("valid regex"));

/// A full SHA-1 or SHA-256 commit hash.
static FULL_HASH_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$").expect("valid regex"));

/// Path spellings that always name a directory: `.`, `..` or ending in one.
static DOT_DIRECTORY_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|[\\/])\.\.?[\\/]?$").expect("valid regex"));

/// Blame porcelain header: a 40-hex commit hash at the start of a block.
static BLAME_HASH_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9a-f]{40})\s").expect("valid regex"));

/// Escape regex metacharacters for a POSIX ERE `--grep` pattern. Escaping
/// any other character is undefined behaviour in POSIX, so only these are.
fn escape_ere(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        if ".^$*+?()[]{}|\\".contains(ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

/// One `--format=%x1E<header> -z --name-only` record: its header and files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PathRecord {
    pub header: String,
    pub files: Vec<String>,
}

/// Parse `git log -z --name-only --format=%x1E<header>` output. With `-z`
/// git ends each header and each path with NUL and puts one newline before
/// a commit's first path, so the stream splits into NUL-separated tokens
/// where a token starting with 0x1E opens a record. Commits without files
/// (merges, empty commits) are records with no files.
pub(crate) fn parse_path_records(stdout: &str) -> Vec<PathRecord> {
    let mut records: Vec<PathRecord> = Vec::new();
    for token in stdout.split(NUL) {
        if let Some(header) = token.strip_prefix(RECORD_SEP) {
            records.push(PathRecord {
                header: header.to_owned(),
                files: Vec::new(),
            });
            continue;
        }
        let Some(current) = records.last_mut() else {
            continue;
        };
        if token.is_empty() {
            continue;
        }
        let file = if current.files.is_empty() {
            token.strip_prefix('\n').unwrap_or(token)
        } else {
            token
        };
        current.files.push(file.to_owned());
    }
    records
}

/// Split NUL-terminated `-z` path output into paths.
fn split_nul_paths(stdout: &str) -> Vec<String> {
    stdout
        .split(NUL)
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether `flag` appears among the options of a git argument list, i.e.
/// before any `--` pathspec separator. Matches the bare flag and its stuck
/// value forms (`--flag=x`, `-Lx`).
pub(crate) fn has_git_flag(args: &[String], flag: &str) -> bool {
    let options = match args.iter().position(|a| a == "--") {
        Some(index) => &args[..index],
        None => args,
    };
    let stuck_prefix = if flag.starts_with("--") {
        format!("{flag}=")
    } else {
        flag.to_owned()
    };
    options
        .iter()
        .any(|arg| arg == flag || arg.starts_with(&stuck_prefix))
}

/// Rename-walk arguments split from the commit filters git must not see first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FollowQuery {
    pub walk_args: Vec<String>,
    pub filter_args: Vec<String>,
    pub max_count: Option<usize>,
}

/// Split `--follow` log args into the rename walk (revisions, dates,
/// pathspec), the commit filters (`--grep`, `--author`, their modifiers) and
/// `--max-count`, which counts commits that pass the filters.
pub(crate) fn split_follow_args(args: &[String]) -> FollowQuery {
    let separator = args.iter().position(|a| a == "--");
    let (options, pathspec) = match separator {
        Some(index) => (&args[..index], &args[index..]),
        None => (args, &args[args.len()..]),
    };
    let mut walk_args: Vec<String> = Vec::new();
    let mut filter_args: Vec<String> = Vec::new();
    let mut max_count: Option<usize> = None;

    let mut index = 0;
    while index < options.len() {
        let arg = &options[index];
        let paired = if arg == "-n" {
            options.get(index + 1)
        } else {
            None
        };
        let candidate = match paired {
            Some(count) => format!("-n{count}"),
            None => arg.clone(),
        };
        if let Some(caps) = MAX_COUNT_PATTERN.captures(&candidate) {
            max_count = Some(caps[1].parse().unwrap_or(usize::MAX));
            if paired.is_some() {
                index += 1;
            }
        } else if COMMIT_FILTER_OPTIONS.contains(&arg.as_str())
            || COMMIT_FILTER_PREFIXES.iter().any(|p| arg.starts_with(p))
        {
            filter_args.push(arg.clone());
        } else {
            walk_args.push(arg.clone());
        }
        index += 1;
    }

    walk_args.extend_from_slice(pathspec);
    FollowQuery {
        walk_args,
        filter_args,
        max_count,
    }
}

/// [`GitClient`] implementation that spawns the `git` binary.
#[derive(Debug, Clone, Default)]
pub struct ProcessGitClient {
    cwd: Option<PathBuf>,
}

impl ProcessGitClient {
    /// Create a client running git in `cwd`; `None` uses the process's
    /// current directory.
    pub fn new(cwd: Option<PathBuf>) -> Self {
        ProcessGitClient { cwd }
    }

    /// Spawn `git <pins> <args>` and return its raw output. Read commands
    /// whose output is parsed get [`PINNED_CONFIG`].
    fn spawn(&self, args: &[&str]) -> Result<Output> {
        let first = args.first().copied().unwrap_or("");
        let mut cmd = Command::new("git");
        if PINNED_SUBCOMMANDS.contains(&first) {
            cmd.args(PINNED_CONFIG);
        }
        cmd.args(args).stdin(Stdio::null());
        if let Some(cwd) = &self.cwd {
            cmd.current_dir(cwd);
        }
        cmd.output()
            .map_err(|e| LoreError::git(format!("git {first} failed: {e}")))
    }

    /// Run `git <args>` and return stdout. Non-zero exit or spawn failure
    /// becomes `LoreError::Git("git <subcommand> failed: <stderr>")`.
    fn exec(&self, args: &[&str]) -> Result<String> {
        let first = args.first().copied().unwrap_or("");
        let output = self.spawn(args)?;
        if !output.status.success() {
            return Err(Self::failure(first, &output));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn failure(subcommand: &str, output: &Output) -> LoreError {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = if stderr.trim().is_empty() {
            output.status.to_string()
        } else {
            stderr.into_owned()
        };
        LoreError::git(format!("git {subcommand} failed: {detail}"))
    }

    /// The `git log` arguments after the [`LogOptions`] pre-filters: the
    /// `Supersedes` grep (when `supersedes_only`), the scope grep (when
    /// set), then the Lore-id grep (when `lore_only`), then the caller's
    /// args. The bulk `--name-only` pass reuses them verbatim.
    fn effective_log_args(args: &[String], options: &LogOptions) -> Vec<String> {
        let mut effective_args: Vec<String> = Vec::with_capacity(args.len() + 9);

        if options.supersedes_only {
            effective_args.extend(SUPERSEDES_ONLY_ARGS.map(str::to_owned));
        }
        // Conventional-commit scope pushdown: git skips commits whose message
        // never mentions "(scope)" at all. Coarse by design; `--all-match`
        // ANDs it with the Lore-id pre-filter instead of git's default OR.
        if let Some(scope) = options.scope.as_deref().filter(|s| !s.is_empty()) {
            effective_args.extend(SCOPE_GREP_FLAGS.map(str::to_owned));
            effective_args.push(format!("--grep=\\({}\\)", escape_ere(scope)));
        }
        if options.lore_only {
            effective_args.extend(LORE_ONLY_ARGS.map(str::to_owned));
        }
        effective_args.extend_from_slice(args);
        effective_args
    }

    fn read_commits(
        &self,
        args: &[String],
        is_follow: bool,
        has_l_flag: bool,
    ) -> Result<Vec<RawCommit>> {
        if is_follow {
            return self.log_following_renames(args);
        }
        if has_l_flag {
            return self.log_line_range(args);
        }
        let format_arg = format!("--format={LOG_FORMAT}");
        let mut full: Vec<&str> = vec!["log", &format_arg];
        full.extend(args.iter().map(String::as_str));
        Ok(Self::parse_log_output(&self.exec(&full)?))
    }

    /// `git log --follow` in two steps. git applies `--grep` and `--author`
    /// before `--follow` tracks a rename, so a rename commit they drop hides
    /// every commit made under the file's earlier names. The walk therefore
    /// lists hashes with no commit filters, and a `--no-walk=unsorted` pass
    /// over those hashes applies the filters in walk order; `--max-count`
    /// then counts the commits that passed.
    fn log_following_renames(&self, args: &[String]) -> Result<Vec<RawCommit>> {
        let query = split_follow_args(args);
        let mut walk: Vec<&str> = vec!["log", "--format=%H"];
        walk.extend(query.walk_args.iter().map(String::as_str));
        let stdout = self.exec(&walk)?;
        let hashes: Vec<&str> = stdout.split('\n').filter(|l| !l.is_empty()).collect();
        self.read_commits_by_hash(&hashes, &query.filter_args, query.max_count)
    }

    /// `git log -L` in two steps: the `-L` walk prints only a hash record per
    /// commit (`-s` drops the patch), and the commits are read by hash with
    /// [`LOG_FORMAT`]. git's default `-L` output follows user settings, so it
    /// is never parsed.
    fn log_line_range(&self, args: &[String]) -> Result<Vec<RawCommit>> {
        let mut walk: Vec<&str> = vec!["log", "-s", "--format=%x1E%H"];
        walk.extend(args.iter().map(String::as_str));
        let stdout = self.exec(&walk)?;
        // Each record starts with its hash line; anything after it (a patch,
        // on a git that ignores -s with -L) is skipped.
        let hashes: Vec<&str> = stdout
            .split(RECORD_SEP)
            .map(|record| record.split('\n').next().unwrap_or("").trim())
            .filter(|line| FULL_HASH_PATTERN.is_match(line))
            .collect();
        self.read_commits_by_hash(&hashes, &[], None)
    }

    /// Read commits by hash with [`LOG_FORMAT`], in the given order,
    /// [`NO_WALK_HASH_CHUNK`] hashes per `git log --no-walk=unsorted` call.
    /// `filter_args` drop commits; `max_count` caps the commits that pass.
    fn read_commits_by_hash(
        &self,
        hashes: &[&str],
        filter_args: &[String],
        max_count: Option<usize>,
    ) -> Result<Vec<RawCommit>> {
        let format_arg = format!("--format={LOG_FORMAT}");
        let mut commits: Vec<RawCommit> = Vec::new();
        for chunk in hashes.chunks(NO_WALK_HASH_CHUNK) {
            if max_count.is_some_and(|max| commits.len() >= max) {
                break;
            }
            let mut args: Vec<&str> = vec!["log", "--no-walk=unsorted", &format_arg];
            args.extend(filter_args.iter().map(String::as_str));
            args.extend_from_slice(chunk);
            commits.extend(Self::parse_log_output(&self.exec(&args)?));
        }
        if let Some(max) = max_count {
            commits.truncate(max);
        }
        Ok(commits)
    }

    /// Attach each commit's changed files in bulk.
    ///
    /// One extra `git log --name-only` pass over the same range replaces one
    /// `git diff-tree` spawn per commit. `--full-diff` keeps the whole file
    /// list when the query carries a pathspec; `--no-renames` matches
    /// diff-tree plumbing; merge commits list no files.
    ///
    /// `-L` cannot be re-run with `--name-only`, and `--follow` needs exactly
    /// one pathspec and rejects `--full-diff`, so for both the already-parsed
    /// hashes are listed via `--no-walk` instead, in chunks.
    fn with_files_changed(
        &self,
        mut commits: Vec<RawCommit>,
        args: &[String],
        list_by_hash: bool,
    ) -> Result<Vec<RawCommit>> {
        if commits.is_empty() {
            return Ok(commits);
        }

        let mut files_by_hash = if list_by_hash {
            let hashes: Vec<&str> = commits.iter().map(|c| c.hash.as_str()).collect();
            self.list_files_by_hash(&hashes)?
        } else {
            self.list_files_by_range(args)?
        };

        for commit in &mut commits {
            commit.files_changed = files_by_hash.remove(&commit.hash).unwrap_or_default();
        }
        Ok(commits)
    }

    /// Changed files of every commit the log args select, in one pass.
    fn list_files_by_range(&self, args: &[String]) -> Result<HashMap<String, Vec<String>>> {
        let mut full: Vec<&str> = vec![
            "log",
            "-z",
            "--name-only",
            "--no-renames",
            "--full-diff",
            "--format=%x1E%H",
        ];
        full.extend(args.iter().map(String::as_str));
        Ok(Self::parse_files_changed_output(&self.exec(&full)?))
    }

    /// Changed files of the given commits, one `git log --no-walk` per chunk.
    fn list_files_by_hash(&self, hashes: &[&str]) -> Result<HashMap<String, Vec<String>>> {
        let mut files_by_hash = HashMap::new();
        for chunk in hashes.chunks(NO_WALK_HASH_CHUNK) {
            let mut args: Vec<&str> = vec![
                "log",
                "-z",
                "--name-only",
                "--no-renames",
                "--format=%x1E%H",
                "--no-walk",
            ];
            args.extend_from_slice(chunk);
            files_by_hash.extend(Self::parse_files_changed_output(&self.exec(&args)?));
        }
        Ok(files_by_hash)
    }

    /// Parse `git log -z --name-only --format=%x1E%H` output into a
    /// hash -> files map. Commits without a diff (merges) map to no files.
    pub(crate) fn parse_files_changed_output(stdout: &str) -> HashMap<String, Vec<String>> {
        parse_path_records(stdout)
            .into_iter()
            .map(|record| (record.header.trim().to_owned(), record.files))
            .collect()
    }

    /// Drift counts for many `(since_commit_hash, path)` pairs in a single
    /// `git log -z -c --name-only --no-renames` pass over HEAD.
    ///
    /// Drift is the number of commits reachable from HEAD but not from the
    /// atom's commit that touched the file, on every branch: a walk without
    /// a pathspec does no history simplification. `-c` lists a merge only
    /// when its result differs from every parent. `count_commits_since`
    /// applies the same rule to one file. Since-commits that are unknown or
    /// ambiguous prefixes are omitted from the result.
    fn count_commits_since_batch_impl(
        &self,
        queries: &[DriftQuery],
    ) -> Result<HashMap<String, usize>> {
        let mut counts = HashMap::new();
        if queries.is_empty() {
            return Ok(counts);
        }

        let wanted_paths: HashSet<&str> = queries.iter().map(|q| q.path.as_str()).collect();
        let mut args: Vec<&str> = vec!["log", "-z", "--format=%x1E%H%x1F%P"];
        args.extend(DRIFT_DIFF_ARGS);
        args.push("HEAD");
        let stdout = self.exec(&args)?;
        let records = parse_path_records(&stdout);

        // Commits in log order, indexed so an ancestor walk marks a flat
        // array instead of a set of hash strings.
        let mut hashes: Vec<&str> = Vec::new();
        let mut parents_by_commit: Vec<Vec<&str>> = Vec::new();
        let mut commits_by_file: HashMap<&str, Vec<usize>> = HashMap::new();
        let mut index_by_hash: HashMap<&str, usize> = HashMap::new();

        for record in &records {
            let mut fields = record.header.trim().split(FIELD_SEP);
            let hash = fields.next().unwrap_or("");
            if hash.is_empty() {
                continue;
            }
            let parents: Vec<&str> = fields
                .next()
                .unwrap_or("")
                .trim()
                .split(' ')
                .filter(|p| !p.is_empty())
                .collect();

            let index = *index_by_hash.entry(hash).or_insert_with(|| {
                hashes.push(hash);
                parents_by_commit.push(Vec::new());
                hashes.len() - 1
            });
            parents_by_commit[index] = parents;

            for file_path in &record.files {
                if wanted_paths.contains(file_path.as_str()) {
                    commits_by_file
                        .entry(file_path.as_str())
                        .or_default()
                        .push(index);
                }
            }
        }

        let resolve_full_index = |input: &str| -> Option<usize> {
            if let Some(&index) = index_by_hash.get(input) {
                return Some(index);
            }
            let mut found: Option<usize> = None;
            for (index, hash) in hashes.iter().enumerate() {
                if hash.starts_with(input) {
                    if found.is_some() {
                        return None; // ambiguous prefix
                    }
                    found = Some(index);
                }
            }
            found
        };

        let parent_indexes: Vec<Vec<usize>> = parents_by_commit
            .iter()
            .map(|parents| {
                parents
                    .iter()
                    .filter_map(|p| index_by_hash.get(p).copied())
                    .collect()
            })
            .collect();

        // Group queries by since-commit so each ancestor walk runs once;
        // memory stays O(history) however many atoms are queried.
        let mut queries_by_since: Vec<(usize, Vec<&DriftQuery>)> = Vec::new();
        let mut group_by_since: HashMap<usize, usize> = HashMap::new();
        for query in queries {
            let Some(since_index) = resolve_full_index(&query.since_commit_hash) else {
                continue;
            };
            let group = *group_by_since.entry(since_index).or_insert_with(|| {
                queries_by_since.push((since_index, Vec::new()));
                queries_by_since.len() - 1
            });
            queries_by_since[group].1.push(query);
        }

        let mut is_ancestor = vec![false; hashes.len()];
        for (since_index, group) in queries_by_since {
            is_ancestor.fill(false);
            let mut stack = vec![since_index];
            while let Some(current) = stack.pop() {
                if is_ancestor[current] {
                    continue;
                }
                is_ancestor[current] = true;
                for &parent in &parent_indexes[current] {
                    if !is_ancestor[parent] {
                        stack.push(parent);
                    }
                }
            }

            for query in group {
                let count = commits_by_file
                    .get(query.path.as_str())
                    .map_or(0, |commits| {
                        commits.iter().filter(|&&c| !is_ancestor[c]).count()
                    });
                counts.insert(
                    drift_query_key(&query.since_commit_hash, &query.path),
                    count,
                );
            }
        }

        Ok(counts)
    }

    /// Parse the formatted (`LOG_FORMAT`) log output. Records are separated
    /// by 0x1E, fields within a record by 0x1F. Records with fewer than six
    /// fields are skipped; a record with more than one parent is a merge.
    pub(crate) fn parse_log_output(stdout: &str) -> Vec<RawCommit> {
        if stdout.trim().is_empty() {
            return Vec::new();
        }

        stdout
            .split(RECORD_SEP)
            .filter(|r| !r.trim().is_empty())
            .filter_map(|record| {
                let fields: Vec<&str> = record.split(FIELD_SEP).collect();
                if fields.len() < 6 {
                    return None;
                }
                let parent_count = fields
                    .get(6)
                    .map_or(0, |parents| parents.split_whitespace().count());
                Some(RawCommit {
                    hash: fields[0].trim().to_owned(),
                    date: fields[1].trim().to_owned(),
                    author: fields[2].trim().to_owned(),
                    subject: fields[3].trim().to_owned(),
                    body: fields[4].trim().to_owned(),
                    trailers: fields[5].trim().to_owned(),
                    files_changed: Vec::new(),
                    is_merge: parent_count > 1,
                })
            })
            .collect()
    }

    /// Parse `git blame --porcelain` output. A header line
    /// `<hash> <orig-line> <final-line> [<num-lines>]` opens a block; the
    /// tab-prefixed line that follows is the content.
    pub(crate) fn parse_blame_output(stdout: &str) -> Vec<BlameLine> {
        if stdout.trim().is_empty() {
            return Vec::new();
        }

        let mut results = Vec::new();
        let mut current_hash: Option<String> = None;
        let mut current_line_number: Option<u32> = None;

        for line in stdout.split('\n') {
            if let Some(caps) = BLAME_HASH_PATTERN.captures(line) {
                current_hash = Some(caps[1].to_owned());
                // Deviation from TS (listed in rust/README.md): an
                // unparsable final-line field yields `None` (the block is
                // skipped) rather than `NaN`.
                current_line_number = line
                    .split_whitespace()
                    .nth(2)
                    .and_then(|n| n.parse::<u32>().ok());
                continue;
            }

            if let Some(content) = line.strip_prefix('\t') {
                if let (Some(hash), Some(line_number)) =
                    (current_hash.take(), current_line_number.take())
                {
                    results.push(BlameLine {
                        commit_hash: hash,
                        line_number,
                        content: content.to_owned(),
                    });
                }
            }
        }

        results
    }
}

impl GitClient for ProcessGitClient {
    fn log(&self, args: &[String], options: LogOptions) -> Result<Vec<RawCommit>> {
        let effective_args = Self::effective_log_args(args, &options);
        let is_follow = has_git_flag(&effective_args, GIT_FOLLOW_ARG);
        let has_l_flag = has_git_flag(&effective_args, "-L");

        let commits = self.read_commits(&effective_args, is_follow, has_l_flag)?;

        if options.skip_files_changed {
            return Ok(commits);
        }
        // -L and --follow cannot be re-run with --full-diff, so their files
        // are listed by hash.
        self.with_files_changed(commits, &effective_args, has_l_flag || is_follow)
    }

    fn blame(&self, file: &str, line_start: u32, line_end: Option<u32>) -> Result<Vec<BlameLine>> {
        let line_range = match line_end {
            None => format!("{line_start},"),
            Some(end) => format!("{line_start},{end}"),
        };

        let stdout = self.exec(&["blame", "--porcelain", "-L", &line_range, file])?;
        Ok(Self::parse_blame_output(&stdout))
    }

    fn commit(&self, message: &str, options: CommitOptions) -> Result<CommitResult> {
        let mut args: Vec<&str> = vec!["commit"];
        if options.amend {
            args.push("--amend");
        }
        if options.allow_empty {
            args.push("--allow-empty");
        }
        if options.no_edit {
            args.push("--no-edit");
        } else {
            args.extend(["-m", message]);
        }
        self.exec(&args)?;

        // Ask git for the new HEAD instead of scraping the `[branch hash]`
        // summary line, whose shape varies (root commits, detached HEAD,
        // branch names with dots). --short uses the same abbreviation.
        let hash = self
            .exec(&["rev-parse", "--short", "HEAD"])?
            .trim()
            .to_owned();

        Ok(CommitResult {
            hash,
            success: true,
        })
    }

    fn has_staged_changes(&self) -> bool {
        self.exec(&["diff", "--cached", "--name-only"])
            .map(|out| !out.trim().is_empty())
            .unwrap_or(false)
    }

    fn repo_root(&self) -> Result<String> {
        let stdout = self.exec(&["rev-parse", "--show-toplevel"])?;
        Ok(stdout.trim().to_owned())
    }

    fn is_inside_repo(&self) -> bool {
        self.exec(&["rev-parse", "--is-inside-work-tree"]).is_ok()
    }

    fn files_changed(&self, commit_hash: &str) -> Result<Vec<String>> {
        let stdout = self.exec(&[
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-z",
            "-r",
            // A root commit has no parent to diff against: without --root it
            // would list no files and read as an empty commit.
            "--root",
            commit_hash,
        ])?;
        Ok(split_nul_paths(&stdout))
    }

    /// Commits in `<since>..HEAD` whose drift listing names `path`, the same
    /// rule as the batch pass, so the per-file fallback agrees with it on
    /// merged histories. Only this query adds `--full-history`: its pathspec
    /// would otherwise turn on TREESAME pruning. `:(top,literal)` anchors the
    /// stored repo-relative path at the root and never reads it as a glob.
    fn count_commits_since(&self, path: &str, since_commit_hash: &str) -> Result<usize> {
        let range = format!("{since_commit_hash}..HEAD");
        let pathspec = format!(":(top,literal){path}");
        let mut args: Vec<&str> = vec!["log", "--full-history", "-z"];
        args.extend(DRIFT_DIFF_ARGS);
        args.extend(["--format=%x1E", &range, "--", &pathspec]);
        let stdout = self.exec(&args)?;
        Ok(parse_path_records(&stdout)
            .iter()
            .filter(|record| record.files.iter().any(|f| f == path))
            .count())
    }

    fn count_commits_since_batch(
        &self,
        queries: &[DriftQuery],
    ) -> Option<Result<HashMap<String, usize>>> {
        Some(self.count_commits_since_batch_impl(queries))
    }

    fn resolve_ref(&self, reference: &str) -> Result<String> {
        let stdout = self.exec(&["rev-parse", reference])?;
        Ok(stdout.trim().to_owned())
    }

    fn head_message(&self) -> Result<String> {
        let stdout = self.exec(&["log", "-1", "--format=%B"])?;
        Ok(stdout.trim_end().to_owned())
    }

    fn list_head_files(&self) -> Result<HashSet<String>> {
        // --full-tree: repo-relative paths from any subdirectory, like log
        // --name-only. -z prints real paths, as files_changed entries are.
        let stdout = self.exec(&["ls-tree", "-r", "--name-only", "-z", "--full-tree", "HEAD"])?;
        Ok(split_nul_paths(&stdout).into_iter().collect())
    }

    fn head_path_type(&self, path: &str) -> Result<Option<HeadObjectType>> {
        if DOT_DIRECTORY_PATTERN.is_match(path) {
            return Ok(Some(HeadObjectType::Tree));
        }
        // ls-tree takes the path as a literal pathspec, so git resolves it
        // the way `git log -- <path>` will. Each line is
        // "<mode> <type> <object>\t<path>"; a file matches one entry and a
        // directory its own tree entry. `.` and `..` list the directory's
        // contents instead, so they are answered above.
        let pathspec = format!(":(literal){path}");
        let Ok(stdout) = self.exec(&["ls-tree", "HEAD", "--", &pathspec]) else {
            return Ok(None);
        };
        let entries: Vec<&str> = stdout.split('\n').filter(|l| !l.is_empty()).collect();
        Ok(match entries.as_slice() {
            [] => None,
            [entry] => entry.split(' ').nth(1).and_then(HeadObjectType::parse),
            _ => Some(HeadObjectType::Tree),
        })
    }
}

impl GitConfigReader for ProcessGitClient {
    fn config(&self, key: &str) -> Result<Option<String>> {
        let output = self.spawn(&["config", "--get", key])?;
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Ok(Some(
                stdout.strip_suffix('\n').unwrap_or(&stdout).to_owned(),
            ));
        }
        if output.status.code() == Some(GIT_CONFIG_KEY_NOT_SET_EXIT_CODE) {
            return Ok(None);
        }
        Err(Self::failure("config", &output))
    }
}

#[cfg(test)]
mod tests;
