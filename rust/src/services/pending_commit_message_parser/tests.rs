//! Port of `tests/unit/services/pending-commit-message-parser.test.ts`. The
//! TS expectations were checked against git by committing the same files
//! and reading them back with `%s` / `%b` / `%(trailers)`.

use super::*;
use crate::services::atom_repository::AtomRepository;
use crate::services::validator::Validator;
use crate::test_support::{date, MockGitClient};
use crate::types::config::LoreConfig;

const PARSER: TrailerParser = TrailerParser;
const SCISSORS: &str = "------------------------ >8 ------------------------";

fn fixed_date() -> DateTime<Utc> {
    date("2026-12-21T00:00:00Z")
}

/// An editor was used: git leaves GIT_EDITOR as the user's editor (or unset).
fn editor() -> PendingMessageSettings {
    PendingMessageSettings::default()
}

/// `-m` / `-F` / `--no-edit`: git sets GIT_EDITOR=':' for the hook.
fn no_editor() -> PendingMessageSettings {
    PendingMessageSettings {
        git_editor: Some(":".to_owned()),
        ..PendingMessageSettings::default()
    }
}

fn with_comment_char(settings: PendingMessageSettings, c: &str) -> PendingMessageSettings {
    PendingMessageSettings {
        comment_char: Some(c.to_owned()),
        ..settings
    }
}

fn with_cleanup(settings: PendingMessageSettings, mode: &str) -> PendingMessageSettings {
    PendingMessageSettings {
        cleanup_mode: Some(mode.to_owned()),
        ..settings
    }
}

fn parse(content: &str, settings: &PendingMessageSettings) -> RawCommit {
    PendingCommitMessageParser::new(&PARSER).parse_at(content, settings, fixed_date())
}

fn git_template(c: &str) -> String {
    [
        String::new(),
        format!("{c} Please enter the commit message for your changes. Lines starting"),
        format!("{c} with '{c}' will be ignored, and an empty message aborts the commit."),
        c.to_owned(),
        format!("{c} On branch main"),
        format!("{c} Changes to be committed:"),
        format!("{c}\tmodified:   f"),
        c.to_owned(),
        String::new(),
    ]
    .join("\n")
}

fn verbose_tail(c: &str) -> String {
    [
        format!("{c} {SCISSORS}"),
        format!("{c} Do not modify or remove the line above."),
        format!("{c} Everything below it will be ignored."),
        "diff --git a/f b/f".to_owned(),
        "--- a/f".to_owned(),
        "+++ b/f".to_owned(),
        "@@ -1 +1 @@".to_owned(),
        "-Lore-id: 11111111".to_owned(),
        "+Confidence: bogus".to_owned(),
        String::new(),
    ]
    .join("\n")
}

fn rules_for(content: &str, settings: &PendingMessageSettings) -> Vec<String> {
    let git = MockGitClient::new();
    let repo = AtomRepository::new(&git, &PARSER, vec![]);
    let config = LoreConfig::default();
    let validator = Validator::new(&PARSER, &repo, &config);
    let results = validator
        .validate(&[parse(content, settings)])
        .expect("validates");
    results[0].issues.iter().map(|i| i.rule.clone()).collect()
}

// ---- RawCommit shape ---------------------------------------------------------

#[test]
fn produces_a_pending_raw_commit_split_like_s_b_and_trailers() {
    let commit = parse(
        "feat: x\n\nBody line.\n\nLore-id: abcd1234\nConfidence: high\n",
        &no_editor(),
    );
    assert_eq!(
        commit,
        RawCommit {
            hash: "(pending)".to_owned(),
            date: "2026-12-21T00:00:00.000Z".to_owned(),
            author: String::new(),
            subject: "feat: x".to_owned(),
            body: "Body line.\n\nLore-id: abcd1234\nConfidence: high".to_owned(),
            trailers: "Lore-id: abcd1234\nConfidence: high".to_owned(),
            files_changed: Vec::new(),
            is_merge: false,
        }
    );
}

#[test]
fn joins_a_multi_line_first_paragraph_into_one_subject() {
    let commit = parse(
        "feat: first\nsecond line  \n\nLore-id: abcd1234\n",
        &no_editor(),
    );
    assert_eq!(commit.subject, "feat: first second line");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn returns_an_empty_subject_and_body_for_an_empty_file() {
    let commit = parse("\n\n", &editor());
    assert_eq!(commit.subject, "");
    assert_eq!(commit.body, "");
    assert_eq!(commit.trailers, "");
}

#[test]
fn treats_crlf_like_lf() {
    let commit = parse("feat: x\r\n\r\nLore-id: abcd1234\r\n", &editor());
    assert_eq!(commit.subject, "feat: x");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

// ---- comment lines -----------------------------------------------------------

#[test]
fn strips_hash_lines_when_an_editor_was_used() {
    let commit = parse(
        &format!("feat: x\n\nLore-id: abcd1234\n{}", git_template("#")),
        &editor(),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn strips_only_lines_that_start_with_the_comment_char() {
    let commit = parse("feat: x\n\nbody\n  # indented\n# gone\n", &editor());
    assert_eq!(commit.body, "body\n  # indented");
}

#[test]
fn honours_core_comment_char_semicolon_and_keeps_hash_lines() {
    let commit = parse(
        &format!(
            "feat: x\n\n# kept\n\nLore-id: abcd1234\n{}",
            git_template(";")
        ),
        &with_comment_char(editor(), ";"),
    );
    assert_eq!(commit.body, "# kept\n\nLore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn keeps_hash_lines_for_m_but_skips_them_when_finding_trailers() {
    let commit = parse("feat: m\n\n# note\nLore-id: abcd1234\n", &no_editor());
    assert_eq!(commit.body, "# note\nLore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn strips_comments_for_m_under_cleanup_strip() {
    let commit = parse(
        "feat: m\n\n# note\n\nLore-id: abcd1234\n",
        &with_cleanup(no_editor(), "strip"),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
}

#[test]
fn keeps_the_template_under_cleanup_whitespace_and_finds_trailers_above_it() {
    let commit = parse(
        &format!("feat: x\n\nLore-id: abcd1234\n{}", git_template("#")),
        &with_cleanup(editor(), "whitespace"),
    );
    assert!(commit.body.contains("# On branch main"));
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn treats_an_unknown_cleanup_value_as_the_default_mode() {
    let commit = parse(
        &format!("feat: x\n\nLore-id: abcd1234\n{}", git_template("#")),
        &with_cleanup(editor(), "bogus"),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
}

// ---- scissors line (git commit -v) -------------------------------------------

#[test]
fn drops_the_scissors_line_and_the_diff_below_it() {
    let commit = parse(
        &format!(
            "feat: x\n\nLore-id: abcd1234\n{}{}",
            git_template("#"),
            verbose_tail("#")
        ),
        &editor(),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn cuts_at_the_scissors_line_under_cleanup_scissors_but_keeps_comments_above() {
    let commit = parse(
        &format!(
            "feat: x\n\n# kept\n\nLore-id: abcd1234\n\n{}",
            verbose_tail("#")
        ),
        &with_cleanup(editor(), "scissors"),
    );
    assert_eq!(commit.body, "# kept\n\nLore-id: abcd1234");
}

#[test]
fn cuts_at_the_scissors_line_written_with_the_configured_comment_char() {
    let commit = parse(
        &format!(
            "feat: x\n\nLore-id: abcd1234\n{}{}",
            git_template(";"),
            verbose_tail(";")
        ),
        &with_comment_char(editor(), ";"),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
}

#[test]
fn cuts_and_strips_comments_with_git_editor_colon_too() {
    let commit = parse(
        &format!(
            "feat: x\n\nLore-id: abcd1234\n{}{}",
            git_template("#"),
            verbose_tail("#")
        ),
        &no_editor(),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn does_not_cut_at_a_crlf_scissors_line() {
    let crlf = format!(
        "feat: x\n\nLore-id: abcd1234\n{}{}",
        git_template("#"),
        verbose_tail("#")
    )
    .replace('\n', "\r\n");
    let commit = parse(&crlf, &editor());
    assert!(commit.body.contains("diff --git a/f b/f"));
    assert_eq!(commit.trailers, "");
}

#[test]
fn keeps_a_scissors_line_in_a_m_message() {
    let commit = parse(&format!("feat: x\n\n# {SCISSORS}\nafter\n"), &no_editor());
    assert_eq!(commit.body, format!("# {SCISSORS}\nafter"));
}

// ---- core.commentChar=auto ---------------------------------------------------

#[test]
fn auto_takes_the_comment_char_from_the_scissors_line() {
    let commit = parse(
        &format!(
            "feat: x\n\nLore-id: abcd1234\n{}{}",
            git_template(";"),
            verbose_tail(";")
        ),
        &with_comment_char(editor(), "auto"),
    );
    assert_eq!(commit.body, "Lore-id: abcd1234");
}

#[test]
fn auto_takes_the_comment_char_from_the_template_without_a_scissors_line() {
    let commit = parse(
        &format!(
            "feat: x\n\n# kept\n\nLore-id: abcd1234\n{}",
            git_template(";")
        ),
        &with_comment_char(editor(), "auto"),
    );
    assert_eq!(commit.body, "# kept\n\nLore-id: abcd1234");
}

#[test]
fn auto_strips_nothing_without_an_editor() {
    let settings = with_cleanup(with_comment_char(no_editor(), "auto"), "strip");
    let commit = parse("feat: x\n\n# kept\n\nLore-id: abcd1234\n", &settings);
    assert_eq!(commit.body, "# kept\n\nLore-id: abcd1234");
}

// ---- whitespace cleanup ------------------------------------------------------

#[test]
fn strips_trailing_whitespace_collapses_blanks_and_trims_the_ends() {
    let commit = parse(
        "\n\nfeat: x  \n\n\n\nbody \t\n   \n\n\nLore-id: abcd1234   \n\n",
        &editor(),
    );
    assert_eq!(commit.subject, "feat: x");
    assert_eq!(commit.body, "body\n\nLore-id: abcd1234");
}

#[test]
fn collapses_the_blank_lines_around_a_stripped_comment_block() {
    let commit = parse(
        "feat: x\n\nbody\n\n# comment\n\nLore-id: abcd1234\n",
        &editor(),
    );
    assert_eq!(commit.body, "body\n\nLore-id: abcd1234");
}

#[test]
fn leaves_the_message_alone_under_cleanup_verbatim_apart_from_trimming() {
    let commit = parse(
        "feat: x\n\n\n# kept\nbody  \n\nLore-id: abcd1234\n",
        &with_cleanup(editor(), "verbatim"),
    );
    assert_eq!(commit.subject, "feat: x");
    assert_eq!(commit.body, "# kept\nbody  \n\nLore-id: abcd1234");
    assert_eq!(commit.trailers, "Lore-id: abcd1234");
}

#[test]
fn never_treats_vertical_tab_or_form_feed_as_git_whitespace() {
    let commit = parse("feat: x\n\nbody\x0b \nnext\x0c\t\n", &editor());
    assert_eq!(commit.body, "body\x0b\nnext");
}

// ---- subject is never a trailer (agrees with range mode) ---------------------

#[test]
fn counts_a_subject_only_message_as_one_line_with_no_trailers() {
    let commit = parse("feat: subject only\n", &editor());
    assert_eq!(commit.body, "");
    assert_eq!(commit.trailers, "");
    assert_eq!(
        rules_for("feat: subject only\n", &no_editor()),
        vec!["lore-id-present"]
    );
}

#[test]
fn does_not_report_invalid_enum_for_a_confidence_subject() {
    assert_eq!(
        rules_for("Confidence: bogus\n", &no_editor()),
        vec!["lore-id-present"]
    );
}

#[test]
fn reports_lore_id_present_for_a_subject_only_lore_id() {
    assert_eq!(
        rules_for("Lore-id: deadbeef\n", &no_editor()),
        vec!["lore-id-present"]
    );
}

#[test]
fn reports_lore_id_present_when_the_lore_id_line_has_no_blank_line_before_it() {
    let commit = parse("feat: x\nLore-id: abcd1234\n", &no_editor());
    assert_eq!(commit.subject, "feat: x Lore-id: abcd1234");
    assert_eq!(
        rules_for("feat: x\nLore-id: abcd1234\n", &no_editor()),
        vec!["lore-id-present"]
    );
}

#[test]
fn counts_the_cleaned_message_for_message_length_not_the_template() {
    let long_template = (0..60)
        .map(|i| format!("# template line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(rules_for(
        &format!("feat: x\n\nLore-id: abcd1234\n{long_template}\n"),
        &editor()
    )
    .is_empty());
}
