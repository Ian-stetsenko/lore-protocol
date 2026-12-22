//! `lore search`: cross-cutting query with filters across all atoms.

use crate::cli::SearchArgs;
use crate::commands::helpers::build_query_meta::build_query_meta;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::output_formatter::OutputFormatter;
use crate::services::atom_repository::{AtomRepository, FindAllOptions};
use crate::services::search_filter::SearchFilter;
use crate::services::supersession_resolver::SupersessionResolver;
use crate::types::output::{FormattableQueryResult, OutputDetail, VisibleTrailers};
use crate::types::query::{QueryResult, ResultTargetType, SearchOptions};
use crate::util::Result;

pub struct SearchDeps<'a> {
    pub atom_repository: &'a AtomRepository<'a>,
    pub supersession_resolver: &'a SupersessionResolver,
    pub search_filter: &'a SearchFilter,
    pub formatter: &'a dyn OutputFormatter,
}

pub fn to_search_options(args: &SearchArgs) -> SearchOptions {
    SearchOptions {
        confidence: args.confidence.clone(),
        scope_risk: args.scope_risk.clone(),
        reversibility: args.reversibility.clone(),
        has: args.has.clone(),
        author: args.author.clone(),
        scope: args.scope.clone(),
        text: args.text.clone(),
        since: args.since.clone(),
        until: args.until.clone(),
        limit: args.limit,
        max_commits: args.max_commits,
    }
}

pub fn run(args: &SearchArgs, deps: &SearchDeps<'_>, io: &mut Io<'_>) -> Result<i32> {
    let options = to_search_options(args);

    let all_atoms = deps.atom_repository.find_all(&FindAllOptions {
        since: options.since.clone(),
        until: options.until.clone(),
        max_commits: options.max_commits,
        ..FindAllOptions::default()
    })?;

    // When date/commit bounds narrow the scan, supplement with the HEAD-wide
    // superseding atoms so cross-file supersessions stay accurate.
    let narrowed_fetch = present(&options.since).is_some()
        || present(&options.until).is_some()
        || options.max_commits.is_some_and(|m| m > 0);
    let superseding_atoms = if narrowed_fetch {
        Some(deps.atom_repository.find_superseding_atoms()?)
    } else {
        None
    };

    // Supersession BEFORE attribute filtering, so a superseding atom that
    // does not match --text/--author/--scope/--has/--confidence still
    // retires its target.
    let supersession_map = deps
        .supersession_resolver
        .resolve_with(&all_atoms, superseding_atoms.as_deref().map(Vec::as_slice));

    let atoms = deps.search_filter.apply_filters(&all_atoms, &options);
    let total_atoms = atoms.len();

    let mut display_atoms = if args.all {
        atoms
    } else {
        deps.supersession_resolver
            .filter_active(&atoms, &supersession_map)
    };

    if let Some(limit) = options.limit.filter(|l| *l > 0) {
        display_atoms.truncate(limit);
    }

    let meta = build_query_meta(total_atoms, &display_atoms);
    let result = QueryResult {
        command: "search".to_owned(),
        target: build_search_target_description(&options),
        target_type: ResultTargetType::Search,
        atoms: display_atoms,
        meta,
    };

    let formattable = FormattableQueryResult {
        result,
        supersession_map,
        visible_trailers: VisibleTrailers::All,
        detail: OutputDetail::from_compact_flag(args.compact),
    };
    io.print(&deps.formatter.format_query_result(&formattable))?;
    Ok(EXIT_OK)
}

fn present(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn build_search_target_description(options: &SearchOptions) -> String {
    let mut parts: Vec<String> = Vec::new();
    let labelled = [
        ("confidence", &options.confidence),
        ("scope-risk", &options.scope_risk),
        ("reversibility", &options.reversibility),
        ("has", &options.has),
        ("author", &options.author),
        ("scope", &options.scope),
    ];
    for (label, value) in labelled {
        if let Some(v) = present(value) {
            parts.push(format!("{label}={v}"));
        }
    }
    if let Some(text) = present(&options.text) {
        parts.push(format!("text=\"{text}\""));
    }
    for (label, value) in [("since", &options.since), ("until", &options.until)] {
        if let Some(v) = present(value) {
            parts.push(format!("{label}={v}"));
        }
    }

    if parts.is_empty() {
        "all".to_owned()
    } else {
        parts.join(", ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::{Cli, Command};
    use crate::formatters::json_formatter::JsonFormatter;
    use crate::interfaces::git_client::{LogOptions, RawCommit};
    use crate::services::trailer_parser::TrailerParser;
    use crate::test_support::{raw_commit, MockGitClient};
    use clap::Parser;
    use serde_json::Value;

    fn parse(args: &[&str]) -> SearchArgs {
        let cli = Cli::try_parse_from(["lore", "search"].iter().chain(args)).expect("valid");
        match cli.command {
            Command::Search(a) => a,
            other => panic!("unexpected {other:?}"),
        }
    }

    fn run_search(git: &MockGitClient, args: &[&str]) -> Value {
        let parser = TrailerParser::new();
        let repo = AtomRepository::new(git, &parser, Vec::new());
        let resolver = SupersessionResolver::new();
        let filter = SearchFilter::new();
        let formatter = JsonFormatter::new();
        let deps = SearchDeps {
            atom_repository: &repo,
            supersession_resolver: &resolver,
            search_filter: &filter,
            formatter: &formatter,
        };
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut io = Io::new(&mut out, &mut err);
        assert_eq!(run(&parse(args), &deps, &mut io).expect("search runs"), 0);
        serde_json::from_slice(&out).expect("json output")
    }

    fn superseding_walks(git: &MockGitClient) -> usize {
        git.log_calls()
            .iter()
            .filter(|(_, options)| *options == LogOptions::SUPERSEDING_ONLY)
            .count()
    }

    fn commit(id: &str, subject: &str, extra: &str) -> RawCommit {
        raw_commit()
            .hash(&format!("hash-{id}"))
            .subject(subject)
            .trailers(&format!("Lore-id: {id}{extra}"))
            .build()
    }

    #[test]
    fn runs_the_superseding_atom_walk_for_a_fetch_narrowed_by_since_until_or_max_commits() {
        for argv in [
            vec!["--since", "2026-01-01"],
            vec!["--until", "2026-12-31"],
            vec!["--max-commits", "50"],
        ] {
            let git = MockGitClient::new();
            run_search(&git, &argv);
            assert_eq!(superseding_walks(&git), 1, "{argv:?}");
        }
    }

    #[test]
    fn skips_the_superseding_atom_walk_without_a_narrowing_option() {
        for argv in [vec![], vec!["--confidence", "high"]] {
            let git = MockGitClient::new();
            run_search(&git, &argv);
            assert_eq!(superseding_walks(&git), 0, "{argv:?}");
        }
    }

    #[test]
    fn a_superseder_that_fails_the_filters_still_retires_its_target() {
        let git = MockGitClient::new();
        git.set_log_result(vec![
            commit("bbbb2222", "chore: replace", "\nSupersedes: aaaa1111"),
            commit("aaaa1111", "feat: rotate keys", ""),
        ]);

        let hidden = run_search(&git, &["--text", "rotate"]);
        let shown = run_search(&git, &["--text", "rotate", "--all"]);

        assert_eq!(hidden["results"].as_array().map(Vec::len), Some(0));
        assert_eq!(shown["results"][0]["superseded_by"], "bbbb2222");
    }

    #[test]
    fn target_description_lists_active_filters_in_order() {
        let options = SearchOptions {
            confidence: Some("high".into()),
            text: Some("rotate".into()),
            until: Some("2025-01-01".into()),
            ..Default::default()
        };
        assert_eq!(
            build_search_target_description(&options),
            "confidence=high, text=\"rotate\", until=2025-01-01"
        );
        assert_eq!(
            build_search_target_description(&SearchOptions::default()),
            "all"
        );
    }
}
