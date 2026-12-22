import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Validator } from '../../../src/services/validator.js';
import { TrailerParser } from '../../../src/services/trailer-parser.js';
import type { LoreConfig } from '../../../src/types/config.js';
import type { RawCommit } from '../../../src/interfaces/git-client.js';
import type { LoreTrailers, InvalidEnumValue } from '../../../src/types/domain.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import { DEFAULT_CONFIG } from '../../../src/types/config.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';

function makeTrailers(overrides: Partial<LoreTrailers> = {}): LoreTrailers {
  return {
    'Lore-id': overrides['Lore-id'] ?? 'a1b2c3d4',
    Constraint: overrides.Constraint ?? [],
    Rejected: overrides.Rejected ?? [],
    Confidence: overrides.Confidence ?? null,
    'Scope-risk': overrides['Scope-risk'] ?? null,
    Reversibility: overrides.Reversibility ?? null,
    Directive: overrides.Directive ?? [],
    Tested: overrides.Tested ?? [],
    'Not-tested': overrides['Not-tested'] ?? [],
    Supersedes: overrides.Supersedes ?? [],
    'Depends-on': overrides['Depends-on'] ?? [],
    Related: overrides.Related ?? [],
    custom: overrides.custom ?? CustomTrailerCollection.empty(),
  };
}

function createMockTrailerParser(resultOverrides: Partial<LoreTrailers> = {}) {
  return {
    parse: vi.fn(() => makeTrailers(resultOverrides)),
    findInvalidEnumValues: vi.fn((): readonly InvalidEnumValue[] => []),
    serialize: vi.fn(),
    containsLoreTrailers: vi.fn(),
    extractTrailerBlock: vi.fn(),
  };
}

function createMockAtomRepository(): Partial<AtomRepository> {
  return {
    findByLoreId: vi.fn(async () => null),
    getLoreIdIndex: vi.fn(async () => new Map()),
  };
}

function makeCommit(overrides: Partial<RawCommit> = {}): RawCommit {
  return {
    hash: overrides.hash ?? 'abc1234567890',
    date: overrides.date ?? '2025-01-15T10:00:00Z',
    author: overrides.author ?? 'alice@example.com',
    subject: overrides.subject ?? 'feat(auth): add login flow',
    body: overrides.body ?? '',
    trailers: overrides.trailers ?? 'Lore-id: a1b2c3d4',
    filesChanged: overrides.filesChanged ?? ['src/auth.ts'],
    isMerge: overrides.isMerge ?? false,
  };
}

describe('Validator', () => {
  let validator: Validator;
  let mockParser: ReturnType<typeof createMockTrailerParser>;
  let mockAtomRepo: Partial<AtomRepository>;
  let config: LoreConfig;

  beforeEach(() => {
    mockParser = createMockTrailerParser();
    mockAtomRepo = createMockAtomRepository();
    config = { ...DEFAULT_CONFIG };
    validator = new Validator(mockParser as any, mockAtomRepo as any, config);
  });

  describe('basic validation', () => {
    it('should return valid for a correct commit', async () => {
      const commit = makeCommit();
      const results = await validator.validate([commit]);

      expect(results).toHaveLength(1);
      expect(results[0].valid).toBe(true);
      expect(results[0].issues).toEqual([]);
      expect(results[0].loreId).toBe('a1b2c3d4');
    });

    it('should validate multiple commits', async () => {
      const commit1 = makeCommit({ hash: 'aaa111' });
      const commit2 = makeCommit({ hash: 'bbb222' });
      const results = await validator.validate([commit1, commit2]);

      expect(results).toHaveLength(2);
    });
  });

  describe('Rule 1: trailer format', () => {
    it('should error when trailers cannot be parsed', async () => {
      mockParser.parse.mockImplementation(() => {
        throw new Error('Parse error');
      });

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      expect(results[0].valid).toBe(false);
      const formatIssue = results[0].issues.find((i) => i.rule === 'trailer-format');
      expect(formatIssue).toBeDefined();
      expect(formatIssue!.severity).toBe('error');
    });
  });

  describe('Rule 2: Lore-id present', () => {
    it('should error when Lore-id is missing', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': '' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const loreIdIssue = results[0].issues.find((i) => i.rule === 'lore-id-present');
      expect(loreIdIssue).toBeDefined();
      expect(loreIdIssue!.severity).toBe('error');
    });
  });

  describe('Rule 3: Lore-id format', () => {
    it('should error when Lore-id is not 8-char hex', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': 'not-hex!' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const formatIssue = results[0].issues.find((i) => i.rule === 'lore-id-format');
      expect(formatIssue).toBeDefined();
      expect(formatIssue!.severity).toBe('error');
    });

    it('should pass for valid 8-char hex Lore-id', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': 'abcd1234' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const formatIssue = results[0].issues.find((i) => i.rule === 'lore-id-format');
      expect(formatIssue).toBeUndefined();
    });

    it('should error for too-short Lore-id', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': 'abc123' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const formatIssue = results[0].issues.find((i) => i.rule === 'lore-id-format');
      expect(formatIssue).toBeDefined();
    });

    it('should error for uppercase hex Lore-id', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': 'ABCD1234' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const formatIssue = results[0].issues.find((i) => i.rule === 'lore-id-format');
      expect(formatIssue).toBeDefined();
    });
  });

  describe('Rule 4: valid enum values', () => {
    it('should check the raw trailer block, not the parsed trailers', async () => {
      const commit = makeCommit({ trailers: 'Lore-id: a1b2c3d4\nConfidence: very-high' });

      await validator.validate([commit]);

      expect(mockParser.findInvalidEnumValues).toHaveBeenCalledWith(commit.trailers);
    });

    it('should error on invalid Confidence with the exact message', async () => {
      mockParser.findInvalidEnumValues.mockReturnValue([{ key: 'Confidence', value: 'very-high' }]);

      const results = await validator.validate([makeCommit()]);

      expect(results[0].valid).toBe(false);
      expect(results[0].issues).toEqual([
        {
          severity: 'error',
          rule: 'invalid-enum',
          message: 'Invalid Confidence value: "very-high". Expected one of: low, medium, high',
        },
      ]);
    });

    it('should error on invalid Scope-risk with the exact message', async () => {
      mockParser.findInvalidEnumValues.mockReturnValue([{ key: 'Scope-risk', value: 'huge' }]);

      const results = await validator.validate([makeCommit()]);

      expect(results[0].issues).toEqual([
        {
          severity: 'error',
          rule: 'invalid-enum',
          message: 'Invalid Scope-risk value: "huge". Expected one of: narrow, moderate, wide',
        },
      ]);
    });

    it('should error on invalid Reversibility with the exact message', async () => {
      mockParser.findInvalidEnumValues.mockReturnValue([{ key: 'Reversibility', value: 'maybe' }]);

      const results = await validator.validate([makeCommit()]);

      expect(results[0].issues).toEqual([
        {
          severity: 'error',
          rule: 'invalid-enum',
          message:
            'Invalid Reversibility value: "maybe". Expected one of: clean, migration-needed, irreversible',
        },
      ]);
    });

    it('should report an empty value as ""', async () => {
      mockParser.findInvalidEnumValues.mockReturnValue([{ key: 'Confidence', value: '' }]);

      const results = await validator.validate([makeCommit()]);

      expect(results[0].issues[0].message).toBe(
        'Invalid Confidence value: "". Expected one of: low, medium, high',
      );
    });

    it('should emit one issue per invalid line, in order', async () => {
      mockParser.findInvalidEnumValues.mockReturnValue([
        { key: 'Confidence', value: 'High' },
        { key: 'Scope-risk', value: 'tiny' },
      ]);

      const results = await validator.validate([makeCommit()]);

      const enumMessages = results[0].issues
        .filter((i) => i.rule === 'invalid-enum')
        .map((i) => i.message);
      expect(enumMessages).toEqual([
        'Invalid Confidence value: "High". Expected one of: low, medium, high',
        'Invalid Scope-risk value: "tiny". Expected one of: narrow, moderate, wide',
      ]);
    });

    it('should not error when there are no invalid enum values', async () => {
      const results = await validator.validate([makeCommit()]);

      const enumIssues = results[0].issues.filter((i) => i.rule === 'invalid-enum');
      expect(enumIssues).toHaveLength(0);
    });
  });

  describe('Rule 5: intent length', () => {
    it('should warn when intent exceeds max length', async () => {
      const commit = makeCommit({ subject: 'a'.repeat(100) });
      const results = await validator.validate([commit]);

      const intentIssue = results[0].issues.find((i) => i.rule === 'intent-length');
      expect(intentIssue).toBeDefined();
      expect(intentIssue!.severity).toBe('warning');
    });

    it('should not warn when intent is within limit', async () => {
      const commit = makeCommit({ subject: 'feat: short intent' });
      const results = await validator.validate([commit]);

      const intentIssue = results[0].issues.find((i) => i.rule === 'intent-length');
      expect(intentIssue).toBeUndefined();
    });

    it('should use config value for max length', async () => {
      const customConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        validation: { ...DEFAULT_CONFIG.validation, intentMaxLength: 50 },
      };
      const customValidator = new Validator(mockParser as any, mockAtomRepo as any, customConfig);

      const commit = makeCommit({ subject: 'a'.repeat(51) });
      const results = await customValidator.validate([commit]);

      const intentIssue = results[0].issues.find((i) => i.rule === 'intent-length');
      expect(intentIssue).toBeDefined();
      expect(intentIssue!.message).toContain('50');
    });
  });

  describe('Rule 6: required trailers', () => {
    it('should warn on missing required trailers (non-strict)', async () => {
      const requiredConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence', 'Constraint'], custom: [] },
        validation: { ...DEFAULT_CONFIG.validation, strict: false },
      };
      const requiredValidator = new Validator(mockParser as any, mockAtomRepo as any, requiredConfig);
      mockParser.parse.mockReturnValue(makeTrailers({ Confidence: null }));

      const commit = makeCommit();
      const results = await requiredValidator.validate([commit]);

      const requiredIssues = results[0].issues.filter(
        (i) => i.rule === 'required-trailer',
      );
      expect(requiredIssues).toHaveLength(2);
      expect(requiredIssues[0].severity).toBe('warning');
    });

    it('should error on missing required trailers (strict)', async () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence'], custom: [] },
        validation: { ...DEFAULT_CONFIG.validation, strict: true },
      };
      const strictValidator = new Validator(mockParser as any, mockAtomRepo as any, strictConfig);
      mockParser.parse.mockReturnValue(makeTrailers({ Confidence: null }));

      const commit = makeCommit();
      const results = await strictValidator.validate([commit]);

      const requiredIssues = results[0].issues.filter(
        (i) => i.rule === 'required-trailer',
      );
      expect(requiredIssues[0].severity).toBe('error');
    });

    it('should not warn when required trailers are present', async () => {
      const requiredConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence'], custom: [] },
      };
      const requiredValidator = new Validator(mockParser as any, mockAtomRepo as any, requiredConfig);
      mockParser.parse.mockReturnValue(
        makeTrailers({ Confidence: 'medium' }),
      );

      const commit = makeCommit();
      const results = await requiredValidator.validate([commit]);

      const requiredIssues = results[0].issues.filter(
        (i) => i.rule === 'required-trailer',
      );
      expect(requiredIssues).toHaveLength(0);
    });
  });

  describe('Rule 7: message line count', () => {
    it('should warn when message exceeds max lines', async () => {
      const longBody = Array.from({ length: 55 }, (_, i) => `Line ${i}`).join('\n');
      const commit = makeCommit({ body: longBody });
      const results = await validator.validate([commit]);

      const lineIssue = results[0].issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeDefined();
      expect(lineIssue!.severity).toBe('warning');
    });

    it('should not warn when within line limit', async () => {
      const commit = makeCommit({ body: 'Short body' });
      const results = await validator.validate([commit]);

      const lineIssue = results[0].issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeUndefined();
    });

    it('should not double-count trailers when body already includes them (git %b format)', async () => {
      const realParser = new TrailerParser();
      const realValidator = new Validator(realParser, mockAtomRepo as any, config);
      const trailerLines = [
        'Lore-id: a1b2c3d4',
        ...Array.from({ length: 5 }, (_, i) => `Constraint: c${i + 1}`),
        ...Array.from({ length: 5 }, (_, i) => `Rejected: r${i + 1} | reason`),
        'Confidence: high',
        'Scope-risk: narrow',
        'Reversibility: clean',
      ];
      const trailers = trailerLines.join('\n');
      // 1 subject + 1 blank + 33 body lines + 1 blank + 14 trailer lines = 50 lines exact
      const narrativeAt50 = Array.from({ length: 33 }, (_, i) => `Body ${i + 1}`).join('\n');
      const atLimit = makeCommit({
        body: `${narrativeAt50}\n\n${trailers}`,
        trailers,
      });
      const atLimitResults = await realValidator.validate([atLimit]);
      expect(atLimitResults[0].issues.find((i) => i.rule === 'message-length')).toBeUndefined();

      // 1 subject + 1 blank + 34 body lines + 1 blank + 14 trailer lines = 51 lines
      const narrativeAt51 = Array.from({ length: 34 }, (_, i) => `Body ${i + 1}`).join('\n');
      const overLimit = makeCommit({
        body: `${narrativeAt51}\n\n${trailers}`,
        trailers,
      });
      const overLimitResults = await realValidator.validate([overLimit]);
      const lineIssue = overLimitResults[0].issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeDefined();
      expect(lineIssue!.message).toBe('Message exceeds 50 lines (got 51)');
    });

    it('should count a trailers-only body once (no narrative paragraphs)', async () => {
      const realParser = new TrailerParser();
      const tightConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        validation: { ...DEFAULT_CONFIG.validation, maxMessageLines: 16 },
      };
      const realValidator = new Validator(realParser, mockAtomRepo as any, tightConfig);
      const trailers = [
        'Lore-id: a1b2c3d4',
        ...Array.from({ length: 13 }, (_, i) => `Tested: check ${i + 1}`),
      ].join('\n');
      // 1 subject + 1 blank + 14 trailer lines = 16 lines exact
      const commit = makeCommit({ body: trailers, trailers });
      const results = await realValidator.validate([commit]);
      expect(results[0].issues.find((i) => i.rule === 'message-length')).toBeUndefined();
    });

    it('should count physical lines when body contains a folded multi-line trailer', async () => {
      const realParser = new TrailerParser();
      const tightConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        validation: { ...DEFAULT_CONFIG.validation, maxMessageLines: 6 },
      };
      const realValidator = new Validator(realParser, mockAtomRepo as any, tightConfig);
      // 1 subject + 1 blank + 1 body + 1 blank + 3 physical trailer lines = 7 lines
      const commit = makeCommit({
        body: 'Summary.\n\nLore-id: a1b2c3d4\nConstraint: first part\n  second part',
        trailers: 'Lore-id: a1b2c3d4\nConstraint: first part second part',
      });
      const results = await realValidator.validate([commit]);
      const lineIssue = results[0].issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeDefined();
      expect(lineIssue!.message).toBe('Message exceeds 6 lines (got 7)');
    });

    it('should still count separate trailers when narrative body happens to end with Key: Value text', async () => {
      const realParser = new TrailerParser();
      const tightConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        validation: { ...DEFAULT_CONFIG.validation, maxMessageLines: 5 },
      };
      const realValidator = new Validator(realParser, mockAtomRepo as any, tightConfig);
      // 1 subject + 1 blank + 2 body lines + 1 blank + 1 trailer = 6 lines
      const commit = makeCommit({
        body: 'Summary.\nNote: unrelated key-value line',
        trailers: 'Lore-id: a1b2c3d4',
      });
      const results = await realValidator.validate([commit]);
      const lineIssue = results[0].issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeDefined();
      expect(lineIssue!.message).toBe('Message exceeds 5 lines (got 6)');
    });
  });

  describe('Rule 8: reference format', () => {
    it('should warn on invalid reference format', async () => {
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Supersedes: ['not-hex!'],
          Related: ['toolong12'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const refIssues = results[0].issues.filter(
        (i) => i.rule === 'reference-format',
      );
      expect(refIssues).toHaveLength(2);
      expect(refIssues[0].severity).toBe('warning');
    });

    it('should not warn on valid reference format', async () => {
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Supersedes: ['aabbccdd'],
          'Depends-on': ['11223344'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const refIssues = results[0].issues.filter(
        (i) => i.rule === 'reference-format',
      );
      expect(refIssues).toHaveLength(0);
    });
  });

  describe('Rule 9: trailer count', () => {
    it('should warn when more than 5 of any trailer type', async () => {
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Constraint: ['a', 'b', 'c', 'd', 'e', 'f'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const countIssue = results[0].issues.find(
        (i) => i.rule === 'trailer-count',
      );
      expect(countIssue).toBeDefined();
      expect(countIssue!.severity).toBe('warning');
      expect(countIssue!.message).toContain('Constraint');
      expect(countIssue!.message).toContain('6');
    });

    it('should not warn when 5 or fewer of each type', async () => {
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Constraint: ['a', 'b', 'c', 'd', 'e'],
          Rejected: ['x', 'y'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const countIssues = results[0].issues.filter(
        (i) => i.rule === 'trailer-count',
      );
      expect(countIssues).toHaveLength(0);
    });
  });

  describe('overall validity', () => {
    it('should be invalid if any error exists', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': '' }));

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      expect(results[0].valid).toBe(false);
    });

    it('should be valid even with warnings', async () => {
      const commit = makeCommit({ subject: 'a'.repeat(100) });
      const results = await validator.validate([commit]);

      // Has a warning but no errors
      const warnings = results[0].issues.filter((i) => i.severity === 'warning');
      const errors = results[0].issues.filter((i) => i.severity === 'error');
      expect(warnings.length).toBeGreaterThan(0);
      expect(errors).toHaveLength(0);
      expect(results[0].valid).toBe(true);
    });
  });

  describe('commit hash and lore-id reporting', () => {
    it('should report commit hash', async () => {
      const commit = makeCommit({ hash: 'specific_hash_123' });
      const results = await validator.validate([commit]);

      expect(results[0].commit).toBe('specific_hash_123');
    });

    it('should report lore-id when present', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ 'Lore-id': 'deadbeef' }));
      const commit = makeCommit();
      const results = await validator.validate([commit]);

      expect(results[0].loreId).toBe('deadbeef');
    });

    it('should report null lore-id when parse fails', async () => {
      mockParser.parse.mockImplementation(() => {
        throw new Error('Parse error');
      });

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      expect(results[0].loreId).toBeNull();
    });
  });

  describe('Rule 10: reference existence', () => {
    it('should warn when referenced atom does not exist', async () => {
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Supersedes: ['aabbccdd'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const refExistsIssues = results[0].issues.filter(
        (i) => i.rule === 'reference-exists',
      );
      expect(refExistsIssues).toHaveLength(1);
      expect(refExistsIssues[0].severity).toBe('warning');
      expect(refExistsIssues[0].message).toContain('aabbccdd');
    });

    it('should not warn when referenced atom exists', async () => {
      const existingAtom = {
        loreId: 'aabbccdd',
        commitHash: 'abc',
        date: new Date(),
        author: 'dev@example.com',
        intent: 'test',
        body: '',
        trailers: makeTrailers({ 'Lore-id': 'aabbccdd' }),
        filesChanged: [],
      };
      vi.mocked(mockAtomRepo.getLoreIdIndex!).mockResolvedValue(
        new Map([['aabbccdd', existingAtom]]),
      );
      mockParser.parse.mockReturnValue(
        makeTrailers({
          Related: ['aabbccdd'],
        }),
      );

      const commit = makeCommit();
      const results = await validator.validate([commit]);

      const refExistsIssues = results[0].issues.filter(
        (i) => i.rule === 'reference-exists',
      );
      expect(refExistsIssues).toHaveLength(0);
    });
  });

  describe('Rule 11: decision trailers on a commit that changes no files', () => {
    const EMPTY_COMMIT_MESSAGE =
      'Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (2), Rejected (1). ' +
      'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.';

    const emptyCommitIssues = (results: Awaited<ReturnType<Validator['validate']>>) =>
      results[0].issues.filter((i) => i.rule === 'empty-commit-trailers');

    beforeEach(() => {
      mockParser.parse.mockReturnValue(
        makeTrailers({ Constraint: ['a', 'b'], Rejected: ['x | y'], Supersedes: ['aabbccdd'] }),
      );
    });

    it('warns with the shared message when the commit changes no files (files known by default)', async () => {
      const results = await validator.validate([makeCommit({ filesChanged: [] })]);

      expect(emptyCommitIssues(results)).toEqual([
        { severity: 'warning', rule: 'empty-commit-trailers', message: EMPTY_COMMIT_MESSAGE },
      ]);
      expect(results[0].valid).toBe(true);
    });

    it('does not warn when the commit changes files', async () => {
      const results = await validator.validate([makeCommit({ filesChanged: ['src/app.ts'] })], { filesKnown: true });

      expect(emptyCommitIssues(results)).toEqual([]);
    });

    it('never warns when the file list is not known (hook mode)', async () => {
      const results = await validator.validate([makeCommit({ filesChanged: [] })], { filesKnown: false });

      expect(emptyCommitIssues(results)).toEqual([]);
    });

    it('never warns on a merge commit, whose file list is always empty', async () => {
      const results = await validator.validate([makeCommit({ filesChanged: [], isMerge: true })]);

      expect(emptyCommitIssues(results)).toEqual([]);
    });

    it('does not warn on an empty commit that only carries Supersedes', async () => {
      mockParser.parse.mockReturnValue(makeTrailers({ Supersedes: ['aabbccdd'] }));

      const results = await validator.validate([makeCommit({ filesChanged: [] })]);

      expect(emptyCommitIssues(results)).toEqual([]);
    });
  });
});
