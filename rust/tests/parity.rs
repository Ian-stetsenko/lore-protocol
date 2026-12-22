//! Differential parity harness: runs the Rust `lore` binary and the
//! TypeScript CLI on identical repositories and compares them.
//!
//! Gated on `LORE_TS_CLI=/abs/path/to/dist/main.js`; skipped when unset.
//! Every fixture is built twice with the same steps, fixed identities and
//! fixed dates, so both repositories have identical commit hashes and every
//! difference in output is a difference between the implementations.
//!
//! Compared per case: the exit code, stdout byte for byte, stderr byte for
//! byte, and afterwards the state each CLI left behind (every commit
//! message, `git status`, `.lore/config.toml`, the commit-msg hook).
//! Normalisers cover output that is legitimately nondeterministic or
//! documented as different (see `rust/README.md`):
//! - freshly generated Lore-ids and the commit hashes that embed them, and
//!   only those: ids and hashes already in the fixture history are compared
//!   exactly (an amend must keep its Lore-id);
//! - the repository's absolute path;
//! - the parser's text after "Commit input is not valid JSON:";
//! - clap vs Commander usage and help text (exit code compared only).

mod common;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command as Proc, Output};
use std::sync::LazyLock;

use assert_cmd::Command;
use common::{atom_message, git_available, Repo, DATE_OLD};
use regex::Regex;

// ---- cases -----------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Compare {
    /// Exit code, stdout and stderr, after the always-on normalisers.
    Exact,
    /// As `Exact`, also masking freshly generated Lore-ids and hashes.
    GeneratedIds,
    /// Exit code only (clap and Commander word usage and help differently).
    ExitCode,
}

struct Case {
    args: Vec<String>,
    compare: Compare,
    /// Working directory relative to the repository root.
    cwd: &'static str,
    stdin: Option<&'static str>,
}

fn case(args: &[&str]) -> Case {
    Case {
        args: args.iter().map(|a| a.to_string()).collect(),
        compare: Compare::Exact,
        cwd: "",
        stdin: None,
    }
}

impl Case {
    fn compare(mut self, compare: Compare) -> Self {
        self.compare = compare;
        self
    }

    fn cwd(mut self, cwd: &'static str) -> Self {
        self.cwd = cwd;
        self
    }

    fn stdin(mut self, stdin: &'static str) -> Self {
        self.stdin = Some(stdin);
        self
    }

    fn label(&self) -> String {
        let cwd = if self.cwd.is_empty() {
            String::new()
        } else {
            format!(" (in {})", self.cwd)
        };
        format!("lore {}{cwd}", self.args.join(" "))
    }
}

/// Each case in text mode and again with `--json`.
fn both_formats(cases: Vec<Case>) -> Vec<Case> {
    cases
        .into_iter()
        .flat_map(|c| {
            let mut json = Case {
                args: c.args.clone(),
                compare: c.compare,
                cwd: c.cwd,
                stdin: c.stdin,
            };
            json.args.push("--json".to_owned());
            [c, json]
        })
        .collect()
}

// ---- fixtures --------------------------------------------------------------

type Fixture = fn(&Repo);

fn unborn(_repo: &Repo) {}

fn linear_seeded(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.commit_at(
        "src/auth.ts",
        &atom_message(
            "feat(auth): add login flow",
            &[
                "Lore-id: aaaa1111",
                "Constraint: sessions must be server-side",
                "Rejected: JWT | leaks roles",
                "Confidence: low",
                "Scope-risk: wide",
                "Reversibility: migration-needed",
                "Directive: do not cache sessions [until:2020-01]",
                "Directive: keep the cookie httpOnly",
                "Tested: unit",
                "Not-tested: redis failover",
                "Ticket: AUTH-1",
            ],
        ),
        DATE_OLD,
    );
    repo.commit(
        "src/auth.ts",
        &atom_message(
            "fix(auth): rotate session ids",
            &[
                "Lore-id: bbbb2222",
                "Constraint: rotate on privilege change",
                "Confidence: medium",
                "Related: aaaa1111",
            ],
        ),
    );
    repo.commit("docs/notes.md", "docs: plain commit without lore");
    repo.commit(
        "src/db/query.ts",
        &atom_message(
            "feat(db): parameterise queries",
            &[
                "Lore-id: cccc3333",
                "Depends-on: aaaa1111",
                "Confidence: high",
                "Tested: integration",
            ],
        ),
    );
}

fn side_branch_poison(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.git(&["checkout", "-q", "-b", "poison-branch"]);
    repo.commit_at(
        "poison/decision.md",
        &atom_message("feat: poison atom", &["Lore-id: deadbeef"]),
        "2030-01-01T00:00:00+00:00",
    );
    repo.git(&["checkout", "-q", "main"]);
    repo.commit_at(
        "docs/decision.md",
        &atom_message(
            "feat: legit atom",
            &["Lore-id: deadbeef", "Related: cafe1234"],
        ),
        DATE_OLD,
    );
    repo.git(&["checkout", "-q", "-b", "side-branch"]);
    repo.commit_at(
        "side/decision.md",
        &atom_message("feat: side atom", &["Lore-id: cafe1234"]),
        DATE_OLD,
    );
    repo.git(&["checkout", "-q", "main"]);
}

fn supersession_shapes(repo: &Repo) {
    repo.commit("README.md", "chore: initial commit");
    // Chain: 22222222 <- 33333333 <- 44444444 (live tail).
    repo.commit(
        "a.md",
        &atom_message("feat(chain): a", &["Lore-id: 22222222"]),
    );
    repo.commit(
        "b.md",
        &atom_message(
            "feat(chain): b",
            &["Lore-id: 33333333", "Supersedes: 22222222"],
        ),
    );
    repo.commit(
        "c.md",
        &atom_message(
            "feat(chain): c",
            &["Lore-id: 44444444", "Supersedes: 33333333"],
        ),
    );
    repo.commit(
        "d.md",
        &atom_message(
            "feat(dep): d",
            &["Lore-id: 11111111", "Depends-on: 22222222"],
        ),
    );
    // Cycle: 55555555 <-> 66666666, and a self-supersession.
    repo.commit(
        "e.md",
        &atom_message(
            "feat(cycle): e",
            &["Lore-id: 55555555", "Supersedes: 66666666"],
        ),
    );
    repo.commit(
        "f.md",
        &atom_message(
            "feat(cycle): f",
            &["Lore-id: 66666666", "Supersedes: 55555555"],
        ),
    );
    repo.commit(
        "g.md",
        &atom_message(
            "feat(self): g",
            &["Lore-id: 77777777", "Supersedes: 77777777"],
        ),
    );
    repo.commit(
        "h.md",
        &atom_message(
            "feat(dep): h",
            &[
                "Lore-id: 88888888",
                "Depends-on: 55555555",
                "Depends-on: 77777777",
            ],
        ),
    );
}

fn dangling_references(repo: &Repo) {
    repo.commit("README.md", "chore: initial commit");
    repo.commit(
        "a.md",
        &atom_message("feat: a", &["Lore-id: deadbee0", "Related: ffff9999"]),
    );
    repo.commit(
        "b.md",
        &atom_message(
            "feat: b",
            &[
                "Lore-id: abcd1234",
                "Supersedes: 0000aaaa",
                "Depends-on: deadbee0",
            ],
        ),
    );
    repo.commit("c.md", "feat: no trailers at all");
}

fn mixed_scopes(repo: &Repo) {
    repo.commit("README.md", "chore: initial commit");
    repo.commit(
        "api/a.ts",
        &atom_message("feat(api): a", &["Lore-id: a0000001"]),
    );
    repo.commit(
        "api/b.ts",
        &atom_message("fix(API): b", &["Lore-id: a0000002"]),
    );
    repo.commit(
        "x/c.ts",
        &atom_message("feat(a.b): dotted", &["Lore-id: a0000003"]),
    );
    repo.commit(
        "x/d.ts",
        &atom_message("feat(axb): lookalike", &["Lore-id: a0000004"]),
    );
    repo.commit("api/e.ts", "chore(api): no trailers");
    repo.commit(
        "x/f.ts",
        &atom_message("feat(billing): newest", &["Lore-id: a0000005"]),
    );
}

/// Atoms whose enum trailers are invalid (unknown, wrong case, empty).
fn invalid_enums(repo: &Repo) {
    repo.commit("README.md", "chore: initial commit");
    repo.commit(
        "a.md",
        &atom_message(
            "fix: unknown confidence",
            &["Lore-id: 1111aaaa", "Confidence: very-high"],
        ),
    );
    repo.commit(
        "b.md",
        &atom_message(
            "fix: cased and empty",
            &[
                "Lore-id: 2222aaaa",
                "Confidence: High",
                "Scope-risk:",
                "Reversibility: maybe",
            ],
        ),
    );
    repo.commit(
        "c.md",
        &atom_message(
            "fix: valid",
            &[
                "Lore-id: 3333aaaa",
                "Confidence: high",
                "Scope-risk: narrow",
            ],
        ),
    );
}

/// A config at the outer root and a nested repository below it: discovery
/// from inside `inner/` must stop at `inner/.git` and never see the outer
/// config.
fn nested_repository(repo: &Repo) {
    linear_seeded(repo);
    repo.write(".lore/config.toml", "[trailers]\nrequired = [\"Ticket\"]\n");
    repo.write("inner/a.md", "inner\n");
    repo.git(&["-C", "inner", "init", "-q"]);
    repo.git(&["-C", "inner", "add", "-A"]);
    repo.git(&[
        "-C",
        "inner",
        "commit",
        "-q",
        "-m",
        "feat: inner atom\n\nLore-id: 1234abcd",
    ]);
}

/// A tag whose name is non-ASCII digits: JS `\d` is ASCII-only, so it is a
/// ref, not a digit-only date.
fn non_ascii_digit_tag(repo: &Repo) {
    linear_seeded(repo);
    repo.git(&["tag", "\u{663}\u{663}"]);
}

/// Branches and tags named like dates: year-first calendar dates (read as
/// dates despite the ref) and look-alikes that are still refs.
fn date_named_refs(repo: &Repo) {
    linear_seeded(repo);
    repo.git(&["branch", "2024-01-01"]);
    repo.git(&["branch", "2024/01/01"]);
    repo.git(&["tag", "2024.01.01"]);
    repo.git(&["tag", "2024.1.0"]);
    repo.git(&["tag", "01/01/2024"]);
    repo.git(&["tag", "2026.01.31-rc1"]);
}

/// A repository with one staged file, ready for `lore commit`.
fn staged(repo: &Repo) {
    linear_seeded(repo);
    repo.write("src/new.ts", "new\n");
    repo.git(&["add", "-A"]);
}

fn staged_on_unborn(repo: &Repo) {
    repo.write("first.txt", "first\n");
    repo.git(&["add", "-A"]);
}

/// Staged changes on a branch whose name has a dot, and on a detached HEAD:
/// git's `[branch hash]` summary line takes a different shape in each.
fn staged_on_a_dotted_branch(repo: &Repo) {
    linear_seeded(repo);
    repo.git(&["checkout", "-q", "-b", "release/v0.8.1"]);
    repo.write("src/new.ts", "new\n");
    repo.git(&["add", "-A"]);
}

fn staged_on_a_detached_head(repo: &Repo) {
    linear_seeded(repo);
    repo.git(&["checkout", "-q", "--detach"]);
    repo.write("src/new.ts", "new\n");
    repo.git(&["add", "-A"]);
}

/// A ref pointing at a missing object: `git log --all` fails, so the Lore-id
/// index cannot be built and the reference checks take their skip path.
fn with_dangling_ref(repo: &Repo) {
    staged(repo);
    repo.write(
        ".git/refs/heads/broken",
        "0123456789abcdef0123456789abcdef01234567\n",
    );
}

/// Commit message files for `validate --commit-msg-file` (hook mode).
fn hook_messages(repo: &Repo) {
    linear_seeded(repo);
    repo.write(
        "msg-clean.txt",
        "feat: clean\n\nLore-id: abcdef12\nConfidence: high\n",
    );
    repo.write(
        "msg-warn.txt",
        "feat: dangling\n\nLore-id: abcdef12\nRelated: ffff9999\n",
    );
    repo.write("msg-error.txt", "feat: no trailers\n");
    // Written by a Windows editor: CRLF line endings throughout.
    repo.write(
        "msg-crlf.txt",
        "feat: written on windows\r\n\r\nBody.\r\n\r\nLore-id: abcdef12\r\nConfidence: high\r\n",
    );
    // A byte-order mark before a 72-character subject (JS `trim` drops it),
    // a trailing U+0085 (JS `trim` keeps it) and a BOM after a trailer key.
    let intent = format!("feat: {}", "x".repeat(66));
    repo.write(
        "msg-bom.txt",
        &format!("\u{FEFF}{intent}\r\n\r\nLore-id: abcdef12\r\nConfidence:\u{FEFF}high\r\n"),
    );
    // A carriage return inside a trailer value: JS `.` stops there, so the
    // block is not a trailer block.
    repo.write(
        "msg-mid-cr.txt",
        "feat: x\n\nLore-id: abcdef12\nConstraint: a\rb\n",
    );
    repo.write(
        "msg-nel.txt",
        &format!("{intent}\u{85}\n\nLore-id: abcdef12\nConfidence:\u{85}high\n"),
    );
}

/// Supersession across files (#109): the superseding atoms never touch the
/// files they retire, and a dependency is retired from a third file.
fn cross_file_supersession(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.commit_at(
        "src/app.js",
        &atom_message(
            "feat: initial monolithic app",
            &[
                "Lore-id: aaaa1111",
                "Constraint: index.html must remain strictly monolithic",
                "Confidence: high",
            ],
        ),
        DATE_OLD,
    );
    repo.commit(
        "src/core.js",
        &atom_message(
            "feat: core v1 foundation",
            &[
                "Lore-id: bbbb2222",
                "Constraint: core uses v1 wire format",
                "Rejected: v0 format | unversioned",
            ],
        ),
    );
    repo.commit(
        "src/app.js",
        &atom_message(
            "feat: app feature relying on core v1",
            &[
                "Lore-id: cccc3333",
                "Directive: keep handlers pure",
                "Depends-on: bbbb2222",
                "Tested: unit",
            ],
        ),
    );
    repo.commit(
        "tools/build.js",
        &atom_message(
            "refactor: split build into external assets",
            &["Lore-id: dddd4444", "Supersedes: aaaa1111"],
        ),
    );
    repo.commit(
        "src/other.js",
        &atom_message(
            "refactor: hash external asset names",
            &["Lore-id: eeee5555", "Supersedes: dddd4444"],
        ),
    );
    repo.commit(
        "src/core-v2.js",
        &atom_message(
            "feat: core v2 replaces v1",
            &["Lore-id: ffff6666", "Supersedes:\n  bbbb2222"],
        ),
    );
    repo.commit(
        "src/app.js",
        &atom_message(
            "chore: no selected trailer",
            &["Lore-id: 99990000", "Confidence: low", "Related: cccc3333"],
        ),
    );
}

/// `[validation] strict = true` with hook-mode message files and a staged
/// change: the hook and `lore commit` share the switch (#112).
fn strict_config(repo: &Repo) {
    hook_messages(repo);
    repo.write(".lore/config.toml", "[validation]\nstrict = true\n");
    repo.write("src/new.ts", "new\n");
    repo.git(&["add", "src/new.ts"]);
}

/// The commit-msg hook `lore hooks install` writes for the default config.
fn current_hook_script() -> String {
    use lore::interfaces::hook_installer::HookScriptGenerator;
    lore::services::hook_script_generator::BashHookScriptGenerator::new()
        .generate_commit_msg_hook(&lore::types::config::HooksConfig::default())
}

fn with_current_hook(repo: &Repo) {
    linear_seeded(repo);
    repo.write(".git/hooks/commit-msg", &current_hook_script());
}

/// A Lore hook from an older CLI: it still passes `--strict`.
fn with_stale_hook(repo: &Repo) {
    linear_seeded(repo);
    let script = current_hook_script().replace(
        "--commit-msg-file \"$COMMIT_MSG_FILE\"\n",
        "--commit-msg-file \"$COMMIT_MSG_FILE\" --strict\n",
    );
    repo.write(".git/hooks/commit-msg", &script);
}

fn with_foreign_hook(repo: &Repo) {
    linear_seeded(repo);
    repo.write(".git/hooks/commit-msg", "#!/bin/sh\nexit 0\n");
}

/// A pre-0.9 config that still sets the removed `[hooks] enforce`.
fn with_legacy_enforce_config(repo: &Repo) {
    linear_seeded(repo);
    repo.write(
        ".lore/config.toml",
        "[hooks]\nenforce = false\nallow_fixup = false\n",
    );
}

/// Message files around the 50-line budget (#113), committed verbatim so
/// range mode sees the same message.
fn message_lengths(repo: &Repo) {
    repo.commit("README.md", "chore: initial commit");
    let message = |body_lines: usize| {
        let mut parts = vec!["feat: count lines".to_owned(), String::new()];
        parts.extend((1..=body_lines).map(|i| format!("Body line {i}")));
        parts.push(String::new());
        parts.push("Lore-id: abcd1234".to_owned());
        parts.extend((1..14).map(|i| format!("Constraint: c{i}")));
        format!("{}\n", parts.join("\n"))
    };
    for (name, body_lines) in [("msg-50", 33), ("msg-51", 34)] {
        let text = message(body_lines);
        repo.write(&format!("{name}.txt"), &text);
        repo.write(&format!("{name}-crlf.txt"), &text.replace('\n', "\r\n"));
    }
    repo.write("long.md", "long\n");
    repo.git(&["add", "long.md"]);
    repo.git(&["commit", "-q", "--cleanup=verbatim", "-F", "msg-51.txt"]);
}

/// A file renamed twice, with atoms recorded under each name (#131-#133),
/// a rename commit without a Lore-id, and a directory named without a slash.
fn renamed_files(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.commit_at(
        "src/old.js",
        &atom_message(
            "feat(app): first name",
            &["Lore-id: 1111aaaa", "Constraint: keep the old api"],
        ),
        DATE_OLD,
    );
    repo.git(&["mv", "src/old.js", "src/mid.js"]);
    repo.git(&["commit", "-q", "-m", "chore: rename without lore"]);
    repo.commit(
        "src/mid.js",
        &atom_message(
            "fix(app): middle name",
            &["Lore-id: 2222aaaa", "Rejected: global state | races"],
        ),
    );
    repo.git(&["mv", "src/mid.js", "src/new.js"]);
    repo.git(&[
        "commit",
        "-q",
        "-m",
        "refactor(app): final name\n\nLore-id: 3333aaaa\nDirective: keep it pure",
    ]);
    repo.commit(
        "src/new.js",
        &atom_message("feat(app): latest", &["Lore-id: 4444aaaa", "Tested: unit"]),
    );
}

/// Several superseders of one atom with distinct author dates, a date tie,
/// and a chain (#126, #137).
fn several_superseders(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.commit_at(
        "src/a.ts",
        &atom_message("feat: target", &["Lore-id: aaaaaaaa", "Constraint: old"]),
        "2024-01-10T10:00:00+00:00",
    );
    // The later superseder is committed first, so input order differs from date order.
    repo.commit_at(
        "src/b.ts",
        &atom_message(
            "feat: later superseder",
            &["Lore-id: 22222222", "Supersedes: aaaaaaaa"],
        ),
        "2024-03-10T10:00:00+00:00",
    );
    repo.git_with_dates(
        &[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "feat: earlier superseder\n\nLore-id: 11111111\nSupersedes: aaaaaaaa",
        ],
        "2024-02-10T10:00:00+00:00",
        "2024-04-01T10:00:00+00:00",
    );
    repo.commit_at(
        "src/c.ts",
        &atom_message(
            "feat: tie target",
            &["Lore-id: bbbbbbbb", "Constraint: tie"],
        ),
        "2024-01-10T10:00:00+00:00",
    );
    for id in ["ffff0000", "0000beef"] {
        repo.commit_at(
            &format!("src/tie-{id}.ts"),
            &atom_message(
                "feat: tie",
                &[&format!("Lore-id: {id}"), "Supersedes: bbbbbbbb"],
            ),
            "2024-05-10T10:00:00+00:00",
        );
    }
    repo.commit(
        "src/d.ts",
        &atom_message(
            "feat: chain head",
            &["Lore-id: cccccccc", "Supersedes: 11111111"],
        ),
    );
}

/// Empty commits carrying decisions or only Supersedes, and a merge (#129,
/// #138), plus nothing staged for `commit --allow-empty`.
fn empty_commits(repo: &Repo) {
    linear_seeded(repo);
    repo.git(&[
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "chore: decision on nothing\n\nLore-id: e0000001\nConstraint: a\nConstraint: b\nDirective: c",
    ]);
    repo.git(&[
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "chore: retire\n\nLore-id: e0000002\nSupersedes: aaaa1111",
    ]);
    repo.git(&["checkout", "-q", "-b", "side"]);
    repo.commit("side.md", "docs: side");
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&[
        "merge",
        "-q",
        "--no-ff",
        "side",
        "-m",
        "merge: side\n\nLore-id: e0000003\nConstraint: merged",
    ]);
}

/// Decision atoms whose files are gone from HEAD (#127), with non-ASCII and
/// space-containing names listed unquoted (#140).
fn orphaned_atoms(repo: &Repo) {
    repo.commit_at("README.md", "chore: initial commit", DATE_OLD);
    repo.commit(
        "src/gone.ts",
        &atom_message("feat: gone", &["Lore-id: 0aaa0001", "Constraint: c"]),
    );
    repo.commit(
        "src/caf\u{e9} file.ts",
        &atom_message("feat: accented", &["Lore-id: 0aaa0002", "Rejected: x | y"]),
    );
    repo.commit(
        "src/kept.ts",
        &atom_message("feat: kept", &["Lore-id: 0aaa0003", "Directive: d"]),
    );
    for file in ["a.ts", "b.ts", "c.ts", "d.ts"] {
        repo.write(&format!("many/{file}"), file);
    }
    repo.git(&["add", "-A"]);
    repo.git(&[
        "commit",
        "-q",
        "-m",
        "feat: many\n\nLore-id: 0aaa0004\nConstraint: many",
    ]);
    repo.git(&[
        "rm",
        "-q",
        "-r",
        "src/gone.ts",
        "src/caf\u{e9} file.ts",
        "many",
    ]);
    repo.git(&["commit", "-q", "-m", "chore: remove files"]);
}

/// A user config that would change parsed git output without the pins (#139).
fn hostile_user_config(repo: &Repo) {
    linear_seeded(repo);
    for (key, value) in [
        ("diff.relative", "true"),
        ("log.follow", "true"),
        ("log.showRoot", "false"),
        ("log.date", "relative"),
        ("format.pretty", "oneline"),
        ("log.abbrevCommit", "true"),
        ("log.decorate", "full"),
        ("core.quotePath", "true"),
    ] {
        repo.git(&["config", key, value]);
    }
}

/// Hook-mode message files exercising git's cleanup (#130).
fn hook_cleanup_messages(repo: &Repo) {
    linear_seeded(repo);
    let template = "\n# Please enter the commit message for your changes.\n#\n# On branch main\n";
    repo.write(
        "msg-template.txt",
        &format!("feat: x\n\nLore-id: abcdef12\n{template}"),
    );
    repo.write(
        "msg-verbose.txt",
        &format!("feat: x\n\nLore-id: abcdef12\n{template}# ------------------------ >8 ------------------------\n# Do not modify or remove the line above.\ndiff --git a/f b/f\n+Confidence: bogus\n"),
    );
    repo.write("msg-subject-trailer.txt", "Confidence: bogus\n");
    repo.write(
        "msg-comment-trailer.txt",
        "feat: x\n\n# note\nLore-id: abcdef12\n",
    );
    repo.write(
        "msg-semicolon.txt",
        "feat: x\n\n# kept\n\nLore-id: abcdef12\n; comment\n",
    );
}

fn hook_cleanup_with_comment_char(repo: &Repo) {
    hook_cleanup_messages(repo);
    repo.git(&["config", "core.commentChar", ";"]);
}

fn hook_cleanup_with_strip(repo: &Repo) {
    hook_cleanup_messages(repo);
    repo.git(&["config", "commit.cleanup", "strip"]);
}

// ---- running ---------------------------------------------------------------

struct Run {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

impl From<Output> for Run {
    fn from(output: Output) -> Self {
        Run {
            code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }
    }
}

fn run_ts(ts_cli: &Path, repo: &Repo, case: &Case) -> Run {
    let mut cmd = Proc::new("node");
    cmd.arg(ts_cli)
        .args(&case.args)
        .current_dir(repo.path().join(case.cwd))
        .envs(repo.env());
    with_stdin(cmd, case.stdin)
}

fn run_rust(repo: &Repo, case: &Case) -> Run {
    let mut cmd = Command::cargo_bin("lore").expect("lore binary built");
    cmd.args(&case.args)
        .current_dir(repo.path().join(case.cwd))
        .envs(repo.env());
    cmd.write_stdin(case.stdin.unwrap_or(""));
    cmd.output().expect("lore runs").into()
}

fn with_stdin(mut cmd: Proc, stdin: Option<&str>) -> Run {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("node runs");
    if let Some(mut pipe) = child.stdin.take() {
        pipe.write_all(stdin.unwrap_or("").as_bytes())
            .expect("write stdin");
    }
    child.wait_with_output().expect("node finishes").into()
}

// ---- normalising -----------------------------------------------------------

/// Where a freshly generated Lore-id or commit hash can appear.
static GENERATED_LORE_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(Lore-id: |"loreId": "|"lore_id": ")([0-9a-f]{8})"#).unwrap());
/// A commit hash in CLI output, or a full hash alone on a line (`git log
/// --format=%H`).
static GENERATED_HASH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)(Commit (?:created|amended): |"hash": ")([0-9a-f]{7,40})|^()([0-9a-f]{40})$"#)
        .unwrap()
});
static HISTORY_LORE_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^Lore-id:\s*([0-9a-f]{8})").unwrap());

/// Lore-ids and commit hashes already in a fixture's history, before the
/// case runs. Only values outside this set count as generated.
struct KnownHistory {
    lore_ids: HashSet<String>,
    hashes: Vec<String>,
}

impl KnownHistory {
    fn of(repo: &Repo) -> Self {
        KnownHistory {
            lore_ids: HISTORY_LORE_ID
                .captures_iter(&all_messages(repo))
                .map(|c| c[1].to_owned())
                .collect(),
            hashes: history(repo, "--format=%H")
                .lines()
                .map(str::to_owned)
                .collect(),
        }
    }

    fn is_known_hash(&self, candidate: &str) -> bool {
        self.hashes.iter().any(|h| h.starts_with(candidate))
    }

    /// Mask generated Lore-ids and hashes; keep every known one verbatim.
    fn mask_generated(&self, text: &str) -> String {
        let text = GENERATED_LORE_ID.replace_all(text, |c: &regex::Captures<'_>| {
            if self.lore_ids.contains(&c[2]) {
                c[0].to_owned()
            } else {
                format!("{}<new-lore-id>", &c[1])
            }
        });
        GENERATED_HASH
            .replace_all(&text, |c: &regex::Captures<'_>| {
                let (prefix, hash) = match (c.get(1), c.get(2)) {
                    (Some(prefix), Some(hash)) => (prefix.as_str(), hash.as_str()),
                    _ => ("", &c[4]),
                };
                if self.is_known_hash(hash) {
                    c[0].to_owned()
                } else {
                    format!("{prefix}<new-hash>")
                }
            })
            .into_owned()
    }
}

/// `git log` over every ref, falling back to HEAD when a ref is broken (the
/// dangling-ref fixture); empty before the first commit.
fn history(repo: &Repo, format: &str) -> String {
    let log = |revs: &[&str]| {
        Proc::new("git")
            .arg("log")
            .arg(format)
            .args(revs)
            .current_dir(repo.path())
            .envs(repo.env())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
    };
    log(&["--all"])
        .or_else(|| log(&["HEAD"]))
        .unwrap_or_default()
}

/// Every commit message, each preceded by its hash.
fn all_messages(repo: &Repo) -> String {
    history(repo, "--format=%H%n%B")
}

static JSON_PARSE_ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(Commit input is not valid JSON: )[^"\n]*"#).unwrap());

fn normalise(text: &str, roots: &[String], compare: Compare, known: &KnownHistory) -> String {
    let mut text = text.to_owned();
    for root in roots {
        text = text.replace(root, "<repo>");
    }
    text = JSON_PARSE_ERROR
        .replace_all(&text, "${1}<parser message>")
        .into_owned();
    if compare == Compare::GeneratedIds {
        text = known.mask_generated(&text);
    }
    text
}

/// The state a CLI run leaves behind, as (what, contents) pairs.
fn repository_state(repo: &Repo) -> Vec<(&'static str, String)> {
    let read = |rel: &str| {
        fs::read_to_string(repo.path().join(rel)).unwrap_or_else(|_| "<absent>".to_owned())
    };
    vec![
        ("git log --all --format=%H%n%B", all_messages(repo)),
        (
            "git status --porcelain",
            repo.git(&["status", "--porcelain"]),
        ),
        (".lore/config.toml", read(".lore/config.toml")),
        (".git/hooks/commit-msg", read(".git/hooks/commit-msg")),
    ]
}

/// Every spelling of the repository root a CLI may print, for `repo`.
fn repo_roots(repo: &Repo) -> Vec<String> {
    let canonical = repo
        .path()
        .canonicalize()
        .ok()
        .map(|real| real.display().to_string());
    let toplevel = repo.git(&["rev-parse", "--show-toplevel"]);
    root_spellings(
        &repo.path().display().to_string(),
        canonical.as_deref(),
        toplevel.trim(),
        cfg!(windows),
    )
}

/// Root spellings, longest first so none is replaced inside a longer one:
/// the path as given, as resolved (macOS `/var` -> `/private/var`; Windows
/// `\\?\` verbatim prefix stripped), and as git reports it. On Windows git
/// prints the long name with forward slashes (the temp dir may be an 8.3
/// short name) and Node's `path.join` re-spells it with backslashes; inside
/// a `--json` string each backslash is escaped, so that form is listed too.
fn root_spellings(
    given: &str,
    canonical: Option<&str>,
    toplevel: &str,
    is_windows: bool,
) -> Vec<String> {
    let mut roots = vec![given.to_owned()];
    if let Some(real) = canonical {
        roots.push(real.trim_start_matches(r"\\?\").to_owned());
    }
    if !toplevel.is_empty() {
        roots.push(toplevel.to_owned());
        if is_windows {
            roots.push(toplevel.replace('/', "\\"));
        }
    }
    let json_escaped: Vec<String> = roots
        .iter()
        .filter(|root| root.contains('\\'))
        .map(|root| root.replace('\\', "\\\\"))
        .collect();
    roots.extend(json_escaped);
    roots.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    roots.dedup();
    roots
}

#[test]
fn root_spellings_cover_git_backslash_and_json_escaped_windows_paths() {
    let roots = root_spellings(
        r"C:\Users\RUNNER~1\AppData\Local\Temp\.tmpAAA",
        Some(r"\\?\C:\Users\runneradmin\AppData\Local\Temp\.tmpAAA"),
        "C:/Users/runneradmin/AppData/Local/Temp/.tmpAAA",
        true,
    );
    let known = KnownHistory {
        lore_ids: HashSet::new(),
        hashes: Vec::new(),
    };
    let printed = [
        r"Lore commit-msg hook installed at C:\Users\runneradmin\AppData\Local\Temp\.tmpAAA\.git\hooks\commit-msg",
        r#""message": "Lore commit-msg hook installed at C:\\Users\\runneradmin\\AppData\\Local\\Temp\\.tmpAAA\\.git\\hooks\\commit-msg""#,
        "fatal: C:/Users/runneradmin/AppData/Local/Temp/.tmpAAA/x",
        r"C:\Users\RUNNER~1\AppData\Local\Temp\.tmpAAA\.lore",
    ];
    let expected = [
        r"Lore commit-msg hook installed at <repo>\.git\hooks\commit-msg",
        r#""message": "Lore commit-msg hook installed at <repo>\\.git\\hooks\\commit-msg""#,
        "fatal: <repo>/x",
        r"<repo>\.lore",
    ];
    for (text, want) in printed.iter().zip(expected) {
        assert_eq!(normalise(text, &roots, Compare::Exact, &known), want);
    }
}

#[test]
fn root_spellings_on_unix_are_the_paths_as_given() {
    let roots = root_spellings(
        "/var/folders/x/.tmpAAA",
        Some("/private/var/folders/x/.tmpAAA"),
        "/private/var/folders/x/.tmpAAA",
        false,
    );
    assert_eq!(
        roots,
        ["/private/var/folders/x/.tmpAAA", "/var/folders/x/.tmpAAA"]
    );
}

/// Compares one case on a fresh pair of identical repositories; returns a
/// description of every difference.
fn compare_case(ts_cli: &Path, fixture: Fixture, case: &Case) -> Vec<String> {
    let ts_repo = Repo::new();
    let rust_repo = Repo::new();
    fixture(&ts_repo);
    fixture(&rust_repo);
    assert_eq!(
        all_messages(&ts_repo),
        all_messages(&rust_repo),
        "fixtures must be identical"
    );
    // Identical fixtures share one known history.
    let known = KnownHistory::of(&ts_repo);
    let ts_roots = repo_roots(&ts_repo);
    let rust_roots = repo_roots(&rust_repo);

    let ts = run_ts(ts_cli, &ts_repo, case);
    let rust = run_rust(&rust_repo, case);

    let mut diffs = Vec::new();
    if ts.code != rust.code {
        diffs.push(format!("exit code: TS {:?}, Rust {:?}", ts.code, rust.code));
    }
    let mut compare_text = |what: &str, ts_text: &str, rust_text: &str| {
        let ts_text = normalise(ts_text, &ts_roots, case.compare, &known);
        let rust_text = normalise(rust_text, &rust_roots, case.compare, &known);
        if ts_text != rust_text {
            diffs.push(format!(
                "{what} differs\n--- TS\n{ts_text}\n--- Rust\n{rust_text}"
            ));
        }
    };
    if case.compare != Compare::ExitCode {
        compare_text("stdout", &ts.stdout, &rust.stdout);
        compare_text("stderr", &ts.stderr, &rust.stderr);
    }
    // Usage errors must leave no trace either, so state is always compared.
    for ((what, ts_state), (_, rust_state)) in repository_state(&ts_repo)
        .into_iter()
        .zip(repository_state(&rust_repo))
    {
        compare_text(what, &ts_state, &rust_state);
    }
    diffs
}

fn ts_cli() -> Option<PathBuf> {
    let path = std::env::var_os("LORE_TS_CLI").map(PathBuf::from)?;
    if !git_available() {
        eprintln!("git not available; skipping parity tests");
        return None;
    }
    assert!(
        path.is_file(),
        "LORE_TS_CLI={} is not a file (build the TS CLI first)",
        path.display()
    );
    Some(path)
}

/// Runs every case against `fixture` and fails listing every mismatch.
fn assert_parity(fixture: Fixture, cases: Vec<Case>) {
    let Some(ts) = ts_cli() else {
        eprintln!("LORE_TS_CLI not set; skipping parity tests");
        return;
    };
    let mismatches: Vec<String> = cases
        .iter()
        .flat_map(|case| {
            compare_case(&ts, fixture, case)
                .into_iter()
                .map(move |diff| format!("{}: {diff}", case.label()))
        })
        .collect();
    assert!(
        mismatches.is_empty(),
        "{} parity mismatch(es):\n\n{}",
        mismatches.len(),
        mismatches.join("\n\n")
    );
}

// ---- the parity suite ------------------------------------------------------

/// The 14 read-only query and maintenance commands.
fn read_only_cases(path: &str, line: &str, root_id: &str) -> Vec<Case> {
    both_formats(vec![
        case(&["log"]),
        case(&["context", path]),
        case(&["constraints", path]),
        case(&["rejected", path]),
        case(&["directives", path]),
        case(&["tested", path]),
        case(&["coverage", path]),
        case(&["why", line]),
        case(&["search"]),
        case(&["stale"]),
        case(&["trace", root_id]),
        case(&["validate"]),
        // squash prints a merged message with a freshly generated Lore-id.
        case(&["squash", "HEAD~1..HEAD"]).compare(Compare::GeneratedIds),
        case(&["doctor"]),
    ])
}

#[test]
fn parity_on_an_unborn_repository() {
    assert_parity(
        unborn,
        read_only_cases("README.md", "README.md:1", "aaaa1111"),
    );
}

#[test]
fn parity_on_a_linear_seeded_history() {
    let mut cases = read_only_cases("src/auth.ts", "src/auth.ts:1", "bbbb2222");
    cases.extend(both_formats(vec![
        case(&["log", "--limit", "1"]),
        case(&["log", "--since", "2025-01-01"]),
        case(&["log", "--max-commits", "2"]),
        case(&["log", "src/auth.ts"]),
        case(&["context", "src/auth.ts", "--follow"]),
        case(&["context", "src/db/query.ts", "--follow"]),
        case(&["context", "src", "--all"]),
        case(&["context", "src", "--author", "LORE@example.com"]),
        case(&["context", "src", "--limit", "1"]),
        case(&["context", "src", "--max-commits", "1"]),
        case(&["context", "ignored", "--scope", "auth"]),
        case(&["why", "src/auth.ts:1-2"]),
        case(&["search", "--text", "session"]),
        case(&["search", "--confidence", "low"]),
        case(&["search", "--scope-risk", "wide"]),
        case(&["search", "--reversibility", "migration-needed"]),
        case(&["search", "--has", "constraint"]),
        case(&["search", "--scope", "auth"]),
        case(&["search", "--author", "lore@example.com", "--limit", "1"]),
        case(&["search", "--until", "2025-01-01"]),
        case(&["stale", "--older-than", "1y"]),
        case(&["stale", "--drift", "1"]),
        case(&["stale", "--low-confidence"]),
        case(&["stale", "src/auth.ts"]),
        case(&["trace", "aaaa1111", "--max-depth", "0"]),
        case(&["trace", "aaaa1111", "--max-depth", "1"]),
        case(&["trace", "cccc3333", "--max-depth", "1"]),
        case(&["trace", "cccc3333", "--max-depth", "2"]),
        case(&["validate", "--last", "4"]),
        case(&["validate", "--from", "HEAD~3"]),
        case(&["validate", "HEAD~3..HEAD"]),
        case(&["validate", "--from", ""]),
        case(&["validate", "--strict", "--last", "4"]),
        case(&["squash", "HEAD~4..HEAD"]).compare(Compare::GeneratedIds),
        case(&[
            "squash",
            "HEAD~4..HEAD",
            "--intent",
            "feat: merged",
            "--body",
            "b",
        ])
        .compare(Compare::GeneratedIds),
        case(&["doctor", "--all"]),
    ]));
    assert_parity(linear_seeded, cases);
}

#[test]
fn parity_from_a_subdirectory() {
    assert_parity(
        linear_seeded,
        both_formats(vec![
            case(&["context", "auth.ts"]).cwd("src"),
            case(&["constraints", "."]).cwd("src"),
            case(&["why", "auth.ts:1"]).cwd("src"),
            case(&["log", "db"]).cwd("src"),
            case(&["stale", "--drift", "1"]).cwd("src"),
            case(&["doctor"]).cwd("src"),
        ]),
    );
}

#[test]
fn parity_with_a_side_branch_poison_commit() {
    assert_parity(
        side_branch_poison,
        both_formats(vec![
            case(&["trace", "deadbeef"]),
            case(&["trace", "cafe1234"]),
            case(&["context", "docs"]),
            case(&["context", "docs", "--follow"]),
            case(&["log"]),
            case(&["doctor"]),
            case(&["doctor", "--all"]),
            case(&["validate", "--last", "2"]),
        ]),
    );
}

#[test]
fn parity_on_supersession_chains_cycles_and_self_supersession() {
    assert_parity(
        supersession_shapes,
        both_formats(vec![
            case(&["log"]),
            case(&["context", "."]),
            case(&["context", ".", "--all"]),
            case(&["search", "--all"]),
            case(&["search", "--scope", "cycle"]),
            case(&["trace", "11111111"]),
            case(&["trace", "55555555"]),
            case(&["trace", "77777777"]),
            case(&["stale"]),
            case(&["doctor"]),
            case(&["validate", "--last", "8"]),
        ]),
    );
}

#[test]
fn parity_with_dangling_references() {
    assert_parity(
        dangling_references,
        both_formats(vec![
            case(&["doctor"]),
            case(&["validate", "--last", "3"]),
            case(&["validate", "--last", "3", "--strict"]),
            case(&["trace", "abcd1234"]),
            case(&["context", ".", "--follow"]),
        ]),
    );
}

#[test]
fn parity_with_mixed_scopes() {
    assert_parity(
        mixed_scopes,
        both_formats(vec![
            case(&["context", "x", "--scope", "api"]),
            case(&["context", "x", "--scope", "api", "--max-commits", "1"]),
            case(&["context", "x", "--scope", "a.b"]),
            case(&["search", "--scope", "API"]),
            case(&["search", "--scope", "api", "--max-commits", "2"]),
        ]),
    );
}

#[test]
fn parity_for_errors_and_usage() {
    let mut cases = both_formats(vec![
        case(&["trace", "not-an-id"]),
        case(&["why", "no-line-number"]),
        case(&["why", "missing.ts:1"]),
        case(&["squash", "nope..HEAD"]),
        case(&["validate", "HEAD~1..HEAD", "--from", "HEAD"]),
        case(&["context", "src", "--limit", "0"]),
        case(&["log", "--max-commits", "abc"]),
        case(&["search", "--limit", "5x"]),
        case(&["validate", "--last", "0"]),
        case(&["stale", "--older-than", "garbage"]),
        case(&["trace", "aaaa1111", "--max-depth", "x"]),
        case(&["trace", "aaaa1111", "--max-depth", "-1"]),
        case(&["trace", "aaaa1111", "--max-depth", "1.5"]),
        case(&["log", "--limit", "-1"]),
        // `--last` is a bare parseInt in TS: NaN and negatives mean the
        // default, a leading number wins over trailing characters.
        case(&["validate", "--last", "abc"]),
        case(&["validate", "--last", "-1"]),
        case(&["validate", "--last", "3x"]),
        // A repeated option: the last value wins in both CLIs. (A repeated
        // `--last` only agrees when the previous value is a radix that
        // reads the new one unchanged; see README.md.)
        case(&["log", "--limit", "1", "--limit", "2"]),
        case(&["validate", "--from", "nope", "--from", "HEAD~2"]),
    ]);
    // The two-argument `--format json` form: TS's top-level handler only
    // recognises `--json` and `--format=json`.
    cases.extend([
        case(&["log", "--limit", "0", "--format", "json"]),
        case(&["log", "--limit", "0", "--format=json"]),
    ]);
    // Both binaries report the same release.
    cases.push(case(&["--version"]));
    cases.extend(
        [
            &["--help"][..],
            &[],
            &["no-such-command"],
            &["validate", "--since", "HEAD"],
            &["log", "--no-such-flag"],
            &["trace"],
        ]
        .into_iter()
        .map(|args| case(args).compare(Compare::ExitCode)),
    );
    assert_parity(linear_seeded, cases);
}

#[test]
fn parity_for_commit() {
    let mut cases = both_formats(vec![
        case(&["commit", "--intent", "feat: x", "--related", "deadbeef"]),
        case(&[
            "commit",
            "--intent",
            "feat: x",
            "--supersedes",
            "aaaa1112",
            "--related",
            "abc1234",
            "--depends-on",
            "DEADBEEF",
        ]),
        case(&["commit", "--intent", "feat: x", "--confidence", "very-high"]),
        case(&["commit", "--no-edit"]),
        case(&["commit", "--amend", "--no-edit", "--intent", "x"]),
        case(&["commit", "--amend", "--no-edit"]),
        case(&["commit"]).stdin(r#"{"intent": "feat: flat", "Constraint": ["c"]}"#),
        case(&["commit"]).stdin(r#"{ intent: not json }"#),
        case(&["commit"]).stdin(r#"["intent"]"#),
        case(&["commit"]).stdin(r#"{"intent": "x", "trailers": null}"#),
        // --no-verify-refs skips resolution only: malformed ids still fail.
        case(&[
            "commit",
            "--intent",
            "feat: x",
            "--related",
            "not-hex",
            "--no-verify-refs",
        ]),
    ]);
    cases.extend(
        both_formats(vec![
            case(&[
                "commit",
                "--intent",
                "feat: ok",
                "--constraint",
                "c1",
                "--constraint",
                "c2",
                "--confidence",
                "high",
                "--supersedes",
                "aaaa1111",
                "--related",
                "bbbb2222",
            ]),
            case(&[
                "commit",
                "--intent",
                "feat: x",
                "--related",
                "deadbeef",
                "--no-verify-refs",
            ]),
            case(&["commit", "--amend", "--intent", "fix: amended"]),
            case(&[
                "commit",
                "--amend",
                "--intent",
                "fix: amended",
                "--supersedes",
                "deadbeef",
                "--no-verify-refs",
            ]),
            case(&["commit", "--amend", "--no-edit", "--no-verify-refs"]),
            case(&["commit"]).stdin(
                r#"{"intent": "feat: json", "trailers": {"Tested": ["t"], "Ticket": "T-9"}}"#,
            ),
            // Warnings: stderr lines in text mode, the payload array in JSON.
            case(&[
                "commit",
                "--intent",
                "feat: an intent that is far too long to fit within the seventy-two limit",
            ]),
            // More than 5 values for one trailer: the trailer-count warning.
            case(&[
                "commit",
                "--intent",
                "feat: x",
                "--related",
                "11111111",
                "--related",
                "22222222",
                "--related",
                "33333333",
                "--related",
                "44444444",
                "--related",
                "55555555",
                "--related",
                "66666666",
                "--no-verify-refs",
            ]),
        ])
        .into_iter()
        .map(|c| c.compare(Compare::GeneratedIds)),
    );
    assert_parity(staged, cases);
}

#[test]
fn parity_for_commit_on_an_unborn_head() {
    let cases = both_formats(vec![
        case(&["commit", "--intent", "feat: first", "--related", "deadbeef"]),
        case(&[
            "commit",
            "--intent",
            "feat: first",
            "--related",
            "deadbeef",
            "--no-verify-refs",
        ])
        .compare(Compare::GeneratedIds),
    ]);
    assert_parity(staged_on_unborn, cases);
}

#[test]
fn parity_for_nothing_staged() {
    assert_parity(
        linear_seeded,
        both_formats(vec![case(&["commit", "--intent", "feat: nothing staged"])]),
    );
}

#[test]
fn parity_when_the_lore_id_index_is_unavailable() {
    let mut cases = both_formats(vec![case(&["doctor"])]);
    cases.extend(
        both_formats(vec![
            case(&["commit", "--intent", "feat: x", "--related", "aaaa1111"]),
            case(&["commit", "--intent", "feat: x", "--related", "deadbeef"]),
        ])
        .into_iter()
        .map(|c| c.compare(Compare::GeneratedIds)),
    );
    assert_parity(with_dangling_ref, cases);

    // The fixture must really take the skip path, or the cases above would
    // pass without pinning it.
    let repo = Repo::new();
    with_dangling_ref(&repo);
    let doctor = run_rust(&repo, &case(&["doctor"]));
    assert!(
        doctor.stdout.contains("Reference resolution (skipped)"),
        "{}",
        doctor.stdout
    );
    let commit = run_rust(
        &repo,
        &case(&["commit", "--intent", "feat: x", "--related", "deadbeef"]),
    );
    assert_eq!(commit.code, Some(0), "{}", commit.stderr);
    assert!(
        commit
            .stderr
            .contains("validation skipped: the Lore-id index could not be built"),
        "{}",
        commit.stderr
    );
}

#[test]
fn parity_for_init_and_hooks() {
    let cases = both_formats(vec![
        case(&["init"]),
        case(&["hooks", "install"]),
        case(&["hooks", "uninstall"]),
    ]);
    assert_parity(linear_seeded, cases);
}

#[test]
fn parity_for_validate_hook_mode() {
    assert_parity(
        hook_messages,
        both_formats(vec![
            case(&["validate", "--commit-msg-file", "msg-clean.txt"]),
            case(&["validate", "--commit-msg-file", "msg-warn.txt"]),
            case(&["validate", "--commit-msg-file", "msg-warn.txt", "--strict"]),
            case(&["validate", "--commit-msg-file", "msg-error.txt"]),
            case(&["validate", "--commit-msg-file", "msg-crlf.txt"]),
            case(&["validate", "--commit-msg-file", "msg-bom.txt", "--strict"]),
            case(&["validate", "--commit-msg-file", "msg-nel.txt"]),
            case(&["validate", "--commit-msg-file", "msg-mid-cr.txt"]),
            // An empty path (an unset hook variable) is an error rendered
            // through the formatter, not a fallback to range mode.
            case(&["validate", "--commit-msg-file", ""]),
        ]),
    );
}

#[test]
fn parity_for_invalid_enum_values() {
    assert_parity(
        invalid_enums,
        both_formats(vec![
            case(&["validate"]),
            case(&["validate", "--last", "3"]),
            case(&["validate", "--last", "3", "--strict"]),
            case(&["log"]),
            case(&["search", "--confidence", "high"]),
        ]),
    );
}

#[test]
fn parity_for_config_discovery_bounded_by_the_work_tree_root() {
    assert_parity(
        nested_repository,
        both_formats(vec![
            case(&["validate"]),
            case(&["validate"]).cwd("inner"),
            case(&["doctor"]).cwd("inner"),
        ]),
    );
}

#[test]
fn parity_for_the_commit_hash_on_unusual_heads() {
    let cases = || {
        both_formats(vec![case(&["commit", "--intent", "feat: x"])])
            .into_iter()
            .map(|c| c.compare(Compare::GeneratedIds))
            .collect::<Vec<_>>()
    };
    assert_parity(staged_on_a_dotted_branch, cases());
    assert_parity(staged_on_a_detached_head, cases());
}

#[test]
fn parity_for_date_bounds_that_are_git_refs() {
    assert_parity(
        linear_seeded,
        both_formats(vec![
            case(&["log", "--since", "main"]),
            case(&["log", "--since", "HEAD~1"]),
            case(&["search", "--until", "main"]),
            case(&["search", "--since", "2026"]),
            case(&["search", "--since", "2024-06-01 00:00"]),
            case(&["context", "src", "--since", "main"]),
            case(&["context", "src", "--scope", "auth", "--since", "main"]),
            case(&["log", "--since", "no-such-ref-or-date"]),
        ]),
    );
}

#[test]
fn parity_for_date_bounds_named_like_refs() {
    assert_parity(
        date_named_refs,
        both_formats(
            [
                "2024-01-01",
                "2024/01/01",
                "2024.01.01",
                "2024.1.0",
                "01/01/2024",
                "2026.01.31-rc1",
            ]
            .into_iter()
            .map(|value| case(&["log", "--since", value]))
            .chain([case(&["search", "--until", "2024/01/01"])])
            .collect(),
        ),
    );
}

#[test]
fn parity_for_stale_threshold_overrides() {
    let mut cases = both_formats(vec![
        case(&["stale", "--older-than", "30d"]),
        case(&["stale", "--older-than", "1d", "--low-confidence"]),
        case(&["stale", "--drift", "0"]),
        case(&["stale", "--drift", "0", "--older-than", "100y"]),
    ]);
    cases.extend(both_formats(
        ["30", "x", "6M", "-1d"]
            .into_iter()
            .map(|bad| case(&["stale", "--older-than", bad]))
            .chain(
                ["x", "-1", "2.5"]
                    .into_iter()
                    .map(|bad| case(&["stale", "--drift", bad])),
            )
            .collect(),
    ));
    assert_parity(linear_seeded, cases);
}

#[test]
fn parity_for_scope_without_a_target() {
    let commands = [
        "context",
        "constraints",
        "rejected",
        "directives",
        "tested",
        "coverage",
    ];
    let mut cases: Vec<Case> = commands
        .iter()
        .map(|name| case(&[name, "--scope", "auth"]))
        .collect();
    cases.extend(commands.iter().map(|name| case(&[name])));
    cases.push(case(&["context", "src", "--scope", "auth"]));
    cases.push(case(&["context", "--scope", ""]));
    assert_parity(linear_seeded, both_formats(cases));
}

#[test]
fn parity_for_non_ascii_digits() {
    assert_parity(
        non_ascii_digit_tag,
        both_formats(vec![
            case(&["log", "--since", "\u{663}\u{663}"]),
            case(&["stale", "--older-than", "\u{663}d"]),
            case(&["context", "src/auth.ts:\u{663}"]),
        ]),
    );
}

#[test]
fn parity_for_compact_output() {
    assert_parity(
        linear_seeded,
        both_formats(vec![
            case(&["context", "src", "--compact"]),
            case(&["constraints", "src", "--compact", "--all"]),
            case(&["tested", "src", "--compact"]),
            case(&["context", "--scope", "auth", "--compact"]),
            case(&["search", "--compact"]),
            case(&["search", "--text", "session", "--compact"]),
            case(&["log", "--compact"]),
            case(&["log", "src/auth.ts", "--compact", "--limit", "1"]),
            case(&["why", "src/auth.ts:1-2", "--compact"]),
            case(&["context", "nothing-here", "--compact"]),
        ]),
    );
}

#[test]
fn parity_for_context_only() {
    assert_parity(
        linear_seeded,
        both_formats(vec![
            case(&["context", "src", "--only", "constraint,rejected,directive"]),
            case(&[
                "context",
                "src",
                "--only",
                "constraint,rejected,directive",
                "--compact",
            ]),
            case(&["context", "src", "--only", "Not_Tested"]),
            case(&["context", "src", "--only", "related,depends-on", "--all"]),
            case(&["context", "src", "--only", "confidence", "--limit", "1"]),
            case(&["context", "src", "--only", " scope-risk , SCOPE_RISK "]),
            // Rejected keys render through the formatter, exit 1.
            case(&["context", "src", "--only", "constraint,lore-id"]),
            case(&["context", "src", "--only", "bogus"]),
            case(&["context", "src", "--only", ""]),
            case(&["context", "src", "--only", "constraint,"]),
        ]),
    );
}

#[test]
fn parity_for_trace_only() {
    assert_parity(
        supersession_shapes,
        both_formats(vec![
            case(&["trace", "11111111", "--only", "depends-on"]),
            case(&["trace", "11111111", "--only", "supersedes"]),
            case(&["trace", "44444444", "--only", "supersedes"]),
            case(&["trace", "44444444", "--only", "Related,SUPERSEDES"]),
            case(&["trace", "88888888", "--only", "depends_on,supersedes"]),
            case(&["trace", "88888888", "--only", "related"]),
            case(&["trace", "44444444", "--only", "constraint"]),
            case(&["trace", "44444444", "--only", "supersedes,bogus"]),
            case(&["trace", "44444444", "--only", ""]),
        ]),
    );
}

#[test]
fn parity_for_cross_file_supersession_and_narrow_verbs() {
    assert_parity(
        cross_file_supersession,
        both_formats(vec![
            case(&["context", "src/app.js"]),
            case(&["context", "src/app.js", "--all"]),
            case(&["constraints", "src/app.js"]),
            case(&["constraints", "src/app.js", "--all"]),
            case(&["rejected", "src"]),
            case(&["directives", "src/app.js"]),
            case(&["tested", "src"]),
            case(&["context", "src", "--only", "constraint", "--all"]),
            case(&["search", "--text", "monolithic"]),
            case(&["search", "--text", "monolithic", "--all"]),
            case(&["search", "--since", "2025-01-01", "--all"]),
            case(&["search", "--max-commits", "2", "--all"]),
            case(&["log", "src/app.js"]),
            case(&["log", "--max-commits", "3"]),
            case(&["log", "--since", "2025-01-01"]),
            case(&["why", "src/app.js:1"]),
            case(&["stale", "src/app.js"]),
            case(&["stale", "src/app.js", "--low-confidence"]),
            case(&["stale"]),
            case(&["stale", "--drift", "0"]),
            case(&["trace", "cccc3333"]),
            case(&["doctor"]),
        ]),
    );
}

#[test]
fn parity_for_validation_strict_in_hook_mode_and_commit() {
    let mut cases = both_formats(vec![
        case(&["validate", "--commit-msg-file", "msg-clean.txt"]),
        case(&["validate", "--commit-msg-file", "msg-warn.txt"]),
        case(&["validate", "--commit-msg-file", "msg-error.txt"]),
        // Range mode does not read the switch: warnings still exit 2.
        case(&["validate", "--last", "3"]),
    ]);
    cases.extend(
        both_formats(vec![
            case(&["commit", "--intent", "x".repeat(80).as_str()]),
            case(&["commit", "--intent", "feat: ok", "--related", "ffff9999"]),
        ])
        .into_iter()
        .map(|c| c.compare(Compare::GeneratedIds)),
    );
    assert_parity(strict_config, cases);
}

#[test]
fn parity_for_message_length_counting() {
    assert_parity(
        message_lengths,
        both_formats(vec![
            case(&["validate", "--commit-msg-file", "msg-50.txt"]),
            case(&["validate", "--commit-msg-file", "msg-50-crlf.txt"]),
            case(&["validate", "--commit-msg-file", "msg-51.txt"]),
            case(&["validate", "--commit-msg-file", "msg-51-crlf.txt"]),
            case(&["validate", "--last", "1"]),
        ]),
    );
}

#[test]
fn parity_for_the_doctor_hook_check() {
    let cases = || both_formats(vec![case(&["doctor"])]);
    assert_parity(with_current_hook, cases());
    assert_parity(with_stale_hook, cases());
    assert_parity(with_foreign_hook, cases());
    assert_parity(
        with_legacy_enforce_config,
        both_formats(vec![
            case(&["doctor"]),
            case(&["hooks", "install"]),
            case(&["init"]),
        ]),
    );
}

#[test]
fn parity_for_follow_renames() {
    let commands = ["context", "constraints", "rejected", "directives", "tested"];
    let mut cases: Vec<Case> = commands
        .iter()
        .map(|name| case(&[name, "src/new.js", "--follow-renames"]))
        .collect();
    cases.extend(vec![
        case(&["context", "src/new.js"]),
        case(&["context", "src/old.js", "--follow-renames"]),
        case(&["context", "new.js", "--follow-renames"]).cwd("src"),
        case(&[
            "context",
            "src/new.js",
            "--follow-renames",
            "--max-commits",
            "2",
        ]),
        case(&[
            "context",
            "src/new.js",
            "--follow-renames",
            "--author",
            "LORE@example.com",
        ]),
        case(&["context", "src/new.js:1", "--follow-renames"]),
        case(&["context", "src", "--follow-renames"]),
        case(&["context", "src/", "--follow-renames"]),
        case(&["context", "src/*.js", "--follow-renames"]),
        case(&["context", "--scope", "app", "--follow-renames"]),
        case(&["log", "src/new.js", "--follow-renames"]),
        case(&["log", "src/new.js", "--follow-renames", "--limit", "1"]),
        case(&["log", "--follow-renames"]),
        case(&["log", "src/new.js", "README.md", "--follow-renames"]),
        case(&["log", "src/new.js:1", "--follow-renames"]),
        case(&["log", "src", "--follow-renames"]),
        case(&["why", "src/new.js:1"]),
    ]);
    assert_parity(renamed_files, both_formats(cases));
}

#[test]
fn parity_for_the_earliest_superseder() {
    assert_parity(
        several_superseders,
        both_formats(vec![
            case(&["log"]),
            case(&["context", "src", "--all"]),
            case(&["context", "src/a.ts", "--all"]),
            case(&["search", "--all"]),
            case(&["search", "--all", "--max-commits", "3"]),
            case(&["trace", "cccccccc"]),
            case(&["stale"]),
            case(&["doctor"]),
        ]),
    );
}

#[test]
fn parity_for_empty_commits() {
    let mut cases = both_formats(vec![
        case(&["validate", "--last", "6"]),
        case(&["validate", "--last", "6", "--strict"]),
        case(&["validate", "HEAD~1"]),
        case(&["log", "--max-commits", "3"]),
        case(&["context", "src", "--all"]),
    ]);
    cases.extend(
        both_formats(vec![
            case(&["commit", "--intent", "feat: nothing staged"]),
            case(&[
                "commit",
                "--allow-empty",
                "--intent",
                "chore: retire",
                "--supersedes",
                "bbbb2222",
            ]),
            case(&[
                "commit",
                "--allow-empty",
                "--intent",
                "chore: decide",
                "--constraint",
                "c",
                "--rejected",
                "a | b",
            ]),
            case(&[
                "commit",
                "--amend",
                "--allow-empty",
                "--intent",
                "chore: amend",
                "--directive",
                "d",
            ]),
            case(&["commit", "--amend", "--no-edit", "--allow-empty"]),
        ])
        .into_iter()
        .map(|c| c.compare(Compare::GeneratedIds)),
    );
    assert_parity(empty_commits, cases);
}

#[test]
fn parity_for_orphaned_atoms_and_unquoted_paths() {
    assert_parity(
        orphaned_atoms,
        both_formats(vec![
            case(&["doctor"]),
            case(&["doctor"]).cwd("src"),
            case(&["log", "--max-commits", "3"]),
            case(&["context", "src", "--all"]),
            case(&["stale", "--drift", "0"]),
            case(&["validate", "--last", "5"]),
        ]),
    );
}

#[test]
fn parity_with_a_hostile_user_config() {
    assert_parity(
        hostile_user_config,
        both_formats(vec![
            case(&["log"]),
            case(&["context", "src/auth.ts"]),
            case(&["context", "auth.ts"]).cwd("src"),
            case(&["why", "src/auth.ts:1-2"]),
            case(&["context", "src/auth.ts:1"]),
            case(&["stale", "--drift", "0"]),
            case(&["stale", "--drift", "0"]).cwd("src"),
            case(&["validate", "--last", "4"]),
            case(&["doctor"]),
        ]),
    );
}

#[test]
fn parity_for_hook_message_cleanup() {
    let cases = || {
        both_formats(
            [
                "msg-template.txt",
                "msg-verbose.txt",
                "msg-subject-trailer.txt",
                "msg-comment-trailer.txt",
                "msg-semicolon.txt",
            ]
            .into_iter()
            .map(|file| case(&["validate", "--commit-msg-file", file]))
            .collect(),
        )
    };
    assert_parity(hook_cleanup_messages, cases());
    assert_parity(hook_cleanup_with_comment_char, cases());
    assert_parity(hook_cleanup_with_strip, cases());
}
