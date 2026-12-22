//! Port of `tests/unit/commands/validate.test.ts` (issue #69): `--from <ref>`
//! selects `<ref>..HEAD`; the deprecated `--since` alias was removed in 0.8.0
//! and is rejected as an unknown option.

use super::*;
use crate::cli::{Cli, Command};
use crate::formatters::json_formatter::JsonFormatter;
use crate::services::atom_repository::AtomRepository;
use crate::services::trailer_parser::TrailerParser;
use crate::test_support::{raw_commit, MockGitClient};
use crate::types::config::LoreConfig;
use clap::Parser;
use serde_json::Value;

fn parse(args: &[&str]) -> std::result::Result<ValidateArgs, clap::Error> {
    let cli = Cli::try_parse_from(["lore", "validate"].iter().chain(args))?;
    match cli.command {
        Command::Validate(a) => Ok(a),
        other => panic!("unexpected {other:?}"),
    }
}

/// No git configuration set.
struct NoGitConfig;

impl crate::interfaces::git_config_reader::GitConfigReader for NoGitConfig {
    fn config(&self, _key: &str) -> Result<Option<String>> {
        Ok(None)
    }
}

fn git_returning(hash: &str) -> MockGitClient {
    let git = MockGitClient::new();
    git.set_log_result(vec![raw_commit()
        .hash(hash)
        .trailers("Lore-id: abcd1234")
        .build()]);
    git
}

/// Runs `lore validate <args>` and returns the JSON validation result.
fn run_validate(git: &MockGitClient, args: &[&str]) -> Result<Value> {
    run_validate_with_exit_code(git, args).map(|(result, _)| result)
}

/// Runs `lore validate <args>` and returns the JSON validation result and the
/// exit code.
fn run_validate_with_exit_code(git: &MockGitClient, args: &[&str]) -> Result<(Value, i32)> {
    run_validate_configured(git, args, false)
}

/// [`run_validate_with_exit_code`] with `[validation] strict` set to
/// `config_strict`.
fn run_validate_configured(
    git: &MockGitClient,
    args: &[&str],
    config_strict: bool,
) -> Result<(Value, i32)> {
    let parser = TrailerParser::new();
    let repo = AtomRepository::new(git, &parser, Vec::new());
    let config = LoreConfig::default();
    let validator = Validator::new(&parser, &repo, &config);
    let formatter = JsonFormatter::new();
    let no_config = NoGitConfig;
    let reader = PendingCommitReader::new(
        &no_config,
        crate::services::pending_commit_message_parser::PendingCommitMessageParser::new(&parser),
        None,
    );
    let deps = ValidateDeps {
        validator: &validator,
        git_client: git,
        pending_commit_reader: &reader,
        formatter: &formatter,
        config_strict,
    };
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut io = Io::new(&mut out, &mut err);
    let exit_code = run(&parse(args).expect("valid args"), &deps, &mut io)?;
    assert!(err.is_empty(), "stderr: {}", String::from_utf8_lossy(&err));
    Ok((
        serde_json::from_slice(&out).expect("json output"),
        exit_code,
    ))
}

fn log_args(git: &MockGitClient) -> Vec<Vec<String>> {
    git.log_calls().into_iter().map(|(args, _)| args).collect()
}

#[test]
fn routes_from_to_the_ref_head_range_and_feeds_the_result_to_the_validator() {
    let hash = "a".repeat(40);
    let git = git_returning(&hash);

    let result = run_validate(&git, &["--from", "main"]).expect("validates");

    assert_eq!(log_args(&git), vec![vec!["main..HEAD".to_owned()]]);
    assert_eq!(result["summary"]["commits_checked"], 1);
    assert_eq!(result["results"][0]["commit"], hash.as_str());
}

#[test]
fn validates_the_same_commits_as_the_equivalent_positional_range() {
    let hash = "b".repeat(40);
    let positional = git_returning(&hash);
    let from_flag = git_returning(&hash);

    let positional_result = run_validate(&positional, &["main..HEAD"]).expect("validates");
    let from_result = run_validate(&from_flag, &["--from", "main"]).expect("validates");

    assert_eq!(log_args(&from_flag), log_args(&positional));
    assert_eq!(from_result, positional_result);
}

#[test]
fn keeps_the_positional_range_working_unchanged() {
    let git = MockGitClient::new();

    run_validate(&git, &["main..feature"]).expect("validates");

    assert_eq!(log_args(&git), vec![vec!["main..feature".to_owned()]]);
}

#[test]
fn rejects_a_positional_range_combined_with_from() {
    let git = MockGitClient::new();

    let err = run_validate(&git, &["main..feature", "--from", "main"]).expect_err("conflict");

    assert_eq!(
        err.to_string(),
        "Conflicting range specifiers: positional range \"main..feature\" and --from main. Pass one or the other."
    );
    assert_eq!(err.exit_code(), 1);
    assert_eq!(git.log_call_count(), 0);
}

#[test]
fn prints_nothing_on_stderr_when_from_is_used() {
    // run_validate asserts that stderr stays empty.
    run_validate(&MockGitClient::new(), &["--from", "main"]).expect("validates");
}

#[test]
fn rejects_since_as_an_unknown_option_removed_in_0_8_0_use_from() {
    let err = parse(&["--since", "main"]).expect_err("--since is gone");
    assert_eq!(err.kind(), clap::error::ErrorKind::UnknownArgument);
}

#[test]
fn keeps_the_default_last_commit_and_last_behavior() {
    let defaults = MockGitClient::new();
    run_validate(&defaults, &[]).expect("validates");
    assert_eq!(log_args(&defaults), vec![vec!["-1".to_owned()]]);

    let last = MockGitClient::new();
    run_validate(&last, &["--last", "3"]).expect("validates");
    assert_eq!(log_args(&last), vec![vec!["-3".to_owned()]]);
}

#[test]
fn reads_last_like_parse_int_and_falls_back_to_the_last_commit_on_nan() {
    for (value, expected) in [
        ("3x", "-3"),
        ("abc", "-1"),
        ("-1", "-1"),
        ("--strict", "-1"),
    ] {
        let git = MockGitClient::new();
        run_validate(&git, &["--last", value]).expect("validates");
        assert_eq!(log_args(&git), vec![vec![expected.to_owned()]], "{value:?}");
    }
}

#[test]
fn rejects_an_empty_commit_msg_file_instead_of_falling_back_to_range_mode() {
    use std::error::Error as _;

    let err = parse(&["--commit-msg-file", ""]).expect_err("an empty path is rejected");

    // A value error, which the entry point renders through the formatter
    // (exit 1) instead of as clap usage text. Parsing fails before `run`, so
    // neither the file nor git is ever read.
    assert_eq!(err.kind(), clap::error::ErrorKind::ValueValidation);
    let invalid = err
        .source()
        .and_then(|source| source.downcast_ref::<crate::cli::InvalidOptionValue>())
        .expect("an InvalidOptionValue");
    assert_eq!(
        invalid.to_string(),
        "Expected a file path, got an empty value"
    );
}

// ---- empty range values follow JS truthiness (Rust-only coverage) ---------

#[test]
fn an_empty_from_falls_back_to_the_last_commit() {
    let git = MockGitClient::new();

    run_validate(&git, &["--from", ""]).expect("validates");

    assert_eq!(log_args(&git), vec![vec!["-1".to_owned()]]);
}

#[test]
fn an_empty_positional_range_falls_back_to_the_last_commit() {
    let git = MockGitClient::new();

    run_validate(&git, &[""]).expect("validates");

    assert_eq!(log_args(&git), vec![vec!["-1".to_owned()]]);
}

// ---- exit codes: hook mode treats warnings as advisory (TS v0.8.1) --------

#[test]
fn hook_mode_exits_0_on_warnings_only() {
    assert_eq!(resolve_exit_code(0, 1, true), EXIT_CODE_SUCCESS);
}

#[test]
fn hook_mode_exits_1_on_errors() {
    assert_eq!(resolve_exit_code(1, 1, true), EXIT_CODE_VALIDATION_ERROR);
}

#[test]
fn hook_mode_exits_0_when_clean() {
    assert_eq!(resolve_exit_code(0, 0, true), EXIT_CODE_SUCCESS);
}

#[test]
fn range_mode_still_exits_2_on_warnings_only() {
    assert_eq!(
        resolve_exit_code(0, 1, false),
        EXIT_CODE_VALIDATION_WARNINGS
    );
}

#[test]
fn range_mode_still_exits_1_on_errors() {
    assert_eq!(resolve_exit_code(1, 0, false), EXIT_CODE_VALIDATION_ERROR);
}

// ---- `[validation] strict` in hook mode (#112) ----------------------------

/// A message whose only issue is an over-long intent (a warning).
fn warning_only_message() -> String {
    format!("feat: {}\n\nLore-id: abcd1234\n", "x".repeat(80))
}

#[test]
fn exits_1_in_hook_mode_under_validation_strict_when_there_are_only_warnings() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("MSG");
    std::fs::write(&path, warning_only_message()).expect("write message");
    let git = MockGitClient::new();

    let (lenient, lenient_code) =
        run_validate_configured(&git, &["--commit-msg-file", path.to_str().unwrap()], false)
            .expect("validates");
    let (strict, strict_code) =
        run_validate_configured(&git, &["--commit-msg-file", path.to_str().unwrap()], true)
            .expect("validates");

    assert_eq!(lenient["summary"]["warnings"], 1);
    assert_eq!(lenient_code, EXIT_CODE_SUCCESS);
    assert_eq!(strict["summary"]["errors"], 1);
    assert_eq!(strict_code, EXIT_CODE_VALIDATION_ERROR);
}

#[test]
fn keeps_range_mode_exit_2_on_warnings_under_validation_strict_only_hook_mode_reads_it() {
    let git = MockGitClient::new();
    git.set_log_result(vec![raw_commit()
        .hash(&"f".repeat(40))
        .subject(&format!("feat: {}", "x".repeat(80)))
        .trailers("Lore-id: abcd1234")
        .build()]);

    let (result, code) = run_validate_configured(&git, &["--last", "1"], true).expect("validates");

    assert_eq!(result["summary"]["warnings"], 1);
    assert_eq!(code, EXIT_CODE_VALIDATION_WARNINGS);
}

#[test]
fn strips_carriage_returns_only_before_line_breaks_and_at_the_end() {
    assert_eq!(
        crate::util::js_text::strip_line_end_carriage_returns("a\r\r\nb\rc\r"),
        "a\nb\rc"
    );
}

#[test]
fn hook_mode_never_applies_the_empty_commit_rule_since_the_file_list_is_unknown() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("MSG");
    std::fs::write(&path, "feat: x\n\nLore-id: abcd1234\nConstraint: c\n").expect("write");
    let git = MockGitClient::new();

    let (result, _) =
        run_validate_with_exit_code(&git, &["--commit-msg-file", path.to_str().unwrap()])
            .expect("validates");

    assert_eq!(result["summary"]["warnings"], 0, "{result}");
}

#[test]
fn range_mode_applies_the_empty_commit_rule_to_a_commit_without_files() {
    let git = MockGitClient::new();
    git.set_log_result(vec![raw_commit()
        .hash(&"e".repeat(40))
        .trailers("Lore-id: abcd1234\nConstraint: c")
        .files(&[])
        .build()]);

    let (result, code) = run_validate_with_exit_code(&git, &["--last", "1"]).expect("validates");

    assert_eq!(
        result["results"][0]["issues"][0]["rule"],
        "empty-commit-trailers"
    );
    assert_eq!(code, EXIT_CODE_VALIDATION_WARNINGS);
}

// ---- hook mode with CRLF line endings --------------------------------------
// Port of `tests/unit/commands/validate-crlf.test.ts`: editors on Windows
// write CRLF; the trailer block used to go undetected, so a valid message
// failed with `[lore-id-present]` and blocked the commit. Real TrailerParser
// and Validator; git is never called in hook mode, and the message has no
// reference trailers, so the repository is never queried.
mod crlf {
    use super::*;

    const LF_MESSAGE: &str = "feat(hooks): validate a message written on Windows\n\
\n\
Body paragraph.\n\
\n\
Lore-id: abcd1234\n\
Constraint: Must accept CRLF\n\
Confidence: high\n";

    fn validate_file(content: &str) -> (Value, i32) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("MSG");
        std::fs::write(&path, content).expect("write message file");
        let git = MockGitClient::new();

        let result = run_validate_with_exit_code(
            &git,
            &["--commit-msg-file", path.to_str().expect("utf-8 path")],
        )
        .expect("validates");

        assert_eq!(git.log_call_count(), 0, "hook mode never runs git log");
        result
    }

    /// The validation result without `results[].commit` and `.date`, which
    /// hook mode fills with `(pending)` and the current time.
    fn without_time(mut result: Value) -> Value {
        for commit in result["results"].as_array_mut().expect("results") {
            commit.as_object_mut().expect("result").remove("date");
        }
        result
    }

    #[test]
    fn accepts_a_crlf_message_file_exactly_like_the_lf_one() {
        let (lf, lf_exit_code) = validate_file(LF_MESSAGE);
        let (crlf, crlf_exit_code) = validate_file(&LF_MESSAGE.replace('\n', "\r\n"));

        assert_eq!(lf["valid"], true);
        assert_eq!(without_time(crlf.clone()), without_time(lf));
        assert_eq!(crlf["results"][0]["lore_id"], "abcd1234");
        assert_eq!(lf_exit_code, EXIT_CODE_SUCCESS);
        assert_eq!(crlf_exit_code, EXIT_CODE_SUCCESS);
    }

    #[test]
    fn does_not_count_the_cr_in_the_intent_length() {
        let max_length = LoreConfig::default().validation.intent_max_length;
        let intent = format!("feat: {}", "x".repeat(max_length - "feat: ".len()));
        let message = format!("{intent}\r\n\r\nLore-id: abcd1234\r\n");

        let (result, _) = validate_file(&message);

        let rules: Vec<&Value> = result["results"][0]["issues"]
            .as_array()
            .expect("issues")
            .iter()
            .map(|issue| &issue["rule"])
            .collect();
        assert!(!rules.contains(&&Value::from("intent-length")), "{rules:?}");
    }

    fn intent_length_messages(result: &Value) -> Vec<&str> {
        result["results"][0]["issues"]
            .as_array()
            .expect("issues")
            .iter()
            .filter(|issue| issue["rule"] == "intent-length")
            .map(|issue| issue["message"].as_str().expect("message"))
            .collect()
    }

    fn max_length_intent() -> String {
        let max_length = LoreConfig::default().validation.intent_max_length;
        format!("feat: {}", "x".repeat(max_length - "feat: ".len()))
    }

    // Rust-only coverage: the subject is trimmed with JS `trim`, which removes
    // a byte-order mark (Windows editors write one) and keeps U+0085.

    #[test]
    fn does_not_count_a_leading_byte_order_mark_in_the_intent_length() {
        let message = format!(
            "\u{FEFF}{}\r\n\r\nLore-id: abcd1234\r\n",
            max_length_intent()
        );

        let (result, exit_code) = validate_file(&message);

        assert_eq!(intent_length_messages(&result), Vec::<&str>::new());
        assert_eq!(exit_code, EXIT_CODE_SUCCESS);
    }

    #[test]
    fn keeps_and_counts_a_trailing_next_line_character_like_js_trim() {
        let message = format!("{}\u{85}\n\nLore-id: abcd1234\n", max_length_intent());

        let (result, _) = validate_file(&message);

        assert_eq!(
            intent_length_messages(&result),
            vec!["Intent exceeds 72 characters (got 73)"]
        );
    }
}
