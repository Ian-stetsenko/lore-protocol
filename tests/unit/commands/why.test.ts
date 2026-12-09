import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerWhyCommand } from '../../../src/commands/why.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { SupersessionResolver } from '../../../src/services/supersession-resolver.js';
import type { IGitClient } from '../../../src/interfaces/git-client.js';
import type { PathResolver } from '../../../src/services/path-resolver.js';
import type { IOutputFormatter } from '../../../src/interfaces/output-formatter.js';

interface Harness {
  readonly program: Command;
  readonly findByCommitHash: ReturnType<typeof vi.fn>;
  readonly findSupersedingAtoms: ReturnType<typeof vi.fn>;
  readonly consoleSpy: ReturnType<typeof vi.spyOn>;
}

function buildHarness(): Harness {
  const findByCommitHash = vi.fn().mockResolvedValue(null);
  const findSupersedingAtoms = vi.fn().mockResolvedValue([]);
  const atomRepository = { findByCommitHash, findSupersedingAtoms } as unknown as AtomRepository;
  const supersessionResolver = {
    resolve: vi.fn(() => new Map()),
  } as unknown as SupersessionResolver;
  const blame = vi.fn().mockResolvedValue([{ commitHash: 'a'.repeat(40) }]);
  const gitClient = { blame } as unknown as IGitClient;
  const pathResolver = {
    parseTarget: vi.fn(() => ({
      raw: 'src/app.js:1',
      type: 'line-range',
      filePath: 'src/app.js',
      lineStart: 1,
      lineEnd: 1,
    })),
    toGitBlameArgs: vi.fn(() => ({ file: 'src/app.js', lineStart: 1, lineEnd: 1 })),
  } as unknown as PathResolver;
  const formatQueryResult = vi.fn(() => '');
  const formatter = { formatQueryResult } as unknown as IOutputFormatter;

  const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  const program = new Command();
  program.exitOverride();
  registerWhyCommand(program, {
    atomRepository,
    gitClient,
    pathResolver,
    supersessionResolver,
    getFormatter: () => formatter,
  });

  return { program, findByCommitHash, findSupersedingAtoms, consoleSpy };
}

describe('registerWhyCommand superseding-atom walk', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should start the walk before the commit lookups finish', async () => {
    let finishLookup = (): void => undefined;
    const harness = buildHarness();
    harness.findByCommitHash.mockReturnValue(
      new Promise<null>((resolve) => {
        finishLookup = () => resolve(null);
      }),
    );

    const run = harness.program.parseAsync(['node', 'lore', 'why', 'src/app.js:1']);
    await vi.waitFor(() => expect(harness.findSupersedingAtoms).toHaveBeenCalledTimes(1));

    expect(harness.findByCommitHash).toHaveBeenCalledTimes(1);
    finishLookup();
    await run;
  });
});
