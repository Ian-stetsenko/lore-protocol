import { describe, it, expect } from 'vitest';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The repo is the Claude Code marketplace `lore-protocol`, holding one plugin, `lore`.
 * lore-protocol.com/agent-setup.md runs `claude plugin install lore@lore-protocol`
 * and installs the `lore-protocol` skill: renaming any of these breaks that page,
 * so update lore-protocol.com/agent-setup.md in step.
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const pluginRoot = join(repoRoot, 'plugins', 'lore');

interface MarketplaceEntry {
  readonly name: string;
  readonly source: string;
  readonly version?: string;
}

interface Marketplace {
  readonly name: string;
  readonly owner?: { readonly name?: string };
  readonly plugins: readonly MarketplaceEntry[];
}

interface PluginManifest {
  readonly name: string;
  readonly version: string;
  readonly homepage?: string;
  readonly repository?: string;
}

interface PackageJson {
  readonly version: string;
  readonly files: readonly string[];
}

function readJson<T>(...segments: string[]): T {
  return JSON.parse(readFileSync(join(repoRoot, ...segments), 'utf-8')) as T;
}

const marketplace = readJson<Marketplace>('.claude-plugin', 'marketplace.json');
const plugin = readJson<PluginManifest>('plugins', 'lore', '.claude-plugin', 'plugin.json');
const packageJson = readJson<PackageJson>('package.json');

describe('.claude-plugin/marketplace.json', () => {
  it('is the lore-protocol marketplace with an owner', () => {
    expect(marketplace.name).toBe('lore-protocol');
    expect(marketplace.owner?.name).toBeTruthy();
  });

  it('lists exactly one plugin, lore, from ./plugins/lore, with no version of its own', () => {
    expect(marketplace.plugins).toEqual([
      expect.objectContaining({ name: 'lore', source: './plugins/lore' }),
    ]);
    expect(marketplace.plugins[0]).not.toHaveProperty('version');
  });
});

describe('plugins/lore/.claude-plugin/plugin.json', () => {
  it('has the same name as its marketplace entry', () => {
    expect(plugin.name).toBe(marketplace.plugins[0].name);
  });

  it('has the package.json version (bump both in the release PR)', () => {
    expect(plugin.version).toBe(packageJson.version);
  });

  it('points at the repository and the website', () => {
    expect(plugin.repository).toBe('https://github.com/Ian-stetsenko/lore-protocol');
    expect(plugin.homepage).toBe('https://lore-protocol.com');
  });
});

function listTree(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...listTree(path)] : [path];
  });
}

describe('plugins/lore plugin root', () => {
  it('holds the lore-protocol skill', () => {
    expect(existsSync(join(pluginRoot, 'skills', 'lore-protocol', 'SKILL.md'))).toBe(true);
  });

  it('has no bin/ (it would go on the agent PATH) and no CLAUDE.md (not loaded)', () => {
    expect(existsSync(join(pluginRoot, 'bin'))).toBe(false);
    expect(existsSync(join(pluginRoot, 'CLAUDE.md'))).toBe(false);
  });

  it('contains no symlinks (the plugin loader rejects links that escape the root)', () => {
    const symlinks = listTree(pluginRoot).filter((path) => lstatSync(path).isSymbolicLink());
    expect(symlinks).toEqual([]);
  });
});

describe('package.json files', () => {
  it('ships the skill so npm users can copy it', () => {
    expect(packageJson.files).toContain('plugins/lore/skills/');
  });

  it('does not ship the plugin manifests, which are useless from npm', () => {
    const shipped = packageJson.files.filter(
      (entry) =>
        entry.includes('.claude-plugin') || entry === 'plugins/' || entry === 'plugins/lore/',
    );
    expect(shipped).toEqual([]);
  });
});

const INSTALL_COMMANDS = [
  'claude plugin marketplace add Ian-stetsenko/lore-protocol',
  'claude plugin install lore@lore-protocol',
  'npx -y skills add Ian-stetsenko/lore-protocol --skill lore-protocol --global',
];

describe.each(['plugins/lore/README.md', 'README.md', 'skills/README.md'])('%s', (readmePath) => {
  const readme = readFileSync(join(repoRoot, readmePath), 'utf-8');

  it.each(INSTALL_COMMANDS)('gives the install command %s', (command) => {
    expect(readme).toContain(command);
  });
});
