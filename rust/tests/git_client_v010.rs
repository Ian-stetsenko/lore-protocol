//! Real-git ports of the TypeScript GitClient integration tests added up to
//! v0.10.0:
//!
//! - `git-client-follow.integration.test.ts` (`--follow` read hash-first,
//!   chunked file listing, `head_path_type`)
//! - `git-client-paths.integration.test.ts` (names git would C-quote, #134)
//! - `git-client-user-config.integration.test.ts` (output-changing user
//!   config, #135)
//! - the additions to `git-client.integration.test.ts` since 8d30465
//!   (`--allow-empty`, `is_merge`, root-commit `files_changed`,
//!   `diff.relative`, the five-scenario drift history, #124)
//!
//! Each test applies its repository's hermetic environment to the test
//! process so the client under test inherits it (see `with_repo`).

mod common;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use common::{git_available, Repo};
use lore::interfaces::git_client::{
    drift_query_key, CommitOptions, DriftQuery, GitClient, HeadObjectType, LogOptions,
};
use lore::interfaces::git_config_reader::GitConfigReader;
use lore::services::git_client::ProcessGitClient;
use serde_json::Value;

/// Runs `body` with a fresh repository, applying its isolated git
/// environment to the test process. Tests in this binary run in threads of
/// one process; the variables match across tests except the global config
/// path, and every such config is empty, so concurrent sets are benign.
/// User settings go in the repository's own config, as a user would set
/// them, never in the shared global one.
fn with_repo(body: impl FnOnce(&Repo)) {
    if !git_available() {
        eprintln!("git not available; skipping integration test");
        return;
    }
    let repo = Repo::new();
    for (k, v) in repo.env() {
        std::env::set_var(k, v);
    }
    body(&repo);
}

fn client_at(path: impl Into<PathBuf>) -> ProcessGitClient {
    ProcessGitClient::new(Some(path.into()))
}

fn client(repo: &Repo) -> ProcessGitClient {
    client_at(repo.path())
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

fn hashes_of(commits: &[lore::interfaces::git_client::RawCommit]) -> Vec<String> {
    commits.iter().map(|c| c.hash.clone()).collect()
}

fn subjects_of(commits: &[lore::interfaces::git_client::RawCommit]) -> Vec<String> {
    commits.iter().map(|c| c.subject.clone()).collect()
}

fn sorted<I: IntoIterator<Item = S>, S: Into<String>>(paths: I) -> Vec<String> {
    let mut out: Vec<String> = paths.into_iter().map(Into::into).collect();
    out.sort();
    out
}

fn batch(client: &ProcessGitClient, queries: &[DriftQuery]) -> HashMap<String, usize> {
    client
        .count_commits_since_batch(queries)
        .expect("ProcessGitClient supports batching")
        .expect("batch drift")
}

fn drift(path: &str, since: &str) -> DriftQuery {
    DriftQuery {
        path: path.to_owned(),
        since_commit_hash: since.to_owned(),
    }
}

fn lore_json(repo: &Repo, cwd: &Path, argv: &[&str]) -> Value {
    let assert = repo
        .lore()
        .current_dir(cwd)
        .args(argv)
        .arg("--json")
        .assert()
        .success();
    let stdout = &assert.get_output().stdout;
    serde_json::from_slice(stdout)
        .unwrap_or_else(|e| panic!("invalid JSON: {e}\n{}", String::from_utf8_lossy(stdout)))
}

/// Whether `value` reads as a date, as JavaScript's `Date` would accept it
/// (ISO 8601, or git's default date format).
fn is_date(value: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(value).is_ok()
        || chrono::DateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S %z").is_ok()
        || chrono::DateTime::parse_from_str(value, "%a %b %e %H:%M:%S %Y %z").is_ok()
}

// ===========================================================================
// git-client-follow.integration.test.ts: GitClient.log with --follow
// ===========================================================================

struct FollowFixture {
    original: String,
    renamed: String,
}

fn with_follow_fixture(body: impl FnOnce(&Repo, &FollowFixture)) {
    with_repo(|repo| {
        let original = repo.commit_files(
            &[
                ("src/app.js", "one\ntwo\nthree\nfour\nfive\n"),
                ("src/util.js", "util\n"),
            ],
            "feat(api): original atom\n\nLore-id: aaaa1111\nConstraint: keep app small",
        );
        repo.git(&["mv", "src/app.js", "src/main.js"]);
        // A plain rename commit without a Lore-id, by another author: neither
        // the Lore-id pre-filter nor --author may stop git from seeing it.
        repo.git_env(
            &["commit", "-q", "-m", "chore: rename app to main"],
            &[
                ("GIT_AUTHOR_NAME", "Other"),
                ("GIT_AUTHOR_EMAIL", "other@example.com"),
            ],
        );
        let renamed = repo.commit_files(
            &[("src/main.js", "one\ntwo\nthree\nfour\nfive\nsix\n")],
            "feat(web): edit after rename\n\nLore-id: bbbb2222",
        );
        body(repo, &FollowFixture { original, renamed });
    });
}

#[test]
fn finds_atoms_recorded_under_the_earlier_name_through_a_rename_commit_without_a_lore_id() {
    with_follow_fixture(|repo, h| {
        let commits = client(repo)
            .log(
                &args(&["--follow", "--", "src/main.js"]),
                LogOptions::LORE_ONLY,
            )
            .expect("log");
        assert_eq!(
            hashes_of(&commits),
            vec![h.renamed.clone(), h.original.clone()]
        );
    });
}

#[test]
fn lists_every_file_each_commit_changed_including_the_pre_rename_path_and_its_siblings() {
    with_follow_fixture(|repo, h| {
        let commits = client(repo)
            .log(
                &args(&["--follow", "--", "src/main.js"]),
                LogOptions::LORE_ONLY,
            )
            .expect("log");
        let files: HashMap<&str, &Vec<String>> = commits
            .iter()
            .map(|c| (c.hash.as_str(), &c.files_changed))
            .collect();
        assert_eq!(
            files[h.original.as_str()],
            &vec!["src/app.js", "src/util.js"]
        );
        assert_eq!(files[h.renamed.as_str()], &vec!["src/main.js"]);
    });
}

#[test]
fn still_drops_commits_without_a_lore_id_line_when_lore_only_is_set() {
    with_follow_fixture(|repo, _| {
        let commits = client(repo)
            .log(
                &args(&["--follow", "--", "src/main.js"]),
                LogOptions::LORE_ONLY,
            )
            .expect("log");
        assert!(!subjects_of(&commits).contains(&"chore: rename app to main".to_owned()));
    });
}

#[test]
fn returns_the_rename_commit_too_without_lore_only() {
    with_follow_fixture(|repo, _| {
        let commits = client(repo)
            .log(
                &args(&["--follow", "--", "src/main.js"]),
                LogOptions::default(),
            )
            .expect("log");
        assert!(subjects_of(&commits).contains(&"chore: rename app to main".to_owned()));
    });
}

#[test]
fn keeps_following_past_a_rename_commit_by_another_author_under_author() {
    with_follow_fixture(|repo, h| {
        let commits = client(repo)
            .log(
                &args(&["--author=lore@example.com", "--follow", "--", "src/main.js"]),
                LogOptions::LORE_ONLY,
            )
            .expect("log");
        assert_eq!(
            hashes_of(&commits),
            vec![h.renamed.clone(), h.original.clone()]
        );
    });
}

#[test]
fn still_applies_author_to_the_commits_it_returns() {
    with_follow_fixture(|repo, _| {
        let commits = client(repo)
            .log(
                &args(&[
                    "--author=other@example.com",
                    "--follow",
                    "--",
                    "src/main.js",
                ]),
                LogOptions::default(),
            )
            .expect("log");
        assert_eq!(subjects_of(&commits), vec!["chore: rename app to main"]);
    });
}

#[test]
fn counts_max_count_among_the_commits_that_pass_the_filters_not_the_rename_commit() {
    with_follow_fixture(|repo, h| {
        for max_count in [&["--max-count=2"][..], &["-n", "2"][..], &["-n2"][..]] {
            let mut argv = args(max_count);
            argv.extend(args(&["--follow", "--", "src/main.js"]));
            let commits = client(repo).log(&argv, LogOptions::LORE_ONLY).expect("log");
            assert_eq!(
                hashes_of(&commits),
                vec![h.renamed.clone(), h.original.clone()],
                "{max_count:?}"
            );
        }
    });
}

#[test]
fn applies_the_scope_pre_filter_case_insensitively() {
    with_follow_fixture(|repo, h| {
        let commits = client(repo)
            .log(
                &args(&["--follow", "--", "src/main.js"]),
                LogOptions::lore_only_in_scope("API"),
            )
            .expect("log");
        assert_eq!(hashes_of(&commits), vec![h.original.clone()]);
    });
}

#[test]
fn stops_at_the_rename_without_follow() {
    with_follow_fixture(|repo, h| {
        let commits = client(repo)
            .log(&args(&["--", "src/main.js"]), LogOptions::LORE_ONLY)
            .expect("log");
        assert_eq!(hashes_of(&commits), vec![h.renamed.clone()]);
    });
}

// ---- GitClient.log --follow file listing in chunks -------------------------

#[test]
fn merges_the_file_lists_of_every_chunk_more_than_two_chunks_of_hashes() {
    const COMMIT_COUNT: usize = 1001;
    with_repo(|repo| {
        // fast-import writes a long single-file history in one process.
        let mut commands: Vec<String> = Vec::new();
        for index in 1..=COMMIT_COUNT {
            let message = format!("feat: change {index}\n\nLore-id: {index:08x}\n");
            let content = format!("{index}\n");
            commands.push("commit refs/heads/main".to_owned());
            commands.push(format!(
                "committer Lore Test <lore@example.com> {} +0000",
                1_700_000_000 + index
            ));
            commands.push(format!("data {}", message.len()));
            commands.push(message);
            commands.push("M 100644 inline big.txt".to_owned());
            commands.push(format!("data {}", content.len()));
            commands.push(content);
        }
        repo.git_input(
            &["fast-import", "--quiet"],
            &format!("{}\n", commands.join("\n")),
        );
        repo.git(&["checkout", "-q", "main"]);

        let commits = client(repo)
            .log(&args(&["--follow", "--", "big.txt"]), LogOptions::LORE_ONLY)
            .expect("log");

        assert_eq!(commits.len(), COMMIT_COUNT);
        assert!(commits.iter().all(|c| c.files_changed == vec!["big.txt"]));
    });
}

// ---- GitClient.head_path_type ----------------------------------------------

fn with_head_type_fixture(body: impl FnOnce(&Repo)) {
    with_repo(|repo| {
        let mut files = vec![
            ("src/services/a.ts", "a\n"),
            ("src/only/one.ts", "1\n"),
            ("README.md", "readme\n"),
        ];
        // Windows file systems accept brackets; keep them on every platform.
        files.push(("src/[x].ts", "x\n"));
        repo.commit_files(&files, "chore: initial");
        body(repo);
    });
}

#[test]
fn reports_each_path_as_its_type_from_the_repository_root() {
    with_head_type_fixture(|repo| {
        let cases: [(&str, Option<HeadObjectType>); 6] = [
            ("src/services/a.ts", Some(HeadObjectType::Blob)),
            ("src/services", Some(HeadObjectType::Tree)),
            ("src/missing.ts", None),
            ("src/[x].ts", Some(HeadObjectType::Blob)),
            ("src/*.ts", None),
            (".", Some(HeadObjectType::Tree)),
        ];
        let client = client(repo);
        for (path, expected) in cases {
            assert_eq!(
                client.head_path_type(path).expect("type"),
                expected,
                "{path}"
            );
        }
    });
}

#[test]
fn resolves_relative_paths_against_a_subdirectory_cwd() {
    with_head_type_fixture(|repo| {
        let client = client_at(repo.path().join("src"));
        assert_eq!(
            client.head_path_type("services").expect("type"),
            Some(HeadObjectType::Tree)
        );
        assert_eq!(
            client.head_path_type("services/a.ts").expect("type"),
            Some(HeadObjectType::Blob)
        );
        assert_eq!(
            client.head_path_type("../README.md").expect("type"),
            Some(HeadObjectType::Blob)
        );
        assert_eq!(
            client.head_path_type("..").expect("type"),
            Some(HeadObjectType::Tree)
        );
    });
}

#[test]
fn reports_a_directory_holding_a_single_file_as_a_tree_also_as_dot_from_inside_it() {
    with_head_type_fixture(|repo| {
        assert_eq!(
            client(repo).head_path_type("src/only").expect("type"),
            Some(HeadObjectType::Tree)
        );
        assert_eq!(
            client_at(repo.path().join("src").join("only"))
                .head_path_type(".")
                .expect("type"),
            Some(HeadObjectType::Tree)
        );
    });
}

#[test]
fn accepts_absolute_paths_also_through_a_symlinked_spelling_of_the_repository() {
    with_head_type_fixture(|repo| {
        let root = repo.path().to_path_buf();
        let client = client_at(root.join("src"));
        // canonicalize on Windows yields a `\\?\` verbatim path; the temp
        // directory has no symlinked spelling there anyway.
        let real_root = if cfg!(windows) {
            root.clone()
        } else {
            fs::canonicalize(&root).expect("canonical root")
        };
        let other_spelling = if real_root == root {
            root.join("src").join("..")
        } else {
            root.clone()
        };
        let abs = |base: &Path| base.join("src").join("services").display().to_string();

        assert_eq!(
            client.head_path_type(&abs(&real_root)).expect("type"),
            Some(HeadObjectType::Tree)
        );
        assert_eq!(
            client.head_path_type(&abs(&other_spelling)).expect("type"),
            Some(HeadObjectType::Tree)
        );
    });
}

#[test]
fn returns_null_on_an_unborn_head() {
    with_repo(|repo| {
        assert_eq!(client(repo).head_path_type("anything").expect("type"), None);
    });
}

// ===========================================================================
// git-client-paths.integration.test.ts: names git would quote (#134)
// ===========================================================================

/// Windows file systems reject control characters and double quotes in
/// names, so those cases run on Unix only.
fn quoted_names() -> Vec<&'static str> {
    let mut names = vec!["café.ts", "a b.ts", "[x].ts"];
    if cfg!(unix) {
        names.extend(["tab\there.ts", "q\"uote.ts", "new\nline.ts"]);
    }
    names
}

struct PathsFixture {
    root: String,
    second: String,
}

fn append(repo: &Repo, name: &str, line: &str) {
    let full = repo.path().join(name);
    let mut content = fs::read_to_string(&full).expect("read");
    content.push_str(line);
    fs::write(full, content).expect("write");
}

fn commit_all(repo: &Repo, message: &str) -> String {
    repo.git(&["add", "-A"]);
    repo.git(&["commit", "-q", "-m", message]);
    repo.head()
}

fn with_paths_fixture(body: impl FnOnce(&Repo, &PathsFixture, &[&str])) {
    with_repo(|repo| {
        let names = quoted_names();
        for name in &names {
            repo.write(name, "one\ntwo\n");
        }
        let root = commit_all(
            repo,
            "feat: add files\n\nLore-id: aaaa1111\nConstraint: keep names",
        );
        for name in &names {
            append(repo, name, "three\n");
        }
        let second = commit_all(repo, "feat: grow files\n\nLore-id: bbbb2222");
        for name in &names {
            append(repo, name, "four\n");
        }
        commit_all(repo, "chore: grow files again");
        body(repo, &PathsFixture { root, second }, &names);
    });
}

#[test]
fn stores_real_names_in_files_changed_on_a_range_log() {
    with_paths_fixture(|repo, _, names| {
        let commits = client(repo).log(&[], LogOptions::LORE_ONLY).expect("log");
        let files: Vec<Vec<String>> = commits
            .iter()
            .map(|c| sorted(c.files_changed.clone()))
            .collect();
        assert_eq!(files, vec![sorted(names.to_vec()), sorted(names.to_vec())]);
    });
}

#[test]
fn finds_commits_on_each_name_and_lists_real_names_for_a_path_query() {
    with_paths_fixture(|repo, h, names| {
        for name in names {
            let commits = client(repo)
                .log(&args(&["--", name]), LogOptions::LORE_ONLY)
                .expect("log");
            assert_eq!(
                hashes_of(&commits),
                vec![h.second.clone(), h.root.clone()],
                "{name:?}"
            );
            assert_eq!(
                sorted(commits[0].files_changed.clone()),
                sorted(names.to_vec()),
                "{name:?}"
            );
        }
    });
}

#[test]
fn stores_real_names_in_files_changed_on_a_line_range_query_by_hash_listing() {
    with_paths_fixture(|repo, h, names| {
        let commits = client(repo)
            .log(&args(&["-L", "1,1:café.ts"]), LogOptions::LORE_ONLY)
            .expect("log");
        assert_eq!(hashes_of(&commits), vec![h.root.clone()]);
        assert_eq!(
            sorted(commits[0].files_changed.clone()),
            sorted(names.to_vec())
        );
    });
}

#[test]
fn lists_real_names_from_files_changed_and_list_head_files() {
    with_paths_fixture(|repo, h, names| {
        let client = client(repo);
        assert_eq!(
            sorted(client.files_changed(&h.root).expect("files")),
            sorted(names.to_vec())
        );
        assert_eq!(
            sorted(client.list_head_files().expect("head files")),
            sorted(names.to_vec())
        );
    });
}

#[test]
fn counts_drift_on_each_name_per_file_exactly_as_the_batch_does() {
    with_paths_fixture(|repo, h, names| {
        let client = client(repo);
        for name in names {
            let per_file = client.count_commits_since(name, &h.root).expect("count");
            let counts = batch(&client, &[drift(name, &h.root)]);
            assert_eq!(per_file, 2, "{name:?}");
            assert_eq!(
                counts.get(&drift_query_key(&h.root, name)),
                Some(&per_file),
                "{name:?}"
            );
        }
    });
}

#[test]
fn shows_the_real_names_in_lore_log_json_output() {
    with_paths_fixture(|repo, _, names| {
        let out = lore_json(repo, repo.path(), &["log"]);
        let results = out["results"].as_array().expect("results");
        let ids: Vec<&str> = results
            .iter()
            .map(|r| r["lore_id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["bbbb2222", "aaaa1111"]);
        let files: Vec<String> = results[1]["files_changed"]
            .as_array()
            .expect("files_changed")
            .iter()
            .map(|f| f.as_str().unwrap_or("").to_owned())
            .collect();
        assert!(files.contains(&"café.ts".to_owned()));
        assert_eq!(sorted(files), sorted(names.to_vec()));
    });
}

// ===========================================================================
// git-client-user-config.integration.test.ts: output-changing user config
// (#135). The repository's own config sets every one of them, so the client
// must either avoid output they shape or pin them.
// ===========================================================================

const USER_CONFIG: [(&str, &str); 13] = [
    ("log.date", "relative"),
    ("format.pretty", "oneline"),
    ("log.abbrevCommit", "true"),
    ("log.decorate", "full"),
    ("log.follow", "true"),
    ("log.showRoot", "false"),
    ("log.showSignature", "true"),
    ("color.ui", "always"),
    ("color.diff", "always"),
    ("diff.noprefix", "true"),
    ("diff.relative", "true"),
    ("grep.patternType", "fixed"),
    ("i18n.logOutputEncoding", "ISO-8859-1"),
];

struct UserConfigFixture {
    root: String,
    edit: String,
}

fn with_user_config_fixture(body: impl FnOnce(&Repo, &UserConfigFixture)) {
    with_repo(|repo| {
        let root = repo.commit_files(
            &[("a.ts", "one\ntwo\nthree\n")],
            "feat: root atom\n\nLore-id: aaaa1111\nConstraint: keep a small",
        );
        let edit = repo.commit_files(
            &[("a.ts", "one\nTWO\nthree\n")],
            "feat: café edit\n\nBody line.\n\nLore-id: bbbb2222\nConstraint: keep a typed",
        );
        // A note would show up in git's default log output, after the message.
        repo.git(&["notes", "add", "-m", "Constraint: from a note", &edit]);
        for (key, value) in USER_CONFIG {
            repo.git(&["config", key, value]);
        }
        body(repo, &UserConfigFixture { root, edit });
    });
}

#[test]
fn reads_line_range_commits_with_iso_dates_full_hashes_and_their_own_trailers() {
    with_user_config_fixture(|repo, h| {
        let commits = client(repo)
            .log(&args(&["-L", "1,2:a.ts"]), LogOptions::LORE_ONLY)
            .expect("log");

        assert_eq!(hashes_of(&commits), vec![h.edit.clone(), h.root.clone()]);
        for commit in &commits {
            assert!(is_date(&commit.date), "not a date: {:?}", commit.date);
            assert_eq!(commit.files_changed, vec!["a.ts"]);
        }
        assert_eq!(commits[0].subject, "feat: café edit");
        assert_eq!(
            commits[0].trailers,
            "Lore-id: bbbb2222\nConstraint: keep a typed"
        );
    });
}

#[test]
fn lists_a_root_commits_files_and_does_not_turn_a_single_path_log_into_follow() {
    with_user_config_fixture(|repo, h| {
        let commits = client(repo)
            .log(&args(&["--", "a.ts"]), LogOptions::LORE_ONLY)
            .expect("log");
        let rows: Vec<(String, Vec<String>)> = commits
            .iter()
            .map(|c| (c.hash.clone(), c.files_changed.clone()))
            .collect();
        assert_eq!(
            rows,
            vec![
                (h.edit.clone(), vec!["a.ts".to_owned()]),
                (h.root.clone(), vec!["a.ts".to_owned()]),
            ]
        );
    });
}

#[test]
fn keeps_per_file_drift_batch_drift_blame_and_file_listings_unaffected() {
    with_user_config_fixture(|repo, h| {
        let client = client(repo);

        assert_eq!(
            client.count_commits_since("a.ts", &h.root).expect("count"),
            1
        );
        assert_eq!(
            batch(&client, &[drift("a.ts", &h.root)]),
            HashMap::from([(drift_query_key(&h.root, "a.ts"), 1)])
        );
        assert_eq!(client.files_changed(&h.root).expect("files"), vec!["a.ts"]);
        assert_eq!(
            client.list_head_files().expect("head files"),
            HashSet::from(["a.ts".to_owned()])
        );
        let blamed: Vec<String> = client
            .blame("a.ts", 2, Some(2))
            .expect("blame")
            .into_iter()
            .map(|line| line.commit_hash)
            .collect();
        assert_eq!(blamed, vec![h.edit.clone()]);
    });
}

#[test]
fn decodes_messages_as_utf_8() {
    with_user_config_fixture(|repo, _| {
        assert!(client(repo)
            .head_message()
            .expect("head message")
            .contains("feat: café edit"));
    });
}

#[test]
fn serves_lore_context_file_range_json_issue_135() {
    with_user_config_fixture(|repo, _| {
        let out = lore_json(repo, repo.path(), &["context", "a.ts:1-2"]);
        let results = out["results"].as_array().expect("results");
        let ids: Vec<&str> = results
            .iter()
            .map(|r| r["lore_id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["bbbb2222", "aaaa1111"]);
        assert!(results
            .iter()
            .all(|r| is_date(r["date"].as_str().unwrap_or(""))));
    });
}

// ---- GitClient.commit and user hooks ---------------------------------------

#[test]
fn leaves_the_users_config_as_is_for_hooks_git_runs_at_commit_time() {
    with_repo(|repo| {
        let seen_file = repo.scratch_dir().join("hook-saw.txt");
        repo.git(&["config", "diff.relative", "true"]);
        repo.git(&["config", "log.follow", "true"]);
        let hook = repo.path().join(".git").join("hooks").join("pre-commit");
        fs::create_dir_all(hook.parent().expect("hooks dir")).expect("mkdir hooks");
        let seen = seen_file.display().to_string().replace('\\', "/");
        fs::write(
            &hook,
            format!(
                "#!/bin/sh\n{{ git config --get diff.relative; git config --get log.follow; }} > '{seen}'\n"
            ),
        )
        .expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod hook");
        }
        repo.write("a.ts", "a\n");
        repo.git(&["add", "-A"]);

        client(repo)
            .commit(
                "feat: hooked\n\nLore-id: cccc3333",
                CommitOptions::default(),
            )
            .expect("commit");

        let seen_text = fs::read_to_string(&seen_file).expect("hook ran");
        assert_eq!(seen_text.replace("\r\n", "\n"), "true\ntrue\n");
    });
}

// ===========================================================================
// git-client.integration.test.ts additions since 8d30465
// ===========================================================================

#[test]
fn records_a_commit_that_changes_no_files_with_allow_empty_and_git_refuses_it_without() {
    with_repo(|repo| {
        repo.commit("README.md", "chore: initial commit");
        let short_head = || {
            repo.git(&["rev-parse", "--short", "HEAD"])
                .trim()
                .to_owned()
        };
        let client = client(repo);
        let before = short_head();

        assert!(client
            .commit(
                "chore(lore): retire without the flag",
                CommitOptions::default()
            )
            .is_err());
        assert_eq!(short_head(), before);

        let result = client
            .commit(
                "chore(lore): retire obsolete atoms",
                CommitOptions {
                    allow_empty: true,
                    ..CommitOptions::default()
                },
            )
            .expect("empty commit");

        assert_eq!(result.hash, short_head());
        assert_ne!(result.hash, before);
        assert_eq!(
            client.files_changed("HEAD").expect("files"),
            Vec::<String>::new()
        );
    });
}

#[test]
fn marks_merge_commits_and_only_them() {
    with_repo(|repo| {
        repo.commit_files(&[("a.txt", "a\n")], "chore: a");
        repo.git(&["checkout", "-q", "-b", "side"]);
        repo.commit_files(&[("b.txt", "b\n")], "chore: b");
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["merge", "-q", "--no-ff", "side", "-m", "merge: side"]);

        let commits = client(repo)
            .log(&args(&["-3"]), LogOptions::default())
            .expect("log");

        // Commits share a timestamp, so compare by subject rather than order.
        let merges: HashMap<String, bool> = commits
            .iter()
            .map(|c| (c.subject.clone(), c.is_merge))
            .collect();
        assert_eq!(
            merges,
            HashMap::from([
                ("merge: side".to_owned(), true),
                ("chore: b".to_owned(), false),
                ("chore: a".to_owned(), false),
            ])
        );
    });
}

#[test]
fn lists_the_files_a_root_commit_adds() {
    with_repo(|repo| {
        let initial = repo.commit("README.md", "chore: initial commit");
        repo.commit(
            "project/src/file.ts",
            "feat: first atom\n\nLore-id: aaaa1111",
        );
        assert!(client(repo)
            .files_changed(&initial)
            .expect("files")
            .contains(&"README.md".to_owned()));
    });
}

// ---- GitClient under diff.relative = true, run from a subdirectory ---------

struct RelativeFixture {
    atom: String,
}

fn with_relative_fixture(body: impl FnOnce(&Repo, &RelativeFixture)) {
    with_repo(|repo| {
        repo.commit("README.md", "chore: initial commit");
        let atom = repo.commit("pkg/a.ts", "feat: pkg atom\n\nLore-id: aaaa1111");
        repo.commit("other/b.ts", "feat: outside atom\n\nLore-id: bbbb2222");
        // Repository config, as a user would set it; the client must override it.
        repo.git(&["config", "diff.relative", "true"]);
        body(repo, &RelativeFixture { atom });
    });
}

fn pkg_client(repo: &Repo) -> ProcessGitClient {
    client_at(repo.path().join("pkg"))
}

#[test]
fn log_lists_repo_relative_changed_files_including_files_outside_cwd() {
    with_relative_fixture(|repo, _| {
        let commits = pkg_client(repo)
            .log(&[], LogOptions::LORE_ONLY)
            .expect("log");
        let files: Vec<Vec<String>> = commits.iter().map(|c| c.files_changed.clone()).collect();
        assert_eq!(
            files,
            vec![vec!["other/b.ts".to_owned()], vec!["pkg/a.ts".to_owned()]]
        );
    });
}

#[test]
fn count_commits_since_batch_counts_a_path_outside_cwd() {
    with_relative_fixture(|repo, h| {
        let counts = batch(&pkg_client(repo), &[drift("other/b.ts", &h.atom)]);
        assert_eq!(
            counts.get(&drift_query_key(&h.atom, "other/b.ts")),
            Some(&1)
        );
    });
}

#[test]
fn count_commits_since_counts_a_path_outside_cwd() {
    with_relative_fixture(|repo, h| {
        assert_eq!(
            pkg_client(repo)
                .count_commits_since("other/b.ts", &h.atom)
                .expect("count"),
            1
        );
    });
}

#[test]
fn has_staged_changes_sees_a_staged_file_outside_cwd() {
    with_relative_fixture(|repo, _| {
        repo.write("other/b.ts", "changed\n");
        repo.git(&["add", "other/b.ts"]);
        assert!(pkg_client(repo).has_staged_changes());
    });
}

#[test]
fn names_the_git_subcommand_not_c_when_a_guarded_command_fails() {
    with_relative_fixture(|repo, _| {
        let err = pkg_client(repo)
            .log(&args(&["--not-a-real-option"]), LogOptions::default())
            .expect_err("unknown option fails");
        assert!(err.to_string().starts_with("git log failed"), "{err}");
    });
}

// ---- drift counts agree on a five-scenario merge history (#124) ------------

const DRIFT_FILES: [(&str, usize); 5] = [
    ("ours.txt", 2),   // side change, merge kept main's version
    ("theirs.txt", 2), // side change, merge took the side's version
    ("same.txt", 2),   // identical change on both branches
    ("revert.txt", 2), // change then revert on the side branch
    ("mixed.txt", 3),  // both branches change it, merge resolves to a third version
];

fn write_lines(repo: &Repo, contents: &[(&str, &str)]) {
    for (file, content) in contents {
        repo.write(file, &format!("{content}\n"));
    }
}

/// Builds the five-scenario history and returns the atom (base) hash.
fn with_scenario_fixture(body: impl FnOnce(&Repo, &str)) {
    with_repo(|repo| {
        let base: Vec<(&str, &str)> = DRIFT_FILES.iter().map(|(f, _)| (*f, "base")).collect();
        write_lines(repo, &base);
        let atom = commit_all(repo, "chore: base");

        repo.git(&["checkout", "-q", "-b", "side"]);
        write_lines(
            repo,
            &[
                ("ours.txt", "side"),
                ("theirs.txt", "side"),
                ("same.txt", "both"),
                ("revert.txt", "tmp"),
            ],
        );
        commit_all(repo, "feat: side changes");
        write_lines(repo, &[("revert.txt", "base"), ("mixed.txt", "side")]);
        commit_all(repo, "fix: revert side change, change mixed");

        repo.git(&["checkout", "-q", "main"]);
        write_lines(
            repo,
            &[
                ("ours.txt", "main"),
                ("theirs.txt", "main"),
                ("same.txt", "both"),
                ("mixed.txt", "main"),
            ],
        );
        commit_all(repo, "feat: main changes");

        // Conflicts are expected; resolve each scenario by hand.
        repo.git_output(&["merge", "-q", "--no-edit", "side"]);
        write_lines(
            repo,
            &[
                ("ours.txt", "main"),
                ("theirs.txt", "side"),
                ("mixed.txt", "merged"),
            ],
        );
        commit_all(repo, "merge: side into main");
        body(repo, &atom);
    });
}

#[test]
fn counts_the_same_drift_per_file_in_the_batch_pass_and_the_per_file_fallback() {
    with_scenario_fixture(|repo, atom| {
        let client = client(repo);
        let queries: Vec<DriftQuery> = DRIFT_FILES.iter().map(|(f, _)| drift(f, atom)).collect();
        let counts = batch(&client, &queries);

        for (file, expected) in DRIFT_FILES {
            let fallback = client.count_commits_since(file, atom).expect("count");
            let batch_count = counts.get(&drift_query_key(atom, file)).copied();
            assert_eq!(
                (file, batch_count, fallback),
                (file, Some(expected), expected)
            );
        }
    });
}

#[test]
fn counts_the_same_drift_from_a_subdirectory_of_the_repository() {
    with_scenario_fixture(|repo, atom| {
        let nested = repo.path().join("nested");
        fs::create_dir_all(&nested).expect("mkdir nested");
        let from_subdir = client_at(nested);

        for (file, expected) in DRIFT_FILES {
            assert_eq!(
                from_subdir.count_commits_since(file, atom).expect("count"),
                expected,
                "{file}"
            );
        }
    });
}

// ---- GitConfigReader::config (commit-msg-hook-cleanup.integration.test.ts) --

#[test]
fn returns_the_configured_value() {
    with_repo(|repo| {
        repo.git(&["config", "commit.cleanup", "strip"]);
        assert_eq!(
            client(repo).config("commit.cleanup").expect("config"),
            Some("strip".to_owned())
        );
    });
}

#[test]
fn returns_null_for_a_key_that_is_not_set() {
    with_repo(|repo| {
        assert_eq!(
            client(repo).config("core.commentChar").expect("config"),
            None
        );
    });
}
