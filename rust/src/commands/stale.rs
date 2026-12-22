//! `lore stale [target]`: flag potentially outdated knowledge.

use crate::cli::StaleArgs;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::output_formatter::OutputFormatter;
use crate::services::atom_repository::{AtomRepository, FindAllOptions};
use crate::services::path_resolver::PathResolver;
use crate::services::staleness_detector::{StaleOverrides, StalenessDetector};
use crate::services::supersession_resolver::SupersessionResolver;
use crate::types::output::{FormattableStalenessResult, StaleSignal};
use crate::types::query::PathQueryOptions;
use crate::util::Result;

pub struct StaleDeps<'a> {
    pub atom_repository: &'a AtomRepository<'a>,
    pub supersession_resolver: &'a SupersessionResolver,
    pub staleness_detector: &'a StalenessDetector<'a>,
    pub path_resolver: &'a PathResolver,
    pub formatter: &'a dyn OutputFormatter,
}

pub fn run(args: &StaleArgs, deps: &StaleDeps<'_>, io: &mut Io<'_>) -> Result<i32> {
    let target = args.target.as_deref().filter(|t| !t.is_empty());
    let atoms = match target {
        Some(target) => {
            let parsed = deps.path_resolver.parse_target(target);
            let git_log_args = deps.path_resolver.to_git_log_args(&parsed);
            deps.atom_repository
                .find_by_target(&git_log_args, &PathQueryOptions::default())?
        }
        None => deps.atom_repository.find_all(&FindAllOptions::default())?,
    };

    // Supersession for active filtering and dependency-orphan detection;
    // stale checks only make sense for active atoms. Path-targeted runs load
    // the HEAD-wide superseding atoms so cross-file supersessions retire
    // path atoms and flag orphaned dependencies.
    let superseding_atoms = if target.is_some() {
        Some(deps.atom_repository.find_superseding_atoms()?)
    } else {
        None
    };
    let supersession_map = deps
        .supersession_resolver
        .resolve_with(&atoms, superseding_atoms.as_deref().map(Vec::as_slice));
    let active_atoms = deps
        .supersession_resolver
        .filter_active(&atoms, &supersession_map);

    // The same flags select signals, decided up front so unselected
    // expensive signals (git drift) are skipped before any git work.
    let mut active_signals: Vec<StaleSignal> = Vec::new();
    if args.older_than.as_deref().is_some_and(|v| !v.is_empty()) {
        active_signals.push(StaleSignal::Age);
    }
    if args.drift.is_some() {
        active_signals.push(StaleSignal::Drift);
    }
    if args.low_confidence {
        active_signals.push(StaleSignal::LowConfidence);
    }

    // Flag values override the config thresholds.
    let overrides = StaleOverrides {
        older_than: args.older_than.clone(),
        drift_threshold: args.drift,
        signals: active_signals.clone(),
    };
    let mut reports =
        deps.staleness_detector
            .analyze_with(&active_atoms, &supersession_map, &overrides);

    // Keep reports matching ANY requested signal.
    if !active_signals.is_empty() {
        reports.retain(|r| {
            r.reasons
                .iter()
                .any(|reason| active_signals.contains(&reason.signal))
        });
    }

    let result = FormattableStalenessResult { atoms: reports };
    io.print(&deps.formatter.format_staleness_result(&result))?;
    Ok(EXIT_OK)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::{Cli, Command};
    use crate::formatters::json_formatter::JsonFormatter;
    use crate::interfaces::git_client::LogOptions;
    use crate::services::trailer_parser::TrailerParser;
    use crate::test_support::{raw_commit, MockGitClient};
    use crate::types::config::LoreConfig;
    use clap::Parser;
    use serde_json::Value;

    fn parse(args: &[&str]) -> StaleArgs {
        let cli = Cli::try_parse_from(["lore", "stale"].iter().chain(args)).expect("valid");
        match cli.command {
            Command::Stale(a) => a,
            other => panic!("unexpected {other:?}"),
        }
    }

    fn run_stale(git: &MockGitClient, args: &[&str]) -> Value {
        let parser = TrailerParser::new();
        let repo = AtomRepository::new(git, &parser, Vec::new());
        let resolver = SupersessionResolver::new();
        let config = LoreConfig::default();
        let detector = StalenessDetector::new(git, &config);
        let path_resolver = PathResolver::new();
        let formatter = JsonFormatter::new();
        let deps = StaleDeps {
            atom_repository: &repo,
            supersession_resolver: &resolver,
            staleness_detector: &detector,
            path_resolver: &path_resolver,
            formatter: &formatter,
        };
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut io = Io::new(&mut out, &mut err);
        assert_eq!(run(&parse(args), &deps, &mut io).expect("stale runs"), 0);
        serde_json::from_slice(&out).expect("json output")
    }

    fn superseding_walks(git: &MockGitClient) -> usize {
        git.log_calls()
            .iter()
            .filter(|(_, options)| *options == LogOptions::SUPERSEDING_ONLY)
            .count()
    }

    fn low_confidence_atom_git() -> MockGitClient {
        let git = MockGitClient::new();
        git.set_log_result(vec![raw_commit()
            .hash("hash-aaaa1111")
            .trailers("Lore-id: aaaa1111\nConfidence: low")
            .files(&["src/a.ts"])
            .build()]);
        git
    }

    #[test]
    fn skips_git_drift_work_when_only_low_confidence_is_selected() {
        let git = low_confidence_atom_git();
        git.set_count_commits_since_batch(|_| Ok(std::collections::HashMap::new()));

        let out = run_stale(&git, &["--low-confidence"]);

        assert!(git.count_commits_since_batch_calls().is_empty());
        assert!(git.count_commits_since_calls().is_empty());
        assert_eq!(out["stale_atoms"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn runs_the_superseding_atom_walk_beside_a_target_query() {
        let git = low_confidence_atom_git();

        run_stale(&git, &["src/"]);

        assert_eq!(superseding_walks(&git), 1);
    }

    #[test]
    fn skips_the_superseding_atom_walk_without_a_target() {
        let git = low_confidence_atom_git();

        run_stale(&git, &[]);

        assert_eq!(superseding_walks(&git), 0);
    }
}
