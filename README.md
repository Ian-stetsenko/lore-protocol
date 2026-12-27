# Lore CLI

[![npm version](https://img.shields.io/npm/v/lore-protocol?color=cb0000)](https://www.npmjs.com/package/lore-protocol)
[![license](https://img.shields.io/github/license/Ian-stetsenko/lore-protocol)](LICENSE)
[![node](https://img.shields.io/node/v/lore-protocol)](package.json)
[![tests](https://img.shields.io/badge/tests-332%20passing-brightgreen)](#)
[![arXiv](https://img.shields.io/badge/arXiv-2603.15566-b31b1b)](https://arxiv.org/abs/2603.15566)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](CONTRIBUTING.md)

**Structured decision context in git commits -- queryable by humans and AI agents.**

Implements the [Lore protocol](https://arxiv.org/abs/2603.15566) from the paper *"Lore: Repurposing Git Commit Messages as a Structured Knowledge Protocol for AI Coding Agents"* by Ivan Stetsenko.

## The Problem

Every codebase accumulates a **Decision Shadow** -- the reasoning behind *why* code exists in its current form. Why was this approach chosen? What alternatives were rejected? What constraints apply? This knowledge lives in developers' heads, gets lost in Slack threads, and vanishes when people leave.

AI coding agents suffer most. They see *what* the code does but not *why*, leading them to repeat rejected approaches, violate undocumented constraints, and undo intentional decisions.

## The Solution

Lore encodes decision context directly into git commit messages using **native git trailers** -- key-value pairs that git already supports. No extra files, no external databases, no separate tools. The knowledge lives where the code lives and travels with it.

```
feat(auth): switch session store from JWT to server-side sessions

Client-side JWTs leaked user roles into browser storage.
Server-side sessions let us revoke access instantly on permission changes.

Lore-id: a1b2c3d4
Constraint: must support horizontal scaling -- use Redis-backed store
Constraint: session TTL must not exceed 24h per compliance policy
Rejected: JWT with short expiry | still leaks roles to client
Rejected: encrypted JWT | adds decryption overhead on every request
Confidence: high
Scope-risk: wide
Reversibility: migration-needed
Directive: do not cache session objects at the application layer
Tested: concurrent session creation under load
Not-tested: Redis failover behavior
Supersedes: f7e8d9c0
```

This commit is now a queryable knowledge atom. Any developer or AI agent can ask: *"What constraints apply to the auth module?"* and get a precise, structured answer.

## Install

```sh
npm install -g lore-protocol
```

Requires Node.js >= 18.

## Quick Start

### 1. Initialize Lore in your repository

```sh
cd your-repo
lore init
```

Creates `.lore/config.toml` with default settings.

### 2. Make a Lore-enriched commit

Stage your changes, then:

```sh
# Interactive mode -- walks you through each trailer
lore commit -i

# Or use flags directly
lore commit \
  --intent "refactor: extract validation into dedicated service" \
  --constraint "must remain synchronous -- called in hot path" \
  --rejected "class-validator decorators | too much magic for simple checks" \
  --confidence high \
  --scope-risk narrow \
  --tested "unit tests for all validation rules"

# Or pass JSON (ideal for AI agents)
lore commit <<'EOF'
{"intent":"fix: handle null user in auth middleware","trailers":{"Constraint":["must not throw -- return 401 instead"],"Confidence":"high"}}
EOF
```

To retire obsolete atoms without changing any files, pass `--allow-empty`:

```sh
lore commit --allow-empty --intent "chore(lore): retire obsolete build constraints" --supersedes <id>
```

Path queries (`context`, `constraints`, `rejected`, `directives`) never show a commit that changes no files, so put new `Constraint`, `Rejected` and `Directive` values on a commit that changes the files they apply to. `lore commit` warns when an empty commit carries them, and under `[validation] strict = true` it refuses the commit.

### 3. Query decision context

```sh
# Full context for a file or directory
lore context src/services/auth.ts

# What constraints apply?
lore constraints src/services/

# What was rejected and why?
lore rejected src/services/auth.ts

# Why does this specific line exist?
lore why src/services/auth.ts:42

# Search across all lore
lore search --text "session" --confidence high
```

**Renamed files.** Atoms stay recorded under the path a commit changed, so after `git mv src/app.js src/main.js` a query for `src/main.js` does not show decisions made on `src/app.js`. Add `--follow-renames` to `context`, `constraints`, `rejected`, `directives`, `tested` or `log` to follow the file through its renames (`git log --follow`): `lore context src/main.js --follow-renames`. It takes exactly one file, not a directory or glob (`lore log` likewise takes exactly one path with the flag), and cannot be combined with `--scope`. It follows renames git detects (the file kept at least half of its content); it does **not** follow a file split into several files or code extracted into a new file. Line queries (`lore why`, `lore context file:line`) already follow renames.

## Commands

| Command | Description |
|---------|-------------|
| `lore init` | Initialize `.lore/` config in repository |
| `lore commit` | Create a Lore-enriched commit |
| `lore context [target]` | Full lore summary for a code region (`--only <keys>` to pick trailers) |
| `lore constraints [target]` | Active constraints for a code region |
| `lore rejected [target]` | Previously rejected alternatives for a code region |
| `lore directives [target]` | Active forward-looking warnings for a code region |
| `lore tested [target]` | Test coverage: what was and was not verified |
| `lore coverage [target]` | Alias for `tested` (matches paper Figure 2) |
| `lore why <target>` | Line-level blame with Lore context (`file:line` or `file:line-line`) |
| `lore search` | Search across all lore with filters |
| `lore log` | Lore-enriched git log |
| `lore stale [target]` | Flag potentially outdated knowledge |
| `lore trace <lore-id>` | Trace decision chain via references (Supersedes, Depends-on, Related; `--only supersedes,depends-on` to skip Related) |
| `lore validate [range]` | Validate commits for Lore protocol compliance (`--from <ref>`, `--last`, `--strict`) |
| `lore squash <range>` | Merge Lore atoms from a revision range for squash merges |
| `lore doctor [--all]` | Health checks: config validity, ID uniqueness (every ref with `--all`), reference integrity, out-of-date commit-msg hook, active decision atoms whose files are all gone from HEAD (a renamed file counts as gone) |

### Global Options

| Option | Description |
|--------|-------------|
| `--json` | Output as JSON (shorthand for `--format json`) |
| `--format <type>` | Output format: `text` (default) or `json` |
| `--no-color` | Disable colored output |
| `--no-update-notifier` | Disable update notification |
| `--limit <n>` | Limit number of results |
| `--since <date>` | Only consider commits after this date, e.g. `2026-01-31` or `"2 weeks ago"`; a git ref is rejected (not on `validate`: use `--from <ref>` there) |

## Trailer Vocabulary

Every Lore-enriched commit carries a `Lore-id` and any combination of these trailers:

| Trailer | Cardinality | Values | Semantics |
|---------|-------------|--------|-----------|
| `Lore-id` | exactly 1 | 8-char hex (e.g. `a1b2c3d4`) | Unique identifier for this knowledge atom |
| `Constraint` | 0..n | free text | Hard requirement that must hold. Violations are bugs. |
| `Rejected` | 0..n | `alternative \| reason` | Approach that was considered and deliberately not taken |
| `Confidence` | 0..1 | `low`, `medium`, `high` | Author's confidence this is the right approach |
| `Scope-risk` | 0..1 | `narrow`, `moderate`, `wide` | Blast radius of the change |
| `Reversibility` | 0..1 | `clean`, `migration-needed`, `irreversible` | How hard it is to undo this decision |
| `Directive` | 0..n | free text | Forward-looking instruction for future maintainers |
| `Tested` | 0..n | free text | What was verified before committing |
| `Not-tested` | 0..n | free text | What was explicitly *not* verified (known gaps) |
| `Supersedes` | 0..n | Lore-id | Retires the whole earlier atom: every Constraint, Rejected and Directive in it stops applying. Restate in this commit only what still holds and is relevant to this change. Atoms that depended on the earlier atom now depend on this one. When several atoms supersede the same one, every command reports the earliest (by author date, then Lore-id) as `superseded_by`. Supersession is resolved against HEAD even with `--since` / `--until`, so `lore search --all --until <date>` can show an atom as superseded by a later commit (the same holds for `--since` and `--max-commits` on `log` and the path queries) |
| `Depends-on` | 0..n | Lore-id | This atom requires another atom to hold |
| `Related` | 0..n | Lore-id | Informational link to another atom |

### Changing or retiring a decision

`Supersedes` works on whole atoms. There is no way to retire one clause and keep the rest, so:

1. Find the atom's id: `lore context <path> --json` (it lists only active atoms, the ones you can supersede).
2. `Supersedes: <id>` retires everything in that atom: every `Constraint`, `Rejected` and `Directive` stops applying.
3. Restate in the new commit only the clauses that still hold and concern the files this commit touches.
4. Clauses that still hold for other files go into focused atoms on commits that touch those files. If no such commit is due yet, leave the old atom active until then.
5. Before retiring an atom, list the atoms that reference it with `lore search --text <id> --json`. `lore doctor` treats their `Depends-on` as moved to your superseding atom and does not warn, so restate what they rely on in your commit or update them. (`lore trace <id>` shows only the atoms the id itself references.)
6. If the file was renamed or split, restate the clauses that still hold on the new file.

To retire without changing files, use `lore commit --allow-empty --intent "chore(lore): retire ..." --supersedes <id>`. Keep `Constraint`, `Rejected` and `Directive` off that commit: path queries never show a commit that changes no files.

To retire many atoms, keep each commit to 5 or fewer `Supersedes` values; more than 5 values for one trailer gives a `trailer-count` warning.

## Configuration

`lore init` creates `.lore/config.toml`:

```toml
[protocol]
version = "1.0"

[trailers]
required = []          # Trailers every commit must include, e.g. ["Constraint", "Confidence"]
custom = []            # Additional trailer keys beyond the standard set

[validation]
strict = false         # Make warnings block: lore commit and the commit-msg hook
max_message_lines = 50
intent_max_length = 72

[stale]
older_than = "6m"      # Age threshold for staleness detection
drift_threshold = 20   # Drift threshold for staleness detection (see below)

[output]
default_format = "text"

[follow]
max_depth = 3          # Max depth for reference traversal (trace, depends-on chains)

[cli]
update_check = true    # Set to false to disable update notifications

[hooks]
allow_fixup = true     # Skip fixup!/squash! commits in the commit-msg hook
skip_authors = []
skip_patterns = ["^Merge "]
```

**Drift** (`lore stale --drift`, `drift_threshold`) is the number of commits since the atom that touched the file, counting every branch: a side-branch change counts even when a merge kept the other side or a later commit reverted it, and a merge counts when its result differs from each parent (for example a conflict resolution).

The commit-msg hook (`lore hooks install`) blocks on errors. Warnings block only under `[validation] strict = true`, which `lore commit` applies the same way before it runs `git commit`.

The hook validates the message as git will store it: comment lines, the `git commit -v` diff below the scissors line and extra whitespace are cleaned up first, following `core.commentChar` (or `core.commentString`) and `commit.cleanup`, and trailers are read from the body only. So, in the usual flows, the hook reports the same issues `lore validate` reports once the commit exists. The exception is `empty-commit-trailers` (a `Constraint`, `Rejected` or `Directive` on a commit that changes no files): the hook cannot see which files the commit will change, so only `lore commit --allow-empty` and `lore validate` on existing commits report it. Two cases the hook cannot see: a `--cleanup=<mode>` flag on `git commit` itself (set `commit.cleanup` instead), and an exported `GIT_EDITOR=:` while git still writes its template (for example `git commit --amend` without `-v`): git strips the template's comment lines but the hook keeps them. Trailers are still found then, but `message-length` may count those lines.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `LORE_NO_UPDATE_CHECK` | Set to `1` or `true` to disable update notifications |
| `NO_UPDATE_NOTIFIER` | Standard variable to disable update notifications (set to `1` or `true`) |
| `CI` | Set to `true` or `1` to disable notifications (automatic in most CI) |

## Output Formats

**Text** (default) -- human-readable, colored in terminals:

```sh
lore context src/services/auth.ts
```

**JSON** -- structured output for AI agents and scripts:

```sh
lore context src/services/auth.ts --json
```

All commands support both formats. Use `--json` for programmatic consumption.

**Compact** -- the query-result commands (`context`, `constraints`, `rejected`, `directives`, `tested`, `why`, `search`, `log`) take `--compact`. It leaves out `commit`, `author`, `body` and `files_changed` from each JSON result, prints the JSON on one line and adds `"compact": true` to `meta`. Text output shows each atom's intent instead of its body.

```sh
lore constraints src/services/auth.ts --compact --json
```

## For AI Agents

Lore is designed with AI coding agents as first-class consumers. Before modifying code, an agent should query the constraints, rejected approaches and directives in one call:

```sh
lore context src/services/auth.ts --only constraint,rejected,directive --compact --json
```

`--only` keeps the listed trailers (comma-separated, any case, `-` or `_`) and drops atoms that carry none of them. Custom trailers such as `Co-Authored-By` are still shown on the atoms that remain. Or query one kind at a time:

```sh
# What constraints must I respect?
lore constraints src/services/auth.ts --json

# What approaches were already tried and rejected?
lore rejected src/services/auth.ts --json

# What should I be careful about?
lore directives src/services/auth.ts --json
```

When committing, agents produce structured input as JSON:

```sh
lore commit <<'EOF'
{
  "intent": "fix: handle expired sessions gracefully",
  "body": "Previously threw 500 on expired session. Now returns 401 with clear message.",
  "trailers": {
    "Constraint": ["must not log session tokens"],
    "Rejected": ["silent redirect to login | breaks API clients"],
    "Confidence": "high",
    "Scope-risk": "narrow",
    "Tested": ["expired session returns 401", "valid session still works"],
    "Not-tested": ["concurrent session expiry race condition"]
  }
}
EOF
```

Use a quoted heredoc (`<<'EOF'`) or `lore commit --file msg.json` (works in any shell, including PowerShell). Avoid `echo '...' |`: one apostrophe in the text ends the shell string.

## Agent Skills (Drop-In Setup)

The quickest setup is one line pasted into your coding agent (Claude Code, Cursor, Codex, GitHub Copilot or any other agent that can run shell commands and read a URL):

```
Set up Lore in this repo by following https://lore-protocol.com/agent-setup.md
```

The agent installs or updates the CLI, installs the Lore skill for its platform, asks you once before it writes to the repository, runs `lore init` and checks the result with `lore doctor`.

To install the skill yourself, there is one Lore skill ([`plugins/lore/skills/lore-protocol/SKILL.md`](plugins/lore/skills/lore-protocol/SKILL.md)) and two channels:

| Agent | Command |
|-------|---------|
| **Claude Code** | `claude plugin marketplace add Ian-stetsenko/lore-protocol` then `claude plugin install lore@lore-protocol` (inside Claude Code: `/plugin marketplace add Ian-stetsenko/lore-protocol` then `/plugin install lore@lore-protocol`) |
| **Cursor, Codex, GitHub Copilot, Windsurf, Gemini CLI, OpenCode and other agents that read Agent Skills** | `npx -y skills add Ian-stetsenko/lore-protocol --skill lore-protocol --global` |

### Project instruction files (instead of the skill)

Pre-built instruction files ship with the package in `skills/`. They are for agents without skill support (Aider, or older Windsurf and Copilot setups), and for teams that want the instructions committed in the repository. Agents with skill support should use the skill or the plugin above instead. Copy one file into your project:

| Agent | Command |
|-------|---------|
| **Claude Code** | `cat "$(npm root -g)"/lore-protocol/skills/adapters/claude-code.md >> CLAUDE.md` |
| **Cursor** | `cp "$(npm root -g)"/lore-protocol/skills/adapters/cursor.mdc .cursor/rules/lore.mdc` |
| **GitHub Copilot** | `cat "$(npm root -g)"/lore-protocol/skills/adapters/github-copilot.md >> .github/copilot-instructions.md` |
| **Windsurf** | `cat "$(npm root -g)"/lore-protocol/skills/adapters/windsurf.md >> .windsurfrules` |
| **Aider** | See `skills/adapters/aider.md` |
| **Other** | Paste `skills/adapters/generic.md` into your agent's system prompt |

Use either the skill or an instruction file, not both, or the agent reads the instructions twice.

The skill and each adapter teach the agent to: query constraints, rejected approaches and directives (`lore context <path> --only constraint,rejected,directive --compact --json`) before modifying code, respect what it finds, and write Lore-enriched commits from JSON input. See `skills/README.md` for details.

The adapter paths above assume a global install (`npm install -g lore-protocol`). For a project-local install, use `node_modules/lore-protocol/skills/...` instead.

## Paper

> Ivan Stetsenko. *Lore: Repurposing Git Commit Messages as a Structured Knowledge Protocol for AI Coding Agents.* arXiv:2603.15566, 2025.

Read the full paper: [https://arxiv.org/abs/2603.15566](https://arxiv.org/abs/2603.15566)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, architecture overview, and guidelines.

## License

[MIT](LICENSE) -- Ivan Stetsenko, 2026
