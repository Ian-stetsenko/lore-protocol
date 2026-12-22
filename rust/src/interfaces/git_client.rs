//! Port for all git interaction.

use std::collections::{HashMap, HashSet};

use crate::util::Result;

/// One commit as returned by `git log`, before Lore parsing.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RawCommit {
    pub hash: String,
    /// Author date string exactly as git printed it (ISO 8601 for the
    /// formatted log, git's default format for `-L` output).
    pub date: String,
    /// Author email.
    pub author: String,
    pub subject: String,
    pub body: String,
    /// Raw trailer block (`%(trailers:only,unfold)`).
    pub trailers: String,
    /// Files changed in this commit, collected in bulk by `GitClient::log`.
    /// A merge commit lists none.
    pub files_changed: Vec<String>,
    /// The commit has more than one parent. `GitClient::log` always sets it;
    /// a source that cannot know (a pending commit in the commit-msg hook)
    /// leaves it `false`.
    pub is_merge: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlameLine {
    pub commit_hash: String,
    pub line_number: u32,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitResult {
    pub hash: String,
    pub success: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CommitOptions {
    pub amend: bool,
    pub no_edit: bool,
    /// Pass `--allow-empty`: record a commit that changes no files
    /// (decision-only / retirement).
    pub allow_empty: bool,
}

/// git log's rename-following flag. Callers put it in [`GitClient::log`]
/// args (the path resolver does for `--follow-renames`); only the git
/// client interprets it.
pub const GIT_FOLLOW_ARG: &str = "--follow";

/// Object type of a path in the HEAD tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeadObjectType {
    /// A file.
    Blob,
    /// A directory.
    Tree,
    /// A submodule.
    Commit,
}

impl HeadObjectType {
    /// Parse git's object type name (`blob`, `tree`, `commit`).
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "blob" => Some(HeadObjectType::Blob),
            "tree" => Some(HeadObjectType::Tree),
            "commit" => Some(HeadObjectType::Commit),
            _ => None,
        }
    }
}

/// One `(path, since-commit)` pair for a batched drift count.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DriftQuery {
    pub path: String,
    pub since_commit_hash: String,
}

/// Key of a [`DriftQuery`] in a [`GitClient::count_commits_since_batch`] result.
pub fn drift_query_key(since_commit_hash: &str, path: &str) -> String {
    format!("{since_commit_hash}\0{path}")
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LogOptions {
    /// Pre-filter at the git level to commits that carry a Lore-id trailer
    /// line. Lets git skip non-Lore history natively; the trailer parser
    /// remains the authority on what is an atom.
    pub lore_only: bool,
    /// Push a conventional-commit scope pre-filter to the git layer as a
    /// case-insensitive `--grep=\(<scope>\)` ANDed with the Lore-id
    /// pre-filter via `--all-match`. Coarse by design (substring over the
    /// whole message); the parser-level scope filter stays authoritative. It
    /// cannot drop an atom with an ASCII single-line subject; wrapped
    /// multi-line subjects and non-ASCII case folding are the documented
    /// residuals.
    ///
    /// Callers must not pass their own `--grep` in args alongside this (git
    /// would AND it under `--all-match`, silently narrowing their query).
    /// Author patterns in args also become case-insensitive while this is
    /// set, matching the parser-level author refinement, and the Lore-id
    /// pre-filter itself case-folds (over-match only; the trailer parser
    /// stays authoritative). An empty scope is ignored.
    pub scope: Option<String>,
    /// Pre-filter at the git level to commits carrying a `Supersedes:`
    /// trailer line; `--all-match` ANDs it with `lore_only` or `scope` when
    /// either is also set. Builds the HEAD supersession graph without
    /// scanning non-superseding commits.
    pub supersedes_only: bool,
    /// Skip the bulk `--name-only` pass when the caller does not need
    /// `files_changed` (e.g. supersession edge collection). Leaves
    /// `files_changed` empty and saves a second git spawn.
    pub skip_files_changed: bool,
}

impl LogOptions {
    pub const LORE_ONLY: LogOptions = LogOptions {
        lore_only: true,
        scope: None,
        supersedes_only: false,
        skip_files_changed: false,
    };

    /// Lore atoms carrying a `Supersedes` trailer, without changed files.
    pub const SUPERSEDING_ONLY: LogOptions = LogOptions {
        lore_only: true,
        scope: None,
        supersedes_only: true,
        skip_files_changed: true,
    };

    /// Lore-only discovery narrowed by a conventional-commit scope grep.
    pub fn lore_only_in_scope(scope: &str) -> Self {
        LogOptions {
            lore_only: true,
            scope: Some(scope.to_owned()),
            ..LogOptions::default()
        }
    }
}

/// Stable interface over the git CLI. All git access goes through this trait.
pub trait GitClient {
    /// Run `git log` with the given extra arguments and return parsed commits.
    fn log(&self, args: &[String], options: LogOptions) -> Result<Vec<RawCommit>>;

    /// `git blame --porcelain -L start,end file`. `line_end == None` means
    /// "to end of file".
    fn blame(&self, file: &str, line_start: u32, line_end: Option<u32>) -> Result<Vec<BlameLine>>;

    fn commit(&self, message: &str, options: CommitOptions) -> Result<CommitResult>;

    /// `false` on any failure.
    fn has_staged_changes(&self) -> bool;

    fn repo_root(&self) -> Result<String>;

    /// `false` on any failure.
    fn is_inside_repo(&self) -> bool;

    /// Files one commit changes. A root commit lists every file it adds; a
    /// merge commit lists none (no combined diff), as path queries see it.
    fn files_changed(&self, commit_hash: &str) -> Result<Vec<String>>;

    /// Drift for one file: commits since `since_commit_hash` that touched
    /// `path`, on every branch; a merge counts when its result differs from
    /// each parent. Must agree with [`Self::count_commits_since_batch`].
    /// `path` is a real repo-relative path, as in `RawCommit::files_changed`.
    fn count_commits_since(&self, path: &str, since_commit_hash: &str) -> Result<usize>;

    /// Batch variant of [`Self::count_commits_since`] for staleness drift
    /// checks: a map keyed by [`drift_query_key`] -> commit count, omitting
    /// entries whose commit is not reachable from HEAD. `None` when the
    /// client does not support batching (callers fall back to per-file
    /// counts).
    fn count_commits_since_batch(
        &self,
        _queries: &[DriftQuery],
    ) -> Option<Result<HashMap<String, usize>>> {
        None
    }

    fn resolve_ref(&self, reference: &str) -> Result<String>;

    /// Full message (`%B`) of HEAD, trailing whitespace trimmed.
    fn head_message(&self) -> Result<String>;

    /// Every file path in the HEAD tree, repo-relative and unquoted (real
    /// file names, as in `RawCommit::files_changed`). Same result from any
    /// subdirectory.
    fn list_head_files(&self) -> Result<HashSet<String>>;

    /// Object type of `path` in the HEAD tree. git resolves the path as a
    /// pathspec (relative to cwd, or absolute). `None` when HEAD has no such
    /// path (deleted, renamed away, unborn HEAD, outside the repository).
    fn head_path_type(&self, path: &str) -> Result<Option<HeadObjectType>>;
}
