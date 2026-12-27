# Lore plugin for Claude Code

This plugin installs the `lore-protocol` skill (shown as `lore:lore-protocol`). It teaches Claude to read the decision context that [Lore Protocol](https://lore-protocol.com) stores in git trailers (constraints, rejected alternatives, directives) before it edits a file, and to write Lore-enriched commits with `lore commit`.

The skill drives the `lore` CLI, which you install separately:

```sh
npm install -g lore-protocol
```

## Install

From a shell:

```sh
claude plugin marketplace add Ian-stetsenko/lore-protocol
claude plugin install lore@lore-protocol
```

Or inside Claude Code:

```
/plugin marketplace add Ian-stetsenko/lore-protocol
/plugin install lore@lore-protocol
```

After a shell install, run `/reload-plugins` (or restart Claude Code) to load the skill in a running session.

To update: `claude plugin marketplace update lore-protocol`, then `claude plugin update lore@lore-protocol`.

If you copied the skill to `~/.claude/skills/lore-protocol/` before, delete that copy so the skill isn't loaded twice.

Cursor, Codex, GitHub Copilot, Windsurf, Gemini CLI, OpenCode and other agents that read Agent Skills can install the same skill with `npx -y skills add Ian-stetsenko/lore-protocol --skill lore-protocol --global`.

The full install guide is at https://lore-protocol.com/docs/install/.
