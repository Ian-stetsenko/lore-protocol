import { Option } from 'commander';
import type { OutputDetail } from '../../types/output.js';

/**
 * The `--compact` option shared by every query-result command (context, the
 * narrow path verbs, search, log, why). A new Option per call, because
 * Commander keeps a reference to each registered Option.
 */
export function createCompactOption(): Option {
  return new Option(
    '--compact',
    'JSON: omit commit, author, body and files_changed, on one line; text: intent instead of body',
  );
}

/** Map the parsed `--compact` flag to the formatter's detail level. */
export function toOutputDetail(compact: boolean | undefined): OutputDetail {
  return compact ? 'compact' : 'full';
}
