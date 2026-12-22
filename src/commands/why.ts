import type { Command } from 'commander';
import type { AtomRepository } from '../services/atom-repository.js';
import type { SupersessionResolver } from '../services/supersession-resolver.js';
import type { PathResolver } from '../services/path-resolver.js';
import type { IGitClient } from '../interfaces/git-client.js';
import type { IOutputFormatter } from '../interfaces/output-formatter.js';
import type { LoreAtom, SupersessionStatus } from '../types/domain.js';
import type { QueryResult, QueryMeta } from '../types/query.js';
import type { FormattableQueryResult } from '../types/output.js';
import { LoreError } from '../util/errors.js';
import { mergeOptions } from './helpers/merge-options.js';
import { createCompactOption, toOutputDetail } from './helpers/output-detail.js';

interface WhyCommandOptions {
  readonly compact?: boolean;
}

/**
 * Register the `lore why <target>` command.
 * Target must be `file:line` or `file:line-line` format.
 * Uses git blame to find the commit for each line, then extracts Lore trailers.
 *
 * Performance: queries only the specific blame commits (one git log per unique hash)
 * rather than loading all atoms from history. One more git log loads the
 * HEAD-wide superseding atoms and runs beside those lookups.
 */
export function registerWhyCommand(
  program: Command,
  deps: {
    atomRepository: AtomRepository;
    supersessionResolver: SupersessionResolver;
    gitClient: IGitClient;
    pathResolver: PathResolver;
    getFormatter: () => IOutputFormatter;
  },
): void {
  program
    .command('why <target>')
    .description('Decision context for a specific line or line range')
    .addOption(createCompactOption())
    .action(async (target: string, _options: WhyCommandOptions, command: Command) => {
      const options = mergeOptions<WhyCommandOptions>(command);
      const { atomRepository, supersessionResolver, gitClient, pathResolver, getFormatter } = deps;

      const parsedTarget = pathResolver.parseTarget(target);

      if (parsedTarget.type !== 'line-range' || parsedTarget.lineStart === null) {
        throw new LoreError(
          `Target must be file:line or file:line-line format (got "${target}")`,
          1,
        );
      }

      const blameArgs = pathResolver.toGitBlameArgs(parsedTarget);
      const blameLines = await gitClient.blame(
        blameArgs.file,
        blameArgs.lineStart,
        blameArgs.lineEnd,
      );

      if (blameLines.length === 0) {
        throw new LoreError(`No blame data found for ${target}`, 1);
      }

      // Collect unique commit hashes from blame
      const commitHashes = new Set<string>();
      for (const line of blameLines) {
        commitHashes.add(line.commitHash);
      }

      // For each unique commit hash, use atomRepository to look up the atom
      const atoms: LoreAtom[] = [];
      const seenLoreIds = new Set<string>();

      // The superseding-atom walk is its own git log: start it before the
      // lookups so both run side by side.
      const supersedingAtomsPromise =
        commitHashes.size > 0 ? atomRepository.findSupersedingAtoms() : undefined;

      for (const hash of commitHashes) {
        const atom = await atomRepository.findByCommitHash(hash);
        if (atom === null) {
          continue;
        }

        if (seenLoreIds.has(atom.loreId)) {
          continue;
        }

        atoms.push(atom);
        seenLoreIds.add(atom.loreId);
      }

      // Build result
      const meta: QueryMeta = {
        totalAtoms: atoms.length,
        filteredAtoms: atoms.length,
        oldest: atoms.length > 0
          ? new Date(Math.min(...atoms.map((a) => a.date.getTime())))
          : null,
        newest: atoms.length > 0
          ? new Date(Math.max(...atoms.map((a) => a.date.getTime())))
          : null,
      };

      const result: QueryResult = {
        command: 'why',
        target,
        targetType: 'line-range',
        atoms,
        meta,
      };

      // Populate accurate supersession status without hiding the blamed commits
      const supersedingAtoms = atoms.length > 0 ? await supersedingAtomsPromise : [];
      const supersessionMap: Map<string, SupersessionStatus> = supersessionResolver.resolve(
        atoms,
        supersedingAtoms,
      );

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
