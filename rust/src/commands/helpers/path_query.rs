//! Shared pipeline for the path-scoped query commands (`context`,
//! `constraints`, `rejected`, `directives`, `tested`).
//!
//! Each command follows the same resolve -> query -> follow -> relevance ->
//! supersession -> limit -> format pipeline, differing only in which trailers
//! are visible (Template Method via composition). When only some trailers
//! are visible, atoms carrying none of them are dropped.

use crate::cli::PathQueryArgs;
use crate::commands::helpers::build_query_meta::build_query_meta;
use crate::commands::helpers::follow_renames::resolve_follow_renames_args;
use crate::commands::{Io, EXIT_OK};
use crate::interfaces::git_client::GitClient;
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
    /// Asks HEAD whether a `--follow-renames` target is a directory.
    pub git_client: &'a dyn GitClient,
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
    // given). Every usage error is raised before any git walk starts. Step
    // 3's superseding-atom walk is its own git log and runs with the query.
    let plan = plan_query(args, deps)?;
    let mut atoms = match &plan.source {
        QuerySource::Scope(scope) => deps.atom_repository.find_by_scope(scope, &options)?,
        QuerySource::Target(git_log_args) => deps
            .atom_repository
            .find_by_target(git_log_args, &options)?,
    };
    let head_superseding_atoms = deps.atom_repository.find_superseding_atoms()?;
    let QueryPlan {
        target_type,
        target_display,
        ..
    } = plan;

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
    let superseding_atoms: &[LoreAtom] = if atoms.is_empty() {
        &[]
    } else {
        &head_superseding_atoms
    };
    let supersession_map = deps
        .supersession_resolver
        .resolve_with(&atoms, Some(superseding_atoms));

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

/// What step 1 queries: a conventional-commit scope or a resolved path target.
enum QuerySource {
    Scope(String),
    Target(Vec<String>),
}

struct QueryPlan {
    source: QuerySource,
    target_type: ResultTargetType,
    target_display: String,
}

/// Validate the target / `--scope` / `--follow-renames` combination and
/// resolve the git log arguments, without starting any git log walk. An
/// empty value counts as absent (JS truthiness).
fn plan_query(args: &PathQueryArgs, deps: &PathQueryDeps<'_>) -> Result<QueryPlan> {
    if let Some(scope) = args.scope.as_deref().filter(|s| !s.is_empty()) {
        if args.follow_renames {
            return Err(LoreError::new(
                "--follow-renames needs a file target; --scope replaces the target.",
            ));
        }
        return Ok(QueryPlan {
            source: QuerySource::Scope(scope.to_owned()),
            target_type: ResultTargetType::Global,
            target_display: format!("scope:{scope}"),
        });
    }
    let Some(target) = args.target.as_deref().filter(|t| !t.is_empty()) else {
        return Err(LoreError::new(
            "Missing target: pass a <target> path or --scope <name>.",
        ));
    };
    let parsed = deps.path_resolver.parse_target(target);
    let git_log_args = if args.follow_renames {
        resolve_follow_renames_args(&parsed, deps.path_resolver, deps.git_client)?
    } else {
        deps.path_resolver.to_git_log_args(&parsed)
    };
    Ok(QueryPlan {
        source: QuerySource::Target(git_log_args),
        target_type: ResultTargetType::Target(parsed.target_type),
        target_display: target.to_owned(),
    })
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
