import type { TrailerParser } from './trailer-parser.js';
import type { AtomRepository } from './atom-repository.js';
import type { LoreConfig } from '../types/config.js';
import type { RawCommit } from '../interfaces/git-client.js';
import type { CommitValidationResult, ValidationIssue } from '../types/output.js';
import {
  ENUM_ALLOWED_VALUES,
  LORE_ID_PATTERN,
  REFERENCE_TRAILER_KEYS,
} from '../util/constants.js';
import { findTrailerCountIssues } from './trailer-count-rule.js';
import { findEmptyCommitTrailerIssues } from './empty-commit-rule.js';
import type { LoreTrailers, LoreId } from '../types/domain.js';

/** What the caller knows about the commits beyond their messages. */
export interface ValidatorOptions {
  /**
   * `RawCommit.filesChanged` is the commit's real file list. False in hook
   * mode, where the commit does not exist yet and `filesChanged` is empty
   * whatever the commit will change.
   */
  readonly filesKnown: boolean;
}

const DEFAULT_VALIDATOR_OPTIONS: ValidatorOptions = { filesKnown: true };

export class Validator {
  private readonly trailerParser: TrailerParser;
  private readonly atomRepository: AtomRepository;
  private readonly config: LoreConfig;

  constructor(
    trailerParser: TrailerParser,
    atomRepository: AtomRepository,
    config: LoreConfig,
  ) {
    this.trailerParser = trailerParser;
    this.atomRepository = atomRepository;
    this.config = config;
  }

  async validate(
    commits: readonly RawCommit[],
    options: ValidatorOptions = DEFAULT_VALIDATOR_OPTIONS,
  ): Promise<CommitValidationResult[]> {
    const results: CommitValidationResult[] = [];
    for (const commit of commits) {
      results.push(await this.validateCommit(commit, options));
    }
    return results;
  }

  private async validateCommit(
    commit: RawCommit,
    options: ValidatorOptions,
  ): Promise<CommitValidationResult> {
    const issues: ValidationIssue[] = [];
    let trailers: LoreTrailers | null = null;
    let loreId: string | null = null;

    // Rule 1: Valid trailer format (parseable)
    try {
      trailers = this.trailerParser.parse(
        commit.trailers,
        this.config.trailers.custom,
      );
      loreId = trailers['Lore-id'] || null;
    } catch {
      issues.push({
        severity: 'error',
        rule: 'trailer-format',
        message: 'Failed to parse trailer block',
      });
    }

    // Rule 2: Lore-id present
    if (trailers && !trailers['Lore-id']) {
      issues.push({
        severity: 'error',
        rule: 'lore-id-present',
        message: 'Lore-id trailer is missing',
      });
    }

    // Rule 3: Lore-id format (8-char hex)
    if (trailers && trailers['Lore-id'] && !LORE_ID_PATTERN.test(trailers['Lore-id'])) {
      issues.push({
        severity: 'error',
        rule: 'lore-id-format',
        message: `Lore-id "${trailers['Lore-id']}" is not a valid 8-character hex string`,
      });
    }

    // Rule 4: Valid enum values (read from the raw block; parse() drops invalid ones)
    if (trailers) {
      this.validateEnumValues(commit.trailers, issues);
    }

    // Rule 5: Intent length
    if (commit.subject.length > this.config.validation.intentMaxLength) {
      issues.push({
        severity: 'warning',
        rule: 'intent-length',
        message: `Intent exceeds ${this.config.validation.intentMaxLength} characters (got ${commit.subject.length})`,
      });
    }

    // Rule 6: Required trailers present
    if (trailers) {
      this.validateRequiredTrailers(trailers, issues);
    }

    // Rule 7: Message line count
    const totalLines = this.countMessageLines(commit);
    if (totalLines > this.config.validation.maxMessageLines) {
      issues.push({
        severity: 'warning',
        rule: 'message-length',
        message: `Message exceeds ${this.config.validation.maxMessageLines} lines (got ${totalLines})`,
      });
    }

    // Rule 8: Reference format valid (8-char hex)
    if (trailers) {
      this.validateReferenceFormats(trailers, issues);
    }

    // Rule 9: More than MAX_TRAILER_VALUES of any trailer type (shared with CommitBuilder)
    if (trailers) {
      // `trailers` is a `let`, so TypeScript drops the null check inside the callback; a const keeps it.
      const parsedTrailers = trailers;
      issues.push(...findTrailerCountIssues((key) => parsedTrailers[key].length));
    }

    // Rule 10: Reference existence -- warn if referenced atoms cannot be found
    if (trailers) {
      await this.validateReferenceExistence(trailers, issues);
    }

    // Rule 11: Decision trailers on a commit that changes no files (shared with CommitBuilder).
    // Merge commits are skipped: git lists no files for them, yet a merge that
    // resolved a conflict does show up in path queries. A clean merge does not,
    // but telling the two apart needs a diff per merge; err toward no warning.
    if (trailers && options.filesKnown && !commit.isMerge && commit.filesChanged.length === 0) {
      const parsedTrailers = trailers;
      issues.push(...findEmptyCommitTrailerIssues((key) => parsedTrailers[key].length));
    }

    const hasErrors = issues.some((i) => i.severity === 'error');

    return {
      commit: commit.hash,
      loreId,
      valid: !hasErrors,
      issues,
    };
  }

  private validateEnumValues(
    rawTrailers: string,
    issues: ValidationIssue[],
  ): void {
    for (const { key, value } of this.trailerParser.findInvalidEnumValues(rawTrailers)) {
      issues.push({
        severity: 'error',
        rule: 'invalid-enum',
        message: `Invalid ${key} value: "${value}". Expected one of: ${ENUM_ALLOWED_VALUES[key].join(', ')}`,
      });
    }
  }

  private validateRequiredTrailers(
    trailers: LoreTrailers,
    issues: ValidationIssue[],
  ): void {
    for (const required of this.config.trailers.required) {
      const hasValue = this.trailerHasValue(trailers, required);
      if (!hasValue) {
        issues.push({
          severity: this.config.validation.strict ? 'error' : 'warning',
          rule: 'required-trailer',
          message: `Required trailer "${required}" is missing`,
        });
      }
    }
  }

  private trailerHasValue(trailers: LoreTrailers, key: string): boolean {
    // Check known trailer keys
    switch (key) {
      case 'Lore-id':
        return !!trailers['Lore-id'];
      case 'Constraint':
        return trailers.Constraint.length > 0;
      case 'Rejected':
        return trailers.Rejected.length > 0;
      case 'Confidence':
        return trailers.Confidence !== null;
      case 'Scope-risk':
        return trailers['Scope-risk'] !== null;
      case 'Reversibility':
        return trailers.Reversibility !== null;
      case 'Directive':
        return trailers.Directive.length > 0;
      case 'Tested':
        return trailers.Tested.length > 0;
      case 'Not-tested':
        return trailers['Not-tested'].length > 0;
      case 'Supersedes':
        return trailers.Supersedes.length > 0;
      case 'Depends-on':
        return trailers['Depends-on'].length > 0;
      case 'Related':
        return trailers.Related.length > 0;
      default: {
        // Check custom trailers
        const customValues = trailers.custom.get(key);
        return customValues !== undefined && customValues.length > 0;
      }
    }
  }

  private validateReferenceFormats(
    trailers: LoreTrailers,
    issues: ValidationIssue[],
  ): void {
    const refSets: { key: string; values: readonly string[] }[] = [
      { key: 'Supersedes', values: trailers.Supersedes },
      { key: 'Depends-on', values: trailers['Depends-on'] },
      { key: 'Related', values: trailers.Related },
    ];

    for (const { key, values } of refSets) {
      for (const value of values) {
        if (!LORE_ID_PATTERN.test(value)) {
          issues.push({
            severity: 'warning',
            rule: 'reference-format',
            message: `Invalid reference format in ${key}: "${value}". Expected 8-character hex.`,
          });
        }
      }
    }
  }

  private countMessageLines(commit: RawCommit): number {
    const body = commit.body.replace(/\r+(?=\n|$)/g, '').trimEnd();
    const trailers = commit.trailers.replace(/\r+(?=\n|$)/g, '').trimEnd();
    let count = 1; // subject line
    if (body.trim()) {
      count += 1; // blank line between subject and body
      count += body.split('\n').length;
    }
    if (trailers.trim() && !this.bodyIncludesTrailerBlock(body, trailers)) {
      count += 1; // blank line before trailers
      count += trailers.split('\n').length;
    }
    return count;
  }

  /**
   * Git's %b (and hook-mode post-subject body) already includes the trailer
   * paragraph at the end of `body`, whereas unit-test fixtures often pass a
   * narrative-only `body` alongside a separate `trailers` string. Detect when
   * `body` already ends with the same trailer block so we never count it twice.
   */
  private bodyIncludesTrailerBlock(body: string, trailers: string): boolean {
    if (!body.trim()) {
      return false;
    }
    const extracted = this.trailerParser.extractTrailerBlock(body);
    if (!extracted) {
      return false;
    }
    const firstLine = trailers.trimStart().split('\n')[0] ?? '';
    const colonIndex = firstLine.indexOf(':');
    if (colonIndex <= 0) {
      return false;
    }
    const firstKeyPrefix = firstLine.slice(0, colonIndex + 1);
    return extracted.split('\n').some((line) => line.startsWith(firstKeyPrefix));
  }

  /**
   * Check that referenced Lore-ids (Supersedes, Depends-on, Related) actually
   * exist in the repository. Emits a warning for each missing reference.
   */
  private async validateReferenceExistence(
    trailers: LoreTrailers,
    issues: ValidationIssue[],
  ): Promise<void> {
    const refSets: { key: string; values: readonly LoreId[] }[] = [];

    for (const key of REFERENCE_TRAILER_KEYS) {
      const values = trailers[key] as readonly LoreId[];
      if (values.length > 0) {
        refSets.push({ key, values });
      }
    }

    const validIds = refSets
      .flatMap(({ values }) => values)
      .filter((id) => LORE_ID_PATTERN.test(id));

    // One shared index pass replaces one full-history grep per referenced id
    const index =
      validIds.length > 0 ? await this.atomRepository.getLoreIdIndex() : null;

    for (const { key, values } of refSets) {
      for (const id of values) {
        if (!LORE_ID_PATTERN.test(id)) {
          continue; // Invalid format already caught by validateReferenceFormats
        }
        const found = index !== null && index.has(id);
        if (!found) {
          issues.push({
            severity: 'warning',
            rule: 'reference-exists',
            message: `Referenced atom "${id}" in ${key} not found in repository`,
          });
        }
      }
    }
  }
}
