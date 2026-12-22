//! git log arguments for a `--follow-renames` query.

use crate::interfaces::git_client::{GitClient, HeadObjectType};
use crate::services::path_resolver::{
    unfollowable_target_error, PathResolver, UnfollowableTargetKind,
};
use crate::types::query::{QueryTarget, TargetType};
use crate::util::Result;

/// git log arguments for a `--follow-renames` query on `target`.
///
/// The path resolver rejects directories and globs it can recognise and
/// leaves a line range unchanged (`git -L` already follows renames). A file
/// target is then checked against HEAD: `src/services` (no trailing slash)
/// classifies as a file, and `git log --follow` on a directory silently
/// returns wrong results. A path HEAD does not have (deleted, or an earlier
/// name of a renamed file) is followed: that is what the flag is for.
pub fn resolve_follow_renames_args(
    target: &QueryTarget,
    path_resolver: &PathResolver,
    git: &dyn GitClient,
) -> Result<Vec<String>> {
    let git_log_args = path_resolver.to_follow_git_log_args(target)?;
    if target.target_type == TargetType::File
        && git.head_path_type(&target.file_path)? == Some(HeadObjectType::Tree)
    {
        return Err(unfollowable_target_error(
            &target.raw,
            UnfollowableTargetKind::Directory,
        ));
    }
    Ok(git_log_args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::MockGitClient;

    fn resolve(raw: &str, head: Option<HeadObjectType>) -> (Result<Vec<String>>, MockGitClient) {
        let git = MockGitClient::new();
        git.set_head_path_type(move |_| Ok(head));
        let resolver = PathResolver::new();
        let target = resolver.parse_target(raw);
        (resolve_follow_renames_args(&target, &resolver, &git), git)
    }

    #[test]
    fn follows_a_file_that_head_has() {
        let (args, _) = resolve("src/a.ts", Some(HeadObjectType::Blob));
        assert_eq!(args.unwrap(), vec!["--follow", "--", "src/a.ts"]);
    }

    #[test]
    fn follows_a_path_head_no_longer_has() {
        let (args, _) = resolve("src/old.ts", None);
        assert_eq!(args.unwrap(), vec!["--follow", "--", "src/old.ts"]);
    }

    #[test]
    fn rejects_a_directory_written_without_a_trailing_slash() {
        let (args, _) = resolve("src/services", Some(HeadObjectType::Tree));
        assert_eq!(
            args.unwrap_err().to_string(),
            "--follow-renames needs one file; \"src/services\" is a directory. git can only follow renames of a single file."
        );
    }

    #[test]
    fn rejects_a_glob_and_a_trailing_slash_directory_without_asking_head() {
        let (glob, git) = resolve("src/*.ts", None);
        assert!(glob
            .unwrap_err()
            .to_string()
            .contains("\"src/*.ts\" is a glob pattern."));
        assert!(git.calls().is_empty());

        let (dir, _) = resolve("src/", None);
        assert!(dir.unwrap_err().to_string().contains("is a directory."));
    }

    #[test]
    fn leaves_a_line_range_unchanged_without_asking_head() {
        let (args, git) = resolve("src/a.ts:3-4", Some(HeadObjectType::Tree));
        assert_eq!(args.unwrap(), vec!["-L", "3,4:src/a.ts"]);
        assert!(git.calls().is_empty());
    }
}
