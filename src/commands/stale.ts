import type { Command } from 'commander';
import type { AtomRepository } from '../services/atom-repository.js';
import type { SupersessionResolver } from '../services/supersession-resolver.js';
import type { StalenessDetector } from '../services/staleness-detector.js';
import type { PathResolver } from '../services/path-resolver.js';
import type { IOutputFormatter } from '../interfaces/output-formatter.js';
import type { SupersessionStatus } from '../types/domain.js';
import type { PathQueryOptions } from '../types/query.js';
import type { FormattableStalenessResult, StaleAtomReport } from '../types/output.js';
import { STALE_SIGNAL } from '../util/constants.js';
import { mergeOptions } from './helpers/merge-options.js';
import { parseDurationOption, parseNonNegativeInt } from './helpers/option-parsers.js';

interface StaleCommandOptions {
  readonly olderThan?: string;
  readonly drift?: number;
  readonly lowConfidence?: boolean;
}

/**
 * Register the `lore stale [target]` command.
 * Flags potentially outdated knowledge using multiple staleness signals.
 * Target is optional -- if omitted, analyzes all atoms globally.
 */
export function registerStaleCommand(
  program: Command,
  deps: {
    atomRepository: AtomRepository;
    supersessionResolver: SupersessionResolver;
    stalenessDetector: StalenessDetector;
    pathResolver: PathResolver;
    getFormatter: () => IOutputFormatter;
  },
): void {
  program
    .command('stale [target]')
    .description('Flag potentially outdated knowledge')
    .option(
      '--older-than <duration>',
      'Flag atoms older than this; overrides [stale] older_than (e.g., 30d, 2w, 6m, 1y)',
      parseDurationOption,
    )
    .option(
      '--drift <n>',
      'Flag files with more than n commits since the atom; overrides [stale] drift_threshold. Drift counts the commits since the atom that touched the file, on every branch; a merge counts when its result differs from each parent',
      parseNonNegativeInt,
    )
    .option('--low-confidence', 'Flag low-confidence atoms')
    .action(async (target: string | undefined, _options: StaleCommandOptions, command: Command) => {
      const options = mergeOptions<StaleCommandOptions>(command);
      const { atomRepository, supersessionResolver, stalenessDetector, pathResolver, getFormatter } = deps;

      let atomsPromise: ReturnType<AtomRepository['findAll']>;

      if (target) {
        const parsedTarget = pathResolver.parseTarget(target);
        const gitLogArgs = pathResolver.toGitLogArgs(parsedTarget);
        const queryOptions: PathQueryOptions = {
          scope: null,
          follow: false,
          all: false,
          author: null,
          limit: null,
          maxCommits: null,
          since: null,
        };
        atomsPromise = atomRepository.findByTarget(gitLogArgs, queryOptions);
      } else {
        atomsPromise = atomRepository.findAll();
      }

      // Compute supersession for active filtering and dependency-orphan detection.
      // Path-targeted runs load HEAD-wide superseding atoms so cross-file
      // supersessions retire path atoms and flag orphaned dependencies. That
      // walk is its own git log, so it runs beside the path query.
      const [atoms, supersedingAtoms] = await Promise.all([
        atomsPromise,
        target ? atomRepository.findSupersedingAtoms() : undefined,
      ]);
      const supersessionMap: Map<string, SupersessionStatus> = supersessionResolver.resolve(
        atoms,
        supersedingAtoms,
      );

      // Filter to active atoms only (stale check on superseded atoms is not useful)
      const activeAtoms = supersessionResolver.filterActive(atoms, supersessionMap);

      // Determine selected signals up front so unselected expensive signals
      // (specifically git drift) are skipped before running git work.
      const activeSignals: string[] = [];
      if (options.olderThan) activeSignals.push(STALE_SIGNAL.AGE);
      if (options.drift !== undefined) activeSignals.push(STALE_SIGNAL.DRIFT);
      if (options.lowConfidence) activeSignals.push(STALE_SIGNAL.LOW_CONFIDENCE);

      // Run staleness analysis; flag values override the config thresholds
      let reports: StaleAtomReport[] = await stalenessDetector.analyze(
        activeAtoms,
        supersessionMap,
        activeSignals.length > 0
          ? {
              olderThan: options.olderThan,
              driftThreshold: options.drift,
              signals: new Set(activeSignals),
            }
          : { olderThan: options.olderThan, driftThreshold: options.drift },
      );

      // Keep reports that match ANY active signal
      if (activeSignals.length > 0) {
        reports = reports.filter(r => r.reasons.some(reason => activeSignals.includes(reason.signal)));
      }

      const stalenessResult: FormattableStalenessResult = {
        atoms: reports,
      };

      const formatter = getFormatter();
      console.log(formatter.formatStalenessResult(stalenessResult));
    });
}
