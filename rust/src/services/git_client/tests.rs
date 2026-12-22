use super::*;

const HASH_A: &str = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const HASH_B: &str = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";
const HASH_C: &str = "c3d4e5f60718293a4b5c6d7e8f9012345678a1b2";

mod parse_log_output {
    use super::*;

    fn record(hash: &str, subject: &str, body: &str, trailers: &str) -> String {
        format!(
            "{hash}\x1F2025-01-15T10:00:00+00:00\x1Falice@example.com\x1F{subject}\x1F{body}\x1F{trailers}\x1E"
        )
    }

    #[test]
    fn returns_empty_for_blank_output() {
        assert!(ProcessGitClient::parse_log_output("").is_empty());
        assert!(ProcessGitClient::parse_log_output("  \n").is_empty());
    }

    #[test]
    fn parses_a_single_formatted_record() {
        let out = record(
            HASH_A,
            "feat(auth): add login flow",
            "Longer explanation.\n",
            "Lore-id: a1b2c3d4\nConfidence: high\n",
        );
        let commits = ProcessGitClient::parse_log_output(&out);

        assert_eq!(commits.len(), 1);
        let c = &commits[0];
        assert_eq!(c.hash, HASH_A);
        assert_eq!(c.date, "2025-01-15T10:00:00+00:00");
        assert_eq!(c.author, "alice@example.com");
        assert_eq!(c.subject, "feat(auth): add login flow");
        assert_eq!(c.body, "Longer explanation.");
        assert_eq!(c.trailers, "Lore-id: a1b2c3d4\nConfidence: high");
        assert!(c.files_changed.is_empty());
    }

    #[test]
    fn parses_multiple_records_separated_by_newlines() {
        let out = format!(
            "{}\n{}\n",
            record(HASH_A, "first", "", "Lore-id: aaaa1111"),
            record(HASH_B, "second", "body", "")
        );
        let commits = ProcessGitClient::parse_log_output(&out);

        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].hash, HASH_A);
        assert_eq!(commits[0].trailers, "Lore-id: aaaa1111");
        assert_eq!(commits[1].hash, HASH_B);
        assert_eq!(commits[1].body, "body");
        assert_eq!(commits[1].trailers, "");
    }

    #[test]
    fn marks_a_record_with_more_than_one_parent_as_a_merge() {
        let out = format!(
            "{}\x1F{HASH_B} {HASH_C}\x1E\n{}\x1F{HASH_C}\x1E",
            record(HASH_A, "merge", "", "").trim_end_matches('\x1E'),
            record(HASH_B, "plain", "", "").trim_end_matches('\x1E'),
        );
        let commits = ProcessGitClient::parse_log_output(&out);

        assert!(commits[0].is_merge);
        assert!(!commits[1].is_merge);
    }

    #[test]
    fn skips_records_with_too_few_fields() {
        let out = format!(
            "{HASH_A}\x1Fonly\x1Ftwo\x1E{}",
            record(HASH_B, "ok", "", "")
        );
        let commits = ProcessGitClient::parse_log_output(&out);

        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].hash, HASH_B);
    }
}

mod follow_args {
    use super::*;

    fn owned(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn moves_commit_filters_to_the_hash_pass_and_keeps_the_walk_and_pathspec() {
        let query = split_follow_args(&owned(&[
            "--extended-regexp",
            "--grep=^Lore-id:",
            "--author=dev",
            "--since=2024-01-01",
            "--follow",
            "--max-count=5",
            "--",
            "src/a.ts",
        ]));

        assert_eq!(
            query.walk_args,
            owned(&["--since=2024-01-01", "--follow", "--", "src/a.ts"])
        );
        assert_eq!(
            query.filter_args,
            owned(&["--extended-regexp", "--grep=^Lore-id:", "--author=dev"])
        );
        assert_eq!(query.max_count, Some(5));
    }

    #[test]
    fn reads_every_max_count_spelling() {
        for args in [
            owned(&["-n", "3", "--follow"]),
            owned(&["-n3", "--follow"]),
            owned(&["--max-count=3", "--follow"]),
        ] {
            let query = split_follow_args(&args);
            assert_eq!(query.max_count, Some(3), "{args:?}");
            assert_eq!(query.walk_args, owned(&["--follow"]), "{args:?}");
        }
        let trailing = split_follow_args(&owned(&["--follow", "-n"]));
        assert_eq!(trailing.max_count, None);
        assert_eq!(trailing.walk_args, owned(&["--follow", "-n"]));
    }

    #[test]
    fn has_git_flag_ignores_the_pathspec_and_matches_stuck_values() {
        assert!(has_git_flag(&owned(&["--follow", "--", "a"]), "--follow"));
        assert!(!has_git_flag(&owned(&["--", "--follow"]), "--follow"));
        assert!(has_git_flag(&owned(&["-L1,2:a.ts"]), "-L"));
        assert!(has_git_flag(&owned(&["--max-count=1"]), "--max-count"));
        assert!(!has_git_flag(&owned(&["--followx"]), "--follow"));
    }
}

mod parse_blame_output {
    use super::*;

    fn sample() -> String {
        format!(
            "{HASH_A} 1 1 2\n\
             author Alice Example\n\
             author-mail <alice@example.com>\n\
             author-time 1736935200\n\
             author-tz +0000\n\
             committer Alice Example\n\
             committer-mail <alice@example.com>\n\
             committer-time 1736935200\n\
             committer-tz +0000\n\
             summary feat(auth): add login flow\n\
             filename src/auth.ts\n\
             \texport function login() {{\n\
             {HASH_A} 2 2\n\
             \t  return true;\n\
             {HASH_B} 7 3 1\n\
             author Bob\n\
             author-mail <bob@example.com>\n\
             summary chore: tidy\n\
             previous {HASH_A} src/auth.ts\n\
             filename src/auth.ts\n\
             \t}}\n"
        )
    }

    #[test]
    fn returns_empty_for_blank_output() {
        assert!(ProcessGitClient::parse_blame_output("").is_empty());
        assert!(ProcessGitClient::parse_blame_output("\n\n").is_empty());
    }

    #[test]
    fn pairs_each_header_with_its_tab_prefixed_content_line() {
        let lines = ProcessGitClient::parse_blame_output(&sample());

        assert_eq!(
            lines,
            vec![
                BlameLine {
                    commit_hash: HASH_A.to_owned(),
                    line_number: 1,
                    content: "export function login() {".to_owned(),
                },
                BlameLine {
                    commit_hash: HASH_A.to_owned(),
                    line_number: 2,
                    content: "  return true;".to_owned(),
                },
                BlameLine {
                    commit_hash: HASH_B.to_owned(),
                    line_number: 3,
                    content: "}".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn uses_the_final_line_number_not_the_original_one() {
        let out = format!("{HASH_C} 40 12 1\nfilename f\n\tx\n");
        let lines = ProcessGitClient::parse_blame_output(&out);

        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].line_number, 12);
    }

    #[test]
    fn ignores_content_lines_without_a_preceding_header() {
        let out = "\torphan line\nauthor Nobody\n";
        assert!(ProcessGitClient::parse_blame_output(out).is_empty());
    }
}

mod parse_files_changed_output {
    use super::*;

    #[test]
    fn returns_empty_map_for_blank_output() {
        assert!(ProcessGitClient::parse_files_changed_output("").is_empty());
    }

    #[test]
    fn maps_each_hash_to_its_nul_terminated_file_list() {
        let out = format!("\x1E{HASH_A}\0\nsrc/auth.ts\0src/index.ts\0\x1E{HASH_B}\0\nREADME.md\0");
        let map = ProcessGitClient::parse_files_changed_output(&out);

        assert_eq!(map.len(), 2);
        assert_eq!(
            map[HASH_A],
            vec!["src/auth.ts".to_owned(), "src/index.ts".to_owned()]
        );
        assert_eq!(map[HASH_B], vec!["README.md".to_owned()]);
    }

    #[test]
    fn records_merge_commits_with_no_diff_as_empty_lists() {
        let out = format!("\x1E{HASH_A}\0\x1E{HASH_B}\0\nsrc/a.ts\0");
        let map = ProcessGitClient::parse_files_changed_output(&out);

        assert_eq!(map[HASH_A], Vec::<String>::new());
        assert_eq!(map[HASH_B], vec!["src/a.ts".to_owned()]);
    }

    #[test]
    fn keeps_paths_with_newlines_tabs_and_non_ascii_bytes_verbatim() {
        let out = format!("\x1E{HASH_C}\0\nline\nbreak.ts\0tab\there.ts\0caf\u{e9}.ts\0");
        let map = ProcessGitClient::parse_files_changed_output(&out);

        assert_eq!(
            map[HASH_C],
            vec![
                "line\nbreak.ts".to_owned(),
                "tab\there.ts".to_owned(),
                "caf\u{e9}.ts".to_owned()
            ]
        );
    }
}

mod log_args {
    use super::*;

    #[test]
    fn lore_only_args_are_a_single_extended_regexp_grep() {
        assert_eq!(LORE_ONLY_ARGS[0], "--extended-regexp");
        assert!(LORE_ONLY_ARGS[1].starts_with("--grep=^Lore-id:"));
    }

    #[test]
    fn log_format_uses_hex_escaped_separators() {
        assert!(LOG_FORMAT.contains("%x1F"));
        assert!(LOG_FORMAT.ends_with("%x1E"));
        assert_eq!(LOG_FORMAT.matches("%x1F").count(), 6);
    }

    fn owned(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn scope_prepends_an_all_match_case_insensitive_grep_before_the_lore_id_grep_and_args() {
        let args = ProcessGitClient::effective_log_args(
            &owned(&["--author=dev", "--max-count=5"]),
            &LogOptions::lore_only_in_scope("a.b"),
        );

        assert_eq!(
            args,
            owned(&[
                "--all-match",
                "--extended-regexp",
                "--regexp-ignore-case",
                "--grep=\\(a\\.b\\)",
                "--extended-regexp",
                "--grep=^Lore-id:[[:space:]]*[0-9a-f]{8}",
                "--author=dev",
                "--max-count=5",
            ])
        );
    }

    #[test]
    fn supersedes_only_prepends_an_all_match_supersedes_grep_before_the_lore_id_grep() {
        let args =
            ProcessGitClient::effective_log_args(&owned(&["-5"]), &LogOptions::SUPERSEDING_ONLY);

        assert_eq!(
            args,
            owned(&[
                "--all-match",
                "--extended-regexp",
                "--grep=^Supersedes[[:space:]]*:",
                "--extended-regexp",
                "--grep=^Lore-id:[[:space:]]*[0-9a-f]{8}",
                "-5",
            ])
        );
    }

    #[test]
    fn without_scope_the_args_are_unchanged() {
        let args = ProcessGitClient::effective_log_args(&owned(&["-1"]), &LogOptions::default());
        assert_eq!(args, owned(&["-1"]));

        let empty_scope = LogOptions {
            scope: Some(String::new()),
            ..LogOptions::default()
        };
        assert_eq!(
            ProcessGitClient::effective_log_args(&owned(&["-1"]), &empty_scope),
            owned(&["-1"])
        );
    }

    #[test]
    fn escape_ere_escapes_exactly_the_posix_ere_metacharacters() {
        assert_eq!(
            escape_ere(".^$*+?()[]{}|\\"),
            "\\.\\^\\$\\*\\+\\?\\(\\)\\[\\]\\{\\}\\|\\\\"
        );
        assert_eq!(escape_ere("api-v2_core/x"), "api-v2_core/x");
    }
}
