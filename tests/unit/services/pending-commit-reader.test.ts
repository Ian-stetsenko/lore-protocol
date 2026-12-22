import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PendingCommitReader } from '../../../src/services/pending-commit-reader.js';
import type { PendingCommitMessageParser } from '../../../src/services/pending-commit-message-parser.js';
import type { IGitConfigReader } from '../../../src/interfaces/git-config-reader.js';
import type { RawCommit } from '../../../src/interfaces/git-client.js';

/** PendingCommitReader gathers the hook file and git's cleanup settings for the parser (#122). */

const PARSED: RawCommit = {
  hash: '(pending)',
  date: '2026-12-21T00:00:00.000Z',
  author: '',
  subject: 'feat: x',
  body: '',
  trailers: '',
  filesChanged: [],
};

describe('PendingCommitReader', () => {
  let dir: string;
  let messageFile: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lore-pending-reader-'));
    messageFile = join(dir, 'COMMIT_EDITMSG');
    writeFileSync(messageFile, 'feat: x\n');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const readWith = async (config: Record<string, string>, gitEditor: string | undefined) => {
    const gitConfigReader: IGitConfigReader = { getConfig: async (key) => config[key] ?? null };
    const parse = vi.fn().mockReturnValue(PARSED);
    const reader = new PendingCommitReader(gitConfigReader, { parse } as unknown as PendingCommitMessageParser, gitEditor);
    const result = await reader.read(messageFile);
    return { result, parse };
  };

  it('passes the file content, commit.cleanup and GIT_EDITOR to the parser and returns its commit', async () => {
    const { result, parse } = await readWith({ 'commit.cleanup': 'strip' }, ':');
    expect(result).toBe(PARSED);
    expect(parse).toHaveBeenCalledWith('feat: x\n', { commentChar: null, cleanupMode: 'strip', gitEditor: ':' });
  });

  it('uses core.commentChar when core.commentString is not set', async () => {
    const { parse } = await readWith({ 'core.commentChar': ';' }, undefined);
    expect(parse.mock.calls[0][1]).toMatchObject({ commentChar: ';', gitEditor: undefined });
  });

  it('prefers core.commentString (git 2.45+) over core.commentChar', async () => {
    const { parse } = await readWith({ 'core.commentString': '//', 'core.commentChar': ';' }, undefined);
    expect(parse.mock.calls[0][1]).toMatchObject({ commentChar: '//' });
  });
});
