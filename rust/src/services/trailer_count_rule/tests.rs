//! Port of `tests/unit/services/trailer-count-rule.test.ts`.

use std::cell::RefCell;

use super::*;

#[test]
fn should_return_no_issues_at_exactly_max_trailer_values_values() {
    assert_eq!(find_trailer_count_issues(|_| MAX_TRAILER_VALUES), vec![]);
}

#[test]
fn should_warn_once_per_array_trailer_over_the_limit_in_array_trailer_keys_order() {
    let count_of = |key: TrailerKey| match key {
        TrailerKey::Related => 6,
        TrailerKey::Constraint => 7,
        _ => 0,
    };

    let issues = find_trailer_count_issues(count_of);

    assert_eq!(
        issues,
        vec![
            ValidationIssue::warning("trailer-count", "More than 5 values for Constraint (got 7)"),
            ValidationIssue::warning("trailer-count", "More than 5 values for Related (got 6)"),
        ]
    );
}

#[test]
fn should_ask_for_the_count_of_every_array_trailer() {
    let asked = RefCell::new(Vec::new());

    find_trailer_count_issues(|key| {
        asked.borrow_mut().push(key);
        0
    });

    assert_eq!(asked.into_inner(), ARRAY_TRAILER_KEYS.to_vec());
}
