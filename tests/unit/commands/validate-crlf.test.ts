import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { registerValidateCommand } from '../../../src/commands/validate.js';
import { TrailerParser } from '../../../src/services/trailer-parser.js';
import { PendingCommitMessageParser } from '../../../src/services/pending-commit-message-parser.js';
import { PendingCommitReader } from '../../../src/services/pending-commit-reader.js';
import { Validator } from '../../../src/services/validator.js';
import { JsonFormatter } from '../../../src/formatters/json-formatter.js';
import type { AtomRepository } from '../../../src/services/atom-repository.js';
import type { IGitClient } from '../../../src/interfaces/git-client.js';
import { DEFAULT_CONFIG } from '../../../src/types/config.js';

/**
 * `lore validate --commit-msg-file` (hook mode) with a CRLF message file.
 * Editors on Windows write CRLF; the trailer block used to go undetected,
 * so a valid message failed with `[lore-id-present]` and blocked the commit.
 *
 * Real TrailerParser and Validator; git is never called in hook mode, and
 * the message has no reference trailers, so the repository is never queried.
 */

interface JsonValidationOutput {
  readonly valid: boolean;
  readonly results: readonly {
    readonly lore_id: string | null;
    readonly issues: readonly { readonly rule: string }[];
  }[];
}

const LF_MESSAGE = [
  'feat(hooks): validate a message written on Windows',
  '',
  'Body paragraph.',
  '',
  'Lore-id: abcd1234',
  'Constraint: Must accept CRLF',
  'Confidence: high',
  '',
].join('\n');

describe('lore validate --commit-msg-file with CRLF line endings', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lore-validate-crlf-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const validateFile = async (content: string): Promise<JsonValidationOutput> => {
    const path = join(dir, `MSG-${Math.random().toString(16).slice(2)}`);
    writeFileSync(path, content);

    const trailerParser = new TrailerParser();
    const program = new Command();
    registerValidateCommand(program, {
      validator: new Validator(trailerParser, {} as AtomRepository, DEFAULT_CONFIG),
      gitClient: {} as IGitClient,
      pendingCommitReader: new PendingCommitReader({ getConfig: async () => null }, new PendingCommitMessageParser(trailerParser), undefined),
      getFormatter: () => new JsonFormatter(),
      configStrict: false,
    });

    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      output.push(line);
    });
    await program.parseAsync(['node', 'lore', 'validate', '--commit-msg-file', path]);
    return JSON.parse(output.join('\n')) as JsonValidationOutput;
  };

  it('accepts a CRLF message file exactly like the LF one', async () => {
    const lf = await validateFile(LF_MESSAGE);
    const crlf = await validateFile(LF_MESSAGE.replace(/\n/g, '\r\n'));

    expect(lf.valid).toBe(true);
    expect(crlf).toEqual(lf);
    expect(crlf.results[0].lore_id).toBe('abcd1234');
    expect(process.exitCode).toBeUndefined();
  });

  it('does not count the CR in the intent length', async () => {
    const intent = `feat: ${'x'.repeat(DEFAULT_CONFIG.validation.intentMaxLength - 'feat: '.length)}`;
    const message = `${intent}\r\n\r\nLore-id: abcd1234\r\n`;

    const result = await validateFile(message);

    expect(result.results[0].issues.map((issue) => issue.rule)).not.toContain('intent-length');
  });
});
