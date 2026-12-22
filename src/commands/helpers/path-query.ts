import type { Command } from 'commander';
import type { AtomRepository } from '../../services/atom-repository.js';
import type { SupersessionResolver } from '../../services/supersession-resolver.js';
import type { PathResolver } from '../../services/path-resolver.js';
import type { IOutputFormatter } from '../../interfaces/output-formatter.js';
import type { IGitClient } from '../../interfaces/git-client.js';
import type { LoreConfig } from '../../types/config.js';
import type { TrailerKey, LoreAtom, SupersessionStatus } from '../../types/domain.js';
import type { PathQueryOptions, QueryResult, TargetType } from '../../types/query.js';
import type { FormattableQueryResult } from '../../types/output.js';
import { buildQueryMeta } from './build-query-meta.js';
import { parsePositiveInt } from './option-parsers.js';
import { createCompactOption, toOutputDetail } from './output-detail.js';
import { LoreError } from '../../util/errors.js';
import { hasAnyTrailer } from '../../util/trailer-presence.js';
import { resolveFollowRenamesArgs } from './follow-renames.js';

export interface PathQueryDeps {
  readonly atomRepository: AtomRepository;
  readonly supersessionResolver: SupersessionResolver;
  readonly pathResolver: PathResolver;
  /** Asks HEAD whether a --follow-renames target is a directory. */
  readonly gitClient: Pick<IGitClient, 'getHeadPathType'>;
  readonly getFormatter: () => IOutputFormatter;
  readonly config: LoreConfig;
}

export interface PathQueryCommandOptions {
  readonly scope?: string;
  readonly follow?: boolean;
  readonly followRenames?: boolean;
  readonly all?: boolean;
  readonly author?: string;
  readonly limit?: number;
  readonly maxCommits?: number;
  readonly since?: string;
  readonly compact?: boolean;
}

/**
 * Shared helper for path-scoped query commands (context, constraints, rejected,
 * directives, tested). Each command follows the same resolve -> query -> filter ->
 * format pipeline, differing only in which trailers are visible. When only some
 * trailers are visible, atoms carrying none of them are dropped.
 *
 * GoF: Template Method (via composition, not inheritance).
 */
export async function executePathQuery(
  target: string | undefined,
  options: PathQueryCommandOptions,
  deps: PathQueryDeps,
  commandName: string,
  visibleTrailers: readonly TrailerKey[] | 'all',
): Promise<void> {
  const { atomRepository, supersessionResolver, getFormatter, config } = deps;

  const queryOptions: PathQueryOptions = {
    scope: options.scope ?? null,
    follow: options.follow ?? false,
    all: options.all ?? false,
    author: options.author ?? null,
    limit: options.limit ?? null,
    maxCommits: options.maxCommits ?? null,
    since: options.since ?? null,
  };

  // Step 1: Resolve target or use --scope (--scope wins when both are given).
  // Every usage error is raised before any git walk starts. Step 3's
  // superseding-atom walk is its own git log, so it runs beside the
  // target/scope query; awaiting both together means a failing query never
  // leaves the walk's rejection unhandled.
  const plan = await planQuery(target, options, deps);
  const [queriedAtoms, headSupersedingAtoms] = await Promise.all([
    plan.kind === 'scope'
      ? atomRepository.findByScope(plan.scope, queryOptions)
      : atomRepository.findByTarget(plan.gitLogArgs, queryOptions),
    atomRepository.findSupersedingAtoms(),
  ]);
  let atoms: LoreAtom[] = queriedAtoms;
  const targetType: TargetType | 'search' | 'global' = plan.targetType;
  const targetDisplay = plan.targetDisplay;

  // Step 2: Follow links if requested
  if (queryOptions.follow && atoms.length > 0) {
    atoms = await atomRepository.resolveFollowLinks(atoms, config.follow.maxDepth);
  }

  // Step 2b: Keep only atoms that carry at least one visible trailer, so a
  // narrow verb (constraints, rejected, ...) never lists an atom without one
  const relevantAtoms = selectRelevant(atoms, visibleTrailers);
  const totalAtoms = relevantAtoms.length;

  // Step 3: Compute supersession against HEAD-wide superseding atoms so
  // cross-file supersessions still retire matching atoms on this path/scope.
  // It runs on the unfiltered atoms: a superseding atom without any visible
  // trailer still retires the atoms it supersedes.
  const supersedingAtoms = atoms.length > 0 ? headSupersedingAtoms : [];
  const supersessionMap: Map<string, SupersessionStatus> = supersessionResolver.resolve(
    atoms,
    supersedingAtoms,
  );

  // Step 4: Filter superseded atoms unless --all
  let displayAtoms: readonly LoreAtom[];
  if (queryOptions.all) {
    displayAtoms = relevantAtoms;
  } else {
    displayAtoms = supersessionResolver.filterActive(relevantAtoms, supersessionMap);
  }

  // Step 4b: Apply result limit (--limit) after supersession filtering
  if (queryOptions.limit !== null && queryOptions.limit > 0) {
    displayAtoms = displayAtoms.slice(0, queryOptions.limit);
  }

  // Step 5: Build QueryResult
  const result: QueryResult = {
    command: commandName,
    target: targetDisplay,
    targetType,
    atoms: displayAtoms,
    meta: buildQueryMeta(totalAtoms, displayAtoms),
  };

  const formattable: FormattableQueryResult = {
    result,
    supersessionMap,
    visibleTrailers,
    detail: toOutputDetail(options.compact),
  };

  // Step 6: Format and output
  const formatter = getFormatter();
  console.log(formatter.formatQueryResult(formattable));
}

/** What step 1 queries: a conventional-commit scope or a resolved path target. */
type QueryPlan =
  | {
    readonly kind: 'scope';
    readonly scope: string;
    readonly targetType: 'global';
    readonly targetDisplay: string;
  }
  | {
    readonly kind: 'target';
    readonly gitLogArgs: readonly string[];
    readonly targetType: TargetType;
    readonly targetDisplay: string;
  };

/**
 * Validate the target / --scope / --follow-renames combination and resolve
 * the git log arguments, without starting any git log walk.
 */
async function planQuery(
  target: string | undefined,
  options: PathQueryCommandOptions,
  deps: PathQueryDeps,
): Promise<QueryPlan> {
  if (options.scope) {
    if (options.followRenames) {
      throw new LoreError('--follow-renames needs a file target; --scope replaces the target.', 1);
    }
    return { kind: 'scope', scope: options.scope, targetType: 'global', targetDisplay: `scope:${options.scope}` };
  }
  if (!target) {
    throw new LoreError('Missing target: pass a <target> path or --scope <name>.', 1);
  }
  const parsedTarget = deps.pathResolver.parseTarget(target);
  const gitLogArgs = options.followRenames
    ? await resolveFollowRenamesArgs(parsedTarget, deps)
    : deps.pathResolver.toGitLogArgs(parsedTarget);
  return { kind: 'target', gitLogArgs, targetType: parsedTarget.type, targetDisplay: target };
}

/**
 * Atoms with at least one of the visible trailers; every atom when all are visible.
 */
function selectRelevant(
  atoms: readonly LoreAtom[],
  visibleTrailers: readonly TrailerKey[] | 'all',
): readonly LoreAtom[] {
  if (visibleTrailers === 'all') {
    return atoms;
  }
  return atoms.filter((atom) => hasAnyTrailer(atom, visibleTrailers));
}

/**
 * Add the standard path-scoped query options to a command.
 */
export function addPathQueryOptions(cmd: Command): Command {
  return cmd
    .option('--scope <name>', 'Filter by conventional commit scope instead of path')
    .option('--follow', 'Transitively follow Related/Supersedes/Depends-on links')
    .option(
      '--follow-renames',
      "Also find atoms recorded under the file's earlier names (one file target; uses git log --follow)",
    )
    .option('--all', 'Include superseded entries')
    .option('--author <email>', 'Filter by commit author')
    .option('--limit <n>', 'Maximum number of results to display', parsePositiveInt)
    .option('--max-commits <n>', 'Maximum git commits to scan (supersession is still resolved against HEAD)', parsePositiveInt)
    .option('--since <date>', 'Only consider commits after this date (supersession is still resolved against HEAD)')
    .addOption(createCompactOption());
}
