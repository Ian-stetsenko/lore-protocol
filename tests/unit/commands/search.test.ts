import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerSearchCommand } from '../../../src/commands/search.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { SupersessionResolver } from '../../../src/services/supersession-resolver.js';
import type { SearchFilter } from '../../../src/services/search-filter.js';
import type { IOutputFormatter } from '../../../src/interfaces/output-formatter.js';
import type { LoreAtom } from '../../../src/types/domain.js';

interface Harness {
  readonly program: Command;
  readonly findAll: ReturnType<typeof vi.fn>;
  readonly findSupersedingAtoms: ReturnType<typeof vi.fn>;
  readonly consoleSpy: ReturnType<typeof vi.spyOn>;
}

function buildHarness(): Harness {
  const findAll = vi.fn().mockResolvedValue([]);
  const findSupersedingAtoms = vi.fn().mockResolvedValue([]);
  const atomRepository = { findAll, findSupersedingAtoms } as unknown as AtomRepository;
  const supersessionResolver = {
    resolve: vi.fn(() => new Map()),
    filterActive: vi.fn((atoms: readonly LoreAtom[]) => atoms),
  } as unknown as SupersessionResolver;
  const searchFilter = {
    applyFilters: vi.fn((atoms: readonly LoreAtom[]) => atoms),
  } as unknown as SearchFilter;
  const formatQueryResult = vi.fn(() => '');
  const formatter = { formatQueryResult } as unknown as IOutputFormatter;

  const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  const program = new Command();
  program.exitOverride();
  registerSearchCommand(program, {
    atomRepository,
    supersessionResolver,
    searchFilter,
    getFormatter: () => formatter,
  });

  return { program, findAll, findSupersedingAtoms, consoleSpy };
}

describe('registerSearchCommand superseding-atom walk', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['--since', ['--since', '2026-01-01']],
    ['--until', ['--until', '2026-12-31']],
    ['--max-commits', ['--max-commits', '50']],
  ] as const)('should start the walk beside a fetch narrowed by %s', async (_flag, argv) => {
    let finishFetch = (): void => undefined;
    const harness = buildHarness();
    harness.findAll.mockReturnValue(
      new Promise<LoreAtom[]>((resolve) => {
        finishFetch = () => resolve([]);
      }),
    );

    const run = harness.program.parseAsync(['node', 'lore', 'search', ...argv]);
    await vi.waitFor(() => expect(harness.findSupersedingAtoms).toHaveBeenCalledTimes(1));

    finishFetch();
    await run;
  });

  it.each([[[]], [['--confidence', 'high']]])(
    'should skip the walk without a narrowing option: %j',
    async (argv) => {
      const harness = buildHarness();

      await harness.program.parseAsync(['node', 'lore', 'search', ...argv]);

      expect(harness.findSupersedingAtoms).not.toHaveBeenCalled();
    },
  );
});
