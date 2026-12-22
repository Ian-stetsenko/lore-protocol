import type { QueryTarget } from '../types/query.js';
import { GIT_FOLLOW_ARG } from '../interfaces/git-client.js';
import { LoreError } from '../util/errors.js';

/** Options for PathResolver.toGitLogArgs. */
export interface GitLogArgsOptions {
  /** Follow the file across renames (`git log --follow`). One file only. */
  readonly followRenames?: boolean;
}

/** Target kinds `--follow-renames` cannot follow, as named in its error. */
export type UnfollowableTargetKind = 'directory' | 'glob';

const UNFOLLOWABLE_TARGET_NAMES: Readonly<Record<UnfollowableTargetKind, string>> = {
  directory: 'a directory',
  glob: 'a glob pattern',
};

/** The exit-1 error for a `--follow-renames` target that is not a single file. */
export function unfollowableTargetError(raw: string, kind: UnfollowableTargetKind): LoreError {
  return new LoreError(
    `--follow-renames needs one file; "${raw}" is ${UNFOLLOWABLE_TARGET_NAMES[kind]}. git can only follow renames of a single file.`,
    1,
  );
}

const LINE_RANGE_PATTERN = /^(.+):(\d+)-(\d+)$/;
const SINGLE_LINE_PATTERN = /^(.+):(\d+)$/;
const GLOB_CHARS_PATTERN = /[*?]/;

/**
 * Resolves a CLI target argument into a QueryTarget and converts to git args.
 *
 * GRASP: Information Expert -- knows path classification rules.
 * SRP: Only target -> git-args translation.
 */
export class PathResolver {
  /**
   * Parse a raw target string into a QueryTarget.
   *
   * Classification rules:
   * - `file.ts:45-80` -> line-range (file + start + end)
   * - `file.ts:45` -> line-range (file + start, end = start)
   * - Trailing slash or looks like directory -> directory
   * - Contains * or ? -> glob
   * - Everything else -> file
   */
  parseTarget(raw: string): QueryTarget {
    // Try line-range with start-end (e.g., file.ts:45-80)
    const rangeMatch = LINE_RANGE_PATTERN.exec(raw);
    if (rangeMatch) {
      const filePath = rangeMatch[1];
      const lineStart = parseInt(rangeMatch[2], 10);
      const lineEnd = parseInt(rangeMatch[3], 10);
      return {
        raw,
        type: 'line-range',
        filePath,
        lineStart,
        lineEnd,
      };
    }

    // Try single-line (e.g., file.ts:45)
    const singleMatch = SINGLE_LINE_PATTERN.exec(raw);
    if (singleMatch) {
      const filePath = singleMatch[1];
      const lineStart = parseInt(singleMatch[2], 10);
      return {
        raw,
        type: 'line-range',
        filePath,
        lineStart,
        lineEnd: lineStart,
      };
    }

    // Check for glob pattern (contains * or ?)
    if (GLOB_CHARS_PATTERN.test(raw)) {
      return {
        raw,
        type: 'glob',
        filePath: raw,
        lineStart: null,
        lineEnd: null,
      };
    }

    // Check for directory (trailing slash)
    if (raw.endsWith('/')) {
      return {
        raw,
        type: 'directory',
        filePath: raw,
        lineStart: null,
        lineEnd: null,
      };
    }

    // Default: file
    return {
      raw,
      type: 'file',
      filePath: raw,
      lineStart: null,
      lineEnd: null,
    };
  }

  /**
   * Convert a QueryTarget into git log arguments.
   *
   * - file: ['--', filePath], or ['--follow', '--', filePath] with followRenames
   * - directory: ['--', filePath]
   * - glob: ['--', filePath]
   * - line-range: ['-L', 'start,end:filePath'] -- uses git log -L for
   *   function-level tracking (which already follows renames, so
   *   followRenames changes nothing)
   *
   * With followRenames, a directory or glob target throws LoreError (exit 1):
   * git follows only a single file and silently gives wrong results on
   * anything else. A directory written without a trailing slash classifies
   * as a file here; resolveFollowRenamesArgs asks HEAD about it.
   */
  toGitLogArgs(target: QueryTarget, options: GitLogArgsOptions = {}): readonly string[] {
    switch (target.type) {
      case 'file':
        return options.followRenames
          ? [GIT_FOLLOW_ARG, '--', target.filePath]
          : ['--', target.filePath];

      case 'directory':
      case 'glob':
        if (options.followRenames) {
          throw unfollowableTargetError(target.raw, target.type);
        }
        return ['--', target.filePath];

      case 'line-range':
        return [
          `-L`,
          `${target.lineStart},${target.lineEnd}:${target.filePath}`,
        ];
    }
  }

  /**
   * Convert a QueryTarget into git blame arguments.
   * Only valid for line-range targets. For file targets, blames the entire file.
   *
   * Returns { file, lineStart, lineEnd } for use with
   * `git blame -L lineStart,lineEnd file`.
   */
  toGitBlameArgs(target: QueryTarget): { file: string; lineStart: number; lineEnd: number } {
    if (target.type === 'line-range' && target.lineStart !== null && target.lineEnd !== null) {
      return {
        file: target.filePath,
        lineStart: target.lineStart,
        lineEnd: target.lineEnd,
      };
    }

    // For non-line-range targets, blame the whole file (line 1 to end)
    return {
      file: target.filePath,
      lineStart: 1,
      lineEnd: -1, // Sentinel meaning "end of file"
    };
  }
}
