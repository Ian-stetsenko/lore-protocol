import type { LoreConfig } from '../types/config.js';

export interface IHookScriptGenerator {
  generateCommitMsgHook(config: LoreConfig['hooks']): string;
}

export interface HookInstallResult {
  readonly installed: boolean;
  readonly hookPath: string;
  readonly backedUp?: string;
  readonly alreadyInstalled: boolean;
}

export interface HookUninstallResult {
  readonly removed: boolean;
  readonly hookPath: string;
  readonly notLoreHook: boolean;
}

/**
 * State of the commit-msg hook relative to what `lore hooks install` would write:
 * - `absent`: no commit-msg hook
 * - `foreign`: a hook not managed by Lore
 * - `current`: a Lore hook identical to the one the current config generates
 * - `stale`: a Lore hook that differs (older CLI or changed `[hooks]` config)
 */
export type HookStatus = 'absent' | 'foreign' | 'current' | 'stale';

export interface IHookInstaller {
  install(repoRoot: string, options: { force: boolean }): Promise<HookInstallResult>;
  uninstall(repoRoot: string): Promise<HookUninstallResult>;
  inspect(repoRoot: string): Promise<HookStatus>;
}
