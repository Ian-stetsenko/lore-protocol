//! The `trailer-count` rule, shared by [`CommitBuilder`] (before the commit)
//! and [`Validator`] (on history) so both report the same warning for the
//! same message.
//!
//! [`CommitBuilder`]: super::commit_builder::CommitBuilder
//! [`Validator`]: super::validator::Validator

use crate::types::domain::TrailerKey;
use crate::types::output::ValidationIssue;
use crate::util::constants::{ARRAY_TRAILER_KEYS, MAX_TRAILER_VALUES};

/// One warning per array trailer with more than [`MAX_TRAILER_VALUES`]
/// values, in [`ARRAY_TRAILER_KEYS`] order. `count_of` returns how many
/// values the message has for an array trailer.
pub fn find_trailer_count_issues(count_of: impl Fn(TrailerKey) -> usize) -> Vec<ValidationIssue> {
    ARRAY_TRAILER_KEYS
        .into_iter()
        .filter_map(|key| {
            let count = count_of(key);
            (count > MAX_TRAILER_VALUES).then(|| {
                ValidationIssue::warning(
                    "trailer-count",
                    format!("More than {MAX_TRAILER_VALUES} values for {key} (got {count})"),
                )
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
