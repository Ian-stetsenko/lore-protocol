//! The `empty-commit-trailers` rule: a commit that changes no files never
//! shows up in path queries, so the Constraint, Rejected and Directive values
//! it carries are invisible to `lore context <path>` and the narrow verbs.
//! Supersedes is fine there (supersession resolves HEAD-wide), which is why
//! empty commits are meant for retiring atoms.
//!
//! Shared, like `trailer_count_rule`, so `lore commit` ([`CommitBuilder`])
//! and `lore validate` ([`Validator`]) report the same warning for the same
//! message.
//!
//! [`CommitBuilder`]: super::commit_builder::CommitBuilder
//! [`Validator`]: super::validator::Validator

use crate::types::domain::TrailerKey;
use crate::types::output::ValidationIssue;
use crate::util::constants::DECISION_TRAILER_KEYS;

/// The warning for a commit that changes no files, when it carries decision
/// trailers. `count_of` returns how many values the message has for a
/// decision trailer.
pub fn find_empty_commit_trailer_issues(
    count_of: impl Fn(TrailerKey) -> usize,
) -> Vec<ValidationIssue> {
    let carried: Vec<String> = DECISION_TRAILER_KEYS
        .into_iter()
        .filter_map(|key| {
            let count = count_of(key);
            (count > 0).then(|| format!("{key} ({count})"))
        })
        .collect();
    if carried.is_empty() {
        return Vec::new();
    }
    vec![ValidationIssue::warning(
        "empty-commit-trailers",
        format!(
            "Commit changes no files, so path queries (context, constraints, rejected, directives) never show its {}. Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.",
            carried.join(", ")
        ),
    )]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_nothing_without_decision_trailers() {
        assert!(find_empty_commit_trailer_issues(|_| 0).is_empty());
        assert!(find_empty_commit_trailer_issues(|key| usize::from(
            key == TrailerKey::Supersedes || key == TrailerKey::Tested
        ))
        .is_empty());
    }

    #[test]
    fn lists_each_decision_trailer_with_its_count_in_protocol_order() {
        let issues = find_empty_commit_trailer_issues(|key| match key {
            TrailerKey::Directive => 1,
            TrailerKey::Constraint => 2,
            _ => 0,
        });

        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].rule, "empty-commit-trailers");
        assert_eq!(issues[0].severity, crate::types::output::Severity::Warning);
        assert_eq!(
            issues[0].message,
            "Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (2), Directive (1). Put them on a commit that changes the files they apply to; keep empty commits for Supersedes."
        );
    }

    #[test]
    fn names_rejected_alone() {
        let issues =
            find_empty_commit_trailer_issues(|key| usize::from(key == TrailerKey::Rejected) * 3);
        assert!(issues[0].message.contains("never show its Rejected (3)."));
    }
}
