//! Port of `tests/unit/commands/doctor.test.ts`: cross-ref Lore-id
//! duplicates are reported only with `--all` (issue #57), and reference
//! resolution is split by trailer severity across every ref (#81).
//!
//! The TS suite mocks `AtomRepository`; here the real repository runs over a
//! scripted git client. The doctor scan is the `--max-count` query, and every
//! other `log` call is the Lore-id index build.

use std::path::PathBuf;

use super::*;
use crate::formatters::json_formatter::JsonFormatter;
use crate::formatters::text_formatter::TextFormatter;
use crate::interfaces::git_client::RawCommit;
use crate::services::trailer_parser::TrailerParser;
use crate::test_support::{atom, raw_commit, MockGitClient};
use crate::types::config::LoreConfig;
use crate::util::LoreError;
use serde_json::Value;

/// A config loader that finds no config file.
struct NoConfigLoader;

/// A config loader that finds a config file and either parses or rejects it.
struct FoundConfigLoader {
    is_valid: bool,
}

impl ConfigLoader for FoundConfigLoader {
    fn load_for_path(&self, _target_path: &Path) -> Result<LoreConfig> {
        Ok(LoreConfig::default())
    }

    fn load_from_file(&self, _config_path: &Path) -> Result<LoreConfig> {
        if self.is_valid {
            Ok(LoreConfig::default())
        } else {
            Err(LoreError::new("invalid TOML"))
        }
    }

    fn find_config_path(&self, _start_path: &Path) -> Result<Option<PathBuf>> {
        Ok(Some(PathBuf::from("/repo/.lore/config.toml")))
    }
}

impl ConfigLoader for NoConfigLoader {
    fn load_for_path(&self, _target_path: &Path) -> Result<LoreConfig> {
        Ok(LoreConfig::default())
    }

    fn load_from_file(&self, _config_path: &Path) -> Result<LoreConfig> {
        Ok(LoreConfig::default())
    }

    fn find_config_path(&self, _start_path: &Path) -> Result<Option<PathBuf>> {
        Ok(None)
    }
}

/// A hook installer whose `inspect` reports a fixed status and records the
/// repository roots it was asked about.
struct StubHookInstaller {
    status: HookStatus,
    inspected: std::cell::RefCell<Vec<PathBuf>>,
}

impl StubHookInstaller {
    fn new(status: HookStatus) -> Self {
        StubHookInstaller {
            status,
            inspected: std::cell::RefCell::new(Vec::new()),
        }
    }
}

impl HookInstaller for StubHookInstaller {
    fn install(
        &self,
        _repo_root: &Path,
        _force: bool,
    ) -> Result<crate::interfaces::hook_installer::HookInstallResult> {
        unreachable!("doctor never installs")
    }

    fn uninstall(
        &self,
        _repo_root: &Path,
    ) -> Result<crate::interfaces::hook_installer::HookUninstallResult> {
        unreachable!("doctor never uninstalls")
    }

    fn inspect(&self, repo_root: &Path) -> HookStatus {
        self.inspected.borrow_mut().push(repo_root.to_path_buf());
        self.status
    }
}

fn lore_commit(lore_id: &str) -> RawCommit {
    raw_commit()
        .hash(&format!("hash-{lore_id}"))
        .trailers(&format!("Lore-id: {lore_id}"))
        .build()
}

/// Runs doctor and returns its stdout and exit code.
fn run_doctor_formatted(
    git: &MockGitClient,
    formatter: &dyn OutputFormatter,
    config_loader: &dyn ConfigLoader,
    all: bool,
) -> (String, i32) {
    let hook_installer = StubHookInstaller::new(HookStatus::Current);
    run_doctor_with_hook(git, formatter, config_loader, all, &hook_installer).expect("doctor runs")
}

/// [`run_doctor_formatted`] with an explicit hook installer; returns the
/// command's own result.
fn run_doctor_with_hook(
    git: &MockGitClient,
    formatter: &dyn OutputFormatter,
    config_loader: &dyn ConfigLoader,
    all: bool,
    hook_installer: &dyn HookInstaller,
) -> Result<(String, i32)> {
    let parser = TrailerParser::new();
    let repo = AtomRepository::new(git, &parser, Vec::new());
    let resolver = SupersessionResolver::new();
    let deps = DoctorDeps {
        atom_repository: &repo,
        config_loader,
        formatter,
        supersession_resolver: &resolver,
        hook_installer,
        git_client: git,
        cwd: Path::new("."),
    };
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut io = Io::new(&mut out, &mut err);
    let code = run(&DoctorArgs { all }, &deps, &mut io)?;
    Ok((String::from_utf8_lossy(&out).into_owned(), code))
}

/// Runs doctor with JSON output and returns the parsed result and exit code.
fn run_doctor_json(git: &MockGitClient, config_loader: &dyn ConfigLoader) -> (Value, i32) {
    let (out, code) = run_doctor_formatted(git, &JsonFormatter::new(), config_loader, false);
    (serde_json::from_str(&out).expect("json output"), code)
}

fn run_doctor(git: &MockGitClient, all: bool) -> Vec<Value> {
    let (out, _) = run_doctor_formatted(git, &JsonFormatter::new(), &NoConfigLoader, all);
    let output: Value = serde_json::from_str(&out).expect("json output");
    output["checks"].as_array().expect("checks").clone()
}

/// An atom citing `refs` as (trailer key, id) pairs.
fn referencing_commit(lore_id: &str, refs: &[(&str, &str)]) -> RawCommit {
    let mut trailers = format!("Lore-id: {lore_id}");
    for (key, id) in refs {
        trailers.push_str(&format!("\n{key}: {id}"));
    }
    raw_commit()
        .hash(&format!("hash-{lore_id}"))
        .trailers(&trailers)
        .build()
}

fn is_scan(args: &[String]) -> bool {
    args.iter().any(|a| a.starts_with("--max-count="))
}

/// History where the doctor scan sees `scanned` and the Lore-id index
/// holds `indexed`.
fn git_with(scanned: Vec<RawCommit>, indexed: Vec<RawCommit>) -> MockGitClient {
    let git = MockGitClient::new();
    git.set_log(move |args, _| {
        Ok(if is_scan(args) {
            scanned.clone()
        } else {
            indexed.clone()
        })
    });
    git
}

/// Index builds: every `log` call that is not the doctor scan.
fn index_reads(git: &MockGitClient) -> usize {
    git.log_calls()
        .iter()
        .filter(|(args, _)| !is_scan(args))
        .count()
}

fn find_named<'a>(checks: &'a [Value], name: &str) -> Option<&'a Value> {
    checks.iter().find(|c| c["name"] == name)
}

const WARNING_CHECK: &str = "Reference resolution (supersedes/depends-on)";
const RELATED_CHECK: &str = "Reference resolution (related)";

fn find_check<'a>(checks: &'a [Value], name: &str) -> &'a Value {
    checks
        .iter()
        .find(|c| c["name"] == name)
        .unwrap_or_else(|| panic!("no {name} check in {checks:?}"))
}

fn log_args(git: &MockGitClient) -> Vec<Vec<String>> {
    git.log_calls().into_iter().map(|(args, _)| args).collect()
}

#[test]
fn scans_only_the_current_branch_by_default() {
    let git = MockGitClient::new();

    let checks = run_doctor(&git, false);

    assert_eq!(log_args(&git), vec![vec!["--max-count=10000".to_owned()]]);
    let uniqueness = checks
        .iter()
        .find(|c| {
            c["name"]
                .as_str()
                .is_some_and(|n| n.starts_with("Lore-id uniqueness"))
        })
        .expect("uniqueness check");
    assert_eq!(uniqueness["name"], "Lore-id uniqueness");
    assert_eq!(uniqueness["status"], "ok");
}

#[test]
fn all_scans_every_ref_and_reports_cross_ref_duplicate_lore_ids_issue_57() {
    let git = MockGitClient::new();
    git.set_log(|args, _| {
        Ok(if args.iter().any(|a| a == "--all") {
            // Two atoms sharing one Lore-id: one on the branch, one on a ref.
            vec![lore_commit("deadbeef"), lore_commit("deadbeef")]
        } else {
            vec![lore_commit("deadbeef")]
        })
    });

    let checks = run_doctor(&git, true);

    assert_eq!(
        log_args(&git),
        vec![
            vec!["--max-count=10000".to_owned()],
            vec!["--all".to_owned(), "--max-count=10000".to_owned()],
        ]
    );
    let uniqueness = find_check(&checks, "Lore-id uniqueness (all refs)");
    assert_eq!(uniqueness["status"], "warning");
    assert!(uniqueness["details"]
        .as_array()
        .expect("details")
        .contains(&Value::from("Lore-id \"deadbeef\" appears 2 times")));
}

#[test]
fn all_with_no_cross_ref_duplicates_stays_ok() {
    let git = MockGitClient::new();
    git.set_log_result(vec![lore_commit("deadbeef")]);

    let checks = run_doctor(&git, true);

    assert_eq!(
        find_check(&checks, "Lore-id uniqueness (all refs)")["status"],
        "ok"
    );
}

// ---- check helpers (Rust-only coverage) ----------------------------------

#[test]
fn uniqueness_reports_duplicates_in_first_seen_order() {
    let atoms = vec![
        atom().id("aaaa1111").build(),
        atom().id("bbbb2222").build(),
        atom().id("aaaa1111").build(),
        atom().id("bbbb2222").build(),
        atom().id("bbbb2222").build(),
    ];
    let check = check_lore_id_uniqueness(&atoms, false);
    assert_eq!(check.status, DoctorStatus::Warning);
    assert_eq!(check.message, "2 duplicate Lore-id(s) found");
    assert_eq!(
        check.details,
        vec![
            "Lore-id \"aaaa1111\" appears 2 times",
            "Lore-id \"bbbb2222\" appears 3 times"
        ]
    );
    let ok = check_lore_id_uniqueness(&atoms[..2], false);
    assert_eq!(ok.status, DoctorStatus::Ok);
    assert_eq!(ok.message, "All 2 Lore-ids are unique");
}

// ---- reference resolution split by severity (#81) ------------------------

#[test]
fn accepts_a_reference_that_resolves_only_on_a_non_head_ref_via_the_shared_index() {
    // The branch scan carries the referencing atom but not the referenced
    // id; the all-refs index resolves it.
    let git = git_with(
        vec![referencing_commit("aaaa1111", &[("Related", "bbbb2222")])],
        vec![lore_commit("bbbb2222")],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let references = find_check(checks, WARNING_CHECK);
    assert_eq!(references["status"], "ok");
    assert_eq!(references["details"], Value::Array(Vec::new()));
    // No dangling Related findings: the info check is not pushed at all.
    assert!(find_named(checks, RELATED_CHECK).is_none());
    assert_eq!(code, 0);
}

#[test]
fn never_builds_the_lore_id_index_for_a_reference_free_corpus() {
    let git = git_with(vec![lore_commit("deadbeef")], vec![]);

    run_doctor(&git, false);

    assert_eq!(index_reads(&git), 0);
}

#[test]
fn builds_the_lore_id_index_once_when_a_scanned_atom_carries_a_reference_id() {
    let git = git_with(
        vec![referencing_commit(
            "aaaa1111",
            &[("Supersedes", "bbbb2222")],
        )],
        vec![lore_commit("bbbb2222")],
    );

    run_doctor(&git, false);

    // One build: the pinned HEAD pass plus the --all delta pass.
    assert_eq!(index_reads(&git), 2);
}

#[test]
fn reports_one_skipped_check_not_an_error_when_the_index_build_fails() {
    let scanned = vec![referencing_commit("aaaa1111", &[("Related", "bbbb2222")])];
    let git = MockGitClient::new();
    git.set_log(move |args, _| {
        if is_scan(args) {
            Ok(scanned.clone())
        } else {
            Err(LoreError::git("git failed"))
        }
    });

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let skipped: Vec<_> = checks
        .iter()
        .filter(|c| c["name"] == "Reference resolution (skipped)")
        .collect();
    assert_eq!(skipped.len(), 1);
    assert_eq!(skipped[0]["status"], "warning");
    assert_eq!(
        skipped[0]["message"],
        "reference check skipped: Lore-id index unavailable"
    );
    assert_eq!(skipped[0]["details"], Value::Array(Vec::new()));
    // Neither split reference check ran alongside the skipped one.
    assert!(find_named(checks, WARNING_CHECK).is_none());
    assert!(find_named(checks, RELATED_CHECK).is_none());
    // Remaining checks still ran; the exit contract is errors-only.
    let names: Vec<&str> = checks.iter().filter_map(|c| c["name"].as_str()).collect();
    assert_eq!(
        names[..3],
        [
            "Config file",
            "Lore-id uniqueness",
            "Reference resolution (skipped)"
        ]
    );
    assert_eq!(names.len(), 6);
    assert_eq!(code, 0);
}

#[test]
fn reports_dangling_related_references_under_the_info_check_with_the_warning_check_ok() {
    let git = git_with(
        vec![referencing_commit("aaaa1111", &[("Related", "cccc3333")])],
        vec![],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let related = find_check(checks, RELATED_CHECK);
    assert_eq!(related["status"], "info");
    assert!(!related["message"].as_str().unwrap_or("").is_empty());
    assert_eq!(
        related["details"],
        serde_json::json!(["Lore-id \"cccc3333\" referenced by aaaa1111 (Related) not found"])
    );
    // Only Related dangles: the warning-severity check stays present, ok.
    let warning = find_check(checks, WARNING_CHECK);
    assert_eq!(warning["status"], "ok");
    assert_eq!(
        warning["message"],
        "All references resolve to existing atoms"
    );
    assert_eq!(warning["details"], Value::Array(Vec::new()));
    assert_eq!(code, 0);
}

#[test]
fn reports_dangling_supersedes_references_under_the_warning_check() {
    let git = git_with(
        vec![referencing_commit(
            "aaaa1111",
            &[("Supersedes", "cccc3333")],
        )],
        vec![],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let warning = find_check(checks, WARNING_CHECK);
    assert_eq!(warning["status"], "warning");
    assert_eq!(warning["message"], "1 broken reference(s) found");
    assert_eq!(
        warning["details"],
        serde_json::json!(["Lore-id \"cccc3333\" referenced by aaaa1111 (Supersedes) not found"])
    );
    // Nothing dangles in the info class: no info check is pushed.
    assert!(find_named(checks, RELATED_CHECK).is_none());
    assert_eq!(code, 0);
}

#[test]
fn reports_dangling_depends_on_references_under_the_warning_check() {
    let git = git_with(
        vec![referencing_commit(
            "aaaa1111",
            &[("Depends-on", "cccc3333")],
        )],
        vec![],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let warning = find_check(checks, WARNING_CHECK);
    assert_eq!(warning["status"], "warning");
    assert_eq!(warning["message"], "1 broken reference(s) found");
    assert_eq!(
        warning["details"],
        serde_json::json!(["Lore-id \"cccc3333\" referenced by aaaa1111 (Depends-on) not found"])
    );
    assert_eq!(code, 0);
}

#[test]
fn counts_the_severity_classes_separately_in_the_summary_mixed_corpus() {
    let git = git_with(
        vec![
            referencing_commit("aaaa1111", &[("Supersedes", "cccc3333")]),
            referencing_commit("dddd4444", &[("Related", "eeee5555")]),
        ],
        vec![],
    );
    // An ok Config check keeps the summary scoped to the two reference
    // severity classes under assertion.
    let (result, code) = run_doctor_json(&git, &FoundConfigLoader { is_valid: true });

    assert_eq!(
        result["summary"],
        serde_json::json!({"errors": 0, "warnings": 1, "info": 1})
    );
    let checks = result["checks"].as_array().expect("checks");
    let warning = find_check(checks, WARNING_CHECK);
    assert_eq!(warning["status"], "warning");
    assert_eq!(warning["message"], "1 broken reference(s) found");
    assert_eq!(
        warning["details"],
        serde_json::json!(["Lore-id \"cccc3333\" referenced by aaaa1111 (Supersedes) not found"])
    );
    let related = find_check(checks, RELATED_CHECK);
    assert_eq!(related["status"], "info");
    assert_eq!(
        related["details"],
        serde_json::json!(["Lore-id \"eeee5555\" referenced by dddd4444 (Related) not found"])
    );
    assert_eq!(code, 0);
}

#[test]
fn prints_no_empty_info_check_or_line_for_a_clean_corpus_json_and_text() {
    let git = git_with(
        vec![referencing_commit("aaaa1111", &[("Related", "bbbb2222")])],
        vec![lore_commit("bbbb2222")],
    );

    let checks = run_doctor(&git, false);
    assert!(find_named(&checks, RELATED_CHECK).is_none());
    let reference_checks: Vec<_> = checks
        .iter()
        .filter(|c| {
            c["name"]
                .as_str()
                .is_some_and(|n| n.starts_with("Reference resolution"))
        })
        .collect();
    assert_eq!(reference_checks.len(), 1);
    assert_eq!(reference_checks[0]["status"], "ok");

    let (text, _) = run_doctor_formatted(&git, &TextFormatter::new(false), &NoConfigLoader, false);
    assert!(!text.contains(RELATED_CHECK));
    assert!(text.contains(WARNING_CHECK));
}

#[test]
fn still_audits_references_carried_by_superseded_atoms_history_integrity() {
    // dddd4444 supersedes aaaa1111; the superseded atom still carries a
    // dangling Related, which must report under its severity class.
    let git = git_with(
        vec![
            referencing_commit("aaaa1111", &[("Related", "cccc3333")]),
            referencing_commit("dddd4444", &[("Supersedes", "aaaa1111")]),
        ],
        vec![lore_commit("aaaa1111")],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let related = find_check(checks, RELATED_CHECK);
    assert_eq!(related["status"], "info");
    assert_eq!(
        related["details"],
        serde_json::json!(["Lore-id \"cccc3333\" referenced by aaaa1111 (Related) not found"])
    );
    assert_eq!(find_check(checks, WARNING_CHECK)["status"], "ok");
    assert_eq!(code, 0);
}

#[test]
fn keeps_the_errors_only_exit_contract_with_error_warning_and_info_together() {
    // A rejecting config loader trips the Config error check while the
    // reference split contributes one warning and one info.
    let git = git_with(
        vec![
            referencing_commit("aaaa1111", &[("Supersedes", "cccc3333")]),
            referencing_commit("dddd4444", &[("Related", "eeee5555")]),
        ],
        vec![],
    );

    let (result, code) = run_doctor_json(&git, &FoundConfigLoader { is_valid: false });

    assert_eq!(
        result["summary"],
        serde_json::json!({"errors": 1, "warnings": 1, "info": 1})
    );
    let checks = result["checks"].as_array().expect("checks");
    assert_eq!(find_check(checks, "Config file")["status"], "error");
    // Warnings and info never fail the run; the error alone sets exit 1.
    assert_eq!(code, 1);
}

// ---- superseded dependency check resolves supersession chains (#83) -------

/// An atom with optional Supersedes / Depends-on trailers.
fn dependency_atom(lore_id: &str, supersedes: &[&str], depends_on: &[&str]) -> LoreAtom {
    atom()
        .id(lore_id)
        .supersedes(supersedes)
        .depends_on(depends_on)
        .build()
}

fn superseded_check(atoms: &[LoreAtom]) -> DoctorCheck {
    check_superseded_dependencies(atoms, &SupersessionResolver::new())
}

#[test]
fn a_transferred_dependency_superseded_target_live_successor_is_silent() {
    let check = superseded_check(&[
        dependency_atom("11111111", &[], &["22222222"]),
        dependency_atom("22222222", &[], &[]),
        dependency_atom("33333333", &["22222222"], &[]),
    ]);

    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.details.is_empty());
}

#[test]
fn an_edge_whose_target_sits_at_the_head_of_a_chain_resolves_to_the_live_tail_and_is_silent() {
    // 22222222 is superseded by 33333333, which the live 44444444 supersedes.
    let check = superseded_check(&[
        dependency_atom("11111111", &[], &["22222222"]),
        dependency_atom("22222222", &[], &[]),
        dependency_atom("33333333", &["22222222"], &[]),
        dependency_atom("44444444", &["33333333"], &[]),
    ]);

    assert_eq!(check.status, DoctorStatus::Ok);
}

#[test]
fn a_side_branch_only_target_is_silent_in_this_check_absent_from_the_scanned_set() {
    // 55555555 lives only on another ref; missing targets belong to the
    // reference-resolution check.
    let check = superseded_check(&[
        dependency_atom("11111111", &[], &["55555555"]),
        dependency_atom("66666666", &["55555555"], &[]),
    ]);

    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.details.is_empty());
}

#[test]
fn where_multiple_superseders_claim_one_target_the_last_writer_wins_successor_is_accepted_silent() {
    let check = superseded_check(&[
        dependency_atom("11111111", &[], &["22222222"]),
        dependency_atom("22222222", &[], &[]),
        dependency_atom("33333333", &["22222222"], &[]),
        dependency_atom("44444444", &["22222222"], &[]),
    ]);

    assert_eq!(check.status, DoctorStatus::Ok);
}

#[test]
fn a_supersession_cycle_keeps_the_existing_info_line_and_never_fails_the_command() {
    // 22222222 and 33333333 supersede each other: the walk must terminate.
    let git = git_with(
        vec![
            referencing_commit("11111111", &[("Depends-on", "22222222")]),
            referencing_commit("22222222", &[("Supersedes", "33333333")]),
            referencing_commit("33333333", &[("Supersedes", "22222222")]),
        ],
        vec![
            lore_commit("11111111"),
            lore_commit("22222222"),
            lore_commit("33333333"),
        ],
    );

    let (result, code) = run_doctor_json(&git, &NoConfigLoader);

    let checks = result["checks"].as_array().expect("checks");
    let superseded: Vec<_> = checks
        .iter()
        .filter(|c| c["name"] == "Superseded dependencies")
        .collect();
    assert_eq!(superseded.len(), 1);
    assert_eq!(superseded[0]["status"], "info");
    assert_eq!(
        superseded[0]["details"],
        serde_json::json!(["Atom 11111111 depends on 22222222, which has been superseded"])
    );
    // Info never fails the command.
    assert_eq!(code, 0);
}

#[test]
fn a_self_supersession_keeps_the_existing_info_line() {
    let check = superseded_check(&[
        dependency_atom("11111111", &[], &["22222222"]),
        dependency_atom("22222222", &["22222222"], &[]),
    ]);

    assert_eq!(check.status, DoctorStatus::Info);
    assert_eq!(
        check.details,
        vec!["Atom 11111111 depends on 22222222, which has been superseded"]
    );
}

#[test]
fn a_zero_finding_corpus_yields_status_ok_with_empty_details_the_ok_line_is_expected_output() {
    let check = superseded_check(&[]);

    assert_eq!(check.status, DoctorStatus::Ok);
    assert_eq!(check.message, "No superseded dependencies found");
    assert!(check.details.is_empty());
}

#[test]
fn guard_the_staleness_detector_still_flags_the_transferred_edge_through_the_service_seam_author_backstop_intact(
) {
    // Doctor is silent on transferred edges; `lore stale` must keep
    // flagging them as the author backstop.
    use crate::services::staleness_detector::StalenessDetector;
    use crate::types::output::StaleSignal;

    let atoms = vec![
        dependency_atom("11111111", &[], &["22222222"]),
        dependency_atom("22222222", &[], &[]),
        dependency_atom("33333333", &["22222222"], &[]),
    ];
    let resolver = SupersessionResolver::new();
    let supersession_map = resolver.resolve(&atoms);
    let active_atoms = resolver.filter_active(&atoms, &supersession_map);
    let git = MockGitClient::new();
    let config = LoreConfig::default();

    let reports = StalenessDetector::new(&git, &config).analyze(&active_atoms, &supersession_map);

    let dependent = reports
        .iter()
        .find(|report| report.atom.lore_id == "11111111")
        .expect("dependent atom reported");
    assert!(dependent
        .reasons
        .iter()
        .any(|reason| reason.signal == StaleSignal::OrphanedDep));
}

// ---- describe('doctor commit-msg hook check') --------------------------------

mod commit_msg_hook {
    use super::*;

    fn hook_check(git: &MockGitClient, installer: &StubHookInstaller) -> (Value, i32) {
        let (out, code) = run_doctor_with_hook(
            git,
            &JsonFormatter::new(),
            &FoundConfigLoader { is_valid: true },
            false,
            installer,
        )
        .expect("doctor runs");
        let output: Value = serde_json::from_str(&out).expect("json output");
        let check = output["checks"]
            .as_array()
            .expect("checks")
            .iter()
            .find(|c| c["name"] == "Commit-msg hook")
            .cloned()
            .expect("hook check");
        (check, code)
    }

    #[test]
    fn inspects_the_hook_at_the_repository_root() {
        let git = MockGitClient::new();
        let installer = StubHookInstaller::new(HookStatus::Current);

        hook_check(&git, &installer);

        assert_eq!(*installer.inspected.borrow(), vec![PathBuf::from("/repo")]);
    }

    #[test]
    fn maps_each_hook_status_to_a_doctor_status_and_message() {
        for (hook_status, status, message) in [
            (HookStatus::Current, "ok", "commit-msg hook is up to date"),
            (
                HookStatus::Stale,
                "warning",
                "commit-msg hook is out of date; run `lore hooks install`",
            ),
            (
                HookStatus::Absent,
                "info",
                "No commit-msg hook installed; run `lore hooks install` to validate every commit",
            ),
            (
                HookStatus::Foreign,
                "info",
                "commit-msg hook is not managed by Lore",
            ),
        ] {
            let (check, _) =
                hook_check(&MockGitClient::new(), &StubHookInstaller::new(hook_status));

            assert_eq!(
                check,
                serde_json::json!({
                    "name": "Commit-msg hook",
                    "status": status,
                    "message": message,
                    "details": [],
                }),
                "{hook_status:?}"
            );
        }
    }

    #[test]
    fn keeps_exit_code_0_for_a_stale_hook() {
        let (_, code) = hook_check(
            &MockGitClient::new(),
            &StubHookInstaller::new(HookStatus::Stale),
        );

        assert_eq!(code, 0);
    }

    #[test]
    fn skips_with_info_outside_a_git_repository() {
        let git = MockGitClient::new();
        git.set_repo_root(|| Err(LoreError::git("git rev-parse failed: not a git repository")));
        let installer = StubHookInstaller::new(HookStatus::Current);

        let (check, _) = hook_check(&git, &installer);

        assert_eq!(
            check,
            serde_json::json!({
                "name": "Commit-msg hook",
                "status": "info",
                "message": "hook check skipped: repository root unavailable",
                "details": [],
            })
        );
        assert!(installer.inspected.borrow().is_empty());
    }

    #[test]
    fn propagates_errors_that_are_not_git_failures() {
        let git = MockGitClient::new();
        git.set_repo_root(|| Err(LoreError::new("unexpected")));

        let result = run_doctor_with_hook(
            &git,
            &JsonFormatter::new(),
            &FoundConfigLoader { is_valid: true },
            false,
            &StubHookInstaller::new(HookStatus::Current),
        );

        assert!(result.is_err_and(|e| e.to_string() == "unexpected"));
    }
}

// ---- describe('doctor orphaned atoms check') ----------------------------------

mod orphaned_atoms {
    use super::*;
    use crate::test_support::GitCall;

    fn decision_commit(lore_id: &str, files: &[&str], extra: &str) -> RawCommit {
        raw_commit()
            .hash(&format!("hash-{lore_id}"))
            .subject(&format!("feat: {lore_id}"))
            .trailers(&format!("Lore-id: {lore_id}{extra}"))
            .files(files)
            .build()
    }

    fn constrained(lore_id: &str, files: &[&str]) -> RawCommit {
        decision_commit(lore_id, files, "\nConstraint: keep it")
    }

    fn run_json(
        commits: Vec<RawCommit>,
        head: Result<Vec<&'static str>>,
    ) -> (Value, MockGitClient) {
        let git = MockGitClient::new();
        git.set_log_result(commits);
        match head {
            Ok(files) => git.set_head_files(&files),
            Err(err) => {
                let message = err.to_string();
                let is_git = matches!(err, LoreError::Git(_));
                git.set_list_head_files(move || {
                    Err(if is_git {
                        LoreError::git(message.clone())
                    } else {
                        LoreError::new(message.clone())
                    })
                });
            }
        }
        let (out, code) = run_doctor_with_hook(
            &git,
            &JsonFormatter::new(),
            &FoundConfigLoader { is_valid: true },
            false,
            &StubHookInstaller::new(HookStatus::Current),
        )
        .expect("doctor runs");
        assert_eq!(code, 0);
        (serde_json::from_str(&out).expect("json"), git)
    }

    fn orphan_check(out: &Value) -> Value {
        out["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"].as_str().unwrap().starts_with("Orphaned atoms"))
            .cloned()
            .expect("orphan check")
    }

    fn clean() -> Value {
        serde_json::json!({
            "name": "Orphaned atoms",
            "status": "ok",
            "message": "No active atoms are orphaned",
            "details": [],
        })
    }

    fn list_head_calls(git: &MockGitClient) -> usize {
        git.calls()
            .iter()
            .filter(|c| matches!(c, GitCall::ListHeadFiles))
            .count()
    }

    #[test]
    fn reports_an_atom_whose_only_file_is_gone_as_info_with_a_detail_line() {
        let (out, _) = run_json(
            vec![constrained("aaaa1111", &["src/old.ts"])],
            Ok(vec!["src/new.ts"]),
        );

        assert_eq!(
            orphan_check(&out),
            serde_json::json!({
                "name": "Orphaned atoms",
                "status": "info",
                "message": "1 active atom(s) with constraints, rejected alternatives or directives only touch files no longer at HEAD",
                "details": ["Atom aaaa1111 (feat: aaaa1111): src/old.ts"],
            })
        );
    }

    #[test]
    fn runs_last_after_the_hook_check() {
        let (out, _) = run_json(vec![], Ok(vec![]));
        let names: Vec<&str> = out["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names[names.len() - 2..],
            ["Commit-msg hook", "Orphaned atoms"]
        );
    }

    #[test]
    fn does_not_flag_an_atom_while_one_of_its_files_is_still_at_head() {
        let (out, _) = run_json(
            vec![constrained("aaaa1111", &["src/gone.ts", "src/kept.ts"])],
            Ok(vec!["src/kept.ts"]),
        );
        assert_eq!(orphan_check(&out), clean());
    }

    #[test]
    fn does_not_flag_a_superseded_atom() {
        let (out, _) = run_json(
            vec![
                decision_commit(
                    "bbbb2222",
                    &["src/kept.ts"],
                    "\nConstraint: c\nSupersedes: aaaa1111",
                ),
                constrained("aaaa1111", &["src/gone.ts"]),
            ],
            Ok(vec!["src/kept.ts"]),
        );
        assert_eq!(orphan_check(&out), clean());
    }

    #[test]
    fn flags_an_atom_carrying_only_one_decision_trailer() {
        for extra in ["\nConstraint: c", "\nRejected: a | b", "\nDirective: d"] {
            let (out, _) = run_json(
                vec![decision_commit("aaaa1111", &["src/gone.ts"], extra)],
                Ok(vec![]),
            );
            assert_eq!(orphan_check(&out)["status"], "info", "{extra}");
        }
    }

    #[test]
    fn ignores_file_less_and_decision_free_atoms_without_listing_head() {
        let (out, git) = run_json(
            vec![
                constrained("aaaa1111", &[]),
                decision_commit("bbbb2222", &["src/gone.ts"], "\nTested: it works"),
            ],
            Ok(vec![]),
        );
        assert_eq!(orphan_check(&out), clean());
        assert_eq!(list_head_calls(&git), 0);
    }

    #[test]
    fn reports_a_skipped_warning_when_the_head_tree_is_unavailable() {
        let (out, _) = run_json(
            vec![constrained("aaaa1111", &["src/gone.ts"])],
            Err(LoreError::git(
                "git ls-tree failed: Not a valid object name HEAD",
            )),
        );
        assert_eq!(
            orphan_check(&out),
            serde_json::json!({
                "name": "Orphaned atoms (skipped)",
                "status": "warning",
                "message": "orphan check skipped: HEAD tree unavailable",
                "details": [],
            })
        );
    }

    #[test]
    fn propagates_errors_that_are_not_git_failures() {
        let git = MockGitClient::new();
        git.set_log_result(vec![constrained("aaaa1111", &["src/gone.ts"])]);
        git.set_list_head_files(|| Err(LoreError::new("unexpected")));

        let result = run_doctor_with_hook(
            &git,
            &JsonFormatter::new(),
            &FoundConfigLoader { is_valid: true },
            false,
            &StubHookInstaller::new(HookStatus::Current),
        );

        assert!(result.is_err_and(|e| e.to_string() == "unexpected"));
    }

    #[test]
    fn lists_at_most_three_files_per_atom_and_counts_the_rest() {
        let (out, _) = run_json(
            vec![constrained(
                "aaaa1111",
                &["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
            )],
            Ok(vec![]),
        );
        assert_eq!(
            orphan_check(&out)["details"],
            serde_json::json!(["Atom aaaa1111 (feat: aaaa1111): a.ts, b.ts, c.ts (+2 more)"])
        );
    }

    #[test]
    fn lists_exactly_three_files_without_a_suffix() {
        let (out, _) = run_json(
            vec![constrained("aaaa1111", &["a.ts", "b.ts", "c.ts"])],
            Ok(vec![]),
        );
        assert_eq!(
            orphan_check(&out)["details"],
            serde_json::json!(["Atom aaaa1111 (feat: aaaa1111): a.ts, b.ts, c.ts"])
        );
    }

    #[test]
    fn counts_the_finding_in_summary_info() {
        let (clean_out, _) = run_json(vec![], Ok(vec![]));
        let (out, _) = run_json(
            vec![
                constrained("aaaa1111", &["src/gone.ts"]),
                constrained("bbbb2222", &["src/also-gone.ts"]),
            ],
            Ok(vec![]),
        );
        assert!(orphan_check(&out)["message"]
            .as_str()
            .unwrap()
            .starts_with("2 active atom(s) "));
        assert_eq!(
            out["summary"]["info"].as_u64().unwrap(),
            clean_out["summary"]["info"].as_u64().unwrap() + 1
        );
        assert_eq!(out["summary"]["errors"], 0);
    }
}
