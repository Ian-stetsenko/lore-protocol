//! End-to-end ports of the TypeScript real-git integration tests added up to
//! v0.10.0. Each runs the built `lore` binary against a throwaway repository:
//!
//! - `superseded-by-consistency.integration.test.ts` (#123)
//! - `commit-allow-empty.integration.test.ts` (#108)
//! - `commit-msg-hook-cleanup.integration.test.ts` (#122, Unix only: the
//!   editor and the installed hook are shell scripts)
//! - `doctor-orphaned-atoms.integration.test.ts` (#134)
//! - `follow-renames.integration.test.ts` (#108)
//! - `validate-empty-commit-trailers.integration.test.ts`

mod common;

use std::path::Path;

use common::{git_available, Repo};
use serde_json::Value;

fn json(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes)
        .unwrap_or_else(|e| panic!("invalid JSON: {e}\n{}", String::from_utf8_lossy(bytes)))
}

/// `lore <argv> --json` in `cwd`, which must succeed; its parsed stdout.
fn run_json_in(repo: &Repo, cwd: &Path, argv: &[&str]) -> Value {
    let assert = repo
        .lore()
        .current_dir(cwd)
        .args(argv)
        .arg("--json")
        .assert()
        .success();
    json(&assert.get_output().stdout)
}

fn run_json(repo: &Repo, argv: &[&str]) -> Value {
    run_json_in(repo, repo.path(), argv)
}

fn results(out: &Value) -> &Vec<Value> {
    out["results"]
        .as_array()
        .unwrap_or_else(|| panic!("results missing: {out}"))
}

fn ids(out: &Value) -> Vec<String> {
    results(out)
        .iter()
        .map(|r| r["lore_id"].as_str().unwrap_or("").to_owned())
        .collect()
}

/// Runs `body` with a fresh repository when git is available.
fn with_repo(body: impl FnOnce(&Repo)) {
    if !git_available() {
        eprintln!("git not available; skipping integration test");
        return;
    }
    body(&Repo::new());
}

/// The error `lore` printed (text mode): its exit code and stderr.
fn run_failure(repo: &Repo, argv: &[&str]) -> (i32, String) {
    let output = repo.lore().args(argv).output().expect("lore runs");
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

// ===========================================================================
// superseded-by-consistency.integration.test.ts (#123)
// ===========================================================================

struct CommitSpec<'a> {
    file: &'a str,
    content: &'a str,
    message: &'a str,
    author_date: &'a str,
    committer_date: Option<&'a str>,
}

fn commit_specs(repo: &Repo, specs: &[CommitSpec<'_>]) {
    for spec in specs {
        let committer = spec.committer_date.unwrap_or(spec.author_date);
        repo.write(spec.file, spec.content);
        repo.git_with_dates(&["add", "-A"], spec.author_date, committer);
        repo.git_with_dates(
            &["commit", "-q", "-m", spec.message],
            spec.author_date,
            committer,
        );
    }
}

fn superseded_by_of(out: &Value, lore_id: &str) -> Option<Value> {
    results(out)
        .iter()
        .find(|row| row["lore_id"] == lore_id)
        .map(|row| row["superseded_by"].clone())
}

/// - aaaaaaaa (Jan, touches a.ts): the superseded atom
/// - 11111111 (Feb, touches a.ts): Supersedes aaaaaaaa
/// - 22222222 (Mar, touches only b.ts): Supersedes aaaaaaaa
fn two_superseders_repo(repo: &Repo) {
    commit_specs(
        repo,
        &[
            CommitSpec {
                file: "a.ts",
                content: "export const a = 1;\n",
                message: "feat: original rule\n\nLore-id: aaaaaaaa\nConstraint: a stays 1",
                author_date: "2026-01-15T10:00:00Z",
                committer_date: None,
            },
            CommitSpec {
                file: "a.ts",
                content: "export const a = 1;\nexport const x = 2;\n",
                message: "feat: replace rule on a.ts\n\nLore-id: 11111111\nConstraint: a may change\nSupersedes: aaaaaaaa",
                author_date: "2026-02-15T10:00:00Z",
                committer_date: None,
            },
            CommitSpec {
                file: "b.ts",
                content: "export const b = 1;\n",
                message: "feat: replace rule from b.ts\n\nLore-id: 22222222\nConstraint: b owns the rule\nSupersedes: aaaaaaaa",
                author_date: "2026-03-15T10:00:00Z",
                committer_date: None,
            },
        ],
    );
}

fn assert_earliest_superseder(argv: &[&str]) {
    with_repo(|repo| {
        two_superseders_repo(repo);
        let out = run_json(repo, argv);
        assert_eq!(
            superseded_by_of(&out, "aaaaaaaa"),
            Some(Value::from("11111111")),
            "{argv:?}: {out}"
        );
    });
}

#[test]
fn log_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["log"]);
}

#[test]
fn log_a_ts_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["log", "a.ts"]);
}

#[test]
fn why_a_ts_1_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["why", "a.ts:1"]);
}

#[test]
fn constraints_a_ts_all_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["constraints", "a.ts", "--all"]);
}

#[test]
fn search_all_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["search", "--all"]);
}

#[test]
fn search_all_until_reports_the_earliest_superseder() {
    assert_earliest_superseder(&["search", "--all", "--until", "2026-02-01"]);
}

/// Author and committer dates disagree, as after a rebase. The walk order
/// (committer date) puts 33333333 first, but 44444444 was authored earlier.
fn rebased_repo(repo: &Repo) {
    commit_specs(
        repo,
        &[
            CommitSpec {
                file: "a.ts",
                content: "export const a = 1;\n",
                message: "feat: original rule\n\nLore-id: aaaaaaaa\nConstraint: a stays 1",
                author_date: "2026-01-15T10:00:00Z",
                committer_date: None,
            },
            CommitSpec {
                file: "a.ts",
                content: "export const a = 1;\nexport const x = 2;\n",
                message: "feat: replace rule on a.ts\n\nLore-id: 33333333\nSupersedes: aaaaaaaa",
                author_date: "2026-03-15T10:00:00Z",
                committer_date: Some("2026-02-15T10:00:00Z"),
            },
            CommitSpec {
                file: "b.ts",
                content: "export const b = 1;\n",
                message: "feat: replace rule from b.ts\n\nLore-id: 44444444\nSupersedes: aaaaaaaa",
                author_date: "2026-02-01T10:00:00Z",
                committer_date: Some("2026-04-15T10:00:00Z"),
            },
        ],
    );
}

fn assert_earliest_author_date_superseder(argv: &[&str]) {
    with_repo(|repo| {
        rebased_repo(repo);
        let out = run_json(repo, argv);
        assert_eq!(
            superseded_by_of(&out, "aaaaaaaa"),
            Some(Value::from("44444444")),
            "{argv:?}: {out}"
        );
    });
}

#[test]
fn log_reports_the_superseder_with_the_earliest_author_date() {
    assert_earliest_author_date_superseder(&["log"]);
}

#[test]
fn log_a_ts_reports_the_superseder_with_the_earliest_author_date() {
    assert_earliest_author_date_superseder(&["log", "a.ts"]);
}

#[test]
fn search_all_reports_the_superseder_with_the_earliest_author_date() {
    assert_earliest_author_date_superseder(&["search", "--all"]);
}

// ===========================================================================
// commit-allow-empty.integration.test.ts (#108)
// ===========================================================================

const ATOM_ID: &str = "aaaa1111";

fn with_allow_empty_repo(body: impl FnOnce(&Repo)) {
    with_repo(|repo| {
        repo.commit_files(
            &[("src/app.js", "export const mode = \"monolithic\";\n")],
            &format!(
                "feat: monolithic app\n\nLore-id: {ATOM_ID}\nConstraint: app must stay monolithic\nConfidence: high"
            ),
        );
        body(repo);
    });
}

#[test]
fn refuses_the_retirement_without_allow_empty_when_nothing_is_staged() {
    with_allow_empty_repo(|repo| {
        let (code, stderr) = run_failure(
            repo,
            &[
                "commit",
                "--intent",
                "chore(lore): retire monolith rule",
                "--supersedes",
                ATOM_ID,
            ],
        );
        assert_eq!(code, 3, "{stderr}");
        assert!(stderr.contains("No staged changes."), "{stderr}");
        assert_eq!(
            ids(&run_json(repo, &["constraints", "src/app.js"])),
            vec![ATOM_ID]
        );
    });
}

#[test]
fn records_a_file_less_retirement_that_hides_the_atom_from_path_queries() {
    with_allow_empty_repo(|repo| {
        let head_before = repo.head();

        let success = run_json(
            repo,
            &[
                "commit",
                "--allow-empty",
                "--intent",
                "chore(lore): retire monolith rule",
                "--supersedes",
                ATOM_ID,
            ],
        );

        assert_eq!(success["warnings"], Value::Array(vec![]), "{success}");
        assert_eq!(repo.git(&["rev-parse", "HEAD~1"]).trim(), head_before);
        assert_eq!(
            repo.git(&["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])
                .trim(),
            ""
        );
        let message = repo.git(&["log", "-1", "--format=%B"]);
        let retirement_id = message
            .lines()
            .find_map(|line| line.strip_prefix("Lore-id: "))
            .filter(|id| id.len() == 8 && id.chars().all(|c| c.is_ascii_hexdigit()))
            .expect("retirement Lore-id")
            .to_owned();

        assert!(ids(&run_json(repo, &["constraints", "src/app.js"])).is_empty());

        let all = run_json(repo, &["context", "src/app.js", "--all"]);
        let rows = results(&all);
        assert_eq!(rows.len(), 1, "{all}");
        assert_eq!(rows[0]["lore_id"], ATOM_ID);
        assert_eq!(rows[0]["superseded"], true);
        assert_eq!(rows[0]["superseded_by"], Value::from(retirement_id));
    });
}

#[test]
fn does_not_treat_amending_a_root_commit_that_adds_files_as_an_empty_commit() {
    with_repo(|repo| {
        repo.commit_files(&[("src/app.js", "export {};\n")], "feat: first file");

        let success = run_json(
            repo,
            &[
                "commit",
                "--amend",
                "--allow-empty",
                "--intent",
                "feat: first file",
                "--constraint",
                "keep it small",
            ],
        );

        assert_eq!(success["warnings"], Value::Array(vec![]), "{success}");
        assert_eq!(repo.git(&["rev-list", "--count", "HEAD"]).trim(), "1");
    });
}

// ===========================================================================
// commit-msg-hook-cleanup.integration.test.ts (#122)
//
// git runs the commit-msg hook on COMMIT_EDITMSG before its cleanup. These
// tests install the real Lore hook (`lore hooks install`, with the built
// binary first on PATH) and commit through git itself. Unix only: the editor
// and the installed hook are shell scripts.
// ===========================================================================

#[cfg(unix)]
mod hook_cleanup {
    use std::ffi::OsString;
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::path::PathBuf;
    use std::process::{Command as Proc, Output};

    use super::{git_available, json, Repo};
    use serde_json::Value;

    const VALID_MESSAGE: &str = "feat: typed in the editor\n\nLore-id: abcd1237\n";

    struct HookRepo {
        repo: Repo,
        editor: PathBuf,
        path_var: OsString,
        counter: std::cell::Cell<usize>,
    }

    impl HookRepo {
        fn new() -> HookRepo {
            let repo = Repo::new();
            let bin_dir = Path::new(env!("CARGO_BIN_EXE_lore"))
                .parent()
                .expect("binary directory")
                .to_path_buf();
            let mut paths = vec![bin_dir];
            if let Some(existing) = std::env::var_os("PATH") {
                paths.extend(std::env::split_paths(&existing));
            }
            let path_var = std::env::join_paths(paths).expect("PATH");

            let editor = repo.scratch_dir().join("editor.sh");
            fs::write(
                &editor,
                "#!/bin/sh\ncat \"$LORE_TEST_MESSAGE\" \"$1\" > \"$1.lore-tmp\" && mv \"$1.lore-tmp\" \"$1\"\n",
            )
            .expect("write editor");
            fs::set_permissions(&editor, fs::Permissions::from_mode(0o755)).expect("chmod");

            let hook = HookRepo {
                repo,
                editor,
                path_var,
                counter: std::cell::Cell::new(0),
            };
            let install = hook
                .lore()
                .args(["hooks", "install"])
                .output()
                .expect("lore");
            assert!(
                install.status.success(),
                "hooks install: {}",
                String::from_utf8_lossy(&install.stderr)
            );
            hook
        }

        /// git with the hermetic environment, the built `lore` first on
        /// PATH and no inherited GIT_EDITOR.
        fn git_cmd(&self, args: &[&str]) -> Proc {
            let mut cmd = Proc::new("git");
            cmd.args(args)
                .current_dir(self.repo.path())
                .envs(self.repo.env())
                .env("PATH", &self.path_var)
                .env_remove("GIT_EDITOR");
            cmd
        }

        fn git(&self, args: &[&str]) -> String {
            let output = self.git_cmd(args).output().expect("git runs");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).into_owned()
        }

        fn lore(&self) -> assert_cmd::Command {
            let mut cmd = self.repo.lore();
            cmd.env("PATH", &self.path_var).env_remove("GIT_EDITOR");
            cmd
        }

        fn next(&self) -> usize {
            self.counter.set(self.counter.get() + 1);
            self.counter.get()
        }

        fn stage_change(&self) {
            let n = self.next();
            self.repo.write("file.txt", &format!("change {n}\n"));
            self.git(&["add", "file.txt"]);
        }

        /// `git [-c config...] commit -q [args...]` with an editor that
        /// writes `message` above git's template.
        fn commit_with_editor(
            &self,
            message: &str,
            config: &[&str],
            args: &[&str],
        ) -> (bool, String) {
            self.stage_change();
            let message_file = self
                .repo
                .scratch_dir()
                .join(format!("message-{}", self.counter.get()));
            fs::write(&message_file, message).expect("write message");
            let mut argv: Vec<&str> = Vec::new();
            for entry in config {
                argv.extend(["-c", entry]);
            }
            argv.extend(["commit", "-q"]);
            argv.extend(args);
            let output = self
                .git_cmd(&argv)
                .env("GIT_EDITOR", &self.editor)
                .env("LORE_TEST_MESSAGE", &message_file)
                .output()
                .expect("git runs");
            (output.status.success(), combined(&output))
        }

        fn last_message(&self) -> String {
            self.git(&["log", "-1", "--format=%B"]).trim().to_owned()
        }

        /// `lore validate <args> --json`; `git_editor` is GIT_EDITOR as the
        /// hook would see it (unset when `None`).
        fn validate(&self, args: &[&str], git_editor: Option<&str>) -> Value {
            let mut cmd = self.lore();
            cmd.arg("validate").args(args).arg("--json");
            if let Some(editor) = git_editor {
                cmd.env("GIT_EDITOR", editor);
            }
            json(&cmd.output().expect("lore runs").stdout)
        }
    }

    use std::path::Path;

    fn combined(output: &Output) -> String {
        format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    }

    fn with_hook_repo(body: impl FnOnce(&HookRepo)) {
        if !git_available() {
            eprintln!("git not available; skipping integration test");
            return;
        }
        body(&HookRepo::new());
    }

    fn assert_accepted((ok, output): (bool, String), hook: &HookRepo) {
        assert!(output.contains("1 commits checked, all valid"), "{output}");
        assert!(ok, "{output}");
        assert_eq!(hook.last_message(), VALID_MESSAGE.trim());
    }

    #[test]
    fn accepts_a_message_typed_above_gits_default_template() {
        with_hook_repo(|hook| {
            assert_accepted(hook.commit_with_editor(VALID_MESSAGE, &[], &[]), hook);
        });
    }

    #[test]
    fn accepts_git_commit_v_the_scissors_line_and_the_diff_are_ignored() {
        with_hook_repo(|hook| {
            assert_accepted(hook.commit_with_editor(VALID_MESSAGE, &[], &["-v"]), hook);
        });
    }

    #[test]
    fn accepts_core_comment_char_semicolon_with_v() {
        with_hook_repo(|hook| {
            assert_accepted(
                hook.commit_with_editor(VALID_MESSAGE, &["core.commentChar=;"], &["-v"]),
                hook,
            );
        });
    }

    /// Commits `VALID_MESSAGE`, then amends it with `-v` and GIT_EDITOR=:.
    fn amend_with_colon_editor(hook: &HookRepo) -> (bool, String) {
        hook.stage_change();
        let output = hook
            .git_cmd(&["commit", "-q", "--amend", "-v"])
            .env("GIT_EDITOR", ":")
            .output()
            .expect("git runs");
        (output.status.success(), combined(&output))
    }

    #[test]
    fn accepts_commit_amend_v_with_git_editor_colon_exported_the_scissors_pair_is_cut_regardless_of_the_editor(
    ) {
        with_hook_repo(|hook| {
            assert_accepted(hook.commit_with_editor(VALID_MESSAGE, &[], &[]), hook);
            assert_accepted(amend_with_colon_editor(hook), hook);
        });
    }

    const HASH_LINE_MESSAGE: &str = "feat: from -m\n\n# a note git keeps\nLore-id: abcd1237";

    #[test]
    fn accepts_git_commit_m_with_a_hash_line_which_git_keeps_in_the_stored_message() {
        with_hook_repo(|hook| {
            hook.stage_change();
            hook.git(&["commit", "-q", "-m", HASH_LINE_MESSAGE]);
            assert_eq!(hook.last_message(), HASH_LINE_MESSAGE);
        });
    }

    #[test]
    fn still_blocks_an_editor_message_without_a_lore_id() {
        with_hook_repo(|hook| {
            let (ok, output) = hook.commit_with_editor("feat: no trailers\n", &[], &["-v"]);
            assert!(!ok, "{output}");
            assert!(output.contains("lore-id-present"), "{output}");
        });
    }

    #[test]
    fn agrees_with_lore_validate_in_range_mode_on_every_commit_it_let_through() {
        with_hook_repo(|hook| {
            // The four commits the TS suite lets through, in its order.
            assert_accepted(hook.commit_with_editor(VALID_MESSAGE, &[], &[]), hook);
            assert_accepted(hook.commit_with_editor(VALID_MESSAGE, &[], &["-v"]), hook);
            assert_accepted(
                hook.commit_with_editor(VALID_MESSAGE, &["core.commentChar=;"], &["-v"]),
                hook,
            );
            assert_accepted(amend_with_colon_editor(hook), hook);
            hook.stage_change();
            hook.git(&["commit", "-q", "-m", HASH_LINE_MESSAGE]);
            let (ok, _) = hook.commit_with_editor("feat: no trailers\n", &[], &["-v"]);
            assert!(!ok);

            let output = hook
                .lore()
                .args(["validate", "--last", "4"])
                .output()
                .expect("lore runs");
            let text = combined(&output);
            assert!(output.status.success(), "{text}");
            assert!(text.contains("4 commits checked, all valid"), "{text}");
        });
    }

    // ---- hook mode reports what range mode reports after the commit -------

    fn assert_hook_matches_range(message: &str) {
        with_hook_repo(|hook| {
            let n = hook.next();
            let message_file = hook.repo.scratch_dir().join(format!("parity-{n}"));
            fs::write(&message_file, format!("{message}\n")).expect("write message");
            let message_path = message_file.display().to_string();
            let hook_mode = hook.validate(&["--commit-msg-file", &message_path], Some(":"));

            hook.stage_change();
            hook.git(&["commit", "-q", "--no-verify", "-m", message]);
            let range_mode = hook.validate(&["--last", "1"], None);

            let hook_issues = &hook_mode["results"][0]["issues"];
            assert_eq!(hook_issues, &range_mode["results"][0]["issues"]);
            let rules: Vec<&str> = hook_issues
                .as_array()
                .expect("issues")
                .iter()
                .map(|issue| issue["rule"].as_str().unwrap_or(""))
                .collect();
            assert_eq!(rules, vec!["lore-id-present"], "{hook_mode}");
        });
    }

    #[test]
    fn subject_only() {
        assert_hook_matches_range("feat: subject only");
    }

    #[test]
    fn a_confidence_subject() {
        assert_hook_matches_range("Confidence: bogus");
    }

    #[test]
    fn a_lore_id_subject() {
        assert_hook_matches_range("Lore-id: deadbeef");
    }

    #[test]
    fn a_lore_id_line_with_no_blank_line_before_it() {
        assert_hook_matches_range("feat: x\nLore-id: abcd1234");
    }
}

// ===========================================================================
// doctor-orphaned-atoms.integration.test.ts (#134)
// ===========================================================================

fn with_orphans_repo(body: impl FnOnce(&Repo)) {
    with_repo(|repo| {
        repo.commit_files(
            &[(".gitignore", ".empty-gitconfig\n")],
            "chore: initial commit",
        );
        // Deleted file: its atom becomes orphaned.
        repo.commit_files(
            &[("src/deleted.ts", "export const deleted = 1;\n")],
            "feat: add deleted\n\nLore-id: aaaa1111\nConstraint: deleted must stay pure",
        );
        // Renamed file: renamed-away counts as gone.
        repo.commit_files(
            &[("src/old-name.ts", "export const renamed = 1;\n")],
            "feat: add old name\n\nLore-id: bbbb2222\nDirective: keep renamed small",
        );
        // Kept file: never orphaned.
        repo.commit_files(
            &[("src/kept.ts", "export const kept = 1;\n")],
            "feat: add kept\n\nLore-id: cccc3333\nRejected: a class | overkill",
        );
        // Non-ASCII path kept at HEAD: both listings hold the real name.
        repo.commit_files(
            &[("docs/café.md", "menu\n")],
            "docs: add café\n\nLore-id: dddd4444\nConstraint: keep the accent",
        );
        // Non-ASCII path later deleted: orphaned.
        repo.commit_files(
            &[("docs/naïve.md", "gone\n")],
            "docs: add naive\n\nLore-id: eeee5555\nConstraint: keep it naive",
        );
        repo.git(&["rm", "-q", "src/deleted.ts", "docs/naïve.md"]);
        repo.git(&["commit", "-q", "-m", "chore: remove files"]);
        repo.git(&["mv", "src/old-name.ts", "src/new-name.ts"]);
        repo.git(&["commit", "-q", "-m", "refactor: rename"]);
        body(repo);
    });
}

const EXPECTED_ORPHAN_DETAILS: [&str; 3] = [
    "Atom eeee5555 (docs: add naive): docs/naïve.md",
    "Atom bbbb2222 (feat: add old name): src/old-name.ts",
    "Atom aaaa1111 (feat: add deleted): src/deleted.ts",
];

fn orphan_check(repo: &Repo, cwd: &Path) -> Value {
    let out = run_json_in(repo, cwd, &["doctor"]);
    out["checks"]
        .as_array()
        .expect("checks")
        .iter()
        .find(|check| check["name"] == "Orphaned atoms")
        .cloned()
        .unwrap_or_else(|| panic!("no Orphaned atoms check: {out}"))
}

#[test]
fn flags_deleted_and_renamed_away_files_not_kept_non_ascii_ones() {
    with_orphans_repo(|repo| {
        assert_eq!(
            orphan_check(repo, repo.path()),
            serde_json::json!({
                "name": "Orphaned atoms",
                "status": "info",
                "message": "3 active atom(s) with constraints, rejected alternatives or directives only touch files no longer at HEAD",
                "details": EXPECTED_ORPHAN_DETAILS,
            })
        );
    });
}

#[test]
fn gives_the_same_result_from_a_subdirectory() {
    with_orphans_repo(|repo| {
        let check = orphan_check(repo, &repo.path().join("src"));
        assert_eq!(check["details"], serde_json::json!(EXPECTED_ORPHAN_DETAILS));
    });
}

#[test]
fn still_compares_repo_relative_paths_when_run_from_a_subdirectory() {
    with_orphans_repo(|repo| {
        repo.git(&["config", "diff.relative", "true"]);
        let check = orphan_check(repo, &repo.path().join("src"));
        assert_eq!(check["details"], serde_json::json!(EXPECTED_ORPHAN_DETAILS));
    });
}

// ===========================================================================
// follow-renames.integration.test.ts (#108)
//
// - aaaa1111 (src/app.js, src/util.js): Constraint on the original name
// - a plain `git mv src/app.js src/main.js` commit WITHOUT a Lore-id
// - bbbb2222 (src/main.js): Tested only, no Constraint
// ===========================================================================

fn original_content() -> String {
    (1..=20).map(|i| format!("line {i}\n")).collect()
}

fn commit_all_allow_empty(repo: &Repo, message: &str) {
    repo.git(&["add", "-A"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", message]);
}

/// Atom on src/app.js, then a rename to src/main.js with `new_content`.
fn make_rename_repo(repo: &Repo, new_content: &str) {
    repo.write("src/app.js", &original_content());
    repo.write("src/util.js", "util\n");
    commit_all_allow_empty(
        repo,
        "feat: original app\n\nLore-id: aaaa1111\nConstraint: app.js must stay dependency-free",
    );
    repo.git(&["mv", "src/app.js", "src/main.js"]);
    repo.write("src/main.js", new_content);
    commit_all_allow_empty(repo, "chore: rename app.js to main.js");
    repo.write("src/main.js", &format!("{new_content}appended\n"));
    commit_all_allow_empty(
        repo,
        "feat: edit main\n\nLore-id: bbbb2222\nTested: main starts",
    );
}

fn with_pure_rename(body: impl FnOnce(&Repo)) {
    with_repo(|repo| {
        make_rename_repo(repo, &original_content());
        body(repo);
    });
}

#[test]
fn finds_nothing_under_the_new_name_without_the_flag() {
    with_pure_rename(|repo| {
        assert!(ids(&run_json(repo, &["constraints", "src/main.js"])).is_empty());
    });
}

#[test]
fn finds_the_constraint_recorded_under_the_old_name_with_the_flag() {
    with_pure_rename(|repo| {
        assert_eq!(
            ids(&run_json(
                repo,
                &["constraints", "src/main.js", "--follow-renames"]
            )),
            vec!["aaaa1111"]
        );
    });
}

#[test]
fn lists_atoms_from_both_names_on_context_newest_first() {
    with_pure_rename(|repo| {
        assert_eq!(
            ids(&run_json(
                repo,
                &["context", "src/main.js", "--follow-renames"]
            )),
            vec!["bbbb2222", "aaaa1111"]
        );
    });
}

#[test]
fn counts_max_commits_in_atoms_not_in_the_rename_commit() {
    with_pure_rename(|repo| {
        assert_eq!(
            ids(&run_json(
                repo,
                &[
                    "context",
                    "src/main.js",
                    "--follow-renames",
                    "--max-commits",
                    "1"
                ]
            )),
            vec!["bbbb2222"]
        );
    });
}

#[test]
fn works_from_a_subdirectory_with_a_cwd_relative_target() {
    with_pure_rename(|repo| {
        assert_eq!(
            ids(&run_json_in(
                repo,
                &repo.path().join("src"),
                &["constraints", "main.js", "--follow-renames"]
            )),
            vec!["aaaa1111"]
        );
    });
}

#[test]
fn follows_the_file_in_lore_log() {
    with_pure_rename(|repo| {
        assert_eq!(
            ids(&run_json(repo, &["log", "src/main.js"])),
            vec!["bbbb2222"]
        );
        assert_eq!(
            ids(&run_json(repo, &["log", "src/main.js", "--follow-renames"])),
            vec!["bbbb2222", "aaaa1111"]
        );
    });
}

#[test]
fn rejects_two_paths_in_lore_log() {
    with_pure_rename(|repo| {
        let (code, stderr) = run_failure(
            repo,
            &["log", "src/main.js", "src/util.js", "--follow-renames"],
        );
        assert_eq!(code, 1, "{stderr}");
        assert!(
            stderr.contains("--follow-renames takes exactly one path (git can follow one file)."),
            "{stderr}"
        );
    });
}

#[test]
fn rejects_the_directory_with_exit_code_1() {
    with_pure_rename(|repo| {
        for target in ["src/", "src"] {
            let (code, stderr) = run_failure(repo, &["context", target, "--follow-renames"]);
            assert_eq!(code, 1, "{target}: {stderr}");
            let expected = format!(
                "--follow-renames needs one file; \"{target}\" is a directory. git can only follow renames of a single file."
            );
            assert!(stderr.contains(&expected), "{target}: {stderr}");
        }
    });
}

fn with_retired_rename(body: impl FnOnce(&Repo)) {
    with_pure_rename(|repo| {
        // A decision-only retirement: an empty commit that supersedes the atom.
        commit_all_allow_empty(
            repo,
            "chore(lore): retire app constraint\n\nLore-id: dddd4444\nSupersedes: aaaa1111",
        );
        body(repo);
    });
}

#[test]
fn hides_an_atom_retired_by_an_empty_commit() {
    with_retired_rename(|repo| {
        assert!(ids(&run_json(
            repo,
            &["constraints", "src/main.js", "--follow-renames"]
        ))
        .is_empty());
    });
}

#[test]
fn shows_it_as_superseded_with_all() {
    with_retired_rename(|repo| {
        let out = run_json(
            repo,
            &["constraints", "src/main.js", "--follow-renames", "--all"],
        );
        let rows = results(&out);
        assert_eq!(rows.len(), 1, "{out}");
        assert_eq!(rows[0]["lore_id"], "aaaa1111");
        assert_eq!(rows[0]["superseded"], true);
        assert_eq!(rows[0]["superseded_by"], "dddd4444");
    });
}

#[test]
fn does_not_follow_a_file_whose_content_changed_by_more_than_half_in_the_rename_commit() {
    with_repo(|repo| {
        let rewritten: String = (1..=20).map(|i| format!("rewritten {i}\n")).collect();
        make_rename_repo(repo, &rewritten);
        // git's rename detection needs at least 50% similarity; below that
        // the rename is a delete plus an add, and there is nothing to follow.
        assert!(ids(&run_json(
            repo,
            &["constraints", "src/main.js", "--follow-renames"]
        ))
        .is_empty());
    });
}

// ===========================================================================
// validate-empty-commit-trailers.integration.test.ts
//
// Range mode flags Constraint / Rejected / Directive on a commit that changes
// no files (exit 2, or 1 with --strict) but never a merge commit; a
// Supersedes-only empty commit is clean; hook mode never raises the rule.
// ===========================================================================

const EMPTY_RULE: &str = "empty-commit-trailers";
const CONSTRAINT_MESSAGE: &str = "Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (1). Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.";

fn with_validate_repo(body: impl FnOnce(&Repo)) {
    with_repo(|repo| {
        repo.commit_files(
            &[("app.js", "v1\n")],
            "feat: app\n\nLore-id: aaaa1111\nConstraint: keep it small",
        );
        body(repo);
    });
}

/// `lore validate <args> --json` with no GIT_EDITOR: its JSON and exit code.
fn validate(repo: &Repo, args: &[&str]) -> (Value, i32) {
    let output = repo
        .lore()
        .arg("validate")
        .args(args)
        .arg("--json")
        .env_remove("GIT_EDITOR")
        .output()
        .expect("lore runs");
    (json(&output.stdout), output.status.code().unwrap_or(-1))
}

fn rule_issues(out: &Value) -> Vec<Value> {
    out["results"][0]["issues"]
        .as_array()
        .expect("issues")
        .iter()
        .filter(|issue| issue["rule"] == EMPTY_RULE)
        .cloned()
        .collect()
}

#[test]
fn accepts_a_supersedes_only_empty_commit() {
    with_validate_repo(|repo| {
        repo.git(&[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "chore(lore): retire\n\nLore-id: bbbb2222\nSupersedes: aaaa1111",
        ]);

        let (out, code) = validate(repo, &["--last", "1"]);

        assert_eq!(rule_issues(&out), Vec::<Value>::new());
        assert_eq!(code, 0, "{out}");
    });
}

#[test]
fn warns_exit_2_on_an_empty_commit_carrying_a_constraint_and_strict_makes_it_an_error_exit_1() {
    with_validate_repo(|repo| {
        let message =
            "chore: decide without files\n\nLore-id: cccc3333\nConstraint: must stay synchronous\n";
        let msg_file = repo.scratch_dir().join("MSG-EMPTY");
        std::fs::write(&msg_file, message).expect("write message");
        let msg_path = msg_file.display().to_string();
        repo.git(&[
            "commit",
            "-q",
            "--allow-empty",
            "--cleanup=verbatim",
            "-F",
            &msg_path,
        ]);

        let (range, range_code) = validate(repo, &["--last", "1"]);
        assert_eq!(
            rule_issues(&range),
            vec![
                serde_json::json!({"severity": "warning", "rule": EMPTY_RULE, "message": CONSTRAINT_MESSAGE})
            ]
        );
        assert_eq!(range_code, 2);

        let (strict, strict_code) = validate(repo, &["--last", "1", "--strict"]);
        assert_eq!(
            rule_issues(&strict),
            vec![
                serde_json::json!({"severity": "error", "rule": EMPTY_RULE, "message": CONSTRAINT_MESSAGE})
            ]
        );
        assert_eq!(strict_code, 1);

        // Hook mode on the same message: the commit's files are unknown, so no issue.
        let (hook, hook_code) = validate(repo, &["--commit-msg-file", &msg_path, "--strict"]);
        assert_eq!(rule_issues(&hook), Vec::<Value>::new());
        assert_eq!(hook_code, 0, "{hook}");
    });
}

#[test]
fn does_not_warn_when_the_commit_changes_files() {
    with_validate_repo(|repo| {
        repo.commit_files(
            &[("app.js", "v2\n")],
            "feat: change app\n\nLore-id: dddd4444\nConstraint: must stay synchronous",
        );

        let (out, _) = validate(repo, &["--last", "1"]);

        assert_eq!(rule_issues(&out), Vec::<Value>::new());
    });
}

#[test]
fn does_not_flag_a_clean_merge_that_carries_a_decision_trailer() {
    with_validate_repo(|repo| {
        repo.git(&["checkout", "-q", "-b", "side"]);
        repo.commit_files(&[("side.js", "side\n")], "feat: side");
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&[
            "merge",
            "-q",
            "--no-ff",
            "side",
            "-m",
            "merge: side\n\nLore-id: eeee5555\nConstraint: must stay synchronous",
        ]);

        let (out, code) = validate(repo, &["--last", "1", "--strict"]);

        assert_eq!(rule_issues(&out), Vec::<Value>::new());
        assert_eq!(code, 0, "{out}");
    });
}

#[test]
fn does_not_flag_a_conflict_resolving_merge_path_queries_do_show_it() {
    with_validate_repo(|repo| {
        repo.git(&["checkout", "-q", "-b", "conflict"]);
        repo.write("app.js", "from conflict branch\n");
        repo.git(&["commit", "-q", "-am", "feat: conflict side"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("app.js", "from main\n");
        repo.git(&["commit", "-q", "-am", "feat: main side"]);
        assert!(!repo
            .git_output(&["merge", "-q", "conflict"])
            .status
            .success());
        repo.write("app.js", "resolved\n");
        repo.git(&["add", "app.js"]);
        repo.git(&[
            "commit",
            "-q",
            "-m",
            "merge: conflict\n\nLore-id: ffff6666\nConstraint: resolved by hand",
        ]);
        assert_eq!(
            repo.git(&["rev-list", "--parents", "-n", "1", "HEAD"])
                .split_whitespace()
                .count(),
            3
        );

        let (out, code) = validate(repo, &["--last", "1", "--strict"]);

        assert_eq!(rule_issues(&out), Vec::<Value>::new());
        assert_eq!(code, 0, "{out}");
    });
}

// ---------------------------------------------------------------------------
// tests/integration/commit-json-error-rule.integration.test.ts (#143/#144)
// ---------------------------------------------------------------------------

fn strict_staged_repo() -> Repo {
    let repo = Repo::new();
    repo.write(".lore/config.toml", "[validation]\nstrict = true\n");
    repo.write("app.js", "v1\n");
    repo.git(&["add", "-A"]);
    repo
}

const JSON_ERROR_LONG_INTENT: &str =
    "feat: an intent line that is far too long for the default seventy-two character limit";

#[test]
fn prints_rule_ids_in_the_json_error_document_and_commits_nothing() {
    let repo = strict_staged_repo();

    let output = repo
        .lore()
        .args(["commit", "--intent", JSON_ERROR_LONG_INTENT, "--json"])
        .output()
        .expect("lore runs");

    assert_eq!(output.status.code(), Some(1));
    let document: serde_json::Value = serde_json::from_slice(&output.stderr).expect("json");
    assert_eq!(document["error"], true);
    assert_eq!(
        document["messages"],
        serde_json::json!([{
            "severity": "error",
            "rule": "intent-length",
            "field": null,
            "message": format!("Intent exceeds 72 characters (got {})", JSON_ERROR_LONG_INTENT.len()),
        }])
    );
    let head = std::process::Command::new("git")
        .args(["rev-parse", "--verify", "-q", "HEAD"])
        .current_dir(repo.path())
        .envs(repo.env())
        .output()
        .expect("git runs");
    assert!(!head.status.success(), "nothing committed");
}

#[test]
fn keeps_the_text_error_output_unchanged() {
    let repo = strict_staged_repo();

    let output = repo
        .lore()
        .args(["commit", "--intent", JSON_ERROR_LONG_INTENT])
        .output()
        .expect("lore runs");

    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        format!(
            "error: Intent exceeds 72 characters (got {})\n(exit code 1)\n",
            JSON_ERROR_LONG_INTENT.len()
        )
    );
}
