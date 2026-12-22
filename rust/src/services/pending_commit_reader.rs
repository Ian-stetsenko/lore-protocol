//! Reads the commit-msg hook's message file and the git settings that decide
//! how git cleans it up, and returns the commit git will create (#122).
//!
//! Information Expert: owns which git settings matter to the cleanup.
//! Depends on the [`GitConfigReader`] port; `GIT_EDITOR` arrives as a value.

use std::fs;
use std::path::Path;

use crate::interfaces::git_client::RawCommit;
use crate::interfaces::git_config_reader::GitConfigReader;
use crate::util::Result;

use super::pending_commit_message_parser::{PendingCommitMessageParser, PendingMessageSettings};

/// git 2.45+ multi-character comment prefix; takes precedence over
/// `core.commentChar` here.
const COMMENT_STRING_KEY: &str = "core.commentString";
const COMMENT_CHAR_KEY: &str = "core.commentChar";
const CLEANUP_MODE_KEY: &str = "commit.cleanup";

pub struct PendingCommitReader<'a> {
    config_reader: &'a dyn GitConfigReader,
    parser: PendingCommitMessageParser<'a>,
    /// `GIT_EDITOR` as the hook sees it (`:` when git opened no editor).
    git_editor: Option<String>,
}

impl<'a> PendingCommitReader<'a> {
    pub fn new(
        config_reader: &'a dyn GitConfigReader,
        parser: PendingCommitMessageParser<'a>,
        git_editor: Option<String>,
    ) -> Self {
        PendingCommitReader {
            config_reader,
            parser,
            git_editor,
        }
    }

    /// The pending commit in `commit_msg_file`, as git will store it.
    pub fn read(&self, commit_msg_file: &Path) -> Result<RawCommit> {
        let content = fs::read_to_string(commit_msg_file)?;
        let settings = self.settings()?;
        Ok(self.parser.parse(&content, &settings))
    }

    /// The cleanup settings git will apply to the message.
    pub fn settings(&self) -> Result<PendingMessageSettings> {
        let comment_string = self.config_reader.config(COMMENT_STRING_KEY)?;
        let comment_char = self.config_reader.config(COMMENT_CHAR_KEY)?;
        Ok(PendingMessageSettings {
            comment_char: comment_string.or(comment_char),
            cleanup_mode: self.config_reader.config(CLEANUP_MODE_KEY)?,
            git_editor: self.git_editor.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::services::trailer_parser::TrailerParser;

    struct MapConfig(HashMap<&'static str, &'static str>);

    impl GitConfigReader for MapConfig {
        fn config(&self, key: &str) -> Result<Option<String>> {
            Ok(self.0.get(key).map(|v| (*v).to_owned()))
        }
    }

    const PARSER: TrailerParser = TrailerParser;

    fn settings_with(
        config: &[(&'static str, &'static str)],
        git_editor: Option<&str>,
    ) -> PendingMessageSettings {
        let config = MapConfig(config.iter().copied().collect());
        PendingCommitReader::new(
            &config,
            PendingCommitMessageParser::new(&PARSER),
            git_editor.map(str::to_owned),
        )
        .settings()
        .expect("settings")
    }

    #[test]
    fn passes_commit_cleanup_and_git_editor() {
        assert_eq!(
            settings_with(&[("commit.cleanup", "strip")], Some(":")),
            PendingMessageSettings {
                comment_char: None,
                cleanup_mode: Some("strip".to_owned()),
                git_editor: Some(":".to_owned()),
            }
        );
    }

    #[test]
    fn uses_core_comment_char_when_core_comment_string_is_not_set() {
        let settings = settings_with(&[("core.commentChar", ";")], None);
        assert_eq!(settings.comment_char.as_deref(), Some(";"));
        assert_eq!(settings.git_editor, None);
    }

    #[test]
    fn prefers_core_comment_string_over_core_comment_char() {
        let settings = settings_with(
            &[("core.commentString", "//"), ("core.commentChar", ";")],
            None,
        );
        assert_eq!(settings.comment_char.as_deref(), Some("//"));
    }

    #[test]
    fn reads_the_message_file_and_parses_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("COMMIT_EDITMSG");
        fs::write(&path, "feat: x\n\n# note\n\nLore-id: abcd1234\n").expect("write");
        let config = MapConfig(HashMap::new());
        let reader =
            PendingCommitReader::new(&config, PendingCommitMessageParser::new(&PARSER), None);

        let commit = reader.read(&path).expect("reads");

        assert_eq!(commit.subject, "feat: x");
        assert_eq!(commit.body, "Lore-id: abcd1234");
        assert_eq!(commit.trailers, "Lore-id: abcd1234");
    }
}
