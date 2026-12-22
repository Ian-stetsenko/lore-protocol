//! Rule-based validation of commits against the Lore protocol.
//!
//! Rule names and message strings are kept byte-identical to the
//! TypeScript implementation so JSON output stays compatible.

use crate::interfaces::git_client::RawCommit;
use crate::types::config::LoreConfig;
use crate::types::domain::{InvalidEnumValue, LoreTrailers, TrailerKey};
use crate::types::output::{CommitValidationResult, Severity, ValidationIssue};
use crate::util::constants::{enum_values_for, is_valid_lore_id};
use crate::util::js_text::{js_trim, js_trim_end, js_trim_start, strip_line_end_carriage_returns};
use crate::util::Result;

use super::atom_repository::AtomRepository;
use super::empty_commit_rule::find_empty_commit_trailer_issues;
use super::trailer_count_rule::find_trailer_count_issues;
use super::trailer_parser::TrailerParser;

/// What the caller knows about the commits beyond their messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ValidatorOptions {
    /// `RawCommit::files_changed` is the commit's real file list. False in
    /// hook mode, where the commit does not exist yet.
    pub files_known: bool,
}

impl Default for ValidatorOptions {
    fn default() -> Self {
        ValidatorOptions { files_known: true }
    }
}

/// Validates raw commits and reports per-commit issues.
///
/// Rule 1 of the TypeScript implementation (`trailer-format`, "Failed to
/// parse trailer block") is unreachable because the parser never fails, so
/// it is not implemented here; the rule name is kept for reference.
pub struct Validator<'a> {
    parser: &'a TrailerParser,
    repo: &'a AtomRepository<'a>,
    config: &'a LoreConfig,
}

impl<'a> Validator<'a> {
    pub fn new(
        parser: &'a TrailerParser,
        repo: &'a AtomRepository<'a>,
        config: &'a LoreConfig,
    ) -> Self {
        Validator {
            parser,
            repo,
            config,
        }
    }

    /// Validate every commit in order. Fails only when the reference index
    /// (a `git log --all` pass) cannot be built.
    pub fn validate(&self, commits: &[RawCommit]) -> Result<Vec<CommitValidationResult>> {
        self.validate_with(commits, ValidatorOptions::default())
    }

    /// [`Self::validate`] with what the caller knows beyond the messages.
    pub fn validate_with(
        &self,
        commits: &[RawCommit],
        options: ValidatorOptions,
    ) -> Result<Vec<CommitValidationResult>> {
        commits
            .iter()
            .map(|commit| self.validate_commit(commit, options))
            .collect()
    }

    fn validate_commit(
        &self,
        commit: &RawCommit,
        options: ValidatorOptions,
    ) -> Result<CommitValidationResult> {
        let mut issues: Vec<ValidationIssue> = Vec::new();

        // Rule 1 (`trailer-format`): the parser is infallible, see type docs.
        let trailers = self
            .parser
            .parse(&commit.trailers, &self.config.trailers.custom);
        let lore_id = if trailers.lore_id.is_empty() {
            None
        } else {
            Some(trailers.lore_id.clone())
        };

        // Rule 2: Lore-id present
        if trailers.lore_id.is_empty() {
            issues.push(ValidationIssue::error(
                "lore-id-present",
                "Lore-id trailer is missing",
            ));
        }

        // Rule 3: Lore-id format (8-char hex)
        if !trailers.lore_id.is_empty() && !is_valid_lore_id(&trailers.lore_id) {
            issues.push(ValidationIssue::error(
                "lore-id-format",
                format!(
                    "Lore-id \"{}\" is not a valid 8-character hex string",
                    trailers.lore_id
                ),
            ));
        }

        // Rule 4: Valid enum values (read from the raw block; parse() drops invalid ones)
        self.validate_enum_values(&commit.trailers, &mut issues);

        // Rule 5: Intent length (JS string length = UTF-16 code units)
        let subject_len = commit.subject.encode_utf16().count();
        let intent_max = self.config.validation.intent_max_length;
        if subject_len > intent_max {
            issues.push(ValidationIssue::warning(
                "intent-length",
                format!("Intent exceeds {intent_max} characters (got {subject_len})"),
            ));
        }

        // Rule 6: Required trailers present
        self.validate_required_trailers(&trailers, &mut issues);

        // Rule 7: Message line count
        let total_lines = self.count_message_lines(commit);
        let max_lines = self.config.validation.max_message_lines;
        if total_lines > max_lines {
            issues.push(ValidationIssue::warning(
                "message-length",
                format!("Message exceeds {max_lines} lines (got {total_lines})"),
            ));
        }

        // Rule 8: Reference format valid (8-char hex)
        Self::validate_reference_formats(&trailers, &mut issues);

        // Rule 9: More than MAX_TRAILER_VALUES of any trailer type (shared with CommitBuilder)
        issues.extend(find_trailer_count_issues(|key| {
            trailers.array_values(key).map_or(0, Vec::len)
        }));

        // Rule 10: Reference existence
        self.validate_reference_existence(&trailers, &mut issues)?;

        // Rule 11: Decision trailers on a commit that changes no files
        // (shared with CommitBuilder). Merge commits are skipped: git lists
        // no files for them, yet a merge that resolved a conflict does show
        // up in path queries; err toward no warning.
        if options.files_known && !commit.is_merge && commit.files_changed.is_empty() {
            issues.extend(find_empty_commit_trailer_issues(|key| {
                trailers.array_values(key).map_or(0, Vec::len)
            }));
        }

        let has_errors = issues.iter().any(|i| i.severity == Severity::Error);

        Ok(CommitValidationResult {
            commit: commit.hash.clone(),
            lore_id,
            valid: !has_errors,
            issues,
        })
    }

    fn validate_enum_values(&self, raw_trailers: &str, issues: &mut Vec<ValidationIssue>) {
        for InvalidEnumValue { key, value } in self.parser.find_invalid_enum_values(raw_trailers) {
            let allowed = enum_values_for(key).unwrap_or_default();
            issues.push(ValidationIssue::error(
                "invalid-enum",
                format!(
                    "Invalid {key} value: \"{value}\". Expected one of: {}",
                    allowed.join(", ")
                ),
            ));
        }
    }

    fn validate_required_trailers(
        &self,
        trailers: &LoreTrailers,
        issues: &mut Vec<ValidationIssue>,
    ) {
        for required in &self.config.trailers.required {
            if trailers.has_named(required) {
                continue;
            }
            let message = format!("Required trailer \"{required}\" is missing");
            issues.push(if self.config.validation.strict {
                ValidationIssue::error("required-trailer", message)
            } else {
                ValidationIssue::warning("required-trailer", message)
            });
        }
    }

    fn validate_reference_formats(trailers: &LoreTrailers, issues: &mut Vec<ValidationIssue>) {
        for key in TrailerKey::REFERENCE {
            let Some(values) = trailers.array_values(key) else {
                continue;
            };
            for value in values {
                if !is_valid_lore_id(value) {
                    issues.push(ValidationIssue::warning(
                        "reference-format",
                        format!(
                            "Invalid reference format in {key}: \"{value}\". Expected 8-character hex."
                        ),
                    ));
                }
            }
        }
    }

    /// Subject line, plus (blank line + body lines) and (blank line +
    /// trailer lines) when each block is non-empty.
    fn count_message_lines(&self, commit: &RawCommit) -> usize {
        let body = strip_line_end_carriage_returns(&commit.body);
        let body = js_trim_end(&body);
        let trailers = strip_line_end_carriage_returns(&commit.trailers);
        let trailers = js_trim_end(&trailers);

        let mut count = 1; // subject line
        if !js_trim(body).is_empty() {
            count += 1; // blank line between subject and body
            count += body.split('\n').count();
        }
        if !js_trim(trailers).is_empty() && !self.body_includes_trailer_block(body, trailers) {
            count += 1; // blank line before trailers
            count += trailers.split('\n').count();
        }
        count
    }

    /// Git's `%b` (and the hook-mode body) already ends with the trailer
    /// paragraph, whereas callers may also pass a narrative-only body
    /// alongside a separate trailer string. Detect when `body` already ends
    /// with the same trailer block so it is never counted twice.
    fn body_includes_trailer_block(&self, body: &str, trailers: &str) -> bool {
        if js_trim(body).is_empty() {
            return false;
        }
        let extracted = self.parser.extract_trailer_block(body);
        if extracted.is_empty() {
            return false;
        }
        let first_line = js_trim_start(trailers).split('\n').next().unwrap_or("");
        let Some(colon_index) = first_line.find(':').filter(|&i| i > 0) else {
            return false;
        };
        let first_key_prefix = &first_line[..=colon_index];
        extracted
            .split('\n')
            .any(|line| line.starts_with(first_key_prefix))
    }

    /// Warn for every well-formed referenced Lore-id (`Supersedes`,
    /// `Depends-on`, `Related`) that is not in the repository. Malformed ids
    /// are skipped here; `reference-format` already reported them.
    fn validate_reference_existence(
        &self,
        trailers: &LoreTrailers,
        issues: &mut Vec<ValidationIssue>,
    ) -> Result<()> {
        let ref_sets: Vec<(TrailerKey, &Vec<String>)> = TrailerKey::REFERENCE
            .iter()
            .filter_map(|key| trailers.array_values(*key).map(|v| (*key, v)))
            .filter(|(_, values)| !values.is_empty())
            .collect();

        let has_valid_ids = ref_sets
            .iter()
            .flat_map(|(_, values)| values.iter())
            .any(|id| is_valid_lore_id(id));

        // One shared index pass replaces one full-history grep per id.
        let index = if has_valid_ids {
            Some(self.repo.lore_id_index()?)
        } else {
            None
        };

        for (key, values) in ref_sets {
            for id in values {
                if !is_valid_lore_id(id) {
                    continue;
                }
                let found = index.as_ref().is_some_and(|idx| idx.contains_key(id));
                if !found {
                    issues.push(ValidationIssue::warning(
                        "reference-exists",
                        format!("Referenced atom \"{id}\" in {key} not found in repository"),
                    ));
                }
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests;
