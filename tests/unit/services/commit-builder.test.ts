import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommitBuilder } from '../../../src/services/commit-builder.js';
import type { CommitInput } from '../../../src/services/commit-builder.js';
import type { LoreConfig } from '../../../src/types/config.js';
import type { LoreTrailers } from '../../../src/types/domain.js';
import { DEFAULT_CONFIG } from '../../../src/types/config.js';
import { CustomTrailerCollection } from '../../../src/types/custom-trailer-collection.js';
import { TrailerParser } from '../../../src/services/trailer-parser.js';
import { Validator } from '../../../src/services/validator.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { ValidationIssue } from '../../../src/types/output.js';

// Mock TrailerParser
function createMockTrailerParser() {
  return {
    parse: vi.fn(),
    serialize: vi.fn((trailers: LoreTrailers) => {
      const lines: string[] = [];
      lines.push(`Lore-id: ${trailers['Lore-id']}`);
      for (const v of trailers.Constraint) lines.push(`Constraint: ${v}`);
      for (const v of trailers.Rejected) lines.push(`Rejected: ${v}`);
      if (trailers.Confidence) lines.push(`Confidence: ${trailers.Confidence}`);
      if (trailers['Scope-risk']) lines.push(`Scope-risk: ${trailers['Scope-risk']}`);
      if (trailers.Reversibility) lines.push(`Reversibility: ${trailers.Reversibility}`);
      for (const v of trailers.Directive) lines.push(`Directive: ${v}`);
      for (const v of trailers.Tested) lines.push(`Tested: ${v}`);
      for (const v of trailers['Not-tested']) lines.push(`Not-tested: ${v}`);
      for (const v of trailers.Supersedes) lines.push(`Supersedes: ${v}`);
      for (const v of trailers['Depends-on']) lines.push(`Depends-on: ${v}`);
      for (const v of trailers.Related) lines.push(`Related: ${v}`);
      for (const [key, values] of trailers.custom) {
        for (const v of values) lines.push(`${key}: ${v}`);
      }
      return lines.join('\n');
    }),
    containsLoreTrailers: vi.fn(),
    extractTrailerBlock: vi.fn(),
  };
}

// Mock LoreIdGenerator
function createMockIdGenerator(id = 'a1b2c3d4') {
  return {
    generate: vi.fn(() => id),
  };
}

describe('CommitBuilder', () => {
  let builder: CommitBuilder;
  let mockParser: ReturnType<typeof createMockTrailerParser>;
  let mockIdGen: ReturnType<typeof createMockIdGenerator>;
  let config: LoreConfig;

  beforeEach(() => {
    mockParser = createMockTrailerParser();
    mockIdGen = createMockIdGenerator();
    config = { ...DEFAULT_CONFIG };
    builder = new CommitBuilder(
      mockParser as any,
      mockIdGen as any,
      config,
    );
  });

  describe('build', () => {
    it('should build a minimal commit with intent and Lore-id', () => {
      const input: CommitInput = {
        intent: 'feat(auth): add login flow',
      };

      const { message, loreId } = builder.build(input);

      expect(mockIdGen.generate).toHaveBeenCalledOnce();
      expect(mockParser.serialize).toHaveBeenCalledOnce();
      expect(message).toContain('feat(auth): add login flow');
      expect(message).toContain('Lore-id: a1b2c3d4');
      expect(loreId).toBe('a1b2c3d4');
    });

    it('should include body separated by blank lines', () => {
      const input: CommitInput = {
        intent: 'feat: add feature',
        body: 'This is a detailed explanation.',
      };

      const { message } = builder.build(input);

      expect(message).toContain('feat: add feature');
      expect(message).toContain('\n\nThis is a detailed explanation.\n\n');
    });

    it('should include all trailer types', () => {
      const input: CommitInput = {
        intent: 'feat: full commit',
        trailers: {
          Constraint: ['Must use HTTPS', 'No external deps'],
          Rejected: ['Polling approach'],
          Confidence: 'high',
          'Scope-risk': 'narrow',
          Reversibility: 'clean',
          Directive: ['Review in 3 months'],
          Tested: ['Unit tests for auth module'],
          'Not-tested': ['Edge case with expired tokens'],
          Supersedes: ['bbccddee'],
          'Depends-on': ['11223344'],
          Related: ['aabbccdd'],
        },
      };

      const { message } = builder.build(input);

      expect(message).toContain('Constraint: Must use HTTPS');
      expect(message).toContain('Constraint: No external deps');
      expect(message).toContain('Rejected: Polling approach');
      expect(message).toContain('Confidence: high');
      expect(message).toContain('Scope-risk: narrow');
      expect(message).toContain('Reversibility: clean');
      expect(message).toContain('Directive: Review in 3 months');
      expect(message).toContain('Tested: Unit tests for auth module');
      expect(message).toContain('Not-tested: Edge case with expired tokens');
      expect(message).toContain('Supersedes: bbccddee');
      expect(message).toContain('Depends-on: 11223344');
      expect(message).toContain('Related: aabbccdd');
    });

    it('should auto-generate Lore-id', () => {
      mockIdGen.generate.mockReturnValue('deadbeef');
      const input: CommitInput = { intent: 'test' };

      const { message, loreId } = builder.build(input);

      expect(message).toContain('Lore-id: deadbeef');
      expect(loreId).toBe('deadbeef');
    });

    it('should use provided existingLoreId instead of generating one', () => {
      const input: CommitInput = { intent: 'amend: update commit' };

      const { message, loreId } = builder.build(input, 'cafebabe');

      expect(message).toContain('Lore-id: cafebabe');
      expect(loreId).toBe('cafebabe');
      expect(mockIdGen.generate).not.toHaveBeenCalled();
    });

    it('should generate new Lore-id when no existingLoreId is provided', () => {
      const input: CommitInput = { intent: 'new commit' };

      const { message } = builder.build(input);

      expect(mockIdGen.generate).toHaveBeenCalledOnce();
      expect(message).toContain('Lore-id: a1b2c3d4');
    });

    it('should pass correct trailers to serialize', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: { Confidence: 'medium' },
      };

      const { message } = builder.build(input);

      const passedTrailers = mockParser.serialize.mock.calls[0][0] as LoreTrailers;
      expect(passedTrailers['Lore-id']).toBe('a1b2c3d4');
      expect(passedTrailers.Confidence).toBe('medium');
      expect(passedTrailers.Constraint).toEqual([]);
      expect(message).toContain('Lore-id: a1b2c3d4');
    });

    it('should pass custom trailers through to LoreTrailers.custom map', () => {
      const customMap = new Map<string, readonly string[]>();
      customMap.set('Assisted-by', ['Gemini:CLI']);
      customMap.set('Ticket', ['PROJ-123']);
      const input: CommitInput = {
        intent: 'feat: with custom trailers',
        trailers: {
          Confidence: 'high' as const,
          custom: new CustomTrailerCollection(customMap),
        },
      };

      const { message } = builder.build(input);

      const passedTrailers = vi.mocked(mockParser.serialize).mock.calls[0][0] as LoreTrailers;
      expect(passedTrailers.custom.get('Assisted-by')).toEqual(['Gemini:CLI']);
      expect(passedTrailers.custom.get('Ticket')).toEqual(['PROJ-123']);
      expect(message).toContain('Assisted-by: Gemini:CLI');
    });

    it('should produce empty custom map when no custom trailers provided', () => {
      const input: CommitInput = {
        intent: 'feat: no custom',
        trailers: { Confidence: 'high' as const },
      };

      const { message } = builder.build(input);

      const passedTrailers = vi.mocked(mockParser.serialize).mock.calls[0][0] as LoreTrailers;
      expect(passedTrailers.custom.size).toBe(0);
      expect(message).toContain('Lore-id: a1b2c3d4');
    });
  });

  describe('validate', () => {
    it('should return no issues for valid input', () => {
      const input: CommitInput = {
        intent: 'feat: valid commit message',
        trailers: {
          Confidence: 'medium',
        },
      };

      const issues = builder.validate(input);
      expect(issues).toEqual([]);
    });

    it('should warn when intent exceeds max length', () => {
      const input: CommitInput = {
        intent: 'a'.repeat(100),
      };

      const issues = builder.validate(input);
      const intentIssue = issues.find((i) => i.rule === 'intent-length');
      expect(intentIssue).toBeDefined();
      expect(intentIssue!.severity).toBe('warning');
      expect(intentIssue!.message).toContain('72');
    });

    it('should error when intent is empty', () => {
      const input: CommitInput = {
        intent: '   ',
      };

      const issues = builder.validate(input);
      const intentIssue = issues.find((i) => i.rule === 'intent-required');
      expect(intentIssue).toBeDefined();
      expect(intentIssue!.severity).toBe('error');
    });

    it('should error on invalid Confidence enum', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: { Confidence: 'super-high' as any },
      };

      const issues = builder.validate(input);
      const enumIssue = issues.find(
        (i) => i.rule === 'invalid-enum' && i.message.includes('Confidence'),
      );
      expect(enumIssue).toBeDefined();
      expect(enumIssue!.severity).toBe('error');
    });

    it('should error on invalid Scope-risk enum', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: { 'Scope-risk': 'huge' as any },
      };

      const issues = builder.validate(input);
      const enumIssue = issues.find(
        (i) => i.rule === 'invalid-enum' && i.message.includes('Scope-risk'),
      );
      expect(enumIssue).toBeDefined();
    });

    it('should error on invalid Reversibility enum', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: { Reversibility: 'maybe' as any },
      };

      const issues = builder.validate(input);
      const enumIssue = issues.find(
        (i) => i.rule === 'invalid-enum' && i.message.includes('Reversibility'),
      );
      expect(enumIssue).toBeDefined();
    });

    it('should error on invalid lore-id format in references', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: {
          Supersedes: ['not-hex!'],
          'Depends-on': ['aabbccdd'],
          Related: ['toolong12'],
        },
      };

      const issues = builder.validate(input);
      const refIssues = issues.filter((i) => i.rule === 'invalid-lore-id-ref');
      expect(refIssues).toHaveLength(2); // not-hex! and toolong12
    });

    it('should accept valid 8-char hex references', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: {
          Supersedes: ['aabbccdd'],
          'Depends-on': ['11223344'],
        },
      };

      const issues = builder.validate(input);
      const refIssues = issues.filter((i) => i.rule === 'invalid-lore-id-ref');
      expect(refIssues).toHaveLength(0);
    });

    it('should check required trailers from config', () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence', 'Constraint'], custom: [] },
        validation: { ...DEFAULT_CONFIG.validation, strict: false },
      };
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, strictConfig);

      const input: CommitInput = {
        intent: 'test',
      };

      const issues = strictBuilder.validate(input);
      const requiredIssues = issues.filter((i) => i.rule === 'required-trailer');
      expect(requiredIssues).toHaveLength(2);
      expect(requiredIssues[0].severity).toBe('warning');
    });

    it('should error on missing required trailers in strict mode', () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence'], custom: [] },
        validation: { ...DEFAULT_CONFIG.validation, strict: true },
      };
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, strictConfig);

      const input: CommitInput = {
        intent: 'test',
      };

      const issues = strictBuilder.validate(input);
      const requiredIssues = issues.filter((i) => i.rule === 'required-trailer');
      expect(requiredIssues[0].severity).toBe('error');
    });

    it('upgrades every warning to an error in strict mode, as the commit-msg hook does (#112)', () => {
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, {
        ...DEFAULT_CONFIG,
        validation: { ...DEFAULT_CONFIG.validation, strict: true },
      });

      const issues = strictBuilder.validate({
        intent: 'x'.repeat(DEFAULT_CONFIG.validation.intentMaxLength + 1),
        body: Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n'),
        trailers: { Constraint: ['a', 'b', 'c', 'd', 'e', 'f'] },
      });

      const rules = issues.map((i) => i.rule);
      expect(rules).toEqual(expect.arrayContaining(['intent-length', 'message-length', 'trailer-count']));
      expect(issues.every((i) => i.severity === 'error')).toBe(true);
    });

    describe('empty commits (empty-commit-trailers)', () => {
      const decisionInput: CommitInput = {
        intent: 'chore(lore): retire and restate',
        trailers: { Constraint: ['a', 'b'], Directive: ['c'], Supersedes: ['a1b2c3d4'] },
      };

      it('warns about decision trailers when the commit changes no files', () => {
        const issues = builder.validate(decisionInput, { emptyCommit: true });

        expect(issues.filter((i) => i.rule === 'empty-commit-trailers')).toEqual([
          {
            severity: 'warning',
            rule: 'empty-commit-trailers',
            message:
              'Commit changes no files, so path queries (context, constraints, rejected, directives) never show its Constraint (2), Directive (1). ' +
              'Put them on a commit that changes the files they apply to; keep empty commits for Supersedes.',
          },
        ]);
      });

      it('does not apply the rule when the commit changes files, or when no context is given', () => {
        expect(builder.validate(decisionInput, { emptyCommit: false }).map((i) => i.rule))
          .not.toContain('empty-commit-trailers');
        expect(builder.validate(decisionInput).map((i) => i.rule))
          .not.toContain('empty-commit-trailers');
      });

      it('accepts an empty commit that only carries Supersedes', () => {
        const issues = builder.validate(
          { intent: 'chore(lore): retire obsolete atoms', trailers: { Supersedes: ['a1b2c3d4'] } },
          { emptyCommit: true },
        );

        expect(issues).toEqual([]);
      });

      it('makes the warning an error in strict mode', () => {
        const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, {
          ...DEFAULT_CONFIG,
          validation: { ...DEFAULT_CONFIG.validation, strict: true },
        });

        const issues = strictBuilder.validate(decisionInput, { emptyCommit: true });

        expect(issues.find((i) => i.rule === 'empty-commit-trailers')?.severity).toBe('error');
      });
    });

    it('keeps length and count issues as warnings when strict is off', () => {
      const issues = builder.validate({
        intent: 'x'.repeat(DEFAULT_CONFIG.validation.intentMaxLength + 1),
        trailers: { Constraint: ['a', 'b', 'c', 'd', 'e', 'f'] },
      });

      expect(issues.map((i) => [i.rule, i.severity])).toEqual(
        expect.arrayContaining([['intent-length', 'warning'], ['trailer-count', 'warning']]),
      );
    });

    it('should warn when message exceeds max lines', () => {
      const longBody = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n');
      const input: CommitInput = {
        intent: 'test',
        body: longBody,
      };

      const issues = builder.validate(input);
      const lineIssue = issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeDefined();
      expect(lineIssue!.severity).toBe('warning');
    });

    it.each(['Constraint', 'Related'] as const)(
      'should warn trailer-count when %s has more than 5 values, like lore validate',
      (key) => {
        const values = ['11111111', '22222222', '33333333', '44444444', '55555555', '66666666'];
        const issues = builder.validate({ intent: 'test', trailers: { [key]: values } });

        expect(issues.filter((i) => i.rule === 'trailer-count')).toEqual([
          { severity: 'warning', rule: 'trailer-count', message: `More than 5 values for ${key} (got 6)` },
        ]);
      },
    );

    it('should not warn trailer-count at exactly 5 values', () => {
      const input: CommitInput = {
        intent: 'test',
        trailers: { Related: ['11111111', '22222222', '33333333', '44444444', '55555555'] },
      };

      const issues = builder.validate(input);
      expect(issues.find((i) => i.rule === 'trailer-count')).toBeUndefined();
    });

    it('should not warn when message is within line limit', () => {
      const input: CommitInput = {
        intent: 'test',
        body: 'Short body.',
      };

      const issues = builder.validate(input);
      const lineIssue = issues.find((i) => i.rule === 'message-length');
      expect(lineIssue).toBeUndefined();
    });

    it('should pass with valid required trailer present', () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { required: ['Confidence'], custom: [] },
      };
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, strictConfig);

      const input: CommitInput = {
        intent: 'test',
        trailers: { Confidence: 'medium' },
      };

      const issues = strictBuilder.validate(input);
      const requiredIssues = issues.filter((i) => i.rule === 'required-trailer');
      expect(requiredIssues).toHaveLength(0);
    });

    it('should report missing required custom trailer', () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { ...DEFAULT_CONFIG.trailers, required: ['Assisted-by'] },
        validation: { ...DEFAULT_CONFIG.validation, strict: true },
      };
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, strictConfig);

      const input: CommitInput = {
        intent: 'test',
        trailers: { Confidence: 'high' as const },
      };

      const issues = strictBuilder.validate(input);
      const requiredIssues = issues.filter((i) => i.rule === 'required-trailer');
      expect(requiredIssues).toHaveLength(1);
      expect(requiredIssues[0].message).toContain('Assisted-by');
      expect(requiredIssues[0].severity).toBe('error');
    });

    it('should not report missing required trailer when custom trailer is present', () => {
      const strictConfig: LoreConfig = {
        ...DEFAULT_CONFIG,
        trailers: { ...DEFAULT_CONFIG.trailers, required: ['Assisted-by'] },
        validation: { ...DEFAULT_CONFIG.validation, strict: true },
      };
      const strictBuilder = new CommitBuilder(mockParser as any, mockIdGen as any, strictConfig);

      const input: CommitInput = {
        intent: 'test',
        trailers: {
          Confidence: 'high' as const,
          custom: new CustomTrailerCollection(new Map([['Assisted-by', ['Gemini:CLI']]])),
        },
      };

      const issues = strictBuilder.validate(input);
      const requiredIssues = issues.filter((i) => i.rule === 'required-trailer');
      expect(requiredIssues).toHaveLength(0);
    });
  });
});

describe('CommitBuilder and Validator agree on trailer-count', () => {
  it('should report the same trailer-count issue for a built message as validate does', async () => {
    const trailerParser = new TrailerParser();
    const builder = new CommitBuilder(trailerParser, createMockIdGenerator() as any, DEFAULT_CONFIG);
    const validator = new Validator(trailerParser, {} as AtomRepository, DEFAULT_CONFIG);
    const input: CommitInput = {
      intent: 'feat: many constraints',
      trailers: { Constraint: ['a', 'b', 'c', 'd', 'e', 'f'] },
    };

    const { message } = builder.build(input);
    const [result] = await validator.validate([{
      hash: 'abc1234',
      date: '2026-01-01T00:00:00Z',
      author: '',
      subject: input.intent,
      body: '',
      trailers: trailerParser.extractTrailerBlock(message),
      filesChanged: [],
    }]);

    const countIssues = (issues: readonly ValidationIssue[]) =>
      issues.filter((issue) => issue.rule === 'trailer-count');
    expect(countIssues(builder.validate(input))).toEqual(countIssues(result.issues));
    expect(countIssues(result.issues)).toHaveLength(1);
  });
});
