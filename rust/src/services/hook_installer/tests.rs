use std::fs;
use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::*;
use crate::services::hook_script_generator::{BashHookScriptGenerator, LORE_MARKER};

struct Fixture {
    root: TempDir,
    generator: BashHookScriptGenerator,
    config: HooksConfig,
}

impl Fixture {
    fn new() -> Self {
        Fixture {
            root: tempfile::tempdir().expect("temp dir"),
            generator: BashHookScriptGenerator::new(),
            config: HooksConfig::default(),
        }
    }

    fn installer(&self) -> FsHookInstaller<'_> {
        FsHookInstaller::new(&self.generator, &self.config)
    }

    fn repo_root(&self) -> &Path {
        self.root.path()
    }

    fn hooks_dir(&self) -> PathBuf {
        self.repo_root().join(".git").join("hooks")
    }

    fn hook_path(&self) -> PathBuf {
        self.hooks_dir().join("commit-msg")
    }

    fn write_existing_hook(&self, content: &str) {
        fs::create_dir_all(self.hooks_dir()).unwrap();
        fs::write(self.hook_path(), content).unwrap();
    }

    fn hook_content(&self) -> String {
        fs::read_to_string(self.hook_path()).unwrap()
    }
}

#[cfg(unix)]
fn assert_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o755);
}

#[cfg(not(unix))]
fn assert_executable(path: &Path) {
    // Windows has no executable bit; the hook only needs to exist.
    assert!(path.is_file());
}

mod install {
    use super::*;

    #[test]
    fn installs_hook_when_no_existing_hook_exists() {
        let f = Fixture::new();

        let result = f.installer().install(f.repo_root(), false).unwrap();

        assert!(result.installed);
        assert_eq!(result.hook_path, f.hook_path());
        assert!(!result.already_installed);
        assert_eq!(result.backed_up, None);
        assert!(f.hooks_dir().is_dir());
        assert!(f.hook_content().contains(LORE_MARKER));
        assert_executable(&f.hook_path());
    }

    #[test]
    fn overwrites_existing_lore_managed_hook_silently() {
        let f = Fixture::new();
        f.write_existing_hook(&format!("#!/bin/bash\n{LORE_MARKER}\nold content"));

        let result = f.installer().install(f.repo_root(), false).unwrap();

        assert!(result.installed);
        assert!(result.already_installed);
        assert_eq!(result.backed_up, None);
        assert!(!f.hooks_dir().join("commit-msg.bak").exists());
        assert!(!f.hook_content().contains("old content"));
    }

    #[test]
    fn refuses_to_overwrite_non_lore_hook_without_force() {
        let f = Fixture::new();
        f.write_existing_hook("#!/bin/bash\nsome other hook");

        let result = f.installer().install(f.repo_root(), false).unwrap();

        assert!(!result.installed);
        assert!(!result.already_installed);
        assert_eq!(result.hook_path, f.hook_path());
        assert_eq!(f.hook_content(), "#!/bin/bash\nsome other hook");
    }

    #[test]
    fn backs_up_non_lore_hook_and_installs_with_force() {
        let f = Fixture::new();
        f.write_existing_hook("#!/bin/bash\nsome other hook");

        let result = f.installer().install(f.repo_root(), true).unwrap();

        let backup = f.hooks_dir().join("commit-msg.bak");
        assert!(result.installed);
        assert!(!result.already_installed);
        assert_eq!(result.backed_up, Some(backup.clone()));
        assert_eq!(
            fs::read_to_string(&backup).unwrap(),
            "#!/bin/bash\nsome other hook"
        );
        assert!(f.hook_content().contains(LORE_MARKER));
    }

    #[test]
    fn creates_git_hooks_directory_if_missing() {
        let f = Fixture::new();
        assert!(!f.hooks_dir().exists());

        f.installer().install(f.repo_root(), false).unwrap();

        assert!(f.hooks_dir().is_dir());
    }

    #[test]
    fn sets_executable_permission_on_hook_file() {
        let f = Fixture::new();

        f.installer().install(f.repo_root(), false).unwrap();

        assert_executable(&f.hook_path());
    }
}

mod uninstall {
    use super::*;

    #[test]
    fn removes_lore_managed_hook() {
        let f = Fixture::new();
        f.write_existing_hook(&format!("#!/bin/bash\n{LORE_MARKER}\ncontent"));

        let result = f.installer().uninstall(f.repo_root()).unwrap();

        assert!(result.removed);
        assert!(!result.not_lore_hook);
        assert_eq!(result.hook_path, f.hook_path());
        assert!(!f.hook_path().exists());
    }

    #[test]
    fn refuses_to_remove_non_lore_hook() {
        let f = Fixture::new();
        f.write_existing_hook("#!/bin/bash\nsome other hook");

        let result = f.installer().uninstall(f.repo_root()).unwrap();

        assert!(!result.removed);
        assert!(result.not_lore_hook);
        assert!(f.hook_path().exists());
    }

    #[test]
    fn handles_missing_hook_gracefully() {
        let f = Fixture::new();

        let result = f.installer().uninstall(f.repo_root()).unwrap();

        assert!(!result.removed);
        assert!(!result.not_lore_hook);
        assert_eq!(result.hook_path, f.hook_path());
    }
}

mod hook_path {
    use super::*;

    /// Compares the spelled-out path: `Path` equality compares components, so
    /// it would accept mixed separators.
    fn spelled(path: &Path) -> String {
        path.as_os_str().to_string_lossy().into_owned()
    }

    #[cfg(windows)]
    #[test]
    fn normalises_git_forward_slash_root_to_backslashes() {
        let hook_path = FsHookInstaller::hook_path(Path::new("C:/Users/me/repo"));

        assert_eq!(
            spelled(&hook_path),
            r"C:\Users\me\repo\.git\hooks\commit-msg"
        );
    }

    #[cfg(windows)]
    #[test]
    fn normalises_a_unc_root_including_its_prefix() {
        let hook_path = FsHookInstaller::hook_path(Path::new("//server/share/repo"));

        assert_eq!(
            spelled(&hook_path),
            r"\\server\share\repo\.git\hooks\commit-msg"
        );
    }

    #[cfg(windows)]
    #[test]
    fn backup_path_uses_backslashes() {
        let hook_path = FsHookInstaller::hook_path(Path::new("C:/Users/me/repo"));

        assert_eq!(
            spelled(&FsHookInstaller::backup_path(&hook_path)),
            r"C:\Users\me\repo\.git\hooks\commit-msg.bak"
        );
    }

    #[cfg(unix)]
    #[test]
    fn keeps_unix_root_unchanged() {
        let hook_path = FsHookInstaller::hook_path(Path::new("/home/me/repo"));

        assert_eq!(spelled(&hook_path), "/home/me/repo/.git/hooks/commit-msg");
    }

    #[test]
    fn spells_install_result_with_platform_separators_only() {
        let f = Fixture::new();
        let git_style_root = spelled(f.repo_root()).replace('\\', "/");

        let result = f
            .installer()
            .install(Path::new(&git_style_root), false)
            .unwrap();

        let expected = spelled(&f.hook_path());
        assert_eq!(spelled(&result.hook_path), expected);
    }
}

// ---- inspect -----------------------------------------------------------------

mod inspect {
    use super::*;

    fn current_script() -> String {
        BashHookScriptGenerator::new().generate_commit_msg_hook(&HooksConfig::default())
    }

    #[test]
    fn reports_absent_when_there_is_no_commit_msg_hook() {
        let f = Fixture::new();

        assert_eq!(f.installer().inspect(f.repo_root()), HookStatus::Absent);
    }

    #[test]
    fn reports_foreign_for_a_hook_without_the_lore_marker() {
        let f = Fixture::new();
        f.write_existing_hook("#!/bin/bash\nsome other hook");

        assert_eq!(f.installer().inspect(f.repo_root()), HookStatus::Foreign);
    }

    #[test]
    fn reports_current_for_the_exact_script_the_config_generates() {
        let f = Fixture::new();
        f.write_existing_hook(&current_script());

        assert_eq!(f.installer().inspect(f.repo_root()), HookStatus::Current);
    }

    #[test]
    fn reports_stale_for_a_lore_hook_from_another_cli_version() {
        let f = Fixture::new();
        f.write_existing_hook(&current_script().replace(
            "lore validate --commit-msg-file \"$COMMIT_MSG_FILE\"",
            "lore validate --commit-msg-file \"$COMMIT_MSG_FILE\" --legacy-flag",
        ));

        assert_eq!(f.installer().inspect(f.repo_root()), HookStatus::Stale);
    }

    #[test]
    fn reports_stale_when_the_hooks_config_changed_after_install() {
        let f = Fixture::new();
        f.write_existing_hook(&current_script());
        let reconfigured = HooksConfig {
            allow_fixup: false,
            ..HooksConfig::default()
        };

        let installer = FsHookInstaller::new(&f.generator, &reconfigured);

        assert_eq!(installer.inspect(f.repo_root()), HookStatus::Stale);
    }

    #[test]
    fn never_writes_renames_or_removes_the_hook() {
        let f = Fixture::new();
        let content = format!("#!/bin/bash\n{LORE_MARKER}\nold");
        f.write_existing_hook(&content);

        f.installer().inspect(f.repo_root());

        assert_eq!(f.hook_content(), content);
        let entries: Vec<_> = fs::read_dir(f.hooks_dir()).unwrap().collect();
        assert_eq!(entries.len(), 1, "no backup or temp file");
    }
}
