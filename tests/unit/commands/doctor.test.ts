import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerDoctorCommand } from '../../../src/commands/doctor.js';
import { SupersessionResolver } from '../../../src/services/supersession-resolver.js';
import { StalenessDetector } from '../../../src/services/staleness-detector.js';
import type { IGitClient } from '../../../src/interfaces/git-client.js';
import type { LoreConfig } from '../../../src/types/config.js';
import { STALE_SIGNAL } from '../../../src/util/constants.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { IConfigLoader } from '../../../src/interfaces/config-loader.js';
import type { HookStatus, IHookInstaller } from '../../../src/interfaces/hook-installer.js';
import type { LoreAtom, LoreId } from '../../../src/types/domain.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';
import { JsonFormatter } from '../../../src/formatters/json-formatter.js';
import { GitError } from '../../../src/util/errors.js';
import { TextFormatter } from '../../../src/formatters/text-formatter.js';
import type { IOutputFormatter } from '../../../src/interfaces/output-formatter.js';

/**
 * Doctor command wiring for issue #57: cross-ref Lore-id duplicates are
 * reported only with --all; the default stays current-branch only.
 */

function makeAtom(
  loreId: LoreId,
  references: {
    Supersedes?: readonly string[];
    'Depends-on'?: readonly string[];
    Related?: readonly string[];
  } = {},
): LoreAtom {
  return {
    loreId,
    commitHash: `hash-${loreId}`,
    date: new Date(),
    author: 'dev@example.com',
    intent: 'feat: test',
    body: '',
    trailers: {
      'Lore-id': loreId,
      Constraint: [],
      Rejected: [],
      Confidence: null,
      'Scope-risk': null,
      Reversibility: null,
      Directive: [],
      Tested: [],
      'Not-tested': [],
      Supersedes: references.Supersedes ?? [],
      'Depends-on': references['Depends-on'] ?? [],
      Related: references.Related ?? [],
      custom: CustomTrailerCollection.empty(),
    },
    filesChanged: [],
  };
}

function createMockConfigLoader(): IConfigLoader {
  return {
    loadForPath: vi.fn(async () => ({}) as Awaited<ReturnType<IConfigLoader['loadForPath']>>),
    loadFromFile: vi.fn(async () => ({}) as Awaited<ReturnType<IConfigLoader['loadFromFile']>>),
    findConfigPath: vi.fn(async () => null),
  };
}

function createCurrentHookInstaller(): IHookInstaller {
  return {
    install: vi.fn(),
    uninstall: vi.fn(),
    inspect: vi.fn(async (): Promise<HookStatus> => 'current'),
  };
}

async function runDoctorFormatted(
  formatter: IOutputFormatter,
  atomRepository: AtomRepository,
  configLoader: IConfigLoader,
  ...argv: string[]
): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerDoctorCommand(program, {
      atomRepository,
      configLoader,
      getFormatter: () => formatter,
      supersessionResolver: new SupersessionResolver(),
      hookInstaller: createCurrentHookInstaller(),
      gitClient: { getRepoRoot: vi.fn(async () => '/repo'), isHeadUnborn: vi.fn(async () => false) } as unknown as IGitClient,
    });
    await program.parseAsync(['node', 'lore', 'doctor', ...argv]);
    return log.mock.calls.map((args) => args.join(' ')).join('\n');
  } finally {
    log.mockRestore();
  }
}

async function runDoctor(
  atomRepository: AtomRepository,
  ...argv: string[]
): Promise<string> {
  return runDoctorFormatted(
    new JsonFormatter(),
    atomRepository,
    createMockConfigLoader(),
    ...argv,
  );
}

function parseChecks(output: string): Array<{ name: string; status: string; message: string; details: string[] }> {
  return JSON.parse(output).checks;
}

describe('doctor command', () => {
  let findAll: ReturnType<typeof vi.fn>;
  let getLoreIdIndex: ReturnType<typeof vi.fn>;
  let atomRepository: AtomRepository;
  let originalExitCode: string | number | undefined;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    findAll = vi.fn(async () => []);
    getLoreIdIndex = vi.fn(async () => new Map());
    atomRepository = { findAll, getLoreIdIndex } as unknown as AtomRepository;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  it('scans only the current branch by default', async () => {
    const output = await runDoctor(atomRepository);

    expect(findAll).toHaveBeenCalledTimes(1);
    expect(findAll).toHaveBeenCalledWith({ maxCommits: 10000 });
    const uniqueness = parseChecks(output).find((c) => c.name.startsWith('Lore-id uniqueness'));
    expect(uniqueness).toBeDefined();
    expect(uniqueness!.name).toBe('Lore-id uniqueness');
    expect(uniqueness!.status).toBe('ok');
  });

  it('--all scans every ref and reports cross-ref duplicate Lore-ids (issue #57)', async () => {
    findAll.mockImplementation(async (options: { allRefs?: boolean }) =>
      options?.allRefs
        ? [
            // Two atoms sharing one Lore-id: one on the branch, one on a ref.
            makeAtom('deadbeef'),
            makeAtom('deadbeef'),
          ]
        : [makeAtom('deadbeef')],
    );

    const output = await runDoctor(atomRepository, '--all');

    expect(findAll).toHaveBeenCalledTimes(2);
    expect(findAll).toHaveBeenNthCalledWith(1, { maxCommits: 10000 });
    expect(findAll).toHaveBeenNthCalledWith(2, { maxCommits: 10000, allRefs: true });

    const uniqueness = parseChecks(output).find((c) => c.name === 'Lore-id uniqueness (all refs)');
    expect(uniqueness).toBeDefined();
    expect(uniqueness!.status).toBe('warning');
    expect(uniqueness!.details).toContain('Lore-id "deadbeef" appears 2 times');
  });

  it('--all with no cross-ref duplicates stays ok', async () => {
    findAll.mockImplementation(async () => [makeAtom('deadbeef')]);

    const output = await runDoctor(atomRepository, '--all');

    const uniqueness = parseChecks(output).find((c) => c.name === 'Lore-id uniqueness (all refs)');
    expect(uniqueness).toBeDefined();
    expect(uniqueness!.status).toBe('ok');
  });

  it('accepts a reference that resolves only on a non-HEAD ref via the shared index', async () => {
    // The scanned (branch-only) set carries the referencing atom but not
    // the referenced id; the all-refs index resolves it (side-branch fix).
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Related: ['bbbb2222'] })]);
    getLoreIdIndex.mockImplementation(async () => new Map([['bbbb2222', makeAtom('bbbb2222')]]));

    const output = await runDoctor(atomRepository);

    const references = parseChecks(output).find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(references).toBeDefined();
    expect(references!.status).toBe('ok');
    expect(references!.details).toEqual([]);
    // No dangling Related findings: the info check is not pushed at all.
    expect(parseChecks(output).find((c) => c.name === 'Reference resolution (related)')).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it('never builds the Lore-id index for a reference-free corpus', async () => {
    findAll.mockImplementation(async () => [makeAtom('deadbeef')]);

    await runDoctor(atomRepository);

    expect(getLoreIdIndex).not.toHaveBeenCalled();
  });

  it('builds the Lore-id index once when a scanned atom carries a reference id', async () => {
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Supersedes: ['bbbb2222'] })]);
    getLoreIdIndex.mockImplementation(async () => new Map([['bbbb2222', makeAtom('bbbb2222')]]));

    await runDoctor(atomRepository);

    expect(getLoreIdIndex).toHaveBeenCalledTimes(1);
  });

  it('reports one skipped check, not an error, when the index build fails', async () => {
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Related: ['bbbb2222'] })]);
    getLoreIdIndex.mockRejectedValue(new Error('git failed'));

    const output = await runDoctor(atomRepository);

    const checks = parseChecks(output);
    // Exactly one dedicated skipped check, no unsuppressed error.
    const skipped = checks.filter((c) => c.name === 'Reference resolution (skipped)');
    expect(skipped).toHaveLength(1);
    expect(skipped[0].status).toBe('warning');
    expect(skipped[0].message).toBe('reference check skipped: Lore-id index unavailable');
    expect(skipped[0].details).toEqual([]);
    // Neither split reference check ran alongside the skipped one.
    expect(
      checks.find((c) => c.name === 'Reference resolution (supersedes/depends-on)'),
    ).toBeUndefined();
    expect(checks.find((c) => c.name === 'Reference resolution (related)')).toBeUndefined();
    // Remaining checks still ran; exit contract is errors-only.
    const names = checks.map((c) => c.name);
    expect(names.slice(0, 3)).toEqual([
      'Config file',
      'Lore-id uniqueness',
      'Reference resolution (skipped)',
    ]);
    expect(names).toHaveLength(6);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports dangling Related references under the info check with the warning check ok', async () => {
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Related: ['cccc3333'] })]);
    // Index lacks the referenced id: genuinely dangling.
    getLoreIdIndex.mockImplementation(async () => new Map());

    const output = await runDoctor(atomRepository);

    const checks = parseChecks(output);
    const related = checks.find((c) => c.name === 'Reference resolution (related)');
    expect(related).toBeDefined();
    expect(related!.status).toBe('info');
    // The info check's message is intentionally not pinned; the detail
    // line format is (asserted shape-agnostically per the split contract).
    expect(typeof related!.message).toBe('string');
    expect(related!.message.length).toBeGreaterThan(0);
    expect(related!.details).toEqual([
      'Lore-id "cccc3333" referenced by aaaa1111 (Related) not found',
    ]);
    // Only Related dangles: the warning-severity check stays present, ok.
    const warning = checks.find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(warning).toBeDefined();
    expect(warning!.status).toBe('ok');
    expect(warning!.message).toBe('All references resolve to existing atoms');
    expect(warning!.details).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports dangling Supersedes references under the warning check', async () => {
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Supersedes: ['cccc3333'] })]);
    // Index lacks the referenced id: genuinely dangling.
    getLoreIdIndex.mockImplementation(async () => new Map());

    const output = await runDoctor(atomRepository);

    const checks = parseChecks(output);
    const warning = checks.find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(warning).toBeDefined();
    expect(warning!.status).toBe('warning');
    expect(warning!.message).toBe('1 broken reference(s) found');
    expect(warning!.details).toEqual([
      'Lore-id "cccc3333" referenced by aaaa1111 (Supersedes) not found',
    ]);
    // Nothing dangles in the info class: no info check is pushed.
    expect(checks.find((c) => c.name === 'Reference resolution (related)')).toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });

  it('reports dangling Depends-on references under the warning check', async () => {
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { 'Depends-on': ['cccc3333'] })]);
    getLoreIdIndex.mockImplementation(async () => new Map());

    const output = await runDoctor(atomRepository);

    const warning = parseChecks(output).find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(warning).toBeDefined();
    expect(warning!.status).toBe('warning');
    expect(warning!.message).toBe('1 broken reference(s) found');
    expect(warning!.details).toEqual([
      'Lore-id "cccc3333" referenced by aaaa1111 (Depends-on) not found',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('counts the severity classes separately in the summary (mixed corpus)', async () => {
    findAll.mockImplementation(async () => [
      makeAtom('aaaa1111', { Supersedes: ['cccc3333'] }),
      makeAtom('dddd4444', { Related: ['eeee5555'] }),
    ]);
    getLoreIdIndex.mockImplementation(async () => new Map());
    // An ok Config check keeps the summary scoped to the two reference
    // severity classes under assertion.
    const okConfig = createMockConfigLoader();
    vi.mocked(okConfig.findConfigPath).mockResolvedValue('C:/repo/.lore/config.toml');

    const output = await runDoctorFormatted(new JsonFormatter(), atomRepository, okConfig);

    const result = JSON.parse(output);
    expect(result.summary).toEqual({ errors: 0, warnings: 1, info: 1 });
    const warning = result.checks.find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(warning.status).toBe('warning');
    expect(warning.message).toBe('1 broken reference(s) found');
    expect(warning.details).toEqual([
      'Lore-id "cccc3333" referenced by aaaa1111 (Supersedes) not found',
    ]);
    const related = result.checks.find((c) => c.name === 'Reference resolution (related)');
    expect(related.status).toBe('info');
    expect(related.details).toEqual([
      'Lore-id "eeee5555" referenced by dddd4444 (Related) not found',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints no empty info check or line for a clean corpus (JSON and text)', async () => {
    // Every reference resolves: the info check has no findings and must
    // not be pushed at all, in either output mode.
    findAll.mockImplementation(async () => [makeAtom('aaaa1111', { Related: ['bbbb2222'] })]);
    getLoreIdIndex.mockImplementation(async () => new Map([['bbbb2222', makeAtom('bbbb2222')]]));

    const json = await runDoctor(atomRepository);
    const checks = parseChecks(json);
    expect(checks.find((c) => c.name === 'Reference resolution (related)')).toBeUndefined();
    const referenceChecks = checks.filter((c) => c.name.startsWith('Reference resolution'));
    expect(referenceChecks).toHaveLength(1);
    expect(referenceChecks[0]!.status).toBe('ok');

    const text = await runDoctorFormatted(
      new TextFormatter({ color: false }),
      atomRepository,
      createMockConfigLoader(),
    );
    expect(text).not.toContain('Reference resolution (related)');
    expect(text).toContain('Reference resolution (supersedes/depends-on)');
  });

  it('still audits references carried by superseded atoms (history integrity)', async () => {
    // dddd4444 supersedes aaaa1111; the superseded atom still carries a
    // dangling Related, which must report under its severity class. The
    // audit scope stays all scanned atoms, including superseded ones.
    findAll.mockImplementation(async () => [
      makeAtom('aaaa1111', { Related: ['cccc3333'] }),
      makeAtom('dddd4444', { Supersedes: ['aaaa1111'] }),
    ]);
    // The superseding atom's own reference resolves.
    getLoreIdIndex.mockImplementation(async () => new Map([['aaaa1111', makeAtom('aaaa1111')]]));

    const output = await runDoctor(atomRepository);

    const checks = parseChecks(output);
    const related = checks.find((c) => c.name === 'Reference resolution (related)');
    expect(related).toBeDefined();
    expect(related!.status).toBe('info');
    expect(related!.details).toEqual([
      'Lore-id "cccc3333" referenced by aaaa1111 (Related) not found',
    ]);
    const warning = checks.find(
      (c) => c.name === 'Reference resolution (supersedes/depends-on)',
    );
    expect(warning).toBeDefined();
    expect(warning!.status).toBe('ok');
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps the errors-only exit contract with error, warning, and info together', async () => {
    // All three severities at once: a rejecting config-loader seam trips
    // the Config error check while the reference split contributes one
    // warning and one info. Exit stays 1 from the error alone.
    findAll.mockImplementation(async () => [
      makeAtom('aaaa1111', { Supersedes: ['cccc3333'] }),
      makeAtom('dddd4444', { Related: ['eeee5555'] }),
    ]);
    getLoreIdIndex.mockImplementation(async () => new Map());
    const rejectingLoader = createMockConfigLoader();
    vi.mocked(rejectingLoader.findConfigPath).mockResolvedValue('C:/repo/.lore/config.toml');
    vi.mocked(rejectingLoader.loadFromFile).mockRejectedValue(new Error('invalid TOML'));

    const output = await runDoctorFormatted(new JsonFormatter(), atomRepository, rejectingLoader);

    const result = JSON.parse(output);
    expect(result.summary).toEqual({ errors: 1, warnings: 1, info: 1 });
    const config = result.checks.find((c) => c.name === 'Config file');
    expect(config.status).toBe('error');
    // Warnings and info never fail the run; the error alone sets exit 1.
    expect(process.exitCode).toBe(1);
  });
});

describe('doctor command — superseded dependency check resolves supersession chains (subtractive)', () => {
  /**
   * Local fixture builder for dependency-check fixtures: unlike the shared
   * makeAtom helper, this one can carry Supersedes / Depends-on trailers.
   */
  function makeAtomWith(
    loreId: LoreId,
    options: { supersedes?: readonly LoreId[]; dependsOn?: readonly LoreId[] } = {},
  ): LoreAtom {
    return {
      loreId,
      commitHash: `hash-${loreId}`,
      date: new Date(),
      author: 'dev@example.com',
      intent: 'feat: test',
      body: '',
      trailers: {
        'Lore-id': loreId,
        Constraint: [],
        Rejected: [],
        Confidence: null,
        'Scope-risk': null,
        Reversibility: null,
        Directive: [],
        Tested: [],
        'Not-tested': [],
        Supersedes: [...(options.supersedes ?? [])],
        'Depends-on': [...(options.dependsOn ?? [])],
        Related: [],
        custom: CustomTrailerCollection.empty(),
      },
      filesChanged: [],
    };
  }

  function repositoryReturning(atoms: LoreAtom[]): AtomRepository {
    return { findAll: vi.fn(async () => atoms) } as unknown as AtomRepository;
  }

  function supersededCheck(
    output: string,
  ): { name: string; status: string; message: string; details: string[] } {
    const check = parseChecks(output).find((c) => c.name === 'Superseded dependencies');
    expect(check).toBeDefined();
    return check!;
  }

  it('a transferred dependency (superseded target, live successor) is silent', async () => {
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222'),
      makeAtomWith('33333333', { supersedes: ['22222222'] }),
    ];

    const output = await runDoctor(repositoryReturning(atoms));

    const check = supersededCheck(output);
    expect(check.status).toBe('ok');
    expect(check.details).toEqual([]);
  });

  it('an edge whose target sits at the head of a chain resolves to the live tail and is silent', async () => {
    // Chain: 22222222 (head) is superseded by 33333333, which is superseded
    // by the live 44444444 — the edge resolves all the way to the live tail.
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222'),
      makeAtomWith('33333333', { supersedes: ['22222222'] }),
      makeAtomWith('44444444', { supersedes: ['33333333'] }),
    ];

    const output = await runDoctor(repositoryReturning(atoms));

    expect(supersededCheck(output).status).toBe('ok');
  });

  it('a side-branch-only target is silent in this check (absent from the scanned set)', async () => {
    // 55555555 lives only on another ref: no scanned atom carries that id.
    // Missing targets are the reference-resolution check's business; this
    // check stays silent even though a scanned atom supersedes the id.
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['55555555'] }),
      makeAtomWith('66666666', { supersedes: ['55555555'] }),
    ];

    const output = await runDoctor(repositoryReturning(atoms));

    const check = supersededCheck(output);
    expect(check.status).toBe('ok');
    expect(check.details).toEqual([]);
  });

  it('where multiple superseders claim one target, the last-writer-wins successor is accepted (silent)', async () => {
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222'),
      makeAtomWith('33333333', { supersedes: ['22222222'] }),
      makeAtomWith('44444444', { supersedes: ['22222222'] }),
    ];

    const output = await runDoctor(repositoryReturning(atoms));

    expect(supersededCheck(output).status).toBe('ok');
  });

  it('a supersession cycle keeps the existing info line and never fails the command', async () => {
    // 22222222 and 33333333 supersede each other: the chain cycles without
    // reaching a live atom, so the edge stays unresolved. The walk carries
    // its own visited set and must terminate safely.
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222', { supersedes: ['33333333'] }),
      makeAtomWith('33333333', { supersedes: ['22222222'] }),
    ];

    const exitCodeBefore = process.exitCode;
    const output = await runDoctor(repositoryReturning(atoms));

    const check = supersededCheck(output);
    expect(check.status).toBe('info');
    expect(check.details).toEqual([
      'Atom 11111111 depends on 22222222, which has been superseded',
    ]);
    // Info never fails the command: the exit code stays untouched.
    expect(process.exitCode).toBe(exitCodeBefore);
    // JSON shape unchanged: exactly one superseded-dependencies check.
    expect(
      parseChecks(output).filter((c) => c.name === 'Superseded dependencies'),
    ).toHaveLength(1);
  });

  it('a self-supersession keeps the existing info line', async () => {
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222', { supersedes: ['22222222'] }),
    ];

    const output = await runDoctor(repositoryReturning(atoms));

    const check = supersededCheck(output);
    expect(check.status).toBe('info');
    expect(check.details).toEqual([
      'Atom 11111111 depends on 22222222, which has been superseded',
    ]);
  });

  it('a zero-finding corpus yields status ok with empty details (the OK line is expected output)', async () => {
    const output = await runDoctor(repositoryReturning([]));

    const check = supersededCheck(output);
    expect(check.status).toBe('ok');
    expect(check.message).toBe('No superseded dependencies found');
    expect(check.details).toEqual([]);
  });

  it('guard: the staleness detector still flags the transferred edge through the service seam (author backstop intact)', async () => {
    // Doctor goes subtractive (silent on transferred edges); `lore stale`
    // must keep flagging them as the author backstop. The seam: the
    // resolver's map over the same fixture → active filter → staleness
    // detector (bare mocked git client, minimal stale config).
    const atoms = [
      makeAtomWith('11111111', { dependsOn: ['22222222'] }),
      makeAtomWith('22222222'),
      makeAtomWith('33333333', { supersedes: ['22222222'] }),
    ];

    const resolver = new SupersessionResolver();
    const supersessionMap = resolver.resolve(atoms);
    const activeAtoms = resolver.filterActive(atoms, supersessionMap);

    const gitClient: IGitClient = {
      log: vi.fn(async () => []),
      blame: vi.fn(async () => []),
      commit: vi.fn(async () => ({ hash: 'abc123', success: true })),
      hasStagedChanges: vi.fn(async () => false),
      getRepoRoot: vi.fn(async () => '/repo'),
      isInsideRepo: vi.fn(async () => true),
      getFilesChanged: vi.fn(async () => []),
      countCommitsSince: vi.fn(async () => 0),
      resolveRef: vi.fn(async () => 'abc123'),
      isHeadUnborn: vi.fn(async () => false),
    };
    const config: LoreConfig = {
      protocol: { version: '1.0' },
      trailers: { required: [], custom: [] },
      validation: { strict: false, maxMessageLines: 50, intentMaxLength: 72 },
      stale: { olderThan: '6m', driftThreshold: 20 },
      output: { defaultFormat: 'text' },
      follow: { maxDepth: 3 },
    };

    const detector = new StalenessDetector(gitClient, config);
    const reports = await detector.analyze(activeAtoms, supersessionMap);

    const dependent = reports.find((report) => report.atom.loreId === '11111111');
    expect(dependent).toBeDefined();
    expect(
      dependent!.reasons.some(
        (reason) => reason.signal === STALE_SIGNAL.ORPHANED_DEP,
      ),
    ).toBe(true);
  });
});

describe('doctor commit-msg hook check', () => {
  let originalExitCode: string | number | undefined;

  beforeEach(() => {
    originalExitCode = process.exitCode;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  function createHookInstaller(status: HookStatus): IHookInstaller {
    return { install: vi.fn(), uninstall: vi.fn(), inspect: vi.fn(async () => status) };
  }

  function createGitClient(getRepoRoot: () => Promise<string>): IGitClient {
    return { getRepoRoot: vi.fn(getRepoRoot), isHeadUnborn: vi.fn(async () => false) } as unknown as IGitClient;
  }

  async function runHookCheck(hookInstaller: IHookInstaller, gitClient: IGitClient) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = new Command();
      registerDoctorCommand(program, {
        atomRepository: { findAll: vi.fn(async () => []), getLoreIdIndex: vi.fn(async () => new Map()) } as unknown as AtomRepository,
        configLoader: createMockConfigLoader(),
        getFormatter: () => new JsonFormatter(),
        supersessionResolver: new SupersessionResolver(),
        hookInstaller,
        gitClient,
      });
      await program.parseAsync(['node', 'lore', 'doctor']);
      const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
      return parseChecks(output).find((check) => check.name === 'Commit-msg hook');
    } finally {
      log.mockRestore();
    }
  }

  it('inspects the hook at the repository root', async () => {
    const hookInstaller = createHookInstaller('current');

    await runHookCheck(hookInstaller, createGitClient(async () => '/repo'));

    expect(hookInstaller.inspect).toHaveBeenCalledWith('/repo');
  });

  it.each([
    ['current', 'ok', 'commit-msg hook is up to date'],
    ['stale', 'warning', 'commit-msg hook is out of date; run `lore hooks install`'],
    ['absent', 'info', 'No commit-msg hook installed; run `lore hooks install` to validate every commit'],
    ['foreign', 'info', 'commit-msg hook is not managed by Lore'],
  ] as const)('maps a %s hook to %s', async (hookStatus, status, message) => {
    const check = await runHookCheck(createHookInstaller(hookStatus), createGitClient(async () => '/repo'));

    expect(check).toEqual({ name: 'Commit-msg hook', status, message, details: [] });
  });

  it('keeps exit code 0 for a stale hook (warnings never fail doctor)', async () => {
    await runHookCheck(createHookInstaller('stale'), createGitClient(async () => '/repo'));

    expect(process.exitCode).toBe(originalExitCode);
  });

  it('skips with info outside a git repository', async () => {
    const hookInstaller = createHookInstaller('current');
    const gitClient = createGitClient(async () => {
      throw new GitError('git rev-parse failed: not a git repository');
    });

    const check = await runHookCheck(hookInstaller, gitClient);

    expect(check).toEqual({
      name: 'Commit-msg hook',
      status: 'info',
      message: 'hook check skipped: repository root unavailable',
      details: [],
    });
    expect(hookInstaller.inspect).not.toHaveBeenCalled();
  });

  it('propagates errors that are not git failures', async () => {
    const gitClient = createGitClient(async () => {
      throw new TypeError('unexpected');
    });

    await expect(runHookCheck(createHookInstaller('current'), gitClient)).rejects.toThrow('unexpected');
  });
});

describe('doctor orphaned atoms check', () => {
  let originalExitCode: string | number | undefined;

  beforeEach(() => {
    originalExitCode = process.exitCode;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  function makeDecisionAtom(
    loreId: LoreId,
    filesChanged: readonly string[],
    trailers: Partial<Pick<LoreAtom['trailers'], 'Constraint' | 'Rejected' | 'Directive' | 'Tested' | 'Supersedes'>> = {
      Constraint: ['keep it'],
    },
  ): LoreAtom {
    const base = makeAtom(loreId);
    return {
      ...base,
      intent: `feat: ${loreId}`,
      trailers: { ...base.trailers, ...trailers },
      filesChanged,
    };
  }

  function createGitClient(listHeadFiles: () => Promise<ReadonlySet<string>>): IGitClient {
    return {
      getRepoRoot: vi.fn(async () => '/repo'),
      listHeadFiles: vi.fn(listHeadFiles),
      isHeadUnborn: vi.fn(async () => false),
    } as unknown as IGitClient;
  }

  async function runDoctorJson(atoms: readonly LoreAtom[], gitClient: IGitClient) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = new Command();
      registerDoctorCommand(program, {
        atomRepository: {
          findAll: vi.fn(async () => atoms),
          getLoreIdIndex: vi.fn(async () => new Map(atoms.map((atom) => [atom.loreId, atom]))),
        } as unknown as AtomRepository,
        configLoader: createMockConfigLoader(),
        getFormatter: () => new JsonFormatter(),
        supersessionResolver: new SupersessionResolver(),
        hookInstaller: createCurrentHookInstaller(),
        gitClient,
      });
      await program.parseAsync(['node', 'lore', 'doctor']);
      return JSON.parse(log.mock.calls.map((args) => args.join(' ')).join('\n')) as {
        checks: Array<{ name: string; status: string; message: string; details: string[] }>;
        summary: { errors: number; warnings: number; info: number };
      };
    } finally {
      log.mockRestore();
    }
  }

  function orphanCheck(result: Awaited<ReturnType<typeof runDoctorJson>>) {
    return result.checks.find((check) => check.name.startsWith('Orphaned atoms'));
  }

  const CLEAN = {
    name: 'Orphaned atoms',
    status: 'ok',
    message: 'No active atoms are orphaned',
    details: [],
  };

  it('reports an atom whose only file is gone as info with a detail line', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['src/old.ts'])];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set(['src/new.ts'])));

    expect(orphanCheck(result)).toEqual({
      name: 'Orphaned atoms',
      status: 'info',
      message:
        '1 active atom(s) with constraints, rejected alternatives or directives only touch files no longer at HEAD',
      details: ['Atom aaaa1111 (feat: aaaa1111): src/old.ts'],
    });
  });

  it('runs after the existing checks, last in order', async () => {
    const result = await runDoctorJson([], createGitClient(async () => new Set()));

    expect(result.checks.at(-1)?.name).toBe('Orphaned atoms');
    expect(result.checks.at(-2)?.name).toBe('Commit-msg hook');
  });

  it('does not flag an atom while one of its files is still at HEAD', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['src/gone.ts', 'src/kept.ts'])];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set(['src/kept.ts'])));

    expect(orphanCheck(result)).toEqual(CLEAN);
  });

  it('does not flag a superseded atom', async () => {
    const atoms = [
      makeDecisionAtom('aaaa1111', ['src/gone.ts']),
      makeDecisionAtom('bbbb2222', ['src/kept.ts'], { Supersedes: ['aaaa1111'] }),
    ];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set(['src/kept.ts'])));

    expect(orphanCheck(result)).toEqual(CLEAN);
  });

  it.each([
    ['Constraint', { Constraint: ['c'] }],
    ['Rejected', { Rejected: ['a | b'] }],
    ['Directive', { Directive: ['d'] }],
  ] as const)('flags an atom carrying only %s', async (_key, trailers) => {
    const atoms = [makeDecisionAtom('aaaa1111', ['src/gone.ts'], trailers)];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set()));

    expect(orphanCheck(result)?.status).toBe('info');
  });

  it('ignores file-less atoms and atoms without decision trailers, without listing the HEAD tree', async () => {
    const atoms = [
      makeDecisionAtom('aaaa1111', []),
      makeDecisionAtom('bbbb2222', ['src/gone.ts'], { Constraint: [], Tested: ['it works'] }),
    ];
    const gitClient = createGitClient(async () => new Set());

    const result = await runDoctorJson(atoms, gitClient);

    expect(orphanCheck(result)).toEqual(CLEAN);
    expect(gitClient.listHeadFiles).not.toHaveBeenCalled();
  });

  it('reports a skipped warning when the HEAD tree is unavailable, and the other checks still run', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['src/gone.ts'])];
    const gitClient = createGitClient(async () => {
      throw new GitError('git ls-tree failed: Not a valid object name HEAD');
    });

    const result = await runDoctorJson(atoms, gitClient);

    expect(orphanCheck(result)).toEqual({
      name: 'Orphaned atoms (skipped)',
      status: 'warning',
      message: 'orphan check skipped: HEAD tree unavailable',
      details: [],
    });
    expect(result.checks.map((check) => check.name)).toEqual([
      'Config file',
      'Lore-id uniqueness',
      'Reference resolution (supersedes/depends-on)',
      'Superseded dependencies',
      'Commit-msg hook',
      'Orphaned atoms (skipped)',
    ]);
    expect(process.exitCode).toBe(originalExitCode);
  });

  it('propagates errors that are not git failures', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['src/gone.ts'])];
    const gitClient = createGitClient(async () => {
      throw new TypeError('unexpected');
    });

    await expect(runDoctorJson(atoms, gitClient)).rejects.toThrow('unexpected');
  });

  it('lists at most three files per atom and counts the rest', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'])];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set()));

    expect(orphanCheck(result)?.details).toEqual([
      'Atom aaaa1111 (feat: aaaa1111): a.ts, b.ts, c.ts (+2 more)',
    ]);
  });

  it('lists exactly three files without a suffix', async () => {
    const atoms = [makeDecisionAtom('aaaa1111', ['a.ts', 'b.ts', 'c.ts'])];

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set()));

    expect(orphanCheck(result)?.details).toEqual(['Atom aaaa1111 (feat: aaaa1111): a.ts, b.ts, c.ts']);
  });

  it('counts the finding in summary.info and keeps exit code 0', async () => {
    const atoms = [
      makeDecisionAtom('aaaa1111', ['src/gone.ts']),
      makeDecisionAtom('bbbb2222', ['src/also-gone.ts']),
    ];
    const clean = await runDoctorJson([], createGitClient(async () => new Set()));

    const result = await runDoctorJson(atoms, createGitClient(async () => new Set()));

    expect(orphanCheck(result)?.message).toMatch(/^2 active atom\(s\) /);
    expect(result.summary.info).toBe(clean.summary.info + 1);
    expect(result.summary.errors).toBe(0);
    expect(process.exitCode).toBe(originalExitCode);
  });
});

describe('doctor on an unborn HEAD', () => {
  const UNBORN_INFO = {
    name: 'Atom retrieval',
    status: 'info',
    message: 'No commits on the current branch yet; atoms appear after the first commit',
    details: [],
  };
  let originalExitCode: string | number | undefined;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  function createGitClient(headUnborn: boolean): IGitClient {
    return {
      getRepoRoot: vi.fn(async () => '/repo'),
      listHeadFiles: vi.fn(async () => new Set<string>()),
      isHeadUnborn: vi.fn(async () => headUnborn),
    } as unknown as IGitClient;
  }

  async function runWith(
    findAll: AtomRepository['findAll'],
    gitClient: IGitClient,
    formatter: IOutputFormatter = new JsonFormatter(),
    ...argv: string[]
  ): Promise<string> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = new Command();
      registerDoctorCommand(program, {
        atomRepository: { findAll, getLoreIdIndex: vi.fn(async () => new Map()) } as unknown as AtomRepository,
        configLoader: createMockConfigLoader(),
        getFormatter: () => formatter,
        supersessionResolver: new SupersessionResolver(),
        hookInstaller: createCurrentHookInstaller(),
        gitClient,
      });
      await program.parseAsync(['node', 'lore', 'doctor', ...argv]);
      return log.mock.calls.map((args) => args.join(' ')).join('\n');
    } finally {
      log.mockRestore();
    }
  }

  it('reports an INFO Atom retrieval check right after Config file and exits 0', async () => {
    const output = await runWith(vi.fn(async () => []), createGitClient(true));
    const checks = parseChecks(output);

    expect(checks[1]).toEqual(UNBORN_INFO);
    expect(checks.filter((check) => check.name === 'Atom retrieval')).toHaveLength(1);
    expect(checks.some((check) => check.status === 'error')).toBe(false);
    expect(JSON.parse(output).summary.errors).toBe(0);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the INFO line in text output', async () => {
    const output = await runWith(vi.fn(async () => []), createGitClient(true), new TextFormatter({ color: false }));
    expect(output).toContain(
      'INFO  Atom retrieval: No commits on the current branch yet; atoms appear after the first commit',
    );
  });

  it('reports the INFO with --all when every ref is empty', async () => {
    const findAll = vi.fn(async () => []);
    const output = await runWith(findAll, createGitClient(true), new JsonFormatter(), '--all');
    expect(parseChecks(output)[1]).toEqual(UNBORN_INFO);
    expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ allRefs: true }));
  });

  it('reports only the ERROR, never also the INFO, when retrieval fails while HEAD is unborn', async () => {
    const findAll = vi.fn(async (options?: { allRefs?: boolean }) => {
      if (options?.allRefs) throw new GitError('git log failed: fatal: bad object refs/heads/broken');
      return [];
    });
    const output = await runWith(findAll, createGitClient(true), new JsonFormatter(), '--all');
    const retrieval = parseChecks(output).filter((check) => check.name === 'Atom retrieval');

    expect(retrieval).toEqual([
      { name: 'Atom retrieval', status: 'error', message: 'Failed to retrieve atoms from git history', details: [] },
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('adds no Atom retrieval check for an empty born repository', async () => {
    const gitClient = createGitClient(false);
    const output = await runWith(vi.fn(async () => []), gitClient);

    expect(parseChecks(output).some((check) => check.name === 'Atom retrieval')).toBe(false);
    expect(gitClient.isHeadUnborn).toHaveBeenCalledTimes(1);
  });

  it('never probes HEAD when atoms were found', async () => {
    const gitClient = createGitClient(true);
    const output = await runWith(vi.fn(async () => [makeAtom('aaaa1111')]), gitClient);

    expect(gitClient.isHeadUnborn).not.toHaveBeenCalled();
    expect(parseChecks(output).some((check) => check.name === 'Atom retrieval')).toBe(false);
  });
});
