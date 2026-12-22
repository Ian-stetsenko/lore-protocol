/**
 * Reads single git configuration values (`git config --get <key>`).
 *
 * SOLID: ISP -- callers that only need configuration (hook-mode validate)
 * do not depend on the whole IGitClient surface.
 */
export interface IGitConfigReader {
  /** The effective value of `key`, or null when it is not set. */
  getConfig(key: string): Promise<string | null>;
}
