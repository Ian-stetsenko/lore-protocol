//! `lore why <file:line[-line]>`: decision context for specific lines.
//!
//! Uses git blame to find the commit for each line, then looks up only
//! those commits (one `git log -1` per unique hash) rather than loading all
//! atoms from history. One more `git log` loads the HEAD-wide superseding
//! atoms so each blamed atom shows its real supersession status.

use std::collections::HashSet;

use crate::cli::WhyArgs;
use crate::commands::helpers::build_query_meta::build_query_meta;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::git_client::GitClient;
use crate::interfaces::output_formatter::OutputFormatter;
use crate::services::atom_repository::AtomRepository;
use crate::services::path_resolver::PathResolver;
use crate::services::supersession_resolver::SupersessionResolver;
use crate::types::domain::LoreAtom;
use crate::types::output::{FormattableQueryResult, OutputDetail, VisibleTrailers};
use crate::types::query::{QueryResult, ResultTargetType, TargetType};
use crate::util::{LoreError, Result};

pub struct WhyDeps<'a> {
    pub atom_repository: &'a AtomRepository<'a>,
    pub supersession_resolver: &'a SupersessionResolver,
    pub git_client: &'a dyn GitClient,
    pub path_resolver: &'a PathResolver,
    pub formatter: &'a dyn OutputFormatter,
}

pub fn run(args: &WhyArgs, deps: &WhyDeps<'_>, io: &mut Io<'_>) -> Result<i32> {
    let target = deps.path_resolver.parse_target(&args.target);

    if target.target_type != TargetType::LineRange || target.line_start.is_none() {
        return Err(LoreError::new(format!(
            "Target must be file:line or file:line-line format (got \"{}\")",
            args.target
        )));
    }

    let blame_args = deps.path_resolver.to_git_blame_args(&target);
    let blame_lines =
        deps.git_client
            .blame(&blame_args.file, blame_args.line_start, blame_args.line_end)?;

    if blame_lines.is_empty() {
        return Err(LoreError::new(format!(
            "No blame data found for {}",
            args.target
        )));
    }

    // Unique commit hashes in first-seen order.
    let mut seen_hashes: HashSet<&str> = HashSet::new();
    let mut hashes: Vec<&str> = Vec::new();
    for line in &blame_lines {
        if seen_hashes.insert(&line.commit_hash) {
            hashes.push(&line.commit_hash);
        }
    }

    let mut atoms: Vec<LoreAtom> = Vec::new();
    let mut seen_lore_ids: HashSet<String> = HashSet::new();
    for hash in hashes {
        let Some(atom) = deps.atom_repository.find_by_commit_hash(hash)? else {
            continue;
        };
        if seen_lore_ids.insert(atom.lore_id.clone()) {
            atoms.push(atom);
        }
    }

    let meta = build_query_meta(atoms.len(), &atoms);
    // Accurate supersession status, without hiding the blamed commits.
    let superseding_atoms = if atoms.is_empty() {
        None
    } else {
        Some(deps.atom_repository.find_superseding_atoms()?)
    };
    let supersession_map = deps
        .supersession_resolver
        .resolve_with(&atoms, superseding_atoms.as_deref().map(Vec::as_slice));

    let result = QueryResult {
        command: "why".to_owned(),
        target: args.target.clone(),
        target_type: ResultTargetType::Target(TargetType::LineRange),
        atoms,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formatters::json_formatter::JsonFormatter;
    use crate::interfaces::git_client::{BlameLine, LogOptions};
    use crate::services::trailer_parser::TrailerParser;
    use crate::test_support::{raw_commit, MockGitClient};
    use serde_json::Value;

    const HASH: &str = "1111111111111111111111111111111111111111";

    fn run_why(git: &MockGitClient, compact: bool) -> Value {
        let parser = TrailerParser::new();
        let repo = AtomRepository::new(git, &parser, Vec::new());
        let resolver = SupersessionResolver::new();
        let path_resolver = PathResolver::new();
        let formatter = JsonFormatter::new();
        let deps = WhyDeps {
            atom_repository: &repo,
            supersession_resolver: &resolver,
            git_client: git,
            path_resolver: &path_resolver,
            formatter: &formatter,
        };
        let args = WhyArgs {
            target: "src/a.ts:1".to_owned(),
            compact,
        };
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut io = Io::new(&mut out, &mut err);
        assert_eq!(run(&args, &deps, &mut io).expect("why runs"), 0);
        serde_json::from_slice(&out).expect("json output")
    }

    fn blamed_git() -> MockGitClient {
        let git = MockGitClient::new();
        git.set_blame_result(vec![BlameLine {
            commit_hash: HASH.to_owned(),
            line_number: 1,
            content: "x".to_owned(),
        }]);
        git.set_log(|args, options| {
            Ok(if options == LogOptions::SUPERSEDING_ONLY {
                vec![raw_commit()
                    .hash("2222222222222222222222222222222222222222")
                    .trailers("Lore-id: bbbb2222\nSupersedes: aaaa1111")
                    .build()]
            } else if args.iter().any(|a| a == HASH) {
                vec![raw_commit()
                    .hash(HASH)
                    .trailers("Lore-id: aaaa1111")
                    .build()]
            } else {
                Vec::new()
            })
        });
        git
    }

    #[test]
    fn shows_the_real_supersession_status_of_a_blamed_atom_without_hiding_it() {
        let out = run_why(&blamed_git(), false);

        assert_eq!(out["results"][0]["lore_id"], "aaaa1111");
        assert_eq!(out["results"][0]["superseded"], true);
        assert_eq!(out["results"][0]["superseded_by"], "bbbb2222");
    }

    #[test]
    fn skips_the_superseding_atom_walk_when_no_blamed_commit_is_an_atom() {
        let git = MockGitClient::new();
        git.set_blame_result(vec![BlameLine {
            commit_hash: HASH.to_owned(),
            line_number: 1,
            content: "x".to_owned(),
        }]);

        run_why(&git, false);

        assert!(git
            .log_calls()
            .iter()
            .all(|(_, options)| *options != LogOptions::SUPERSEDING_ONLY));
    }

    #[test]
    fn compact_omits_the_heavy_fields() {
        let out = run_why(&blamed_git(), true);

        assert_eq!(out["meta"]["compact"], true);
        assert!(out["results"][0].get("commit").is_none());
    }
}
