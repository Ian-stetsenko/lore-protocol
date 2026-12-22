//! Shared pipeline for the path-scoped query commands (`context`,
//! `constraints`, `rejected`, `directives`, `tested`).
//!
//! Each command follows the same resolve -> query -> follow -> relevance ->
//! supersession -> limit -> format pipeline, differing only in which trailers
//! are visible (Template Method via composition). When only some trailers
//! are visible, atoms carrying none of them are dropped.

use crate::cli::PathQueryArgs;
use crate::commands::helpers::build_query_meta::build_query_meta;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::output_formatter::OutputFormatter;
use crate::services::atom_repository::AtomRepository;
use crate::services::path_resolver::PathResolver;
use crate::services::supersession_resolver::SupersessionResolver;
use crate::types::config::LoreConfig;
use crate::types::domain::LoreAtom;
use crate::types::output::{FormattableQueryResult, OutputDetail, VisibleTrailers};
use crate::types::query::{PathQueryOptions, QueryResult, ResultTargetType};
use crate::util::{LoreError, Result};

pub struct PathQueryDeps<'a> {
    pub atom_repository: &'a AtomRepository<'a>,
    pub supersession_resolver: &'a SupersessionResolver,
    pub path_resolver: &'a PathResolver,
    pub formatter: &'a dyn OutputFormatter,
    pub config: &'a LoreConfig,
}

/// Map CLI flags onto the repository's query options.
pub fn to_query_options(args: &PathQueryArgs) -> PathQueryOptions {
    PathQueryOptions {
        scope: args.scope.clone(),
        follow: args.follow,
        all: args.all,
        author: args.author.clone(),
        limit: args.limit,
        max_commits: args.max_commits,
        since: args.since.clone(),
    }
}

pub fn execute_path_query(
    args: &PathQueryArgs,
    deps: &PathQueryDeps<'_>,
    command_name: &str,
    visible_trailers: VisibleTrailers,
    io: &mut Io<'_>,
) -> Result<i32> {
    let options = to_query_options(args);

    // Step 1: resolve the target or use --scope (--scope wins when both are
    // given; an empty value counts as absent, JS truthiness)
    let scope = options.scope.as_deref().filter(|s| !s.is_empty());
    let target = args.target.as_deref().filter(|t| !t.is_empty());
    let (mut atoms, target_type, target_display) = match (scope, target) {
        (Some(scope), _) => (
            deps.atom_repository.find_by_scope(scope, &options)?,
            ResultTargetType::Global,
            format!("scope:{scope}"),
        ),
        (None, None) => {
            return Err(LoreError::new(
                "Missing target: pass a <target> path or --scope <name>.",
            ))
        }
        (None, Some(target)) => {
            let parsed = deps.path_resolver.parse_target(target);
            let git_log_args = deps.path_resolver.to_git_log_args(&parsed);
            (
                deps.atom_repository
                    .find_by_target(&git_log_args, &options)?,
                ResultTargetType::Target(parsed.target_type),
                target.to_owned(),
            )
        }
    };

    // Step 2: follow links if requested
    if options.follow && !atoms.is_empty() {
        atoms = deps
            .atom_repository
            .resolve_follow_links(&atoms, deps.config.follow.max_depth)?;
    }

    // Step 2b: keep only atoms carrying at least one visible trailer, so a
    // narrow verb (constraints, rejected, ...) never lists an atom without one
    let relevant_atoms = select_relevant(&atoms, &visible_trailers);
    let total_atoms = relevant_atoms.len();

    // Step 3: compute supersession against the HEAD-wide superseding atoms,
    // so cross-file supersessions still retire atoms on this path/scope. It
    // runs on the unfiltered atoms: a superseding atom without any visible
    // trailer still retires the atoms it supersedes.
    let superseding_atoms = if atoms.is_empty() {
        None
    } else {
        Some(deps.atom_repository.find_superseding_atoms()?)
    };
    let supersession_map = deps
        .supersession_resolver
        .resolve_with(&atoms, superseding_atoms.as_deref().map(Vec::as_slice));

    // Step 4: hide superseded atoms unless --all
    let mut display_atoms = if options.all {
        relevant_atoms
    } else {
        deps.supersession_resolver
            .filter_active(&relevant_atoms, &supersession_map)
    };

    // Step 4b: result limit after supersession filtering
    if let Some(limit) = options.limit.filter(|l| *l > 0) {
        display_atoms.truncate(limit);
    }

    // Step 5: build the result
    let meta = build_query_meta(total_atoms, &display_atoms);
    let result = QueryResult {
        command: command_name.to_owned(),
        target: target_display,
        target_type,
        atoms: display_atoms,
        meta,
    };

    // Step 6: format and print
    let formattable = FormattableQueryResult {
        result,
        supersession_map,
        visible_trailers,
        detail: OutputDetail::from_compact_flag(args.compact),
    };
    io.print(&deps.formatter.format_query_result(&formattable))?;
    Ok(EXIT_OK)
}

/// Atoms with at least one of the visible trailers; every atom when all are
/// visible.
fn select_relevant(atoms: &[LoreAtom], visible_trailers: &VisibleTrailers) -> Vec<LoreAtom> {
    match visible_trailers {
        VisibleTrailers::All => atoms.to_vec(),
        VisibleTrailers::Only(keys) => atoms
            .iter()
            .filter(|atom| atom.trailers.has_any_value(keys))
            .cloned()
            .collect(),
    }
}

#[cfg(test)]
mod tests;
