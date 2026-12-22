import type { TrailerParser } from './trailer-parser.js';
import type { LoreIdGenerator } from './lore-id-generator.js';
import type { LoreConfig } from '../types/config.js';
import type { LoreTrailers, ConfidenceLevel, ScopeRiskLevel, ReversibilityLevel, LoreId } from '../types/domain.js';
import type { ValidationIssue } from '../types/output.js';
import { CustomTrailerCollection } from '../types/custom-trailer-collection.js';
import {
  CONFIDENCE_VALUES,
  SCOPE_RISK_VALUES,
  REVERSIBILITY_VALUES,
  LORE_ID_PATTERN,
} from '../util/constants.js';
import { findTrailerCountIssues } from './trailer-count-rule.js';
import { findEmptyCommitTrailerIssues } from './empty-commit-rule.js';

export interface CommitInput {
  readonly intent: string;
  readonly body?: string;
  readonly trailers?: {
    readonly Constraint?: readonly string[];
    readonly Rejected?: readonly string[];
    readonly Confidence?: ConfidenceLevel;
    readonly 'Scope-risk'?: ScopeRiskLevel;
    readonly Reversibility?: ReversibilityLevel;
    readonly Directive?: readonly string[];
    readonly Tested?: readonly string[];
    readonly 'Not-tested'?: readonly string[];
    readonly Supersedes?: readonly string[];
    readonly 'Depends-on'?: readonly string[];
    readonly Related?: readonly string[];
    readonly custom?: CustomTrailerCollection;
  };
}

/** What `validate` knows about the commit beyond its message. */
export interface CommitValidationContext {
  /** The commit will change no files (`lore commit --allow-empty` with nothing staged). */
  readonly emptyCommit: boolean;
}

const DEFAULT_VALIDATION_CONTEXT: CommitValidationContext = { emptyCommit: false };

export class CommitBuilder {
  private readonly trailerParser: TrailerParser;
  private readonly loreIdGenerator: LoreIdGenerator;
  private readonly config: LoreConfig;

  constructor(
    trailerParser: TrailerParser,
    loreIdGenerator: LoreIdGenerator,
    config: LoreConfig,
  ) {
    this.trailerParser = trailerParser;
    this.loreIdGenerator = loreIdGenerator;
    this.config = config;
  }

  build(input: CommitInput, existingLoreId?: LoreId): { message: string; loreId: LoreId } {
    const loreId = existingLoreId ?? this.loreIdGenerator.generate();
    const trailers = this.buildTrailers(loreId, input);
    const serialized = this.trailerParser.serialize(trailers);

    const parts: string[] = [input.intent];

    if (input.body) {
      parts.push('');
      parts.push(input.body);
    }

    parts.push('');
    parts.push(serialized);

    return {
      message: parts.join('\n'),
      loreId,
    };
  }

  validate(
    input: CommitInput,
    context: CommitValidationContext = DEFAULT_VALIDATION_CONTEXT,
  ): ValidationIssue[] {
    const issues = this.collectIssues(input, context);
    // `[validation] strict = true` makes every warning blocking, matching the
    // commit-msg hook (`lore validate --commit-msg-file` reads the same
    // switch), so a commit the hook would reject fails here, before
    // `git commit` runs or a Lore-id is minted (#112).
    if (!this.config.validation.strict) {
      return issues;
    }
    return issues.map((issue): ValidationIssue =>
      issue.severity === 'warning' ? { ...issue, severity: 'error' } : issue,
    );
  }

  private collectIssues(input: CommitInput, context: CommitValidationContext): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    // 1. Intent length
    if (input.intent.length > this.config.validation.intentMaxLength) {
      issues.push({
        severity: 'warning',
        rule: 'intent-length',
        message: `Intent exceeds ${this.config.validation.intentMaxLength} characters (got ${input.intent.length})`,
      });
    }

    // 2. Intent must not be empty
    if (input.intent.trim().length === 0) {
      issues.push({
        severity: 'error',
        rule: 'intent-required',
        message: 'Intent must not be empty',
      });
    }

    // 3. Validate enum values
    if (input.trailers?.Confidence !== undefined) {
      if (
        !(CONFIDENCE_VALUES as readonly string[]).includes(
          input.trailers.Confidence,
        )
      ) {
        issues.push({
          severity: 'error',
          rule: 'invalid-enum',
          message: `Invalid Confidence value: "${input.trailers.Confidence}". Expected one of: ${CONFIDENCE_VALUES.join(', ')}`,
        });
      }
    }

    if (input.trailers?.['Scope-risk'] !== undefined) {
      if (
        !(SCOPE_RISK_VALUES as readonly string[]).includes(
          input.trailers['Scope-risk'],
        )
      ) {
        issues.push({
          severity: 'error',
          rule: 'invalid-enum',
          message: `Invalid Scope-risk value: "${input.trailers['Scope-risk']}". Expected one of: ${SCOPE_RISK_VALUES.join(', ')}`,
        });
      }
    }

    if (input.trailers?.Reversibility !== undefined) {
      if (
        !(REVERSIBILITY_VALUES as readonly string[]).includes(
          input.trailers.Reversibility,
        )
      ) {
        issues.push({
          severity: 'error',
          rule: 'invalid-enum',
          message: `Invalid Reversibility value: "${input.trailers.Reversibility}". Expected one of: ${REVERSIBILITY_VALUES.join(', ')}`,
        });
      }
    }

    // 4. Validate lore-id format in reference trailers
    const referenceKeys = ['Supersedes', 'Depends-on', 'Related'] as const;
    for (const key of referenceKeys) {
      const values = input.trailers?.[key];
      if (values) {
        for (const value of values) {
          if (!LORE_ID_PATTERN.test(value)) {
            issues.push({
              severity: 'error',
              rule: 'invalid-lore-id-ref',
              message: `Invalid Lore-id reference in ${key}: "${value}". Must be 8-character hex.${this.referenceIdHint(value)}`,
            });
          }
        }
      }
    }

    // 5. Required trailers from config
    const requiredTrailers = this.config.trailers.required;
    for (const required of requiredTrailers) {
      if (!this.hasTrailer(input, required)) {
        issues.push({
          severity: this.config.validation.strict ? 'error' : 'warning',
          rule: 'required-trailer',
          message: `Required trailer "${required}" is missing`,
        });
      }
    }

    // 6. Total message line count
    const lineCount = this.estimateLineCount(input);
    if (lineCount > this.config.validation.maxMessageLines) {
      issues.push({
        severity: 'warning',
        rule: 'message-length',
        message: `Message exceeds ${this.config.validation.maxMessageLines} lines (estimated ${lineCount})`,
      });
    }

    // 7. Too many values for one trailer (shared with `lore validate`)
    issues.push(...findTrailerCountIssues((key) => input.trailers?.[key]?.length ?? 0));

    // 8. Decision trailers on a commit that changes no files (shared with `lore validate`)
    if (context.emptyCommit) {
      issues.push(...findEmptyCommitTrailerIssues((key) => input.trailers?.[key]?.length ?? 0));
    }

    return issues;
  }

  /**
   * Pinned hint sentence appended to the invalid-reference message for
   * shapes that look like recognizable mistakes. Exactly 8 hex characters
   * (any case mix) can only fail the pattern on case, so it hints lowercase
   * hex; pure hex of length 7 or 9 through 64 hints at a git commit hash.
   * Every other failing shape gets no hint.
   */
  private referenceIdHint(value: string): string {
    if (/^[0-9a-fA-F]{8}$/.test(value)) {
      return ' Hint: Lore-ids are lowercase hex.';
    }
    if (/^[0-9a-fA-F]{7}$/.test(value) || /^[0-9a-fA-F]{9,64}$/.test(value)) {
      return ' Hint: this looks like a git commit hash; Lore-ids are 8-character lowercase hex.';
    }
    return '';
  }

  private buildTrailers(loreId: LoreId, input: CommitInput): LoreTrailers {
    return {
      'Lore-id': loreId,
      Constraint: input.trailers?.Constraint ? [...input.trailers.Constraint] : [],
      Rejected: input.trailers?.Rejected ? [...input.trailers.Rejected] : [],
      Confidence: input.trailers?.Confidence ?? null,
      'Scope-risk': input.trailers?.['Scope-risk'] ?? null,
      Reversibility: input.trailers?.Reversibility ?? null,
      Directive: input.trailers?.Directive ? [...input.trailers.Directive] : [],
      Tested: input.trailers?.Tested ? [...input.trailers.Tested] : [],
      'Not-tested': input.trailers?.['Not-tested'] ? [...input.trailers['Not-tested']] : [],
      Supersedes: input.trailers?.Supersedes ? [...input.trailers.Supersedes] : [],
      'Depends-on': input.trailers?.['Depends-on'] ? [...input.trailers['Depends-on']] : [],
      Related: input.trailers?.Related ? [...input.trailers.Related] : [],
      custom: input.trailers?.custom ?? CustomTrailerCollection.empty(),
    };
  }

  private hasTrailer(input: CommitInput, key: string): boolean {
    if (!input.trailers) return false;

    const value = (input.trailers as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'string') return value.length > 0;

    return input.trailers.custom?.has(key) ?? false;
  }

  private estimateLineCount(input: CommitInput): number {
    let count = 1; // intent line
    if (input.body) {
      count += 1; // blank line
      count += input.body.split('\n').length;
    }
    count += 1; // blank line before trailers
    // Count trailer lines
    if (input.trailers) {
      count += 1; // Lore-id
      const arrayKeys = [
        'Constraint',
        'Rejected',
        'Directive',
        'Tested',
        'Not-tested',
        'Supersedes',
        'Depends-on',
        'Related',
      ] as const;
      for (const key of arrayKeys) {
        const values = input.trailers[key];
        if (values) {
          count += values.length;
        }
      }
      const enumKeys = ['Confidence', 'Scope-risk', 'Reversibility'] as const;
      for (const key of enumKeys) {
        if (input.trailers[key] !== undefined) {
          count += 1;
        }
      }
      if (input.trailers.custom) {
        count += input.trailers.custom.lineCount;
      }
    }
    return count;
  }
}
