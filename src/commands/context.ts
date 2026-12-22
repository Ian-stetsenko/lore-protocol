import type { Command } from 'commander';
import type { TrailerKey } from '../types/domain.js';
import { executePathQuery, addPathQueryOptions, type PathQueryDeps, type PathQueryCommandOptions } from './helpers/path-query.js';
import { mergeOptions } from './helpers/merge-options.js';
import { trailerKeyListParser } from './helpers/option-parsers.js';
import { SELECTABLE_TRAILER_KEYS } from '../util/constants.js';

interface ContextCommandOptions extends PathQueryCommandOptions {
  readonly only?: readonly TrailerKey[];
}

/**
 * Register the `lore context [target]` command.
 * Full lore summary showing ALL trailer types, or only the trailers named by
 * `--only` (atoms carrying none of them are dropped).
 */
export function registerContextCommand(
  program: Command,
  deps: PathQueryDeps,
): void {
  const cmd = program
    .command('context [target]')
    .description('Full lore summary for a code region')
    .option(
      '--only <keys>',
      'Show only these Lore trailers, comma-separated (e.g. constraint,rejected,directive); custom trailers are still shown',
      trailerKeyListParser(SELECTABLE_TRAILER_KEYS),
    );

  addPathQueryOptions(cmd);

  cmd.action(async (target: string | undefined, _options: ContextCommandOptions, command: Command) => {
    const options = mergeOptions<ContextCommandOptions>(command);
    await executePathQuery(target, options, deps, 'context', options.only ?? 'all');
  });
}
