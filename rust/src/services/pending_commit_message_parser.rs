//! Turns the commit-msg hook's message file into the [`RawCommit`] that
//! `git log` will report once the commit exists, so hook mode and range mode
//! validate the same message in the usual flows (#122).
//!
//! git runs the hook on COMMIT_EDITMSG before its cleanup, so the file can
//! still hold comment lines and, with `commit -v`, a scissors line and a
//! diff. This mirrors that cleanup, then splits the result like `%s` / `%b`
//! and takes trailers from the body only, as git's trailer parser never reads
//! the subject. Comment lines that the cleanup keeps (`-m`,
//! `cleanup=whitespace`) stay in the body but are skipped when looking for
//! trailers, as `%(trailers)` does.
//!
//! Known limits (as in TS): `git commit --cleanup=<mode>` is not visible to
//! the hook, so only `commit.cleanup` is honoured, and "an editor was used"
//! is read from `GIT_EDITOR` (`:` means no editor) or from git's verbose
//! template.
//!
//! Pure Fabrication: git's cleanup rules have no domain owner. Reading config
//! and the environment is [`PendingCommitReader`]'s job.
//!
//! [`PendingCommitReader`]: super::pending_commit_reader::PendingCommitReader

use chrono::{DateTime, SecondsFormat, Utc};

use crate::interfaces::git_client::RawCommit;
use crate::util::js_text::js_trim;

use super::trailer_parser::TrailerParser;

/// What the commit-msg hook can see of how git will clean up the message.
/// Raw values: the parser interprets them the way git does.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PendingMessageSettings {
    /// `core.commentString` (git 2.45+) or `core.commentChar`, or `None`
    /// when neither is set.
    pub comment_char: Option<String>,
    /// `commit.cleanup`, or `None` when unset.
    pub cleanup_mode: Option<String>,
    /// `GIT_EDITOR` in the hook's environment: git sets it to `:` when no
    /// editor is opened.
    pub git_editor: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct CleanupSteps {
    strip_comments: bool,
    normalize_whitespace: bool,
}

/// git sets GIT_EDITOR to this for the hook when the message was not edited
/// (`-m`, `-F`, `--no-edit`).
const NO_EDITOR: &str = ":";
const DEFAULT_COMMENT_CHAR: &str = "#";
const AUTO_COMMENT_CHAR: &str = "auto";
/// The characters `core.commentChar=auto` picks from, in git's order.
const AUTO_COMMENT_CANDIDATES: &str = "#;@!$%^&|:";
/// git's cut line, written after the comment char by `commit -v` and
/// `cleanup=scissors`.
const SCISSORS_TEXT: &str = " ------------------------ >8 ------------------------";
const PENDING_COMMIT_HASH: &str = "(pending)";

/// git's isspace() for trailing whitespace: space, tab and CR (LF already
/// split the lines), never `\v` or `\f`.
fn is_git_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r')
}

fn trim_trailing_whitespace(line: &str) -> &str {
    line.trim_end_matches(is_git_space)
}

fn is_blank(line: &str) -> bool {
    line.chars().all(is_git_space)
}

/// `commit.cleanup` modes (git-commit(1) `--cleanup`). An unknown value makes
/// git refuse the commit before the hook runs, so it falls back to `default`.
fn resolve_cleanup_steps(cleanup_mode: Option<&str>, is_editor_used: bool) -> CleanupSteps {
    let (strip_comments, normalize_whitespace) = match cleanup_mode {
        Some("verbatim") => (false, false),
        Some("whitespace") | Some("scissors") => (false, true),
        Some("strip") => (true, true),
        _ => (is_editor_used, true),
    };
    CleanupSteps {
        strip_comments,
        normalize_whitespace,
    }
}

/// Parses pending commit messages; see the module docs.
#[derive(Debug, Clone, Copy)]
pub struct PendingCommitMessageParser<'a> {
    trailer_parser: &'a TrailerParser,
}

impl<'a> PendingCommitMessageParser<'a> {
    pub fn new(trailer_parser: &'a TrailerParser) -> Self {
        PendingCommitMessageParser { trailer_parser }
    }

    /// [`Self::parse_at`] dated now.
    pub fn parse(&self, content: &str, settings: &PendingMessageSettings) -> RawCommit {
        self.parse_at(content, settings, Utc::now())
    }

    /// The commit git will create from `content`, dated `now`.
    pub fn parse_at(
        &self,
        content: &str,
        settings: &PendingMessageSettings,
        now: DateTime<Utc>,
    ) -> RawCommit {
        let raw_lines: Vec<&str> = content.split('\n').collect();
        let comment_prefix = resolve_comment_prefix(settings, &raw_lines);
        let scissors_index = comment_prefix
            .as_deref()
            .and_then(|prefix| find_verbose_scissors(&raw_lines, prefix));
        // git writes the verbose template only when it set up an editor, even
        // one that is `:`, so a scissors pair also means "an editor was used".
        let is_editor_used =
            settings.git_editor.as_deref() != Some(NO_EDITOR) || scissors_index.is_some();
        let kept_lines = match scissors_index {
            Some(index) => &raw_lines[..index],
            None => &raw_lines[..],
        };
        // Under verbatim git keeps line-ending CRs; dropping them here only
        // matches what GitClient and TrailerParser see after normalising.
        let lines: Vec<&str> = kept_lines
            .iter()
            .map(|line| line.trim_end_matches('\r'))
            .collect();

        let steps = resolve_cleanup_steps(settings.cleanup_mode.as_deref(), is_editor_used);
        let cleaned = clean_up(lines, comment_prefix.as_deref(), steps);
        let (subject, body) = split_subject_and_body(&cleaned);
        let log_comment_prefix = resolve_log_comment_prefix(settings.comment_char.as_deref());
        let trailer_source = body
            .split('\n')
            .filter(|line| !line.starts_with(log_comment_prefix))
            .collect::<Vec<_>>()
            .join("\n");

        RawCommit {
            hash: PENDING_COMMIT_HASH.to_owned(),
            date: now.to_rfc3339_opts(SecondsFormat::Millis, true),
            author: String::new(),
            subject,
            body,
            trailers: self.trailer_parser.extract_trailer_block(&trailer_source),
            files_changed: Vec::new(),
            is_merge: false,
        }
    }
}

/// The comment prefix git will use, or `None` when no line can be a comment
/// (`auto` without an editor: git picks a character no line starts with).
fn resolve_comment_prefix(settings: &PendingMessageSettings, raw_lines: &[&str]) -> Option<String> {
    let comment_char = match settings.comment_char.as_deref() {
        None | Some("") => return Some(DEFAULT_COMMENT_CHAR.to_owned()),
        Some(value) => value,
    };
    if comment_char != AUTO_COMMENT_CHAR {
        return Some(comment_char.to_owned());
    }
    if let Some(scissors_char) = AUTO_COMMENT_CANDIDATES
        .chars()
        .find(|candidate| find_verbose_scissors(raw_lines, &candidate.to_string()).is_some())
    {
        return Some(scissors_char.to_string());
    }
    (settings.git_editor.as_deref() != Some(NO_EDITOR))
        .then(|| infer_template_comment_char(raw_lines))
}

/// Index of the scissors line git writes for `-v` and `cleanup=scissors`.
/// git cuts there whether or not an editor ran, but only at a line ending in
/// a bare LF, so the raw (CR-preserving) line must match exactly. It must be
/// followed by git's own comment line, so a scissors line typed into a `-m`
/// message is kept, as git keeps it.
fn find_verbose_scissors(raw_lines: &[&str], comment_prefix: &str) -> Option<usize> {
    let scissors_line = format!("{comment_prefix}{SCISSORS_TEXT}");
    (0..raw_lines.len()).find(|&index| {
        raw_lines[index] == scissors_line
            && raw_lines
                .get(index + 1)
                .is_some_and(|next| next.starts_with(comment_prefix))
    })
}

/// The comment prefix `git log` uses when it parses trailers: `auto` only
/// applies while a message is edited, so log falls back to the default.
fn resolve_log_comment_prefix(comment_char: Option<&str>) -> &str {
    match comment_char {
        Some(value) if !value.is_empty() && value != AUTO_COMMENT_CHAR => value,
        _ => DEFAULT_COMMENT_CHAR,
    }
}

/// git's template comments close the file, so the last non-blank line
/// starts with the chosen character.
fn infer_template_comment_char(lines: &[&str]) -> String {
    let last_line = lines.iter().rev().find(|line| !is_blank(line)).copied();
    match last_line.and_then(|line| line.chars().next()) {
        Some(first) if AUTO_COMMENT_CANDIDATES.contains(first) => first.to_string(),
        _ => DEFAULT_COMMENT_CHAR.to_owned(),
    }
}

fn clean_up<'l>(
    lines: Vec<&'l str>,
    comment_prefix: Option<&str>,
    steps: CleanupSteps,
) -> Vec<&'l str> {
    let lines = match comment_prefix {
        Some(prefix) if steps.strip_comments => lines
            .into_iter()
            .filter(|line| !line.starts_with(prefix))
            .collect(),
        _ => lines,
    };
    if steps.normalize_whitespace {
        normalize_whitespace(&lines)
    } else {
        lines
    }
}

/// git's stripspace: drop trailing whitespace, collapse runs of blank lines
/// and remove leading and trailing blank lines.
fn normalize_whitespace<'l>(lines: &[&'l str]) -> Vec<&'l str> {
    let mut result: Vec<&str> = Vec::new();
    let mut has_pending_blank = false;
    for line in lines {
        let trimmed = trim_trailing_whitespace(line);
        if trimmed.is_empty() {
            has_pending_blank = !result.is_empty();
            continue;
        }
        if has_pending_blank {
            result.push("");
            has_pending_blank = false;
        }
        result.push(trimmed);
    }
    result
}

/// Split like git's `%s` / `%b`: the subject is the first paragraph with its
/// lines joined by spaces, the body is everything after it. Both are trimmed
/// as GitClient trims them.
fn split_subject_and_body(lines: &[&str]) -> (String, String) {
    let Some(subject_start) = lines.iter().position(|line| !is_blank(line)) else {
        return (String::new(), String::new());
    };
    let subject_end = lines
        .iter()
        .enumerate()
        .skip(subject_start + 1)
        .find(|(_, line)| is_blank(line))
        .map_or(lines.len(), |(index, _)| index);
    let subject = lines[subject_start..subject_end]
        .iter()
        .map(|line| trim_trailing_whitespace(line))
        .collect::<Vec<_>>()
        .join(" ");
    let body = lines[subject_end..].join("\n");
    (js_trim(&subject).to_owned(), js_trim(&body).to_owned())
}

#[cfg(test)]
mod tests;
