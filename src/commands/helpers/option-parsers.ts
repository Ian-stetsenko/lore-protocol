import type { TrailerKey } from '../../types/domain.js';
import { parseDurationMs } from '../../util/duration.js';

/**
 * Commander option coercers shared by commands.
 *
 * Each parser throws a plain Error on invalid input. Commander lets it propagate
 * out of parseAsync, so the top-level handler in main.ts formats it (text or
 * JSON) and sets exit code 1.
 */

/** Digits only: no sign, decimal point, whitespace or trailing characters. */
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

/** Parse a CLI value as a strict positive integer; rejects non-numeric trailing chars. */
export function parsePositiveInt(value: string): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(value) || Number(value) < 1) {
    throw new Error(`Expected a positive integer, got "${value}"`);
  }
  return Number(value);
}

/** Parse a CLI value as a strict non-negative integer (0 allowed); rejects signs and trailing chars. */
export function parseNonNegativeInt(value: string): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(value)) {
    throw new Error(`Expected a non-negative integer, got "${value}"`);
  }
  return Number(value);
}

/** Validate a CLI duration such as 30d, 2w, 6m or 1y; returns the value unchanged. */
export function parseDurationOption(value: string): string {
  if (parseDurationMs(value) === null) {
    throw new Error(`Expected a duration like 30d, 2w, 6m or 1y, got "${value}"`);
  }
  return value;
}

/**
 * Require a non-empty file path; returns the value unchanged. An empty value
 * (typically an unset shell variable such as `"$1"`) is an error rather than
 * "option not given", which would silently change what the command does.
 */
export function parseFilePath(value: string): string {
  if (value === '') {
    throw new Error('Expected a file path, got an empty value');
  }
  return value;
}

/** Fold a trailer key to one spelling: `Not-tested`, `not-tested` and `not_tested` match. */
function normalizeTrailerKey(key: string): string {
  return key.trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Build a coercer for a comma-separated list of trailer keys, such as
 * `constraint,rejected,directive`. Keys match case-insensitively, with `-` or
 * `_`; duplicates collapse. An empty list, an empty entry or a key outside
 * `allowed` throws, naming the allowed keys.
 */
export function trailerKeyListParser<K extends TrailerKey>(
  allowed: readonly K[],
): (value: string) => K[] {
  const keysBySpelling = new Map(allowed.map((key) => [normalizeTrailerKey(key), key]));
  const allowedList = [...keysBySpelling.keys()].join(', ');

  return (value: string): K[] => {
    const selected = value.split(',').map((entry) => {
      const key = keysBySpelling.get(normalizeTrailerKey(entry));
      if (key === undefined) {
        throw new Error(`Expected trailer keys from ${allowedList}, got "${entry.trim()}"`);
      }
      return key;
    });
    return [...new Set(selected)];
  };
}
