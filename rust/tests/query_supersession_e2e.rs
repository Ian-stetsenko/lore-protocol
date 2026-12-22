//! End-to-end ports of the TypeScript real-git integration tests added with
//! cross-file supersession (#109), the narrow-verb relevance filter,
//! `context --only` / `--compact` (#117-#119), message-length counting (#113)
//! and the doctor commit-msg hook check (#121). Each runs the built `lore`
//! binary against a throwaway repository.

mod common;

use common::Repo;
use serde_json::Value;

fn json(stdout: &[u8]) -> Value {
    serde_json::from_slice(stdout)
        .unwrap_or_else(|e| panic!("invalid JSON: {e}\n{}", String::from_utf8_lossy(stdout)))
}

fn run_json(repo: &Repo, args: &[&str]) -> Value {
    let assert = repo.lore().args(args).arg("--json").assert().success();
    json(&assert.get_output().stdout)
}

fn ids(out: &Value, key: &str) -> Vec<String> {
    out[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key} missing: {out}"))
        .iter()
        .map(|r| r["lore_id"].as_str().unwrap_or("").to_owned())
        .collect()
}

fn row<'v>(out: &'v Value, id: &str) -> &'v Value {
    out["results"]
        .as_array()
        .expect("results")
        .iter()
        .find(|r| r["lore_id"] == id)
        .unwrap_or_else(|| panic!("{id} missing: {out}"))
}

// ---------------------------------------------------------------------------
// tests/integration/cross-file-supersession.integration.test.ts
// ---------------------------------------------------------------------------

/// - aaaa1111 (src/app.js): old constraint
/// - bbbb2222 (src/core.js): shared foundation constraint
/// - cccc3333 (src/app.js): depends on bbbb2222
/// - dddd4444 (tools/build.js): Supersedes aaaa1111
/// - eeee5555 (src/other.js): Supersedes dddd4444
/// - ffff6666 (src/core-v2.js): Supersedes bbbb2222
fn cross_file_repo() -> Repo {
    let repo = Repo::new();
    repo.commit(
        "src/app.js",
        "feat: initial monolithic app\n\nLore-id: aaaa1111\nConstraint: index.html must remain strictly monolithic\nConfidence: high",
    );
    repo.commit(
        "src/core.js",
        "feat: core v1 foundation\n\nLore-id: bbbb2222\nConstraint: core uses v1 wire format\nConfidence: high",
    );
    repo.commit(
        "src/app.js",
        "feat: app feature relying on core v1\n\nLore-id: cccc3333\nConstraint: feature depends on core v1\nDepends-on: bbbb2222\nConfidence: high",
    );
    repo.commit(
        "tools/build.js",
        "refactor: split build into external assets\n\nLore-id: dddd4444\nConstraint: build emits external css and js\nSupersedes: aaaa1111\nConfidence: high",
    );
    repo.commit(
        "src/other.js",
        "refactor: hash external asset names\n\nLore-id: eeee5555\nConstraint: external assets carry content hash\nSupersedes: dddd4444\nConfidence: high",
    );
    repo.commit(
        "src/core-v2.js",
        "feat: core v2 replaces v1\n\nLore-id: ffff6666\nConstraint: core uses v2 wire format\nSupersedes: bbbb2222\nConfidence: high",
    );
    repo
}

#[test]
fn hides_cross_file_superseded_atoms_in_context_and_constraints() {
    let repo = cross_file_repo();

    assert_eq!(
        ids(&run_json(&repo, &["context", "src/app.js"]), "results"),
        vec!["cccc3333"]
    );
    assert_eq!(
        ids(&run_json(&repo, &["constraints", "src/app.js"]), "results"),
        vec!["cccc3333"]
    );
}

#[test]
fn shows_cross_file_superseded_atoms_with_all_and_marks_superseded_by() {
    let repo = cross_file_repo();

    let out = run_json(&repo, &["context", "--all", "src/app.js"]);

    assert_eq!(row(&out, "aaaa1111")["superseded"], true);
    assert_eq!(row(&out, "aaaa1111")["superseded_by"], "dddd4444");
}

#[test]
fn search_hides_superseded_atoms_even_when_the_superseder_fails_the_filter() {
    let repo = cross_file_repo();

    let out = run_json(&repo, &["search", "--text", "monolithic"]);

    assert!(ids(&out, "results").is_empty());
}

#[test]
fn log_with_a_path_marks_cross_file_superseded_atoms_truthfully() {
    let repo = cross_file_repo();

    let out = run_json(&repo, &["log", "src/app.js"]);

    assert_eq!(row(&out, "aaaa1111")["superseded"], true);
    assert_eq!(row(&out, "aaaa1111")["superseded_by"], "dddd4444");
}

#[test]
fn stale_with_a_path_retires_superseded_atoms_and_detects_cross_file_orphaned_dependencies() {
    let repo = cross_file_repo();

    let out = run_json(&repo, &["stale", "src/app.js"]);

    let stale = out["stale_atoms"].as_array().expect("stale_atoms");
    assert!(stale.iter().all(|s| s["lore_id"] != "aaaa1111"));
    let dep = stale
        .iter()
        .find(|s| s["lore_id"] == "cccc3333")
        .expect("cccc3333 reported");
    assert!(dep["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["signal"] == "orphaned-dep"
            && r["description"].as_str().unwrap().contains("bbbb2222")));
}

#[test]
fn why_reports_truthful_supersession_without_hiding_the_blamed_commit() {
    // The fixture rewrites a whole file per commit, so blame a file whose
    // first line only aaaa1111 wrote, superseded from another file.
    let repo = Repo::new();
    repo.commit(
        "src/app.js",
        "feat: app\n\nLore-id: aaaa1111\nConfidence: high",
    );
    repo.commit(
        "tools/build.js",
        "refactor: split\n\nLore-id: dddd4444\nSupersedes: aaaa1111",
    );

    let out = run_json(&repo, &["why", "src/app.js:1"]);

    assert_eq!(ids(&out, "results"), vec!["aaaa1111"]);
    assert_eq!(out["results"][0]["superseded"], true);
    assert_eq!(out["results"][0]["superseded_by"], "dddd4444");
}

// ---------------------------------------------------------------------------
// tests/integration/supersedes-trailer-forms.integration.test.ts
// ---------------------------------------------------------------------------

fn trailer_forms_repo() -> Repo {
    let repo = Repo::new();
    for (id, version) in [
        ("11111111", 1),
        ("22222222", 2),
        ("33333333", 3),
        ("44444444", 4),
    ] {
        repo.commit(
            "src/app.js",
            &format!("feat: app v{version}\n\nLore-id: {id}\nConfidence: high"),
        );
    }
    repo.commit(
        "docs/folded.md",
        "docs: retire app v2\n\nLore-id: aaaa1111\nSupersedes:\n  22222222\nConfidence: high",
    );
    repo.commit(
        "docs/spaced.md",
        "docs: retire app v3\n\nLore-id: bbbb2222\nSupersedes : 33333333\nConfidence: high",
    );
    repo.commit(
        "docs/plain.md",
        "docs: retire app v4\n\nLore-id: cccc3333\nSupersedes: 44444444\nConfidence: high",
    );
    repo
}

#[test]
fn hides_atoms_retired_by_folded_spaced_and_plain_supersedes_trailers_in_a_path_query() {
    let repo = trailer_forms_repo();

    let out = run_json(&repo, &["context", "src/app.js"]);

    assert_eq!(ids(&out, "results"), vec!["11111111"]);
}

#[test]
fn names_the_superseding_atom_for_each_supersedes_form_with_all() {
    let repo = trailer_forms_repo();

    let out = run_json(&repo, &["context", "--all", "src/app.js"]);

    for (retired, by) in [
        ("22222222", "aaaa1111"),
        ("33333333", "bbbb2222"),
        ("44444444", "cccc3333"),
    ] {
        assert_eq!(row(&out, retired)["superseded_by"], by, "{retired}");
    }
    assert_eq!(row(&out, "11111111")["superseded"], false);
}

// ---------------------------------------------------------------------------
// tests/integration/context-only-compact.integration.test.ts
// ---------------------------------------------------------------------------

fn context_only_repo() -> Repo {
    let repo = Repo::new();
    repo.commit(
        "src/app.js",
        "feat: app v1\n\nA long body that compact output leaves out.\n\nLore-id: aaaa1111\nConstraint: app must stay stateless\nConfidence: high\nCo-Authored-By: Pair <pair@example.com>",
    );
    repo.commit(
        "src/app.js",
        "feat: app v2\n\nLore-id: bbbb2222\nRejected: global cache | stale reads",
    );
    repo.commit(
        "src/app.js",
        "chore: app v3\n\nLore-id: cccc3333\nConfidence: low",
    );
    repo.commit(
        "src/app.js",
        "feat: app v4\n\nLore-id: dddd4444\nDirective: keep handlers pure",
    );
    repo.commit(
        "src/app.js",
        "refactor: app v5\n\nLore-id: eeee5555\nSupersedes: bbbb2222",
    );
    repo
}

#[test]
fn context_only_compact_returns_only_active_atoms_with_a_selected_trailer_on_one_line() {
    let repo = context_only_repo();

    let assert = repo
        .lore()
        .args([
            "context",
            "src/app.js",
            "--only",
            "constraint,rejected,directive",
            "--compact",
            "--json",
        ])
        .assert()
        .success();
    let stdout = String::from_utf8_lossy(&assert.get_output().stdout).into_owned();

    assert_eq!(stdout.trim_end().lines().count(), 1, "{stdout}");
    let parsed = json(stdout.as_bytes());
    assert_eq!(parsed["meta"]["total_atoms"], 3);
    assert_eq!(parsed["meta"]["filtered_atoms"], 2);
    assert_eq!(parsed["meta"]["compact"], true);
    assert_eq!(ids(&parsed, "results"), vec!["dddd4444", "aaaa1111"]);
    for result in parsed["results"].as_array().unwrap() {
        let keys: Vec<&String> = result.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            [
                "lore_id",
                "date",
                "intent",
                "trailers",
                "superseded",
                "superseded_by"
            ]
        );
    }
    assert_eq!(
        parsed["results"][1]["trailers"],
        serde_json::json!({
            "lore_id": "aaaa1111",
            "constraint": ["app must stay stateless"],
            "co_authored_by": ["Pair <pair@example.com>"],
        })
    );
}

#[test]
fn context_only_rejects_an_unknown_key_with_exit_1() {
    let repo = context_only_repo();

    let assert = repo
        .lore()
        .args(["context", "src/app.js", "--only", "constraint,lore-id"])
        .assert()
        .code(1);

    let stderr = String::from_utf8_lossy(&assert.get_output().stderr).into_owned();
    assert!(stderr.contains("got \"lore-id\""), "{stderr}");
}

// ---------------------------------------------------------------------------
// tests/integration/validate-message-length.integration.test.ts
// ---------------------------------------------------------------------------

fn make_message(body_line_count: usize, trailer_count: usize) -> String {
    let mut parts = vec![
        "feat(validate): verify exact message line counting".to_owned(),
        String::new(),
    ];
    if body_line_count > 0 {
        parts.extend((1..=body_line_count).map(|i| format!("Body line {i}")));
        parts.push(String::new());
    }
    parts.push("Lore-id: abcd1234".to_owned());
    parts.extend((1..trailer_count).map(|i| format!("Constraint: c{i}")));
    format!("{}\n", parts.join("\n"))
}

/// Commit `message` verbatim from a file; returns the file's name.
fn commit_from_file(repo: &Repo, name: &str, message: &str) -> String {
    let file = format!("{name}.msg");
    repo.write(&file, message);
    repo.write(&format!("{name}.txt"), name);
    repo.git(&["add", &format!("{name}.txt")]);
    repo.git(&["commit", "-q", "--cleanup=verbatim", "-F", &file]);
    file
}

fn message_length_issue(repo: &Repo, args: &[&str]) -> Option<String> {
    let output = repo
        .lore()
        .args(["validate", "--json"])
        .args(args)
        .output()
        .expect("lore runs");
    let out = json(&output.stdout);
    out["results"][0]["issues"]
        .as_array()
        .expect("issues")
        .iter()
        .find(|i| i["rule"] == "message-length")
        .map(|i| i["message"].as_str().unwrap().to_owned())
}

#[test]
fn accepts_a_47_line_message_in_both_hook_and_range_mode() {
    let repo = Repo::new();
    let file = commit_from_file(&repo, "m47", &make_message(30, 14));

    assert_eq!(
        message_length_issue(&repo, &["--strict", "--commit-msg-file", &file]),
        None
    );
    assert_eq!(
        message_length_issue(&repo, &["--strict", "--last", "1"]),
        None
    );
}

#[test]
fn enforces_the_exact_50_51_line_boundary_in_hook_mode_lf_and_crlf_and_range_mode() {
    let repo = Repo::new();
    let msg50 = make_message(33, 14);
    let file50 = commit_from_file(&repo, "m50", &msg50);
    repo.write("m50-crlf.msg", &msg50.replace('\n', "\r\n"));

    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", &file50]),
        None
    );
    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", "m50-crlf.msg"]),
        None
    );
    assert_eq!(message_length_issue(&repo, &["--last", "1"]), None);

    let msg51 = make_message(34, 14);
    let file51 = commit_from_file(&repo, "m51", &msg51);
    repo.write("m51-crlf.msg", &msg51.replace('\n', "\r\n"));
    let expected = Some("Message exceeds 50 lines (got 51)".to_owned());

    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", &file51]),
        expected
    );
    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", "m51-crlf.msg"]),
        expected
    );
    assert_eq!(message_length_issue(&repo, &["--last", "1"]), expected);
}

#[test]
fn counts_a_trailers_only_message_identically_in_hook_and_range_mode() {
    let repo = Repo::new();
    let file = commit_from_file(&repo, "m16", &make_message(0, 14));

    repo.write(
        ".lore/config.toml",
        "[validation]\nmax_message_lines = 16\n",
    );
    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", &file]),
        None
    );
    assert_eq!(message_length_issue(&repo, &["--last", "1"]), None);

    repo.write(
        ".lore/config.toml",
        "[validation]\nmax_message_lines = 15\n",
    );
    let expected = Some("Message exceeds 15 lines (got 16)".to_owned());
    assert_eq!(
        message_length_issue(&repo, &["--commit-msg-file", &file]),
        expected
    );
    assert_eq!(message_length_issue(&repo, &["--last", "1"]), expected);
}

// ---------------------------------------------------------------------------
// `[validation] strict` drives the hook (#112) and doctor's hook check (#121)
// ---------------------------------------------------------------------------

#[test]
fn hook_mode_blocks_on_warnings_under_validation_strict_without_the_flag() {
    let repo = Repo::new();
    repo.commit("README.md", "chore: initial");
    let long_intent = format!("feat: {}", "x".repeat(80));
    repo.write("MSG", &format!("{long_intent}\n\nLore-id: abcd1234\n"));

    repo.lore()
        .args(["validate", "--commit-msg-file", "MSG"])
        .assert()
        .code(0);

    repo.write(".lore/config.toml", "[validation]\nstrict = true\n");
    repo.lore()
        .args(["validate", "--commit-msg-file", "MSG"])
        .assert()
        .code(1);
}

fn hook_check(repo: &Repo) -> Value {
    let out = run_json(repo, &["doctor"]);
    out["checks"]
        .as_array()
        .expect("checks")
        .iter()
        .find(|c| c["name"] == "Commit-msg hook")
        .cloned()
        .expect("hook check")
}

#[test]
fn doctor_reports_the_commit_msg_hook_state() {
    let repo = Repo::new();
    repo.commit("README.md", "chore: initial");

    assert_eq!(hook_check(&repo)["status"], "info");
    assert_eq!(
        hook_check(&repo)["message"],
        "No commit-msg hook installed; run `lore hooks install` to validate every commit"
    );

    repo.lore().args(["hooks", "install"]).assert().success();
    assert_eq!(hook_check(&repo)["status"], "ok");

    let hook = repo.path().join(".git").join("hooks").join("commit-msg");
    let script = std::fs::read_to_string(&hook).expect("hook written");
    std::fs::write(&hook, format!("{script}# edited\n")).expect("edit hook");
    assert_eq!(hook_check(&repo)["status"], "warning");

    std::fs::write(&hook, "#!/bin/sh\nexit 0\n").expect("foreign hook");
    assert_eq!(
        hook_check(&repo)["message"],
        "commit-msg hook is not managed by Lore"
    );
}

/// TS crashes here (an unhandled rejection from the never-awaited
/// superseding-atom walk: exit 1 and a Node stack trace); Rust reports the
/// git error. Listed under "Failing path queries" in `rust/README.md`.
#[test]
fn a_path_query_on_an_unborn_head_reports_the_git_error_with_exit_2() {
    let repo = Repo::new();

    for json_flag in [false, true] {
        let mut cmd = repo.lore();
        cmd.args(["context", "README.md"]);
        if json_flag {
            cmd.arg("--json");
        }
        let assert = cmd.assert().code(2);
        let stderr = String::from_utf8_lossy(&assert.get_output().stderr).into_owned();
        assert!(stderr.contains("git log failed"), "{stderr}");
        assert!(!stderr.contains("at "), "no stack trace: {stderr}");
    }
}
