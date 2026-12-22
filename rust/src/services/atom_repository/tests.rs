//! Ported case-for-case from `tests/unit/services/atom-repository.test.ts`.
//! The TS suite mocks the trailer parser with a simple `Key: value` parser;
//! the real `TrailerParser` yields identical results for these inputs.

use super::*;
use crate::interfaces::git_client::LogOptions;
use crate::test_support::{atom, date, raw_commit, MockGitClient};

struct LoreCommit {
    hash: &'static str,
    date: &'static str,
    author: &'static str,
    subject: &'static str,
    body: &'static str,
    lore_id: String,
    trailer_extras: &'static str,
    files_changed: Vec<&'static str>,
}

impl Default for LoreCommit {
    fn default() -> Self {
        LoreCommit {
            hash: "abc12345",
            date: "2025-01-15T10:00:00Z",
            author: "dev@example.com",
            subject: "feat(auth): add login",
            body: "Implemented login flow.",
            lore_id: "a1b2c3d4".to_owned(),
            trailer_extras: "",
            files_changed: vec!["src/auth.ts"],
        }
    }
}

/// Mirrors `makeLoreCommit` from the TS suite.
fn make_lore_commit(c: LoreCommit) -> RawCommit {
    let trailers = format!("Lore-id: {}\n{}", c.lore_id, c.trailer_extras)
        .trim()
        .to_owned();
    raw_commit()
        .hash(c.hash)
        .date(c.date)
        .author(c.author)
        .subject(c.subject)
        .body(c.body)
        .trailers(&trailers)
        .files(&c.files_changed)
        .build()
}

fn lore_commit(lore_id: &str) -> RawCommit {
    make_lore_commit(LoreCommit {
        lore_id: lore_id.to_owned(),
        ..LoreCommit::default()
    })
}

fn lore_commit_with_hash(hash: &'static str, lore_id: &str) -> RawCommit {
    make_lore_commit(LoreCommit {
        hash,
        lore_id: lore_id.to_owned(),
        ..LoreCommit::default()
    })
}

fn lore_commit_with_extras(hash: &'static str, lore_id: &str, extras: &'static str) -> RawCommit {
    make_lore_commit(LoreCommit {
        hash,
        lore_id: lore_id.to_owned(),
        trailer_extras: extras,
        ..LoreCommit::default()
    })
}

fn lore_commit_dated(hash: &'static str, lore_id: &str, date: &'static str) -> RawCommit {
    make_lore_commit(LoreCommit {
        hash,
        lore_id: lore_id.to_owned(),
        date,
        ..LoreCommit::default()
    })
}

fn has_all(args: &[String]) -> bool {
    args.iter().any(|a| a == "--all")
}

/// Scripts git so `--all` queries return `all` and HEAD queries `head`.
fn git_by_ref(head: Vec<RawCommit>, all: Vec<RawCommit>) -> MockGitClient {
    let git = MockGitClient::new();
    git.set_log(move |args, _| {
        Ok(if has_all(args) {
            all.clone()
        } else {
            head.clone()
        })
    });
    git
}

/// Scripts git so HEAD queries fail like an unborn branch.
fn git_with_unborn_head(all: Vec<RawCommit>) -> MockGitClient {
    let git = MockGitClient::new();
    git.set_log(move |args, _| {
        if has_all(args) {
            Ok(all.clone())
        } else {
            Err(crate::util::LoreError::Git("fatal: unborn HEAD".to_owned()))
        }
    });
    git
}

fn non_lore_commit(hash: &str, subject: &str) -> RawCommit {
    raw_commit()
        .hash(hash)
        .date("2025-01-16T10:00:00Z")
        .author("dev@example.com")
        .subject(subject)
        .body("")
        .trailers("")
        .files(&[])
        .build()
}

fn git_log_args() -> Vec<String> {
    vec!["--".to_owned(), "src/auth.ts".to_owned()]
}

fn query_options() -> PathQueryOptions {
    PathQueryOptions::default()
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

/// `atomA`-style fixture used throughout the follow-link tests: id
/// `aaaa1111`, hash `aaa`, `Related: bbbb2222`.
fn atom_a_related_b() -> LoreAtom {
    atom()
        .id("aaaa1111")
        .hash("aaa")
        .author("dev@example.com")
        .intent("test")
        .files(&[])
        .related(&["bbbb2222"])
        .build()
}

fn ids(atoms: &[LoreAtom]) -> Vec<&str> {
    atoms.iter().map(|a| a.lore_id.as_str()).collect()
}

const PARSER: TrailerParser = TrailerParser;

// ---------------------------------------------------------------------------
// describe('findByTarget')
// ---------------------------------------------------------------------------
mod find_by_target {
    use super::*;

    #[test]
    fn should_return_atoms_for_a_file_target() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit("a1b2c3d4")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo
            .find_by_target(&git_log_args(), &query_options())
            .unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].lore_id, "a1b2c3d4");
        assert_eq!(result[0].commit_hash, "abc12345");
        assert_eq!(result[0].author, "dev@example.com");
        assert_eq!(result[0].files_changed, strings(&["src/auth.ts"]));
        assert_eq!(result[0].date, date("2025-01-15T10:00:00Z"));
        assert_eq!(result[0].body, "Implemented login flow.");
    }

    #[test]
    fn should_filter_out_non_lore_commits() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit("a1b2c3d4"),
            non_lore_commit("def456", "chore: update deps"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo
            .find_by_target(&git_log_args(), &query_options())
            .unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].lore_id, "a1b2c3d4");
    }

    #[test]
    fn should_pass_author_filter_to_git_log_args() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            author: Some("alice@example.com".to_owned()),
            ..query_options()
        };

        repo.find_by_target(&git_log_args(), &options).unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--author=alice@example.com".to_owned()));
    }

    #[test]
    fn should_pass_since_filter_to_git_log_args() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            since: Some("2025-01-01".to_owned()),
            ..query_options()
        };

        repo.find_by_target(&git_log_args(), &options).unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--since=2025-01-01".to_owned()));
    }

    #[test]
    fn should_pass_max_commits_to_git_log_args() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            max_commits: Some(5),
            ..query_options()
        };

        repo.find_by_target(&git_log_args(), &options).unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--max-count=5".to_owned()));
    }

    #[test]
    fn should_return_empty_array_when_no_commits_match() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo
            .find_by_target(&git_log_args(), &query_options())
            .unwrap();

        assert!(result.is_empty());
    }

    #[test]
    fn should_apply_author_filter_at_the_application_level() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            make_lore_commit(LoreCommit {
                hash: "aaa",
                author: "alice@example.com",
                lore_id: "aaaa1111".to_owned(),
                ..LoreCommit::default()
            }),
            make_lore_commit(LoreCommit {
                hash: "bbb",
                author: "bob@example.com",
                lore_id: "bbbb2222".to_owned(),
                ..LoreCommit::default()
            }),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            author: Some("alice".to_owned()),
            ..query_options()
        };

        let result = repo.find_by_target(&git_log_args(), &options).unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].author, "alice@example.com");
    }

    #[test]
    fn should_not_apply_limit_at_the_repository_level_caller_responsibility() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_hash("aaa", "aaaa1111"),
            lore_commit_with_hash("bbb", "bbbb2222"),
            lore_commit_with_hash("ccc", "cccc3333"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            limit: Some(2),
            ..query_options()
        };

        let result = repo.find_by_target(&git_log_args(), &options).unwrap();

        assert_eq!(result.len(), 3);
    }

    // Rust-specific coverage of the second-layer `since` filter.
    #[test]
    fn should_apply_since_filter_at_the_application_level_for_absolute_dates() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            make_lore_commit(LoreCommit {
                hash: "old",
                date: "2024-12-31T23:59:59Z",
                lore_id: "aaaa1111".to_owned(),
                ..LoreCommit::default()
            }),
            make_lore_commit(LoreCommit {
                hash: "new",
                date: "2025-01-01T00:00:00Z",
                lore_id: "bbbb2222".to_owned(),
                ..LoreCommit::default()
            }),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            since: Some("2025-01-01".to_owned()),
            ..query_options()
        };

        let result = repo.find_by_target(&git_log_args(), &options).unwrap();

        assert_eq!(ids(&result), vec!["bbbb2222"]);
    }

    #[test]
    fn should_skip_the_application_level_since_filter_for_relative_dates() {
        let git = MockGitClient::new();
        git.set_log_result(vec![make_lore_commit(LoreCommit {
            date: "2020-01-01T00:00:00Z",
            ..LoreCommit::default()
        })]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let options = PathQueryOptions {
            since: Some("1 week ago".to_owned()),
            ..query_options()
        };

        let result = repo.find_by_target(&git_log_args(), &options).unwrap();

        assert_eq!(result.len(), 1);
        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--since=1 week ago".to_owned()));
    }
}

// ---------------------------------------------------------------------------
// describe('findByLoreId')
// ---------------------------------------------------------------------------
mod find_by_lore_id {
    use super::*;

    #[test]
    fn should_find_an_atom_by_its_lore_id() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit("deadbeef")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("deadbeef").unwrap();

        assert_eq!(result.map(|a| a.lore_id), Some("deadbeef".to_owned()));
    }

    #[test]
    fn should_prefer_a_head_reachable_atom_and_skip_other_refs_on_a_hit_issue_57() {
        let git = git_by_ref(
            vec![lore_commit_with_hash("head", "deadbeef")],
            vec![lore_commit_dated(
                "poison",
                "deadbeef",
                "2030-01-01T00:00:00Z",
            )],
        );
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("deadbeef").unwrap();

        assert_eq!(result.map(|a| a.commit_hash), Some("head".to_owned()));
        // Found on HEAD: the --all fallback pass never runs.
        assert_eq!(git.log_call_count(), 1);
        assert!(!has_all(&git.log_calls()[0].0));
    }

    #[test]
    fn should_fall_back_to_all_when_the_lore_id_exists_only_off_the_current_branch() {
        let git = git_by_ref(vec![], vec![lore_commit_with_hash("side", "deadbeef")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("deadbeef").unwrap();

        assert_eq!(result.map(|a| a.commit_hash), Some("side".to_owned()));
        assert_eq!(git.log_call_count(), 2);
        assert!(has_all(&git.log_calls()[1].0));
    }

    #[test]
    fn should_fall_back_to_all_when_the_head_pass_fails_on_an_unborn_branch() {
        let git = git_with_unborn_head(vec![lore_commit_with_hash("side", "deadbeef")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("deadbeef").unwrap();

        assert_eq!(result.map(|a| a.commit_hash), Some("side".to_owned()));
    }

    #[test]
    fn should_return_null_if_no_atom_matches_the_lore_id() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit("a1b2c3d4")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("deadbeef").unwrap();

        assert!(result.is_none());
    }

    #[test]
    fn should_return_null_for_invalid_lore_id_format() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("not-valid").unwrap();

        assert!(result.is_none());
        assert_eq!(git.log_call_count(), 0);
    }

    #[test]
    fn should_return_null_for_empty_lore_id() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_lore_id("").unwrap();

        assert!(result.is_none());
    }
}

// ---------------------------------------------------------------------------
// describe('findAll')
// ---------------------------------------------------------------------------
mod find_all {
    use super::*;

    #[test]
    fn should_return_all_lore_atoms() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_hash("aaa", "aaaa1111"),
            lore_commit_with_hash("bbb", "bbbb2222"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert_eq!(result.len(), 2);
    }

    #[test]
    fn should_strip_trailers_from_body_when_body_is_exactly_the_trailer_block() {
        let trailers_raw = "Lore-id: aaaa1111\nDirective: keep simple";
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit()
            .hash("aaa")
            .date("2025-01-15T10:00:00Z")
            .author("dev@example.com")
            .subject("feat: no body")
            .body(trailers_raw)
            .trailers(trailers_raw)
            .files(&[])
            .build()]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].body, "");
    }

    #[test]
    fn should_pass_since_option_to_git_log() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions {
            since: Some("2025-01-01".to_owned()),
            ..FindAllOptions::default()
        })
        .unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--since=2025-01-01".to_owned()));
    }

    #[test]
    fn should_pass_until_option_to_git_log() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions {
            until: Some("2025-06-01".to_owned()),
            ..FindAllOptions::default()
        })
        .unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--until=2025-06-01".to_owned()));
    }

    #[test]
    fn should_pass_max_commits_option_to_git_log() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions {
            max_commits: Some(10),
            ..FindAllOptions::default()
        })
        .unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--max-count=10".to_owned()));
    }

    #[test]
    fn should_not_pass_a_zero_max_commits_to_git_log() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions {
            max_commits: Some(0),
            ..FindAllOptions::default()
        })
        .unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.is_empty());
    }

    #[test]
    fn should_pass_all_refs_option_to_git_log() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions {
            all_refs: true,
            ..FindAllOptions::default()
        })
        .unwrap();

        assert!(has_all(&git.log_calls()[0].0));
    }

    #[test]
    fn should_scan_only_the_current_branch_by_default() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions::default()).unwrap();

        assert!(!has_all(&git.log_calls()[0].0));
    }

    #[test]
    fn should_return_empty_array_when_no_lore_commits_exist() {
        let git = MockGitClient::new();
        git.set_log_result(vec![non_lore_commit("abc", "chore: update deps")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert!(result.is_empty());
    }
}

// ---------------------------------------------------------------------------
// describe('findByScope')
// ---------------------------------------------------------------------------
mod find_by_scope {
    use super::*;

    #[test]
    fn should_find_atoms_matching_the_scope() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            make_lore_commit(LoreCommit {
                subject: "feat(auth): add login",
                lore_id: "aaaa1111".to_owned(),
                ..LoreCommit::default()
            }),
            make_lore_commit(LoreCommit {
                subject: "fix(database): fix query",
                lore_id: "bbbb2222".to_owned(),
                ..LoreCommit::default()
            }),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_scope("auth", &query_options()).unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].lore_id, "aaaa1111");
        // Scope pushes to the git layer as a coarse "(scope)" grep; the exact
        // conventional-commit filter above stays authoritative.
        let (_, options) = &git.log_calls()[0];
        assert_eq!(*options, LogOptions::lore_only_in_scope("auth"));
    }

    #[test]
    fn should_match_scope_case_insensitively() {
        let git = MockGitClient::new();
        git.set_log_result(vec![make_lore_commit(LoreCommit {
            subject: "feat(Auth): add login",
            lore_id: "aaaa1111".to_owned(),
            ..LoreCommit::default()
        })]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_scope("auth", &query_options()).unwrap();

        assert_eq!(result.len(), 1);
    }

    #[test]
    fn should_return_empty_array_when_no_scope_matches() {
        let git = MockGitClient::new();
        git.set_log_result(vec![make_lore_commit(LoreCommit {
            subject: "feat(auth): add login",
            lore_id: "aaaa1111".to_owned(),
            ..LoreCommit::default()
        })]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_scope("payments", &query_options()).unwrap();

        assert!(result.is_empty());
    }

    #[test]
    fn should_handle_commits_without_scope_in_subject() {
        let git = MockGitClient::new();
        git.set_log_result(vec![make_lore_commit(LoreCommit {
            subject: "fix: typo",
            lore_id: "aaaa1111".to_owned(),
            ..LoreCommit::default()
        })]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_scope("auth", &query_options()).unwrap();

        assert!(result.is_empty());
    }
}

// ---------------------------------------------------------------------------
// describe('resolveFollowLinks')
// ---------------------------------------------------------------------------
mod resolve_follow_links {
    use super::*;

    #[test]
    fn should_resolve_atoms_referenced_by_related_trailers() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_extras("aaa", "aaaa1111", "Related: bbbb2222"),
            lore_commit_with_hash("bbb", "bbbb2222"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let initial = vec![atom()
            .id("aaaa1111")
            .hash("aaa")
            .date("2025-01-15T10:00:00Z")
            .author("dev@example.com")
            .intent("feat(auth): add login")
            .files(&[])
            .related(&["bbbb2222"])
            .build()];

        let result = repo.resolve_follow_links(&initial, 2).unwrap();

        assert_eq!(result.len(), 2);
        let ids = ids(&result);
        assert!(ids.contains(&"aaaa1111"));
        assert!(ids.contains(&"bbbb2222"));
    }

    #[test]
    fn should_return_original_atoms_when_max_depth_is_0() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[atom_a_related_b()], 0).unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].lore_id, "aaaa1111");
        assert_eq!(git.log_call_count(), 0);
    }

    #[test]
    fn should_return_original_atoms_when_no_follow_links_exist() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let atoms = vec![atom()
            .id("aaaa1111")
            .hash("aaa")
            .author("dev@example.com")
            .intent("test")
            .files(&[])
            .build()];

        let result = repo.resolve_follow_links(&atoms, 3).unwrap();

        assert_eq!(result.len(), 1);
    }

    #[test]
    fn should_handle_circular_references_without_infinite_loop() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_extras("aaa", "aaaa1111", "Related: bbbb2222"),
            lore_commit_with_extras("bbb", "bbbb2222", "Related: aaaa1111"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[atom_a_related_b()], 5).unwrap();

        assert_eq!(result.len(), 2);
    }

    #[test]
    fn should_not_exceed_max_depth_in_transitive_resolution() {
        // Chain: A -> B -> C -> D, but max_depth = 1
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_extras("bbb", "bbbb2222", "Related: cccc3333"),
            lore_commit_with_extras("ccc", "cccc3333", "Related: dddd4444"),
            lore_commit_with_hash("ddd", "dddd4444"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[atom_a_related_b()], 1).unwrap();

        // A and B only (depth 1), not C or D
        assert_eq!(result.len(), 2);
        let ids = ids(&result);
        assert!(ids.contains(&"aaaa1111"));
        assert!(ids.contains(&"bbbb2222"));
    }

    #[test]
    fn should_return_empty_array_for_empty_input() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[], 3).unwrap();

        assert!(result.is_empty());
    }

    /// Mirrors the TS `Map` insertion order: seed atoms first, then the
    /// resolved references in BFS discovery order.
    #[test]
    fn should_keep_seed_atoms_first_and_resolved_atoms_in_bfs_order() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_extras("ddd", "dddd4444", ""),
            lore_commit_with_extras("ccc", "cccc3333", "Related: dddd4444"),
            lore_commit_with_extras("aaa", "aaaa1111", ""),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        let seed = atom()
            .id("bbbb2222")
            .hash("bbb")
            .depends_on(&["aaaa1111"])
            .related(&["cccc3333"])
            .build();

        let result = repo.resolve_follow_links(&[seed], 3).unwrap();

        assert_eq!(
            ids(&result),
            vec!["bbbb2222", "aaaa1111", "cccc3333", "dddd4444"]
        );
    }

    #[test]
    fn should_propagate_git_errors_from_the_index_build() {
        let git = MockGitClient::new();
        git.set_log_error("boom");
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[atom_a_related_b()], 3);

        assert!(matches!(result, Err(crate::util::LoreError::Git(_))));
    }
}

// ---------------------------------------------------------------------------
// describe('getLoreIdIndex')
// ---------------------------------------------------------------------------
mod lore_id_index {
    use super::*;

    #[test]
    fn should_index_atoms_by_lore_id_from_a_head_pass_followed_by_an_all_pass() {
        let git = MockGitClient::new();
        git.set_resolve_ref(|_| Ok("aaa".to_owned()));
        git.set_log_result(vec![
            lore_commit_with_extras("aaa", "aaaa1111", "Related: bbbb2222"),
            lore_commit_with_hash("bbb", "bbbb2222"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        assert_eq!(index.len(), 2);
        assert_eq!(
            index.get("aaaa1111").map(|a| a.commit_hash.as_str()),
            Some("aaa")
        );
        // The first pass walks the pinned HEAD commit; the second walks only
        // the delta. The hash, not the ref, keeps a concurrent branch move or
        // landing commit consistent between passes.
        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, strings(&["aaa"]));
        assert_eq!(calls[1].0, strings(&["--all", "--not", "aaa"]));
    }

    #[test]
    fn should_keep_the_newest_atom_when_a_lore_id_appears_twice() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_hash("newest", "aaaa1111"),
            lore_commit_with_hash("older", "aaaa1111"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        assert_eq!(index.len(), 1);
        assert_eq!(
            index.get("aaaa1111").map(|a| a.commit_hash.as_str()),
            Some("newest")
        );
    }

    #[test]
    fn should_keep_the_head_reachable_atom_when_a_side_branch_shares_the_lore_id_issue_57() {
        let git = git_by_ref(
            vec![lore_commit_with_hash("head", "deadbeef")],
            vec![lore_commit_dated(
                "poison",
                "deadbeef",
                "2030-01-01T00:00:00Z",
            )],
        );
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        assert_eq!(index.len(), 1);
        assert_eq!(
            index.get("deadbeef").map(|a| a.commit_hash.as_str()),
            Some("head")
        );
    }

    #[test]
    fn should_still_index_a_lore_id_that_exists_only_off_the_current_branch() {
        let git = git_by_ref(vec![], vec![lore_commit_with_hash("side", "bbbb2222")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        assert_eq!(
            index.get("bbbb2222").map(|a| a.commit_hash.as_str()),
            Some("side")
        );
    }

    #[test]
    fn should_build_from_all_alone_when_head_cannot_be_resolved_unborn_branch() {
        let git = MockGitClient::new();
        git.set_resolve_ref(|_| Err(crate::util::LoreError::Git("fatal: unborn HEAD".to_owned())));
        git.set_log_result(vec![lore_commit_with_hash("side", "aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        assert_eq!(
            index.get("aaaa1111").map(|a| a.commit_hash.as_str()),
            Some("side")
        );
        // Unborn HEAD: a single plain --all walk, no exclusion.
        let calls = git.log_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, strings(&["--all"]));
    }

    #[test]
    fn should_fall_back_to_plain_all_when_the_pinned_hash_walk_fails_after_resolution() {
        let git = git_with_unborn_head(vec![lore_commit_with_hash("head", "aaaa1111")]);
        git.set_resolve_ref(|_| Ok("aaa".to_owned()));
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let index = repo.lore_id_index().unwrap();

        // The --all pass is the authority; the exclusion is given up so HEAD
        // history is covered by it.
        assert_eq!(
            index.get("aaaa1111").map(|a| a.commit_hash.as_str()),
            Some("head")
        );
        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, strings(&["aaa"]));
        assert_eq!(calls[1].0, strings(&["--all"]));
    }

    #[test]
    fn should_build_the_index_once_per_repository_instance() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit("aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.lore_id_index().unwrap();
        repo.lore_id_index().unwrap();

        // One build = two git passes (HEAD, then --all).
        assert_eq!(git.log_call_count(), 2);
    }

    #[test]
    fn should_rebuild_after_a_failed_build_instead_of_memoizing_the_rejection() {
        let git = MockGitClient::new();
        let atom = lore_commit_with_hash("head", "aaaa1111");
        let call = std::cell::Cell::new(0);
        git.set_log(move |_, _| {
            call.set(call.get() + 1);
            if call.get() == 2 {
                return Err(crate::util::LoreError::Git(
                    "transient git failure".to_owned(),
                ));
            }
            Ok(if call.get() < 4 {
                Vec::new()
            } else {
                vec![atom.clone()]
            })
        });
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        // First build: the authoritative --all pass fails; the error reaches
        // the caller. Nothing is cached, so the second call rebuilds instead
        // of returning the memoized failure.
        let err = repo.lore_id_index().expect_err("first build fails");
        assert_eq!(err.to_string(), "transient git failure");
        let index = repo.lore_id_index().unwrap();

        assert_eq!(
            index.get("aaaa1111").map(|a| a.commit_hash.as_str()),
            Some("head")
        );
        assert_eq!(git.log_call_count(), 4);
    }
}

// ---------------------------------------------------------------------------
// describe('reference resolution')
// ---------------------------------------------------------------------------
mod reference_resolution {
    use super::*;

    fn head_only(commits: Vec<RawCommit>) -> MockGitClient {
        git_by_ref(commits, vec![])
    }

    fn ids(values: &[&str]) -> Vec<LoreId> {
        strings(values)
    }

    fn hash_of(resolved: &IndexMap<LoreId, Option<LoreAtom>>, id: &str) -> Option<String> {
        resolved
            .get(id)
            .and_then(|atom| atom.as_ref())
            .map(|atom| atom.commit_hash.clone())
    }

    #[test]
    fn resolve_reference_ids_resolves_an_id_present_on_the_head_pass() {
        let git = head_only(vec![lore_commit_with_hash("head", "aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let resolved = repo.resolve_reference_ids(&ids(&["aaaa1111"])).unwrap();

        assert_eq!(hash_of(&resolved, "aaaa1111"), Some("head".to_owned()));
    }

    #[test]
    fn resolve_reference_ids_resolves_an_id_that_exists_only_on_a_non_head_ref() {
        let git = git_by_ref(vec![], vec![lore_commit_with_hash("side", "bbbb2222")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let resolved = repo.resolve_reference_ids(&ids(&["bbbb2222"])).unwrap();

        assert_eq!(hash_of(&resolved, "bbbb2222"), Some("side".to_owned()));
    }

    #[test]
    fn resolve_reference_ids_maps_an_id_resolving_on_no_ref_to_null() {
        let git = head_only(vec![lore_commit_with_hash("head", "aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let resolved = repo
            .resolve_reference_ids(&ids(&["aaaa1111", "deadbeef"]))
            .unwrap();

        assert_eq!(hash_of(&resolved, "aaaa1111"), Some("head".to_owned()));
        assert_eq!(resolved.get("deadbeef"), Some(&None));
    }

    #[test]
    fn resolve_reference_ids_over_an_empty_index_reports_every_id_unresolvable_without_crashing() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let resolved = repo
            .resolve_reference_ids(&ids(&["aaaa1111", "bbbb2222"]))
            .unwrap();

        assert_eq!(resolved.get("aaaa1111"), Some(&None));
        assert_eq!(resolved.get("bbbb2222"), Some(&None));
        // The index was still built: one HEAD pass plus one --all pass.
        assert_eq!(git.log_call_count(), 2);
    }

    #[test]
    fn resolve_reference_ids_never_builds_the_index_when_handed_zero_ids() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let resolved = repo.resolve_reference_ids(&[]).unwrap();

        assert!(resolved.is_empty());
        // No log and no resolve_ref call: git was never touched.
        assert!(git.calls().is_empty());
    }

    #[test]
    fn find_near_match_ids_over_an_empty_index_returns_no_candidates_without_crashing() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let candidates = repo.find_near_match_ids("deadbeef").unwrap();

        assert!(candidates.is_empty());
        assert_eq!(git.log_call_count(), 2);
    }

    #[test]
    fn find_near_match_ids_returns_an_indexed_id_at_hamming_distance_exactly_2() {
        let git = head_only(vec![lore_commit_with_hash("head", "aaaaaa11")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let matches = repo.find_near_match_ids("aaaaaabb").unwrap();

        assert_eq!(matches, ids(&["aaaaaa11"]));
    }

    #[test]
    fn find_near_match_ids_returns_nothing_at_hamming_distance_4() {
        let git = head_only(vec![lore_commit_with_hash("head", "aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let matches = repo.find_near_match_ids("aaaaaabb").unwrap();

        assert!(matches.is_empty());
    }

    #[test]
    fn find_near_match_ids_caps_candidates_at_three_ties_broken_by_index_order() {
        let git = head_only(vec![
            lore_commit_with_hash("c1", "aaaaaa01"),
            lore_commit_with_hash("c2", "aaaaaa02"),
            lore_commit_with_hash("c3", "aaaaaa03"),
            lore_commit_with_hash("c4", "aaaaaa04"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let matches = repo.find_near_match_ids("aaaaaaaa").unwrap();

        // All four sit at distance 2 (a genuine tie): the first three in
        // index iteration order win the cap.
        assert_eq!(matches, ids(&["aaaaaa01", "aaaaaa02", "aaaaaa03"]));
    }

    #[test]
    fn find_near_match_ids_orders_nearer_ids_first_within_the_cap() {
        let git = head_only(vec![
            lore_commit_with_hash("c1", "aaaaaa01"), // distance 2
            lore_commit_with_hash("c2", "aaaaaaa2"), // distance 1
            lore_commit_with_hash("c3", "aaaaaa03"), // distance 2
            lore_commit_with_hash("c4", "aaaaaa04"), // distance 2
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let matches = repo.find_near_match_ids("aaaaaaaa").unwrap();

        // The distance-1 id leads; the distance-2 ties keep index order and
        // the fourth is cut by the cap.
        assert_eq!(matches, ids(&["aaaaaaa2", "aaaaaa01", "aaaaaa03"]));
    }
}

// ---------------------------------------------------------------------------
// describe('resolveFollowLinks index usage')
// ---------------------------------------------------------------------------
mod resolve_follow_links_index_usage {
    use super::*;

    #[test]
    fn should_resolve_referenced_ids_via_the_head_then_all_index_passes() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit_with_hash("bbb", "bbbb2222")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.resolve_follow_links(&[atom_a_related_b()], 3).unwrap();

        assert_eq!(result.len(), 2);
        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        assert!(!has_all(&calls[0].0));
        assert!(has_all(&calls[1].0));
    }
}

// ---------------------------------------------------------------------------
// describe('git log format')
// ---------------------------------------------------------------------------
mod git_log_format {
    use super::*;

    #[test]
    fn should_pass_args_to_git_client_log_format_is_applied_by_git_client() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions::default()).unwrap();

        // The format string is applied by GitClient::log, not the repository.
        let (args, _) = &git.log_calls()[0];
        assert!(args.iter().all(|a| !a.starts_with("--format")));
        assert!(args.iter().all(|a| !a.starts_with("--pretty")));
    }

    #[test]
    fn should_pass_pre_resolved_git_log_args_including_separator_to_git_client() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_by_target(&git_log_args(), &query_options())
            .unwrap();

        let (args, _) = &git.log_calls()[0];
        assert!(args.contains(&"--".to_owned()));
        assert!(args.contains(&"src/auth.ts".to_owned()));
    }
}

// ---------------------------------------------------------------------------
// describe('bulk files')
// ---------------------------------------------------------------------------
mod bulk_files {
    use super::*;
    use crate::test_support::GitCall;

    fn files_changed_calls(git: &MockGitClient) -> usize {
        git.calls()
            .iter()
            .filter(|c| matches!(c, GitCall::FilesChanged(_)))
            .count()
    }

    #[test]
    fn should_take_changed_files_from_the_raw_commit_without_per_commit_git_calls() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            make_lore_commit(LoreCommit {
                lore_id: "aaaa1111".to_owned(),
                files_changed: vec!["src/auth.ts"],
                ..LoreCommit::default()
            }),
            non_lore_commit("non-lore", "chore: deps"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo
            .find_by_target(&git_log_args(), &query_options())
            .unwrap();

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].files_changed, strings(&["src/auth.ts"]));
        assert_eq!(files_changed_calls(&git), 0);
    }

    #[test]
    fn should_handle_many_commits_without_per_commit_git_calls() {
        let git = MockGitClient::new();
        let commits: Vec<RawCommit> = (0..25)
            .map(|i| {
                raw_commit()
                    .hash(&format!("hash{i}"))
                    .date("2025-01-15T10:00:00Z")
                    .author("dev@example.com")
                    .subject("feat(auth): add login")
                    .body("Implemented login flow.")
                    .trailers(&format!("Lore-id: {i:08}"))
                    .files(&["src/auth.ts"])
                    .build()
            })
            .collect();
        git.set_log_result(commits);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo
            .find_by_target(&git_log_args(), &query_options())
            .unwrap();

        assert_eq!(result.len(), 25);
        assert_eq!(files_changed_calls(&git), 0);
    }
}

// ---------------------------------------------------------------------------
// describe('AtomRepository lore-only discovery (git-level pre-filter)')
// ---------------------------------------------------------------------------
mod lore_only_discovery {
    use super::*;

    #[test]
    fn asks_git_client_for_lore_commits_only_on_discovery_queries() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_all(&FindAllOptions::default()).unwrap();
        repo.find_by_target(&git_log_args(), &query_options())
            .unwrap();
        repo.find_by_scope("auth", &query_options()).unwrap();
        repo.lore_id_index().unwrap();

        let calls = git.log_calls();
        // lore_id_index runs two passes: HEAD first, then --all.
        assert_eq!(calls.len(), 5);
        // find_by_scope additionally carries its coarse scope grep (see its
        // own tests); every discovery query is Lore-only either way.
        for (_, options) in calls {
            assert!(options.lore_only);
        }
    }

    #[test]
    fn does_not_pre_filter_single_commit_lookups_where_grep_would_walk_to_an_ancestor() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_by_commit_hash("abc123").unwrap();
        repo.find_by_range("main..HEAD").unwrap();

        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, strings(&["-1", "abc123"]));
        assert_eq!(calls[1].0, strings(&["main..HEAD"]));
        for (_, options) in calls {
            assert_eq!(options, LogOptions::default());
        }
    }

    #[test]
    fn find_by_lore_id_greps_a_trailer_line_and_tolerates_whitespace_after_the_colon() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_by_lore_id("deadbeef").unwrap();

        // HEAD pass first; the miss falls back to --all.
        let calls = git.log_calls();
        assert_eq!(calls.len(), 2);
        for (args, options) in &calls {
            assert!(args.contains(&"--extended-regexp".to_owned()));
            assert!(args.contains(&"--grep=^Lore-id:[[:space:]]*deadbeef".to_owned()));
            // Its own grep must not be OR-ed with the generic Lore-id grep
            assert_eq!(*options, LogOptions::default());
        }
        assert!(!has_all(&calls[0].0));
        assert!(has_all(&calls[1].0));
    }
}

// ---------------------------------------------------------------------------
// find_by_commit_hash / find_by_range result mapping (Rust-only coverage)
// ---------------------------------------------------------------------------
mod single_commit_lookups {
    use super::*;

    #[test]
    fn find_by_commit_hash_returns_the_first_parsed_atom() {
        let git = MockGitClient::new();
        git.set_log_result(vec![lore_commit_with_hash("abc123", "aaaa1111")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_commit_hash("abc123").unwrap();

        assert_eq!(result.map(|a| a.commit_hash), Some("abc123".to_owned()));
    }

    #[test]
    fn find_by_commit_hash_returns_none_for_a_non_lore_commit() {
        let git = MockGitClient::new();
        git.set_log_result(vec![non_lore_commit("abc123", "chore: deps")]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        assert!(repo.find_by_commit_hash("abc123").unwrap().is_none());
    }

    #[test]
    fn find_by_range_returns_every_lore_atom_in_the_range() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_hash("aaa", "aaaa1111"),
            non_lore_commit("bbb", "chore: deps"),
            lore_commit_with_hash("ccc", "cccc3333"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_range("main..HEAD").unwrap();

        assert_eq!(ids(&result), vec!["aaaa1111", "cccc3333"]);
    }
}

// ---------------------------------------------------------------------------
// parse_git_date / body stripping / custom trailer keys (Rust-only coverage)
// ---------------------------------------------------------------------------
mod atom_mapping {
    use super::*;

    #[test]
    fn parse_git_date_accepts_rfc_3339() {
        assert_eq!(
            AtomRepository::parse_git_date("2025-01-15T10:00:00+02:00"),
            date("2025-01-15T08:00:00Z")
        );
        assert_eq!(
            AtomRepository::parse_git_date("2025-01-15T10:00:00Z"),
            date("2025-01-15T10:00:00Z")
        );
    }

    #[test]
    fn parse_git_date_accepts_gits_default_log_format() {
        assert_eq!(
            AtomRepository::parse_git_date("Thu Oct 29 13:20:00 2026 +0100"),
            date("2026-10-29T12:20:00Z")
        );
        // Single-digit day as git prints it (no padding).
        assert_eq!(
            AtomRepository::parse_git_date("Thu Apr 7 15:13:13 2005 -0700"),
            date("2005-04-07T22:13:13Z")
        );
    }

    #[test]
    fn parse_git_date_falls_back_to_the_unix_epoch() {
        assert_eq!(
            AtomRepository::parse_git_date("not a date"),
            DateTime::<Utc>::UNIX_EPOCH
        );
        assert_eq!(
            AtomRepository::parse_git_date(""),
            DateTime::<Utc>::UNIX_EPOCH
        );
    }

    #[test]
    fn strips_a_trailer_block_that_follows_a_body_paragraph() {
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit()
            .body("Implemented login flow.\n\nLore-id: a1b2c3d4\nConfidence: high")
            .trailers("Lore-id: a1b2c3d4\nConfidence: high")
            .build()]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert_eq!(result[0].body, "Implemented login flow.");
    }

    #[test]
    fn leaves_the_body_alone_when_it_does_not_contain_the_trailer_line() {
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit()
            .body("Just a body.")
            .trailers("Lore-id: a1b2c3d4")
            .build()]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert_eq!(result[0].body, "Just a body.");
    }

    #[test]
    fn drops_commits_whose_lore_id_is_malformed() {
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit().trailers("Lore-id: not-valid").build()]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        assert!(result.is_empty());
    }

    #[test]
    fn forwards_custom_trailer_keys_to_the_parser() {
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit()
            .trailers("Lore-id: a1b2c3d4\nTicket: JIRA-1\nOther: x")
            .build()]);
        let repo = AtomRepository::new(&git, &PARSER, vec!["Ticket".to_owned()]);

        let result = repo.find_all(&FindAllOptions::default()).unwrap();

        let custom = &result[0].trailers.custom;
        assert_eq!(custom.get("Ticket"), Some(&["JIRA-1".to_owned()][..]));
        assert!(!custom.has("Other"));
    }
}

// ---------------------------------------------------------------------------
// describe('date bounds reject git refs') (TS v0.8.1)
// ---------------------------------------------------------------------------
mod date_bounds {
    use super::*;
    use crate::test_support::GitCall;
    use crate::util::LoreError;

    const SINCE_REF: &str = "--since takes a date, but \"v1.2\" is a git ref. Pass a date such as 2026-01-31 or \"2 weeks ago\".";
    const UNTIL_REF: &str = "--until takes a date, but \"main\" is a git ref. Pass a date such as 2026-01-31 or \"2 weeks ago\".";

    fn since(value: &str) -> PathQueryOptions {
        PathQueryOptions {
            since: Some(value.to_owned()),
            ..PathQueryOptions::default()
        }
    }

    fn ref_lookups(git: &MockGitClient) -> Vec<String> {
        git.calls()
            .into_iter()
            .filter_map(|call| match call {
                GitCall::ResolveRef(reference) => Some(reference),
                _ => None,
            })
            .collect()
    }

    fn assert_ref_rejected(result: Result<Vec<LoreAtom>>, message: &str, git: &MockGitClient) {
        let err = result.expect_err("a ref is rejected");
        assert_eq!(err.to_string(), message);
        assert_eq!(err.exit_code(), 1);
        assert_eq!(git.log_call_count(), 0, "git log must not run");
    }

    #[test]
    fn find_all_rejects_a_ref_for_since_and_until() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let since = repo.find_all(&FindAllOptions {
            since: Some("v1.2".to_owned()),
            ..FindAllOptions::default()
        });
        assert_ref_rejected(since, SINCE_REF, &git);
        let until = repo.find_all(&FindAllOptions {
            until: Some("main".to_owned()),
            ..FindAllOptions::default()
        });
        assert_ref_rejected(until, UNTIL_REF, &git);
        assert_eq!(ref_lookups(&git), vec!["v1.2^{commit}", "main^{commit}"]);
    }

    #[test]
    fn find_by_target_rejects_a_ref_for_since() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let result = repo.find_by_target(&["--".to_owned(), "src".to_owned()], &since("v1.2"));

        assert_ref_rejected(result, SINCE_REF, &git);
    }

    #[test]
    fn find_by_scope_rejects_a_ref_for_since() {
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        assert_ref_rejected(repo.find_by_scope("auth", &since("v1.2")), SINCE_REF, &git);
    }

    #[test]
    fn a_git_error_from_the_lookup_means_the_value_is_a_date() {
        let git = MockGitClient::new();
        git.set_resolve_ref(|_| Err(LoreError::git("git rev-parse failed: unknown revision")));
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        repo.find_by_target(&[], &since("yesterday"))
            .expect("passed to git as a date");

        assert_eq!(git.log_calls()[0].0[0], "--since=yesterday");
    }

    #[test]
    fn other_lookup_errors_propagate() {
        let git = MockGitClient::new();
        git.set_resolve_ref(|_| Err(LoreError::new("boom")));
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let err = repo
            .find_by_target(&[], &since("yesterday"))
            .expect_err("propagates");

        assert_eq!(err.to_string(), "boom");
    }

    #[test]
    fn date_shaped_values_skip_the_lookup() {
        for value in [
            "2026-01-31",
            "2026-01-31T10:00:00Z",
            "2026",
            "1767225600",
            "20260131",
            "2 weeks ago",
            "-1",
            "",
        ] {
            let git = MockGitClient::new();
            let repo = AtomRepository::new(&git, &PARSER, vec![]);

            repo.find_by_target(&[], &since(value)).expect(value);

            assert!(ref_lookups(&git).is_empty(), "{value:?} was looked up");
        }
    }

    fn ref_hint(flag: &str, value: &str) -> String {
        format!(
            "{flag} takes a date, but \"{value}\" is a git ref. Pass a date such as 2026-01-31 or \"2 weeks ago\"."
        )
    }

    #[test]
    fn year_first_dates_are_dates_even_when_a_ref_of_that_name_exists() {
        for value in [
            "2026/01/31",
            "2026.01.31",
            "2026-1-5",
            "2026/01/31 10:00",
            "2026-01-31T10:00",
            "2026-01-31T10:00:00Z",
            "2026.01.31T10:00:00.123+05:00",
        ] {
            // resolve_ref resolves by default here, as it would for a branch
            // or tag named like the date.
            let git = MockGitClient::new();
            let repo = AtomRepository::new(&git, &PARSER, vec![]);

            repo.find_all(&FindAllOptions {
                since: Some(value.to_owned()),
                until: Some(value.to_owned()),
                ..FindAllOptions::default()
            })
            .expect(value);

            assert!(ref_lookups(&git).is_empty(), "{value:?} was looked up");
            let args = &git.log_calls()[0].0;
            assert!(args.contains(&format!("--since={value}")), "{args:?}");
            assert!(args.contains(&format!("--until={value}")), "{args:?}");
        }
    }

    #[test]
    fn values_that_are_not_year_first_calendar_dates_are_still_looked_up() {
        for value in [
            "1.2.3",
            "2026.1",
            "release/2026-01-31",
            "v2026.01.31",
            "2026-01",
            "2024.1.0",
            "2024.13.01",
            "2024/00/10",
            "13.13.2026",
            "00/01/2026",
            "2026.01.31-rc1",
            "2026/01/31-hotfix",
            "2026-01-31-hotfix",
            "2026-01-31T10",
            "2026.01/31",
            // git reads these as a different day or ignores the time (see
            // util/numeric_date/tests.rs)
            "2026-02-31",
            "1969-12-31",
            "0000-01-01",
            "2026-01-31T99:99",
            // year last: git's day/month order depends on the separator and the date
            "31/01/2026",
            "01.31.2026",
            "1-31-2026",
            "01/01/2024",
            "12/31/2026",
        ] {
            let git = MockGitClient::new();
            let repo = AtomRepository::new(&git, &PARSER, vec![]);

            let result = repo.find_all(&FindAllOptions {
                since: Some(value.to_owned()),
                ..FindAllOptions::default()
            });

            assert_ref_rejected(result, &ref_hint("--since", value), &git);
            assert_eq!(ref_lookups(&git), vec![format!("{value}^{{commit}}")]);
        }
    }

    #[test]
    fn whitespace_is_javascripts_class() {
        // U+FEFF is JS whitespace (a date, no lookup); U+0085 is not (looked up).
        let git = MockGitClient::new();
        let repo = AtomRepository::new(&git, &PARSER, vec![]);
        repo.find_by_target(&[], &since("2\u{FEFF}weeks"))
            .expect("a date");
        assert!(ref_lookups(&git).is_empty());

        let next_line = "main\u{85}";
        let err = repo
            .find_by_target(&[], &since(next_line))
            .expect_err("resolves as a ref");
        assert_eq!(err.to_string(), ref_hint("--since", next_line));
        assert_eq!(ref_lookups(&git), vec![format!("{next_line}^{{commit}}")]);
    }

    #[test]
    fn non_ascii_digit_values_are_looked_up_as_refs() {
        for value in ["\u{663}\u{663}", "\u{662}\u{660}\u{662}\u{666}-01-31"] {
            let git = MockGitClient::new();
            let repo = AtomRepository::new(&git, &PARSER, vec![]);

            let err = repo
                .find_by_target(&[], &since(value))
                .expect_err("resolves as a ref");

            assert!(
                err.to_string().starts_with("--since takes a date"),
                "{value:?}"
            );
            assert_eq!(ref_lookups(&git), vec![format!("{value}^{{commit}}")]);
        }
    }
}

// ---------------------------------------------------------------------------
// describe('findSupersedingAtoms')
// ---------------------------------------------------------------------------
mod find_superseding_atoms {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    #[test]
    fn should_query_git_once_with_superseding_only_options_and_keep_atoms_carrying_supersedes() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            lore_commit_with_extras("sup1", "aaaa1111", "Supersedes: bbbb2222"),
            lore_commit_with_hash("nosup", "cccc3333"),
        ]);
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let first = repo.find_superseding_atoms().unwrap();
        let second = repo.find_superseding_atoms().unwrap();

        assert_eq!(first.len(), 1);
        assert_eq!(first[0].lore_id, "aaaa1111");
        assert!(Rc::ptr_eq(&first, &second));
        assert_eq!(
            git.log_calls(),
            vec![(Vec::<String>::new(), LogOptions::SUPERSEDING_ONLY)]
        );
        let options = LogOptions::SUPERSEDING_ONLY;
        assert!(options.lore_only && options.supersedes_only && options.skip_files_changed);
    }

    #[test]
    fn should_clear_the_cache_on_failure_so_a_subsequent_call_retries() {
        let git = MockGitClient::new();
        let attempts = Rc::new(Cell::new(0));
        let counter = Rc::clone(&attempts);
        git.set_log(move |_, _| {
            counter.set(counter.get() + 1);
            if counter.get() == 1 {
                Err(crate::util::LoreError::git("transient failure"))
            } else {
                Ok(vec![lore_commit_with_extras(
                    "sup1",
                    "aaaa1111",
                    "Supersedes: bbbb2222",
                )])
            }
        });
        let repo = AtomRepository::new(&git, &PARSER, vec![]);

        let failed = repo.find_superseding_atoms();
        assert!(failed.is_err_and(|e| e.to_string().contains("transient failure")));
        let retried = repo.find_superseding_atoms().unwrap();

        assert_eq!(retried.len(), 1);
        assert_eq!(attempts.get(), 2);
    }
}
