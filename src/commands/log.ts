import type { Command } from 'commander';
import type { AtomRepository } from '../services/atom-repository.js';
import type { SupersessionResolver } from '../services/supersession-resolver.js';
import type { PathResolver } from '../services/path-resolver.js';
import type { IOutputFormatter } from '../interfaces/output-formatter.js';
import type { IGitClient } from '../interfaces/git-client.js';
import type { PathQueryOptions, QueryResult } from '../types/query.js';
import type { FormattableQueryResult } from '../types/output.js';
import { mergeOptions } from './helpers/merge-options.js';
import { buildQueryMeta } from './helpers/build-query-meta.js';
import { parsePositiveInt } from './helpers/option-parsers.js';
import { createCompactOption, toOutputDetail } from './helpers/output-detail.js';
import { resolveFollowRenamesArgs } from './helpers/follow-renames.js';
import { LoreError } from '../util/errors.js';

interface LogCommandOptions {
  readonly followRenames?: boolean;
  readonly limit?: number;
  readonly maxCommits?: number;
  readonly since?: string;
  readonly compact?: boolean;
}

/**
 * Register the `lore log` command.
 * Lore-enriched git log. Shows all Lore-enriched commits in reverse
 * chronological order. Path arguments after `--` are passed through.
 */
export function registerLogCommand(
  program: Command,
  deps: {
    atomRepository: AtomRepository;
    supersessionResolver: SupersessionResolver;
    /** Resolves the single --follow-renames path. */
    pathResolver: PathResolver;
    /** Asks HEAD whether a --follow-renames path is a directory. */
    gitClient: Pick<IGitClient, 'getHeadPathType'>;
    getFormatter: () => IOutputFormatter;
  },
): void {
  program
    .command('log [paths...]')
    .description('Lore-enriched git log')
    .option('--limit <n>', 'Maximum number of results to display', parsePositiveInt)
    .option('--max-commits <n>', 'Maximum git commits to scan (supersession is still resolved against HEAD)', parsePositiveInt)
    .option('--since <date>', 'Only consider commits after this date (supersession is still resolved against HEAD)')
    .option(
      '--follow-renames',
      "Also find atoms recorded under the path's earlier names (exactly one file; uses git log --follow)",
    )
    .addOption(createCompactOption())
    .action(async (paths: string[], _options: LogCommandOptions, command: Command) => {
      const options = mergeOptions<LogCommandOptions>(command);
      const { atomRepository, supersessionResolver, getFormatter } = deps;
      // Validated before any git log walk starts.
      const pathArgs = options.followRenames
        ? await resolveSinglePathFollowArgs(paths, deps)
        : ['--', ...paths];

      let atomsPromise: ReturnType<AtomRepository['findAll']>;

      if (paths.length > 0) {
        // Use git-level path filtering via findByTarget (#24)
        const queryOptions: PathQueryOptions = {
          scope: null,
          follow: false,
          all: false,
          author: null,
          limit: null,
          maxCommits: options.maxCommits ?? null,
          since: options.since ?? null,
        };
        atomsPromise = atomRepository.findByTarget(pathArgs, queryOptions);
      } else {
        const findOptions: { since?: string; maxCommits?: number } = {};
        if (options.since) {
          findOptions.since = options.since;
        }
        if (options.maxCommits !== undefined && options.maxCommits > 0) {
          findOptions.maxCommits = options.maxCommits;
        }
        atomsPromise = atomRepository.findAll(findOptions);
      }

      // Build supersession map (show everything, including superseded atoms).
      // Narrowed log queries (paths, --since, --max-commits) supplement with
      // HEAD-wide superseding atoms so cross-file supersessions stay accurate.
      // That walk is its own git log, so it runs beside the narrowed query.
      const narrowed = paths.length > 0 || Boolean(options.since) || options.maxCommits !== undefined;
      const [atoms, supersedingAtoms] = await Promise.all([
        atomsPromise,
        narrowed ? atomRepository.findSupersedingAtoms() : undefined,
      ]);
      const supersessionMap = supersessionResolver.resolve(atoms, supersedingAtoms);
      const totalAtoms = atoms.length;

      // Apply result limit (--limit) after all filtering
      const displayAtoms = (options.limit !== undefined && options.limit > 0)
        ? atoms.slice(0, options.limit)
        : atoms;

      const result: QueryResult = {
        command: 'log',
        target: paths.length > 0 ? paths.join(', ') : 'all',
        targetType: 'global',
        atoms: displayAtoms,
        meta: buildQueryMeta(totalAtoms, displayAtoms),
      };

      const formattable: FormattableQueryResult = {
        result,
        supersessionMap,
        visibleTrailers: 'all',
        detail: toOutputDetail(options.compact),
      };

      const formatter = getFormatter();
      console.log(formatter.formatQueryResult(formattable));
    });
}

/**
 * git log arguments for `lore log --follow-renames <path>`: exactly one file
 * path, not a line range. Throws LoreError (exit 1) otherwise.
 */
async function resolveSinglePathFollowArgs(
  paths: readonly string[],
  deps: { pathResolver: PathResolver; gitClient: Pick<IGitClient, 'getHeadPathType'> },
): Promise<readonly string[]> {
  if (paths.length !== 1) {
    throw new LoreError('--follow-renames takes exactly one path (git can follow one file).', 1);
  }
  const target = deps.pathResolver.parseTarget(paths[0]);
  if (target.type === 'line-range') {
    throw new LoreError('lore log takes paths; use lore context <file:line>', 1);
  }
  return resolveFollowRenamesArgs(target, deps);
}
