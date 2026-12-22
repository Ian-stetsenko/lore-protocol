//! Port of `tests/unit/commands/helpers/path-query-limit.test.ts`: `--limit`
//! applies after supersession filtering and never reaches git.

use super::*;
use crate::formatters::json_formatter::JsonFormatter;
use crate::interfaces::git_client::{LogOptions, RawCommit};
use crate::services::trailer_parser::TrailerParser;
use crate::test_support::{raw_commit, MockGitClient};
use serde_json::Value;

fn commit(id: &str, supersedes: &[&str]) -> RawCommit {
    let mut trailers = format!("Lore-id: {id}");
    for s in supersedes {
        trailers.push_str(&format!("\nSupersedes: {s}"));
    }
    raw_commit()
        .hash(&format!("hash-{id}"))
        .trailers(&trailers)
        .build()
}

fn execute(git: &MockGitClient, args: PathQueryArgs) -> Value {
    serde_json::from_str(&try_execute(git, args).expect("query runs")).expect("json output")
}

/// Runs the pipeline and returns its stdout.
fn try_execute(git: &MockGitClient, args: PathQueryArgs) -> Result<String> {
    let parser = TrailerParser::new();
    let repo = AtomRepository::new(git, &parser, Vec::new());
    let resolver = SupersessionResolver::new();
    let path_resolver = PathResolver::new();
    let formatter = JsonFormatter::new();
    let config = LoreConfig::default();
    let deps = PathQueryDeps {
        atom_repository: &repo,
        supersession_resolver: &resolver,
        path_resolver: &path_resolver,
        git_client: git,
        formatter: &formatter,
        config: &config,
    };
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut io = Io::new(&mut out, &mut err);
    let code = execute_path_query(&args, &deps, "context", VisibleTrailers::All, &mut io)?;
    assert_eq!(code, 0);
    Ok(String::from_utf8(out).expect("utf-8 output"))
}

fn args(target: &str) -> PathQueryArgs {
    PathQueryArgs {
        target: Some(target.to_owned()),
        ..PathQueryArgs::default()
    }
}

fn result_count(out: &Value) -> usize {
    out["results"].as_array().map(Vec::len).unwrap_or(0)
}

#[test]
fn should_apply_limit_after_supersession_filtering() {
    // 5 atoms from git, 2 are superseded, limit 2
    let git = MockGitClient::new();
    git.set_log_result(vec![
        commit("eeee5555", &[]),
        commit("dddd4444", &["bbbb2222"]),
        commit("cccc3333", &["aaaa1111"]),
        commit("bbbb2222", &[]),
        commit("aaaa1111", &[]),
    ]);

    let out = execute(
        &git,
        PathQueryArgs {
            limit: Some(2),
            ..args("src/test.ts")
        },
    );

    assert_eq!(result_count(&out), 2);
    assert_eq!(out["meta"]["filtered_atoms"], 2);
    assert_eq!(out["meta"]["total_atoms"], 5);
    let ids: Vec<&str> = out["results"]
        .as_array()
        .expect("results")
        .iter()
        .map(|r| r["lore_id"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        ids,
        vec!["eeee5555", "dddd4444"],
        "superseded atoms never shown"
    );
}

#[test]
fn should_not_pass_limit_to_atom_repository_only_max_commits() {
    let git = MockGitClient::new();
    execute(
        &git,
        PathQueryArgs {
            limit: Some(5),
            max_commits: Some(100),
            ..args("src/test.ts")
        },
    );

    let (log_args, options) = git.log_calls().remove(0);
    assert!(
        log_args.contains(&"--max-count=100".to_owned()),
        "{log_args:?}"
    );
    assert!(log_args.iter().all(|a| !a.contains('5')), "{log_args:?}");
    assert_eq!(&log_args[log_args.len() - 2..], &["--", "src/test.ts"]);
    assert!(options.lore_only);
}

#[test]
fn should_return_all_atoms_when_limit_is_not_specified() {
    let git = MockGitClient::new();
    git.set_log_result(vec![
        commit("aaaa1111", &[]),
        commit("bbbb2222", &[]),
        commit("cccc3333", &[]),
    ]);
    let out = execute(&git, args("src/test.ts"));
    assert_eq!(result_count(&out), 3);
}

#[test]
fn should_treat_limit_0_as_no_limit() {
    let git = MockGitClient::new();
    git.set_log_result(vec![commit("aaaa1111", &[]), commit("bbbb2222", &[])]);
    let out = execute(
        &git,
        PathQueryArgs {
            limit: Some(0),
            ..args("src/test.ts")
        },
    );
    assert_eq!(result_count(&out), 2);
}

#[test]
fn all_flag_keeps_superseded_atoms_and_scope_switches_target() {
    let git = MockGitClient::new();
    git.set_log_result(vec![
        commit("cccc3333", &["aaaa1111"]),
        commit("aaaa1111", &[]),
    ]);

    let hidden = execute(&git, args("src/test.ts"));
    assert_eq!(result_count(&hidden), 1);
    assert_eq!(hidden["target_type"], "file");

    let shown = execute(
        &git,
        PathQueryArgs {
            all: true,
            ..args("src/")
        },
    );
    assert_eq!(result_count(&shown), 2);
    assert_eq!(shown["results"][1]["superseded_by"], "cccc3333");
    assert_eq!(shown["target_type"], "directory");

    let git = MockGitClient::new();
    git.set_log_result(vec![raw_commit()
        .subject("feat(auth): x")
        .trailers("Lore-id: aaaa1111")
        .build()]);
    let scoped = execute(
        &git,
        PathQueryArgs {
            scope: Some("auth".to_owned()),
            ..args("ignored")
        },
    );
    assert_eq!(scoped["target"], "scope:auth");
    assert_eq!(scoped["target_type"], "global");
    assert_eq!(result_count(&scoped), 1);
    let (log_args, _) = git.log_calls().remove(0);
    assert!(
        !log_args.contains(&"--".to_owned()),
        "scope queries carry no pathspec"
    );
}

// ---- --scope without a target (TS v0.8.1) ----------------------------------

fn scope_only(scope: &str) -> PathQueryArgs {
    PathQueryArgs {
        scope: Some(scope.to_owned()),
        ..PathQueryArgs::default()
    }
}

#[test]
fn scope_alone_queries_by_scope() {
    let git = MockGitClient::new();

    let out = execute(&git, scope_only("auth"));

    assert_eq!(out["target"], "scope:auth");
    assert_eq!(out["target_type"], "global");
    let (_, options) = git.log_calls().remove(0);
    assert_eq!(options, LogOptions::lore_only_in_scope("auth"));
}

#[test]
fn scope_wins_over_a_target() {
    let git = MockGitClient::new();

    let out = execute(
        &git,
        PathQueryArgs {
            target: Some("src/".to_owned()),
            ..scope_only("auth")
        },
    );

    assert_eq!(out["target"], "scope:auth");
}

#[test]
fn neither_target_nor_scope_fails_before_any_git_call() {
    for args in [
        PathQueryArgs::default(),
        PathQueryArgs {
            target: Some(String::new()),
            scope: Some(String::new()),
            ..PathQueryArgs::default()
        },
    ] {
        let git = MockGitClient::new();

        let err = try_execute(&git, args).expect_err("missing target");

        assert_eq!(
            err.to_string(),
            "Missing target: pass a <target> path or --scope <name>."
        );
        assert_eq!(err.exit_code(), 1);
        assert!(git.calls().is_empty(), "{:?}", git.calls());
    }
}

// ---- describe('executePathQuery: relevance filter on narrow verbs') ----------
// Port of `tests/unit/commands/helpers/path-query-relevance.test.ts`.

mod relevance {
    use super::*;
    use crate::types::domain::TrailerKey;

    fn atom_commit(id: &str, extra: &[&str]) -> RawCommit {
        let mut trailers = format!("Lore-id: {id}");
        for line in extra {
            trailers.push('\n');
            trailers.push_str(line);
        }
        raw_commit()
            .hash(&format!("hash_{id}"))
            .trailers(&trailers)
            .build()
    }

    fn run_visible(
        commits: Vec<RawCommit>,
        visible: VisibleTrailers,
        args: PathQueryArgs,
    ) -> Value {
        let git = MockGitClient::new();
        // The target query sees every commit; so does the superseding walk,
        // which keeps only commits carrying `Supersedes`.
        git.set_log_result(commits);
        let parser = TrailerParser::new();
        let repo = AtomRepository::new(&git, &parser, Vec::new());
        let resolver = SupersessionResolver::new();
        let path_resolver = PathResolver::new();
        let formatter = JsonFormatter::new();
        let config = LoreConfig::default();
        let deps = PathQueryDeps {
            atom_repository: &repo,
            supersession_resolver: &resolver,
            path_resolver: &path_resolver,
            git_client: &git,
            formatter: &formatter,
            config: &config,
        };
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut io = Io::new(&mut out, &mut err);
        execute_path_query(&args, &deps, "test", visible, &mut io).expect("query runs");
        serde_json::from_slice(&out).expect("json output")
    }

    fn only(keys: &[TrailerKey]) -> VisibleTrailers {
        VisibleTrailers::Only(keys.to_vec())
    }

    fn ids(out: &Value) -> Vec<String> {
        out["results"]
            .as_array()
            .expect("results")
            .iter()
            .map(|r| r["lore_id"].as_str().unwrap_or("").to_owned())
            .collect()
    }

    #[test]
    fn narrow_verbs_drop_atoms_without_the_trailer() {
        for (key, line) in [
            (TrailerKey::Constraint, "Constraint: c"),
            (TrailerKey::Rejected, "Rejected: r | why"),
            (TrailerKey::Directive, "Directive: d"),
        ] {
            let out = run_visible(
                vec![
                    atom_commit("aaaa1111", &[line]),
                    atom_commit("bbbb2222", &["Confidence: high"]),
                ],
                only(&[key]),
                args("src/test.ts"),
            );
            assert_eq!(ids(&out), vec!["aaaa1111"], "{key}");
        }
    }

    #[test]
    fn tested_keeps_an_atom_that_has_only_not_tested() {
        let out = run_visible(
            vec![
                atom_commit("aaaa1111", &["Not-tested: gap"]),
                atom_commit("bbbb2222", &["Tested: ok"]),
                atom_commit("cccc3333", &[]),
            ],
            only(&[TrailerKey::Tested, TrailerKey::NotTested]),
            args("src/test.ts"),
        );
        assert_eq!(ids(&out), vec!["aaaa1111", "bbbb2222"]);
    }

    fn superseded_constraint_history() -> Vec<RawCommit> {
        vec![
            atom_commit("bbbb2222", &["Supersedes: aaaa1111"]),
            atom_commit("aaaa1111", &["Constraint: old rule"]),
            atom_commit("cccc3333", &["Constraint: live rule"]),
        ]
    }

    #[test]
    fn a_superseding_atom_without_the_trailer_still_retires_a_constrained_atom() {
        let out = run_visible(
            superseded_constraint_history(),
            only(&[TrailerKey::Constraint]),
            args("src/test.ts"),
        );
        assert_eq!(ids(&out), vec!["cccc3333"]);
    }

    #[test]
    fn all_returns_relevant_atoms_superseded_ones_included() {
        let out = run_visible(
            superseded_constraint_history(),
            only(&[TrailerKey::Constraint]),
            PathQueryArgs {
                all: true,
                ..args("src/test.ts")
            },
        );
        assert_eq!(ids(&out), vec!["aaaa1111", "cccc3333"]);
        assert_eq!(out["results"][0]["superseded"], true);
        assert_eq!(out["meta"]["total_atoms"], 2);
        assert_eq!(out["meta"]["filtered_atoms"], 2);
    }

    #[test]
    fn limit_counts_relevant_atoms_only() {
        let out = run_visible(
            vec![
                atom_commit("aaaa1111", &[]),
                atom_commit("bbbb2222", &["Constraint: one"]),
                atom_commit("cccc3333", &[]),
                atom_commit("dddd4444", &["Constraint: two"]),
                atom_commit("eeee5555", &["Constraint: three"]),
            ],
            only(&[TrailerKey::Constraint]),
            PathQueryArgs {
                limit: Some(2),
                ..args("src/test.ts")
            },
        );
        assert_eq!(ids(&out), vec!["bbbb2222", "dddd4444"]);
    }

    #[test]
    fn total_atoms_counts_relevant_atoms_before_supersession_and_limit() {
        let out = run_visible(
            vec![
                atom_commit("aaaa1111", &["Constraint: old"]),
                atom_commit("bbbb2222", &["Supersedes: aaaa1111"]),
                atom_commit("cccc3333", &["Constraint: x"]),
                atom_commit("dddd4444", &["Constraint: y"]),
            ],
            only(&[TrailerKey::Constraint]),
            PathQueryArgs {
                limit: Some(1),
                ..args("src/test.ts")
            },
        );
        assert_eq!(out["meta"]["total_atoms"], 3);
        assert_eq!(out["meta"]["filtered_atoms"], 1);
    }

    #[test]
    fn custom_trailers_never_make_an_atom_relevant() {
        let out = run_visible(
            vec![atom_commit(
                "aaaa1111",
                &["Co-Authored-By: x <x@example.com>"],
            )],
            only(&[TrailerKey::Constraint]),
            args("src/test.ts"),
        );
        assert!(ids(&out).is_empty());
    }

    #[test]
    fn context_with_every_trailer_visible_keeps_every_atom() {
        let out = run_visible(
            vec![
                atom_commit("aaaa1111", &[]),
                atom_commit("bbbb2222", &["Constraint: c"]),
            ],
            VisibleTrailers::All,
            args("src/test.ts"),
        );
        assert_eq!(ids(&out), vec!["aaaa1111", "bbbb2222"]);
        assert_eq!(out["meta"]["total_atoms"], 2);
    }

    #[test]
    fn runs_the_superseding_atom_walk_after_the_query_even_for_an_empty_result() {
        let git = MockGitClient::new();
        execute(&git, args("src/test.ts"));
        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].1, LogOptions::SUPERSEDING_ONLY);
    }
}

// ---- path-query-follow-renames.test.ts ------------------------------------------

mod follow_renames {
    use super::*;
    use crate::interfaces::git_client::HeadObjectType;

    fn follow(target: &str) -> PathQueryArgs {
        PathQueryArgs {
            follow_renames: true,
            ..args(target)
        }
    }

    fn git_with_head(head: Option<HeadObjectType>) -> MockGitClient {
        let git = MockGitClient::new();
        git.set_head_path_type(move |_| Ok(head));
        git
    }

    fn head_probes(git: &MockGitClient) -> usize {
        git.calls()
            .iter()
            .filter(|c| matches!(c, crate::test_support::GitCall::HeadPathType(_)))
            .count()
    }

    #[test]
    fn passes_follow_to_git_for_a_file_target() {
        let git = git_with_head(Some(HeadObjectType::Blob));
        execute(&git, follow("src/main.js"));
        let (log_args, _) = git.log_calls().remove(0);
        assert_eq!(
            &log_args[log_args.len() - 3..],
            &["--follow", "--", "src/main.js"]
        );
    }

    #[test]
    fn leaves_the_git_args_unchanged_without_the_flag_and_never_asks_head() {
        let git = git_with_head(Some(HeadObjectType::Tree));
        execute(&git, args("src/main.js"));
        let (log_args, _) = git.log_calls().remove(0);
        assert_eq!(&log_args[log_args.len() - 2..], &["--", "src/main.js"]);
        assert_eq!(head_probes(&git), 0);
    }

    #[test]
    fn rejects_scope_before_any_git_walk_starts() {
        let git = MockGitClient::new();
        let err = try_execute(
            &git,
            PathQueryArgs {
                scope: Some("auth".to_owned()),
                ..follow("src/main.js")
            },
        )
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "--follow-renames needs a file target; --scope replaces the target."
        );
        assert_eq!(git.log_call_count(), 0);
    }

    #[test]
    fn rejects_directories_and_globs_before_any_git_walk_starts() {
        for (target, kind) in [("src/", "a directory"), ("src/*.js", "a glob pattern")] {
            let git = MockGitClient::new();
            let err = try_execute(&git, follow(target)).unwrap_err();
            assert_eq!(
                err.to_string(),
                format!("--follow-renames needs one file; \"{target}\" is {kind}. git can only follow renames of a single file.")
            );
            assert_eq!(git.log_call_count(), 0);
        }
    }

    #[test]
    fn rejects_a_directory_without_a_trailing_slash_found_through_head() {
        let git = git_with_head(Some(HeadObjectType::Tree));
        let err = try_execute(&git, follow("src")).unwrap_err();
        assert_eq!(
            err.to_string(),
            "--follow-renames needs one file; \"src\" is a directory. git can only follow renames of a single file."
        );
        assert_eq!(git.log_call_count(), 0);
    }

    #[test]
    fn follows_a_path_head_no_longer_has() {
        let git = git_with_head(None);
        execute(&git, follow("src/app.js"));
        let (log_args, _) = git.log_calls().remove(0);
        assert_eq!(
            &log_args[log_args.len() - 3..],
            &["--follow", "--", "src/app.js"]
        );
    }

    #[test]
    fn treats_a_line_range_as_a_plain_line_range_query() {
        let git = git_with_head(Some(HeadObjectType::Tree));
        execute(&git, follow("src/main.js:3"));
        let (log_args, _) = git.log_calls().remove(0);
        assert_eq!(&log_args[log_args.len() - 2..], &["-L", "3,3:src/main.js"]);
        assert_eq!(head_probes(&git), 0);
    }
}
