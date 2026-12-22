import { readFile } from 'node:fs/promises';
import type { RawCommit } from '../interfaces/git-client.js';
import type { IGitConfigReader } from '../interfaces/git-config-reader.js';
import type { PendingCommitMessageParser } from './pending-commit-message-parser.js';

/** git 2.45+ multi-character comment prefix; takes precedence over core.commentChar here. */
const COMMENT_STRING_KEY = 'core.commentString';
const COMMENT_CHAR_KEY = 'core.commentChar';
const CLEANUP_MODE_KEY = 'commit.cleanup';

/**
 * Reads the commit-msg hook's message file and the git settings that decide
 * how git cleans it up, and returns the commit git will create (#122).
 *
 * GRASP: Information Expert -- owns which git settings matter to the cleanup.
 * SOLID: DIP -- depends on IGitConfigReader; GIT_EDITOR arrives as a value.
 */
export class PendingCommitReader {
  constructor(
    private readonly gitConfigReader: IGitConfigReader,
    private readonly parser: PendingCommitMessageParser,
    /** GIT_EDITOR as the hook sees it (`:` when git opened no editor). */
    private readonly gitEditor: string | undefined,
  ) {}

  async read(commitMsgFile: string): Promise<RawCommit> {
    const [content, commentString, commentChar, cleanupMode] = await Promise.all([
      readFile(commitMsgFile, 'utf-8'),
      this.gitConfigReader.getConfig(COMMENT_STRING_KEY),
      this.gitConfigReader.getConfig(COMMENT_CHAR_KEY),
      this.gitConfigReader.getConfig(CLEANUP_MODE_KEY),
    ]);
    return this.parser.parse(content, {
      commentChar: commentString ?? commentChar,
      cleanupMode,
      gitEditor: this.gitEditor,
    });
  }
}
