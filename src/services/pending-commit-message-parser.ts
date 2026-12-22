import type { RawCommit } from '../interfaces/git-client.js';
import type { TrailerParser } from './trailer-parser.js';

/**
 * What the commit-msg hook can see of how git will clean up the message.
 * Raw values: the parser interprets them the way git does.
 */
export interface PendingMessageSettings {
  /** `core.commentString` (git 2.45+) or `core.commentChar`, or null when neither is set. */
  readonly commentChar: string | null;
  /** `commit.cleanup`, or null when unset. */
  readonly cleanupMode: string | null;
  /** `GIT_EDITOR` in the hook's environment: git sets it to `:` when no editor is opened. */
  readonly gitEditor: string | undefined;
}

interface CleanupSteps {
  readonly stripComments: boolean;
  readonly normalizeWhitespace: boolean;
}

/** git sets GIT_EDITOR to this for the hook when the message was not edited (-m, -F, --no-edit). */
const NO_EDITOR = ':';
const DEFAULT_COMMENT_CHAR = '#';
const AUTO_COMMENT_CHAR = 'auto';
/** The characters `core.commentChar=auto` picks from, in git's order. */
const AUTO_COMMENT_CANDIDATES = '#;@!$%^&|:';
/** git's cut line, written after the comment char by `commit -v` and `cleanup=scissors`. */
const SCISSORS_TEXT = ' ------------------------ >8 ------------------------';
const PENDING_COMMIT_HASH = '(pending)';
const DEFAULT_CLEANUP_MODE = 'default';

const LINE_ENDING_CARRIAGE_RETURN = /\r+$/;
/** git's isspace(): space, tab, CR and LF only (not \v or \f). */
const TRAILING_WHITESPACE = /[ \t\r]+$/;
const BLANK_LINE = /^[ \t\r]*$/;

/**
 * `commit.cleanup` modes (git-commit(1) --cleanup). An unknown value makes git
 * refuse the commit before the hook runs, so it falls back to `default`.
 */
const CLEANUP_STEPS: Readonly<Record<string, (isEditorUsed: boolean) => CleanupSteps>> = {
  verbatim: () => ({ stripComments: false, normalizeWhitespace: false }),
  whitespace: () => ({ stripComments: false, normalizeWhitespace: true }),
  scissors: () => ({ stripComments: false, normalizeWhitespace: true }),
  strip: () => ({ stripComments: true, normalizeWhitespace: true }),
  default: (isEditorUsed) => ({ stripComments: isEditorUsed, normalizeWhitespace: true }),
};

/**
 * Turns the commit-msg hook's message file into the RawCommit that
 * `git log` will report once the commit exists, so hook mode and range mode
 * validate the same message in the usual flows (#122).
 *
 * git runs the hook on COMMIT_EDITMSG before its cleanup, so the file can
 * still hold comment lines and, with `commit -v`, a scissors line and a diff.
 * This mirrors that cleanup, then splits the result like `%s` / `%b` and takes
 * trailers from the body only, as git's trailer parser never reads the subject.
 * Comment lines that the cleanup keeps (`-m`, `cleanup=whitespace`) stay in
 * the body but are skipped when looking for trailers, as `%(trailers)` does.
 *
 * Known limits: `git commit --cleanup=<mode>` is not visible to the hook, so
 * only `commit.cleanup` is honoured. "An editor was used" is read from
 * GIT_EDITOR (`:` means no editor) or from git's verbose template; with
 * GIT_EDITOR=: exported and no `-v`, git still strips the template's comment
 * lines but the parser keeps them (trailers are still found).
 *
 * GRASP: Pure Fabrication -- git's cleanup rules have no domain owner.
 * SOLID: SRP -- parses the message only; reading config and env is PendingCommitReader's job.
 */
export class PendingCommitMessageParser {
  constructor(
    private readonly trailerParser: TrailerParser,
    private readonly now: () => Date = () => new Date(),
  ) {}

  parse(content: string, settings: PendingMessageSettings): RawCommit {
    const rawLines = content.split('\n');
    const commentPrefix = resolveCommentPrefix(settings, rawLines);
    const scissorsIndex = commentPrefix === null ? -1 : findVerboseScissors(rawLines, commentPrefix);
    // git writes the verbose template only when it set up an editor, even one
    // that is `:`, so a scissors pair also means "an editor was used".
    const isEditorUsed = settings.gitEditor !== NO_EDITOR || scissorsIndex !== -1;
    const keptLines = scissorsIndex === -1 ? rawLines : rawLines.slice(0, scissorsIndex);
    // Under verbatim git keeps line-ending CRs; dropping them here only
    // matches what GitClient and TrailerParser see after normalising.
    const lines = keptLines.map((line) => line.replace(LINE_ENDING_CARRIAGE_RETURN, ''));

    const steps = resolveCleanupSteps(settings.cleanupMode, isEditorUsed);
    const { subject, body } = splitSubjectAndBody(cleanUp(lines, commentPrefix, steps));
    const logCommentPrefix = resolveLogCommentPrefix(settings.commentChar);
    const trailerSource = withoutCommentLines(body.split('\n'), logCommentPrefix).join('\n');

    return {
      hash: PENDING_COMMIT_HASH,
      date: this.now().toISOString(),
      author: '',
      subject,
      body,
      trailers: this.trailerParser.extractTrailerBlock(trailerSource),
      filesChanged: [],
    };
  }
}

/**
 * The comment prefix git will use, or null when no line can be a comment
 * (`auto` without an editor: git picks a character no line starts with).
 */
function resolveCommentPrefix(settings: PendingMessageSettings, rawLines: readonly string[]): string | null {
  const { commentChar, gitEditor } = settings;
  if (!commentChar) {
    return DEFAULT_COMMENT_CHAR;
  }
  if (commentChar !== AUTO_COMMENT_CHAR) {
    return commentChar;
  }
  const scissorsChar = [...AUTO_COMMENT_CANDIDATES].find((candidate) => findVerboseScissors(rawLines, candidate) !== -1);
  if (scissorsChar !== undefined) {
    return scissorsChar;
  }
  return gitEditor !== NO_EDITOR ? inferTemplateCommentChar(rawLines) : null;
}

/**
 * Index of the scissors line git writes for `-v` and `cleanup=scissors`, or -1.
 * git cuts there whether or not an editor ran, but only at a line ending in a
 * bare LF, so the raw (CR-preserving) line must match exactly. It must be
 * followed by git's own comment line ("Do not modify or remove the line
 * above.", localised, so only the comment prefix is checked): a scissors line
 * typed into a `-m` message is kept by git and is not cut here either.
 */
function findVerboseScissors(rawLines: readonly string[], commentPrefix: string): number {
  const scissorsLine = `${commentPrefix}${SCISSORS_TEXT}`;
  return rawLines.findIndex(
    (line, index) => line === scissorsLine && (rawLines[index + 1] ?? '').startsWith(commentPrefix),
  );
}

/**
 * The comment prefix `git log` uses when it parses trailers: `auto` only
 * applies while a message is edited, so log falls back to the default.
 */
function resolveLogCommentPrefix(commentChar: string | null): string {
  return commentChar && commentChar !== AUTO_COMMENT_CHAR ? commentChar : DEFAULT_COMMENT_CHAR;
}

function withoutCommentLines(lines: readonly string[], commentPrefix: string): readonly string[] {
  return lines.filter((line) => !line.startsWith(commentPrefix));
}

/** git's template comments close the file, so the last line starts with the chosen character. */
function inferTemplateCommentChar(lines: readonly string[]): string {
  const lastLine = [...lines].reverse().find((line) => !BLANK_LINE.test(line)) ?? '';
  const firstChar = lastLine[0] ?? '';
  return AUTO_COMMENT_CANDIDATES.includes(firstChar) ? firstChar : DEFAULT_COMMENT_CHAR;
}

function resolveCleanupSteps(cleanupMode: string | null, isEditorUsed: boolean): CleanupSteps {
  const resolveSteps = CLEANUP_STEPS[cleanupMode ?? DEFAULT_CLEANUP_MODE] ?? CLEANUP_STEPS[DEFAULT_CLEANUP_MODE];
  return resolveSteps(isEditorUsed);
}

function cleanUp(lines: readonly string[], commentPrefix: string | null, steps: CleanupSteps): readonly string[] {
  const result = commentPrefix !== null && steps.stripComments ? withoutCommentLines(lines, commentPrefix) : lines;
  return steps.normalizeWhitespace ? normalizeWhitespace(result) : result;
}

/**
 * git's stripspace: drop trailing whitespace, collapse runs of blank lines
 * and remove leading and trailing blank lines.
 */
function normalizeWhitespace(lines: readonly string[]): readonly string[] {
  const result: string[] = [];
  let hasPendingBlank = false;
  for (const line of lines) {
    const trimmed = line.replace(TRAILING_WHITESPACE, '');
    if (trimmed === '') {
      hasPendingBlank = result.length > 0;
      continue;
    }
    if (hasPendingBlank) {
      result.push('');
      hasPendingBlank = false;
    }
    result.push(trimmed);
  }
  return result;
}

/**
 * Split like git's `%s` / `%b`: the subject is the first paragraph with its
 * lines joined by spaces, the body is everything after it. Both are trimmed
 * as GitClient trims them.
 */
function splitSubjectAndBody(lines: readonly string[]): { subject: string; body: string } {
  const subjectStart = lines.findIndex((line) => !BLANK_LINE.test(line));
  if (subjectStart === -1) {
    return { subject: '', body: '' };
  }
  const afterSubject = lines.findIndex((line, index) => index > subjectStart && BLANK_LINE.test(line));
  const subjectEnd = afterSubject === -1 ? lines.length : afterSubject;
  const subject = lines
    .slice(subjectStart, subjectEnd)
    .map((line) => line.replace(TRAILING_WHITESPACE, ''))
    .join(' ')
    .trim();
  const body = lines.slice(subjectEnd).join('\n').trim();
  return { subject, body };
}
