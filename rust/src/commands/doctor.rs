//! `lore doctor`: health checks for config and the reference graph.
//!
//! 1. Config file exists and parses.
//! 2. Lore-ids are unique (across every ref with `--all`).
//! 3. All references resolve, across every ref: dangling Supersedes /
//!    Depends-on are warnings, dangling Related are info.
//! 4. No dependencies on superseded atoms without a live successor.
//! 5. The commit-msg hook matches what `lore hooks install` would write.
//! 6. No active decision atom only touches files gone from HEAD.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::cli::DoctorArgs;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::config_loader::ConfigLoader;
use crate::interfaces::git_client::GitClient;
use crate::interfaces::hook_installer::{HookInstaller, HookStatus};
use crate::interfaces::output_formatter::OutputFormatter;
use crate::services::atom_repository::{AtomRepository, FindAllOptions};
use crate::services::supersession_resolver::SupersessionResolver;
use crate::types::domain::{LoreAtom, SupersessionStatus, TrailerKey};
use crate::types::output::{DoctorCheck, DoctorStatus, DoctorSummary, FormattableDoctorResult};
use crate::util::constants::{is_valid_lore_id, DECISION_TRAILER_KEYS, EXIT_CODE_VALIDATION_ERROR};
use crate::util::{LoreError, Result};

/// Atom scan limit for health checks, bounding runtime on large repos.
const DOCTOR_SCAN_LIMIT: usize = 10_000;

pub struct DoctorDeps<'a> {
    pub atom_repository: &'a AtomRepository<'a>,
    pub config_loader: &'a dyn ConfigLoader,
    pub formatter: &'a dyn OutputFormatter,
    pub supersession_resolver: &'a SupersessionResolver,
    pub hook_installer: &'a dyn HookInstaller,
    pub git_client: &'a dyn GitClient,
    /// Directory the config lookup starts from (the process cwd in production).
    pub cwd: &'a Path,
}

pub fn run(args: &DoctorArgs, deps: &DoctorDeps<'_>, io: &mut Io<'_>) -> Result<i32> {
    let mut checks: Vec<DoctorCheck> = vec![check_config(deps.config_loader, deps.cwd)];

    let (all_atoms, uniqueness_atoms) = match scan_atoms(deps.atom_repository, args.all) {
        Ok(scanned) => scanned,
        Err(_) => {
            checks.push(DoctorCheck {
                name: "Atom retrieval".to_owned(),
                status: DoctorStatus::Error,
                message: "Failed to retrieve atoms from git history".to_owned(),
                details: Vec::new(),
            });
            (Vec::new(), None)
        }
    };

    let uniqueness_atoms = uniqueness_atoms.as_deref().unwrap_or(&all_atoms);
    checks.push(check_lore_id_uniqueness(uniqueness_atoms, args.all));
    checks.extend(check_references_resolve(&all_atoms, deps.atom_repository));
    checks.push(check_superseded_dependencies(
        &all_atoms,
        deps.supersession_resolver,
    ));
    checks.push(check_commit_msg_hook(deps.hook_installer, deps.git_client)?);
    checks.push(check_orphaned_atoms(
        &all_atoms,
        deps.supersession_resolver,
        deps.git_client,
    )?);

    let mut summary = DoctorSummary::default();
    for check in &checks {
        match check.status {
            DoctorStatus::Error => summary.errors += 1,
            DoctorStatus::Warning => summary.warnings += 1,
            DoctorStatus::Info => summary.info += 1,
            DoctorStatus::Ok => {}
        }
    }

    let result = FormattableDoctorResult { checks, summary };
    io.print(&deps.formatter.format_doctor_result(&result))?;

    Ok(if summary.errors > 0 {
        EXIT_CODE_VALIDATION_ERROR
    } else {
        EXIT_OK
    })
}

/// Atoms on the current branch, plus the every-ref atoms the uniqueness
/// check scans instead when `all_refs` is set (`None` otherwise).
///
/// `all_refs` opts the uniqueness check into scanning every ref: a Lore-id
/// shared with a side branch (e.g. a future-dated poison commit) surfaces
/// only there. Off by default because backup branches make cross-ref
/// duplicates noisy (issue #57).
fn scan_atoms(
    repository: &AtomRepository<'_>,
    all_refs: bool,
) -> Result<(Vec<LoreAtom>, Option<Vec<LoreAtom>>)> {
    let scan = |every_ref| {
        repository.find_all(&FindAllOptions {
            max_commits: Some(DOCTOR_SCAN_LIMIT),
            all_refs: every_ref,
            ..FindAllOptions::default()
        })
    };
    let branch_atoms = scan(false)?;
    let all_ref_atoms = if all_refs { Some(scan(true)?) } else { None };
    Ok((branch_atoms, all_ref_atoms))
}

const HOOK_CHECK_NAME: &str = "Commit-msg hook";

/// Doctor status and message for each installed-hook state.
fn hook_status_check(status: HookStatus) -> (DoctorStatus, &'static str) {
    match status {
        HookStatus::Current => (DoctorStatus::Ok, "commit-msg hook is up to date"),
        HookStatus::Stale => (
            DoctorStatus::Warning,
            "commit-msg hook is out of date; run `lore hooks install`",
        ),
        HookStatus::Absent => (
            DoctorStatus::Info,
            "No commit-msg hook installed; run `lore hooks install` to validate every commit",
        ),
        HookStatus::Foreign => (DoctorStatus::Info, "commit-msg hook is not managed by Lore"),
    }
}

/// Only a git failure to find the repository root skips the check; any
/// other error propagates.
fn check_commit_msg_hook(
    hook_installer: &dyn HookInstaller,
    git_client: &dyn GitClient,
) -> Result<DoctorCheck> {
    let repo_root = match git_client.repo_root() {
        Ok(root) => root,
        Err(LoreError::Git(_)) => {
            return Ok(DoctorCheck {
                name: HOOK_CHECK_NAME.to_owned(),
                status: DoctorStatus::Info,
                message: "hook check skipped: repository root unavailable".to_owned(),
                details: Vec::new(),
            })
        }
        Err(err) => return Err(err),
    };
    let (status, message) = hook_status_check(hook_installer.inspect(Path::new(&repo_root)));
    Ok(DoctorCheck {
        name: HOOK_CHECK_NAME.to_owned(),
        status,
        message: message.to_owned(),
        details: Vec::new(),
    })
}

const ORPHAN_CHECK_NAME: &str = "Orphaned atoms";

/// Files listed per orphaned atom before the rest collapse into "(+N more)".
const ORPHAN_DETAIL_FILE_LIMIT: usize = 3;

/// Flag active atoms carrying decisions (Constraint, Rejected, Directive)
/// whose changed files are all absent from HEAD: path queries on current
/// files never surface them. A renamed-away file counts as gone. Info only,
/// so the exit code is unaffected. Only a git failure to list HEAD skips the
/// check; any other error propagates.
fn check_orphaned_atoms(
    atoms: &[LoreAtom],
    supersession_resolver: &SupersessionResolver,
    git_client: &dyn GitClient,
) -> Result<DoctorCheck> {
    let supersession_map = supersession_resolver.resolve(atoms);
    let candidates: Vec<LoreAtom> = supersession_resolver
        .filter_active(atoms, &supersession_map)
        .into_iter()
        .filter(|atom| {
            !atom.files_changed.is_empty() && atom.trailers.has_any_value(&DECISION_TRAILER_KEYS)
        })
        .collect();

    let clean_check = || DoctorCheck {
        name: ORPHAN_CHECK_NAME.to_owned(),
        status: DoctorStatus::Ok,
        message: "No active atoms are orphaned".to_owned(),
        details: Vec::new(),
    };
    // Decision-free corpora never pay the HEAD tree listing.
    if candidates.is_empty() {
        return Ok(clean_check());
    }

    let head_files = match git_client.list_head_files() {
        Ok(files) => files,
        Err(LoreError::Git(_)) => {
            return Ok(DoctorCheck {
                name: format!("{ORPHAN_CHECK_NAME} (skipped)"),
                status: DoctorStatus::Warning,
                message: "orphan check skipped: HEAD tree unavailable".to_owned(),
                details: Vec::new(),
            })
        }
        Err(err) => return Err(err),
    };

    let orphaned: Vec<&LoreAtom> = candidates
        .iter()
        .filter(|atom| {
            atom.files_changed
                .iter()
                .all(|file| !head_files.contains(file))
        })
        .collect();
    if orphaned.is_empty() {
        return Ok(clean_check());
    }

    Ok(DoctorCheck {
        name: ORPHAN_CHECK_NAME.to_owned(),
        status: DoctorStatus::Info,
        message: format!(
            "{} active atom(s) with constraints, rejected alternatives or directives only touch files no longer at HEAD",
            orphaned.len()
        ),
        details: orphaned.into_iter().map(format_orphan_detail).collect(),
    })
}

fn format_orphan_detail(atom: &LoreAtom) -> String {
    let shown = atom
        .files_changed
        .iter()
        .take(ORPHAN_DETAIL_FILE_LIMIT)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    let hidden = atom
        .files_changed
        .len()
        .saturating_sub(ORPHAN_DETAIL_FILE_LIMIT);
    let suffix = if hidden > 0 {
        format!(" (+{hidden} more)")
    } else {
        String::new()
    };
    format!("Atom {} ({}): {shown}{suffix}", atom.lore_id, atom.intent)
}

fn check_config(config_loader: &dyn ConfigLoader, cwd: &Path) -> DoctorCheck {
    let name = "Config file".to_owned();
    let found = match config_loader.find_config_path(cwd) {
        Ok(found) => found,
        Err(err) => return config_error(name, &err.to_string()),
    };
    let Some(config_path) = found else {
        return DoctorCheck {
            name,
            status: DoctorStatus::Warning,
            message: "No .lore/config.toml found. Run `lore init` to create one.".to_owned(),
            details: Vec::new(),
        };
    };
    match config_loader.load_from_file(&config_path) {
        Ok(_) => DoctorCheck {
            name,
            status: DoctorStatus::Ok,
            message: format!("Found and parsed {}", config_path.display()),
            details: Vec::new(),
        },
        Err(err) => config_error(name, &err.to_string()),
    }
}

fn config_error(name: String, err: &str) -> DoctorCheck {
    DoctorCheck {
        name,
        status: DoctorStatus::Error,
        message: format!("Failed to parse config: {err}"),
        details: Vec::new(),
    }
}

fn check_lore_id_uniqueness(atoms: &[LoreAtom], all_refs: bool) -> DoctorCheck {
    let name = if all_refs {
        "Lore-id uniqueness (all refs)"
    } else {
        "Lore-id uniqueness"
    };
    // Count in first-seen order so duplicate reports are deterministic.
    let mut order: Vec<&str> = Vec::new();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for atom in atoms {
        let count = counts.entry(&atom.lore_id).or_insert(0);
        if *count == 0 {
            order.push(&atom.lore_id);
        }
        *count += 1;
    }

    let duplicates: Vec<String> = order
        .iter()
        .filter_map(|id| {
            let count = counts.get(id).copied().unwrap_or(0);
            (count > 1).then(|| format!("Lore-id \"{id}\" appears {count} times"))
        })
        .collect();

    if !duplicates.is_empty() {
        return DoctorCheck {
            name: name.to_owned(),
            status: DoctorStatus::Warning,
            message: format!("{} duplicate Lore-id(s) found", duplicates.len()),
            details: duplicates,
        };
    }

    DoctorCheck {
        name: name.to_owned(),
        status: DoctorStatus::Ok,
        message: format!("All {} Lore-ids are unique", atoms.len()),
        details: Vec::new(),
    }
}

/// A reference id cited by a scanned atom.
struct ReferenceEntry<'a> {
    key: TrailerKey,
    ref_id: &'a str,
    atom_id: &'a str,
}

impl ReferenceEntry<'_> {
    fn detail(&self) -> String {
        format!(
            "Lore-id \"{}\" referenced by {} ({}) not found",
            self.ref_id, self.atom_id, self.key
        )
    }
}

const WARNING_REFERENCES_CHECK: &str = "Reference resolution (supersedes/depends-on)";
const RELATED_REFERENCES_CHECK: &str = "Reference resolution (related)";

/// Reference checks split by severity: dangling Supersedes / Depends-on is
/// a warning (always reported), dangling Related is info (reported only
/// with findings).
///
/// Ids resolve through the shared all-refs Lore-id index rather than the
/// scanned atoms, so an id living only on a side branch is not dangling.
/// The index is built only when a scanned atom cites a reference; if it
/// cannot be built a single "skipped" warning replaces both checks.
fn check_references_resolve(
    atoms: &[LoreAtom],
    repository: &AtomRepository<'_>,
) -> Vec<DoctorCheck> {
    let entries: Vec<ReferenceEntry<'_>> = atoms
        .iter()
        .flat_map(|atom| {
            TrailerKey::REFERENCE.iter().flat_map(move |key| {
                atom.trailers
                    .array_values(*key)
                    .into_iter()
                    .flatten()
                    .filter(|ref_id| is_valid_lore_id(ref_id))
                    .map(move |ref_id| ReferenceEntry {
                        key: *key,
                        ref_id,
                        atom_id: &atom.lore_id,
                    })
            })
        })
        .collect();

    if entries.is_empty() {
        return vec![all_references_resolve()];
    }

    let Ok(index) = repository.lore_id_index() else {
        return vec![DoctorCheck {
            name: "Reference resolution (skipped)".to_owned(),
            status: DoctorStatus::Warning,
            message: "reference check skipped: Lore-id index unavailable".to_owned(),
            details: Vec::new(),
        }];
    };

    let (related, warning): (Vec<_>, Vec<_>) = entries
        .iter()
        .filter(|entry| !index.contains_key(entry.ref_id))
        .partition(|entry| entry.key == TrailerKey::Related);

    let mut checks = vec![if warning.is_empty() {
        all_references_resolve()
    } else {
        DoctorCheck {
            name: WARNING_REFERENCES_CHECK.to_owned(),
            status: DoctorStatus::Warning,
            message: format!("{} broken reference(s) found", warning.len()),
            details: warning.iter().map(|entry| entry.detail()).collect(),
        }
    }];
    if !related.is_empty() {
        checks.push(DoctorCheck {
            name: RELATED_REFERENCES_CHECK.to_owned(),
            status: DoctorStatus::Info,
            message: format!("{} broken related reference(s) found", related.len()),
            details: related.iter().map(|entry| entry.detail()).collect(),
        });
    }
    checks
}

fn all_references_resolve() -> DoctorCheck {
    DoctorCheck {
        name: WARNING_REFERENCES_CHECK.to_owned(),
        status: DoctorStatus::Ok,
        message: "All references resolve to existing atoms".to_owned(),
        details: Vec::new(),
    }
}

/// Depends-on edges whose target is superseded with no live successor.
///
/// A supersede carries the decision forward, dependencies included, so an
/// edge whose target's supersession chain reaches a live atom is satisfied
/// and stays silent. Targets absent from the scanned set are the reference
/// check's business, not this one's.
fn check_superseded_dependencies(
    atoms: &[LoreAtom],
    supersession_resolver: &SupersessionResolver,
) -> DoctorCheck {
    let supersession_map = supersession_resolver.resolve(atoms);

    let flagged: Vec<String> = atoms
        .iter()
        .flat_map(|atom| {
            atom.trailers
                .depends_on
                .iter()
                .filter(|dep| is_valid_lore_id(dep) && supersession_map.contains_key(dep.as_str()))
                .filter(|dep| !chain_reaches_live_atom(dep, &supersession_map))
                .map(move |dep| {
                    format!(
                        "Atom {} depends on {dep}, which has been superseded",
                        atom.lore_id
                    )
                })
        })
        .collect();

    if !flagged.is_empty() {
        return DoctorCheck {
            name: "Superseded dependencies".to_owned(),
            status: DoctorStatus::Info,
            message: format!("{} atom(s) depend on superseded atoms", flagged.len()),
            details: flagged,
        };
    }

    DoctorCheck {
        name: "Superseded dependencies".to_owned(),
        status: DoctorStatus::Ok,
        message: "No superseded dependencies found".to_owned(),
        details: Vec::new(),
    }
}

/// Whether `start_id`'s supersession chain ends at a live (not superseded)
/// atom. Carries its own visited set, so a chain that cycles without
/// reaching a live atom (self-supersession included) terminates and counts
/// as unresolved, as does a successor missing from the scanned set.
fn chain_reaches_live_atom(
    start_id: &str,
    supersession_map: &HashMap<String, SupersessionStatus>,
) -> bool {
    let mut visited: HashSet<&str> = HashSet::new();
    let mut current = Some(start_id);
    while let Some(id) = current {
        if !visited.insert(id) {
            return false; // cycle without a live atom
        }
        let Some(status) = supersession_map.get(id) else {
            return false; // successor absent from the scanned set
        };
        if !status.superseded {
            return true;
        }
        current = status.superseded_by.as_deref();
    }
    false
}

#[cfg(test)]
mod tests;
