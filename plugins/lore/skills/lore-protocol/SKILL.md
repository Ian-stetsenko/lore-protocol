---
name: lore-protocol
description: Embed decision context into git commits using Lore Protocol (CLI v0.10+) - query constraints, rejected alternatives and directives before editing, then commit with structured JSON trailers. Use whenever you edit or commit in a repo that has a `.lore/` directory or whose history has `Lore-id:` trailers, and whenever the user mentions Lore, Lore-ids, decision trailers or `lore commit`.
---

# Lore Protocol: Decision Context in Commits

Lore stores **why** code changed (constraints, rejected alternatives, directives, confidence, test notes) as git trailers. Read it before you edit; write it when you commit.

---

## 0. Check that Lore is installed

Run `lore --version`. If it fails, tell the user Lore isn't installed and point them to https://lore-protocol.com/agent-setup.md. If that page isn't available, the manual setup is `npm install -g lore-protocol`, then `lore init` in the repository. Do not install it unasked.

---

## 1. Before editing: query the files you will touch

One call returns everything you must respect:

```bash
lore context <path> --only constraint,rejected,directive --compact --json
```

Other forms, when you need more or less:

```bash
lore context <path> --json          # every trailer, with commit, author, body and files
lore constraints <path> --json      # or one kind at a time
lore rejected <path> --json
lore directives <path> --json
lore why <file>:<line> --json       # why one specific line exists
lore context <path> --follow --json # also follow Related / Supersedes / Depends-on links
```

`<path>` can be a file or a directory. In a monorepo, `--scope <name>` filters by conventional-commit scope instead of path. If the file was renamed, add `--follow-renames` (one file only) to also find atoms recorded under its earlier names.

### What to do with the results

| Trailer | Meaning | What you must do |
|---|---|---|
| **Constraint** | Hard requirement. Violating it is a bug. | Obey it. If the task needs it broken, stop and ask the user. |
| **Rejected** | `alternative \| reason`: already tried and abandoned. | Don't re-propose it unless the reason no longer holds, and then say why. |
| **Directive** | Standing instruction from a past maintainer. | Follow it. |
| **Confidence: low** | The author wasn't sure. | Fair to revisit, but supersede it explicitly (`Supersedes`). |
| **Reversibility: irreversible** | Can't be undone cleanly. | Don't change it without explicit user approval. |
| **Scope-risk: wide** | Large blast radius. | Test more broadly. |
| **Not-tested** | Known gaps. | Expect silent breakage there; add tests if you touch it. |
| **Supersedes** | This atom replaced older ones. | Queries hide the superseded atoms unless `--all`. |

`Supersedes` retires the whole earlier atom: every Constraint, Rejected and Directive in it stops applying. Restate only what still holds and concerns the files you changed. To retire an atom without changing any files, make an empty commit: `lore commit --allow-empty --intent "chore(lore): retire obsolete constraints" --supersedes <id>`.

---

## 2. When committing: JSON into `lore commit`

Stage first (`git add <files>`), then pass JSON. **Use a quoted heredoc or a file, never `echo '...'`**: a single apostrophe in the text ("don't", "it's") ends the shell string and breaks the command.

Pipe a quoted heredoc straight to stdin:

```bash
lore commit <<'EOF'
{
  "intent": "fix: handle null user in auth middleware",
  "body": "Previously threw 500 on a null user. It's now a 401.",
  "trailers": {
    "Constraint": ["must not throw: return 401 instead"],
    "Rejected": ["silent redirect to login | breaks API clients"],
    "Confidence": "high",
    "Scope-risk": "narrow",
    "Tested": ["null user returns 401", "valid user still works"],
    "Not-tested": ["concurrent request race condition"],
    "Co-Authored-By": ["<Agent name> <agent@example.com>"]
  }
}
EOF
```

Use your own attribution line in `Co-Authored-By`, or leave it out.

To pass a file instead, write it inside the git directory, so it never lands in the working tree or a shared temp folder: `"$(git rev-parse --git-dir)/LORE_MSG.json"`, then `lore commit --file "$(git rev-parse --git-dir)/LORE_MSG.json"`. In PowerShell, which has no heredocs, write the file with your file tool, then run `lore commit --file <path>`.

For trivial commits, flags work too: `lore commit --intent "..." --confidence high --tested "..."`. Amend with `--amend` (add `--no-edit` to keep the message).

### Schema

```json
{
  "intent": "string, REQUIRED. Conventional-commit style, max 72 chars",
  "body": "string, optional narrative",
  "trailers": {
    "Constraint":    ["string"],
    "Rejected":      ["alternative | reason"],
    "Directive":     ["string"],
    "Tested":        ["string"],
    "Not-tested":    ["string"],
    "Confidence":    "low | medium | high",
    "Scope-risk":    "narrow | moderate | wide",
    "Reversibility": "clean | migration-needed | irreversible",
    "Supersedes":    ["8-hex Lore-id"],
    "Depends-on":    ["8-hex Lore-id"],
    "Related":       ["8-hex Lore-id"],
    "<Any-Other-Key>": ["custom trailer, e.g. Co-Authored-By"]
  }
}
```

**Rules the CLI enforces:**
- Only `intent`, `body` and `trailers` are allowed at the top level. A trailer placed at the top level (`{"intent": "...", "Confidence": "high"}`) fails with `Unknown top-level key`. Put it inside `trailers`.
- Enum values must be exact (`"Confidence": "very"` fails).
- Every Lore-id in `Supersedes` / `Depends-on` / `Related` must exist in history, or the commit fails. Look ids up with `lore log --json` or `lore search`. `--no-verify-refs` skips the check; use it only when the user agrees.
- Never write `Lore-id` yourself. It is generated.
- Include only the trailers that apply. Don't pad with empty arrays.

### Attribution and other extra trailers

Put `Co-Authored-By`, `Signed-off-by`, `Refs` and similar **inside `trailers`**, as shown above. **Never append them to the message after `lore commit` builds it, and never add them in a second paragraph.** Lore reads only the final paragraph as the trailer block. A `Co-Authored-By` line separated by a blank line hides every Lore trailer, including the Lore-id, so the atom can't be found. Teams that want these keys validated can list them in `.lore/config.toml` under `[trailers] custom = [...]`.

### Which trailers to add

| Situation | Trailer |
|---|---|
| Chose A over B | `Rejected: ["B \| reason"]` |
| A rule future changes must keep | `Constraint` |
| Advice for the next maintainer | `Directive` |
| Unsure | `Confidence: "low"` or `"medium"` |
| Hard to undo | `Reversibility: "migration-needed"` or `"irreversible"` |
| Touches many systems | `Scope-risk: "wide"` |
| Verified / not verified | `Tested` / `Not-tested` |
| Replaces an earlier decision | `Supersedes: ["<lore-id>"]` |
| Builds on an earlier decision | `Depends-on` (required) or `Related` (loose) |

---

## 3. Pre-commit checklist

1. Intent states **why**, not what, in 72 characters or fewer.
2. Every alternative you weighed and dropped is in `Rejected`.
3. Every new rule is in `Constraint`; every warning for the future is in `Directive`.
4. Confidence is honest, and `Tested` / `Not-tested` are accurate.
5. Replaced decisions are linked with `Supersedes`, the ids exist, and the new atom restates what still holds.
6. Attribution is inside `trailers`.

After committing, `lore validate --last 1` confirms the atom parses. The CLI reports `Commit created: <hash> | Lore-id: <id>`.

---

## 4. Other commands

```bash
lore log [paths...] --json            # Lore-enriched git log
lore search --text "query" --json     # also --has <Trailer>, --confidence, --author, --scope, --since/--until
lore tested <path> --json             # what was / wasn't verified (alias: coverage)
lore stale [path] --json              # --older-than 6m, --drift 20, --low-confidence
lore trace <lore-id> --json           # follow links from one atom (--max-depth n)
lore doctor                           # config, broken refs, hook status, orphaned atoms
lore squash <range>                   # merge atoms before a squash-merge
lore validate --from main             # every commit on this branch (main..HEAD)
lore validate --last 5                # or a range: lore validate HEAD~5..HEAD
lore validate --from main --strict    # warnings fail too
lore init                             # create .lore/config.toml
lore hooks install                    # commit-msg hook that validates every commit
```

`context`, `log`, `search`, `tested` and the per-trailer queries (`constraints`, `rejected`, `directives`) take `--since <date>`; `stale`, `why` and `trace` do not. `lore validate` uses `--from`.

## 5. CI

```yaml
- name: Validate Lore trailers
  run: npx lore-protocol validate --from origin/main --strict
```

## Working on the Lore CLI itself

In the Lore CLI repo, run the repo's own build (`node dist/main.js ...`) instead of `lore`; the global `lore` may be an older version.
