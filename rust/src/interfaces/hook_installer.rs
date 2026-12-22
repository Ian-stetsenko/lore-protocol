//! Ports for git hook generation and installation.

use std::path::{Path, PathBuf};

use crate::types::config::HooksConfig;
use crate::util::Result;

pub trait HookScriptGenerator {
    fn generate_commit_msg_hook(&self, config: &HooksConfig) -> String;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookInstallResult {
    pub installed: bool,
    pub hook_path: PathBuf,
    pub backed_up: Option<PathBuf>,
    pub already_installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookUninstallResult {
    pub removed: bool,
    pub hook_path: PathBuf,
    pub not_lore_hook: bool,
}

/// State of the commit-msg hook relative to what `lore hooks install` would
/// write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookStatus {
    /// No commit-msg hook.
    Absent,
    /// A hook not managed by Lore.
    Foreign,
    /// A Lore hook identical to the one the current config generates.
    Current,
    /// A Lore hook that differs (older CLI or changed `[hooks]` config).
    Stale,
}

pub trait HookInstaller {
    fn install(&self, repo_root: &Path, force: bool) -> Result<HookInstallResult>;
    fn uninstall(&self, repo_root: &Path) -> Result<HookUninstallResult>;
    /// Compare the installed commit-msg hook with the script the current
    /// config generates. Read-only: never writes or removes the hook.
    fn inspect(&self, repo_root: &Path) -> HookStatus;
}
