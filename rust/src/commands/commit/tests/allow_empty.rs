//! Port of `tests/unit/commands/commit-allow-empty.test.ts`: `--allow-empty`
//! lifts the staged-changes guard, reaches `git commit`, and the
//! `empty-commit-trailers` rule warns about decisions on an empty commit.

use super::*;
use crate::types::config::ValidationConfig;
use serde_json::Value;

fn commit_options(h: &Harness) -> Vec<CommitOptions> {
    h.git.commit_calls().into_iter().map(|(_, o)| o).collect()
}

fn payload(h: &Harness) -> Value {
    serde_json::from_str(&h.stdout()).expect("json output")
}

fn files_changed_probes(h: &Harness) -> Vec<String> {
    h.git
        .calls()
        .into_iter()
        .filter_map(|c| match c {
            GitCall::FilesChanged(hash) => Some(hash),
            _ => None,
        })
        .collect()
}

const ALLOW_EMPTY: CommitOptions = CommitOptions {
    amend: false,
    no_edit: false,
    allow_empty: true,
};

#[test]
fn still_fails_with_exit_3_without_the_flag_before_reading_input() {
    let mut h = Harness::new("");
    h.git.set_has_staged_changes(false);

    let err = h.run(&["--intent", "feat: x"]).unwrap_err();

    assert!(matches!(err, LoreError::NoStagedChanges));
    assert_eq!(err.exit_code(), 3);
    assert!(h.git.commit_calls().is_empty());
}

#[test]
fn commits_with_nothing_staged_and_passes_allow_empty_to_git() {
    let mut h = Harness::new("");
    h.git.set_has_staged_changes(false);

    h.run(&[
        "--allow-empty",
        "--intent",
        "chore: retire",
        "--no-verify-refs",
    ])
    .expect("commits");

    assert_eq!(commit_options(&h), vec![ALLOW_EMPTY]);
    assert_eq!(payload(&h)["warnings"], serde_json::json!([]));
}

#[test]
fn treats_a_commit_with_staged_changes_as_a_normal_commit() {
    let mut h = Harness::new("");

    h.run(&["--allow-empty", "--intent", "feat: x", "--constraint", "c"])
        .expect("commits");

    assert_eq!(commit_options(&h), vec![ALLOW_EMPTY]);
    assert_eq!(payload(&h)["warnings"], serde_json::json!([]));
}

#[test]
fn keeps_the_plain_commit_options_when_no_mode_flag_is_set() {
    let mut h = Harness::new("");

    h.run(&["--intent", "feat: x"]).expect("commits");

    assert_eq!(commit_options(&h), vec![CommitOptions::default()]);
}

#[test]
fn carries_one_empty_commit_trailers_warning_in_the_json_payload() {
    let mut h = Harness::new("");
    h.git.set_has_staged_changes(false);

    h.run(&["--allow-empty", "--intent", "chore: x", "--constraint", "c"])
        .expect("commits");

    assert_eq!(
        payload(&h)["warnings"],
        serde_json::json!([{
            "severity": "warning",
            "rule": "empty-commit-trailers",
            "message": "Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (1). Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.",
        }])
    );
}

#[test]
fn fails_with_exit_1_and_commits_nothing_under_validation_strict() {
    let mut h = Harness::new("");
    h.git.set_has_staged_changes(false);
    let strict = LoreConfig {
        validation: ValidationConfig {
            strict: true,
            ..ValidationConfig::default()
        },
        ..LoreConfig::default()
    };

    let err = h
        .run_with(
            &["--allow-empty", "--intent", "chore: x", "--constraint", "c"],
            &strict,
        )
        .unwrap_err();

    assert_eq!(err.exit_code(), 1);
    assert!(h.git.commit_calls().is_empty());
}

#[test]
fn amends_with_allow_empty_and_probes_head_when_nothing_is_staged() {
    let mut h = Harness::new(LORE_HEAD);
    h.git.set_has_staged_changes(false);

    h.run(&[
        "--amend",
        "--allow-empty",
        "--intent",
        "chore: x",
        "--constraint",
        "c",
    ])
    .expect("amends");

    assert_eq!(files_changed_probes(&h), vec!["HEAD"]);
    assert_eq!(
        commit_options(&h),
        vec![CommitOptions {
            amend: true,
            no_edit: false,
            allow_empty: true
        }]
    );
    assert_eq!(payload(&h)["warnings"][0]["rule"], "empty-commit-trailers");
}

#[test]
fn an_amend_is_not_empty_when_head_changes_files() {
    let mut h = Harness::new(LORE_HEAD);
    h.git.set_has_staged_changes(false);
    h.git.set_files_changed(|_| Ok(vec!["src/a.ts".to_owned()]));

    h.run(&[
        "--amend",
        "--allow-empty",
        "--intent",
        "chore: x",
        "--constraint",
        "c",
    ])
    .expect("amends");

    assert_eq!(payload(&h)["warnings"], serde_json::json!([]));
}

#[test]
fn skips_the_head_probe_when_changes_are_staged() {
    let mut h = Harness::new(LORE_HEAD);

    h.run(&["--amend", "--allow-empty", "--intent", "chore: x"])
        .expect("amends");

    assert!(files_changed_probes(&h).is_empty());
}

#[test]
fn never_treats_an_amend_without_the_flag_as_empty_and_does_not_probe() {
    let mut h = Harness::new(LORE_HEAD);
    h.git.set_has_staged_changes(false);

    h.run(&["--amend", "--intent", "chore: x", "--constraint", "c"])
        .expect("amends");

    assert!(files_changed_probes(&h).is_empty());
    assert_eq!(h.staged_checks(), 0);
    assert_eq!(
        commit_options(&h),
        vec![CommitOptions {
            amend: true,
            ..CommitOptions::default()
        }]
    );
}

#[test]
fn passes_allow_empty_through_amend_no_edit_without_an_input_conflict() {
    let mut h = Harness::new(LORE_HEAD);

    h.run(&["--amend", "--no-edit", "--allow-empty"])
        .expect("amends");

    assert_eq!(
        commit_options(&h),
        vec![CommitOptions {
            amend: true,
            no_edit: true,
            allow_empty: true
        }]
    );
}

#[test]
fn keeps_amend_no_edit_without_the_flag_unchanged() {
    let mut h = Harness::new(LORE_HEAD);

    h.run(&["--amend", "--no-edit"]).expect("amends");

    assert_eq!(
        commit_options(&h),
        vec![CommitOptions {
            amend: true,
            no_edit: true,
            allow_empty: false
        }]
    );
}
