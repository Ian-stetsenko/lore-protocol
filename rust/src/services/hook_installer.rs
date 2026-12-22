//! Installs and uninstalls Lore-managed git hooks on the filesystem.
//!
//! Script generation is delegated to a [`HookScriptGenerator`]; this type only
//! manages the hook file itself.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use crate::interfaces::hook_installer::{
    HookInstallResult, HookInstaller, HookScriptGenerator, HookStatus, HookUninstallResult,
};
use crate::types::config::HooksConfig;
use crate::util::Result;

use super::hook_script_generator::LORE_MARKER;

/// Filesystem-backed [`HookInstaller`] for `.git/hooks/commit-msg`.
pub struct FsHookInstaller<'a> {
    generator: &'a dyn HookScriptGenerator,
    hooks_config: &'a HooksConfig,
}

impl<'a> FsHookInstaller<'a> {
    pub fn new(generator: &'a dyn HookScriptGenerator, hooks_config: &'a HooksConfig) -> Self {
        FsHookInstaller {
            generator,
            hooks_config,
        }
    }

    /// `<repo_root>/.git/hooks`, spelled the way Node's `path.join` spells it.
    ///
    /// git reports the repo root with forward slashes on Windows
    /// (`C:/Users/me/repo`, `//server/share/repo`). Collecting the components
    /// re-joins the path with the platform separator and drops redundant
    /// ones; a Windows prefix keeps its own spelling, so its slashes are
    /// converted too. The result is `C:\Users\me\repo\.git\hooks` or
    /// `\\server\share\repo\.git\hooks`, never a mix. Unix paths are
    /// unchanged.
    fn hooks_dir(repo_root: &Path) -> PathBuf {
        let mut hooks_dir: PathBuf = repo_root.components().collect();
        hooks_dir.push(".git");
        hooks_dir.push("hooks");
        with_platform_separators(hooks_dir)
    }

    fn hook_path(repo_root: &Path) -> PathBuf {
        Self::hooks_dir(repo_root).join("commit-msg")
    }

    /// `<hook_path>.bak`.
    fn backup_path(hook_path: &Path) -> PathBuf {
        let mut backup: OsString = hook_path.as_os_str().to_owned();
        backup.push(".bak");
        PathBuf::from(backup)
    }

    fn generate_script(&self) -> String {
        self.generator.generate_commit_msg_hook(self.hooks_config)
    }

    fn write_hook(&self, hook_path: &Path) -> Result<()> {
        fs::write(hook_path, self.generate_script())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(hook_path, fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    }

    fn is_lore_hook(content: &str) -> bool {
        content.contains(LORE_MARKER)
    }
}

/// Every `/` as `\`, as `path.win32.normalize` does. Works on the UTF-16
/// units, so a path that is not valid Unicode survives unchanged otherwise.
#[cfg(windows)]
fn with_platform_separators(path: PathBuf) -> PathBuf {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    const SLASH: u16 = b'/' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    let units: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .map(|unit| if unit == SLASH { BACKSLASH } else { unit })
        .collect();
    PathBuf::from(OsString::from_wide(&units))
}

/// `/` is the only separator outside Windows.
#[cfg(not(windows))]
fn with_platform_separators(path: PathBuf) -> PathBuf {
    path
}

impl HookInstaller for FsHookInstaller<'_> {
    fn install(&self, repo_root: &Path, force: bool) -> Result<HookInstallResult> {
        let hooks_dir = Self::hooks_dir(repo_root);
        let hook_path = Self::hook_path(repo_root);

        fs::create_dir_all(&hooks_dir)?;

        // Any read failure (missing, unreadable, not UTF-8) counts as "no existing hook".
        let existing_content: Option<String> = fs::read_to_string(&hook_path).ok();

        if let Some(existing) = &existing_content {
            if Self::is_lore_hook(existing) {
                // Lore-managed hook: overwrite silently (upgrade).
            } else if !force {
                // Non-Lore hook exists, no --force: refuse.
                return Ok(HookInstallResult {
                    installed: false,
                    hook_path,
                    backed_up: None,
                    already_installed: false,
                });
            } else {
                // Non-Lore hook exists with --force: back up then install.
                let backup_path = Self::backup_path(&hook_path);
                fs::rename(&hook_path, &backup_path)?;
                self.write_hook(&hook_path)?;
                return Ok(HookInstallResult {
                    installed: true,
                    hook_path,
                    backed_up: Some(backup_path),
                    already_installed: false,
                });
            }
        }

        self.write_hook(&hook_path)?;
        Ok(HookInstallResult {
            installed: true,
            hook_path,
            backed_up: None,
            already_installed: existing_content
                .as_deref()
                .map(Self::is_lore_hook)
                .unwrap_or(false),
        })
    }

    fn uninstall(&self, repo_root: &Path) -> Result<HookUninstallResult> {
        let hook_path = Self::hook_path(repo_root);

        let Ok(content) = fs::read_to_string(&hook_path) else {
            return Ok(HookUninstallResult {
                removed: false,
                hook_path,
                not_lore_hook: false,
            });
        };

        if !Self::is_lore_hook(&content) {
            return Ok(HookUninstallResult {
                removed: false,
                hook_path,
                not_lore_hook: true,
            });
        }

        fs::remove_file(&hook_path)?;
        Ok(HookUninstallResult {
            removed: true,
            hook_path,
            not_lore_hook: false,
        })
    }

    fn inspect(&self, repo_root: &Path) -> HookStatus {
        // Any read failure counts as no hook. Invalid UTF-8 is decoded
        // lossily, as Node's `readFile(..., 'utf-8')` does.
        let Ok(bytes) = fs::read(Self::hook_path(repo_root)) else {
            return HookStatus::Absent;
        };
        let content = String::from_utf8_lossy(&bytes);
        if !Self::is_lore_hook(&content) {
            HookStatus::Foreign
        } else if content == self.generate_script() {
            HookStatus::Current
        } else {
            HookStatus::Stale
        }
    }
}

#[cfg(test)]
mod tests;
