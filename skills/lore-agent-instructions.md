# Lore Protocol -- Agent Instructions

Lore embeds structured decision context (constraints, rejected alternatives, directives) into git commit trailers. Before modifying code, query Lore. When committing, write Lore.

**Protocol version:** 1.0

---

## 1. Before Modifying Code

Before changing any file, query Lore for that file or directory. This prevents you from repeating rejected approaches, violating constraints, or undoing intentional decisions.

### Commands to Run

```sh
# Constraints, rejected approaches and directives in one compact query
lore context <path> --only constraint,rejected,directive --compact --json

# Or one kind at a time
lore constraints <path> --json
lore rejected <path> --json
lore directives <path> --json

# Full context (all trailers, bodies and changed files)
lore context <path> --json
```

`<path>` is the file or directory you are about to modify. Use `--json` for structured output. `--only` keeps the listed trailers (plus any custom trailers such as `Co-Authored-By`) and drops atoms that carry none of them; `--compact` leaves out each atom's commit, author, body and changed files and prints the JSON on one line. If the file was renamed, add `--follow-renames` (one file only) to also see atoms recorded under its earlier names.

### How to Interpret Results

| Trailer | What It Means | What You Must Do |
|---------|---------------|------------------|
| **Constraint** | A hard requirement that must hold. Violations are bugs. | **Obey it.** Do not write code that violates a constraint. |
| **Rejected** | An approach that was tried and deliberately abandoned. Format: `alternative \| reason`. | **Do not re-explore it** unless circumstances have explicitly changed. |
| **Directive** | A forward-looking instruction from a past decision-maker. | **Follow it.** Treat as a standing order. |
| **Confidence** | How confident the author was (`low`, `medium`, `high`). | Low confidence = the decision may be worth revisiting. High = leave it alone unless you have strong reason. |
| **Scope-risk** | Blast radius (`narrow`, `moderate`, `wide`). | Wide scope-risk = be extra careful, test thoroughly. |
| **Reversibility** | How hard to undo (`clean`, `migration-needed`, `irreversible`). | Irreversible = do not change without explicit user approval. |
| **Not-tested** | Known gaps in test coverage. | Be aware these areas may break silently. |
| **Supersedes** | This atom replaced a previous decision (by Lore-id). | The superseded atom is obsolete as a whole -- ignore all of it. |

### Query Workflow

1. Identify the files you will modify.
2. Run `lore context <path> --only constraint,rejected,directive --compact --json` for each.
3. If any constraints apply, verify your planned changes respect them.
4. If any rejected alternatives match what you were about to do, stop and choose a different approach.
5. Follow any directives found.

---

## 2. When Committing Code

After making changes, create a Lore-enriched commit by passing JSON to `lore commit`.

### JSON Schema

```json
{
  "intent": "string (REQUIRED) -- why the change was made, max 72 chars",
  "body": "string (optional) -- narrative context, multiple lines allowed",
  "trailers": {
    "Constraint": ["string array -- hard requirements that must hold"],
    "Rejected": ["string array -- format: 'alternative | reason'"],
    "Confidence": "enum: 'low' | 'medium' | 'high'",
    "Scope-risk": "enum: 'narrow' | 'moderate' | 'wide'",
    "Reversibility": "enum: 'clean' | 'migration-needed' | 'irreversible'",
    "Directive": ["string array -- instructions for future maintainers"],
    "Tested": ["string array -- what was verified"],
    "Not-tested": ["string array -- known untested areas"],
    "Supersedes": ["string array -- 8-char hex Lore-ids this replaces"],
    "Depends-on": ["string array -- 8-char hex Lore-ids this requires"],
    "Related": ["string array -- 8-char hex Lore-ids for reference"],
    "Co-Authored-By": ["any other key is kept as a custom trailer"]
  }
}
```

All trailer fields are optional. Only `intent` is required. Include trailers that are relevant -- do not pad with empty values.

`lore commit` rejects malformed input instead of guessing, and exits 1 with a message saying what to fix:
- Only `intent`, `body` and `trailers` are allowed at the top level. Trailers placed next to `intent` fail with `Unknown top-level key`; move them inside `trailers`.
- `Confidence`, `Scope-risk` and `Reversibility` must use the exact values above.
- Every Lore-id in `Supersedes`, `Depends-on` and `Related` must exist in the repository. Find ids with `lore log --json` or `lore search`.

### Commit Command

Stage your changes with `git add`, then pass JSON to `lore commit`:

```sh
lore commit <<'EOF'
{
  "intent": "fix: handle null user in auth middleware",
  "body": "Previously threw 500 on null user. Now returns 401.",
  "trailers": {
    "Constraint": ["must not throw -- return 401 instead"],
    "Rejected": ["silent redirect to login | breaks API clients"],
    "Confidence": "high",
    "Scope-risk": "narrow",
    "Tested": ["null user returns 401", "valid user still works"],
    "Not-tested": ["concurrent request race condition"]
  }
}
EOF
```

Use a quoted heredoc (`<<'EOF'`) or `lore commit --file msg.json` (works in any shell, including PowerShell). Avoid `echo '...' |`: one apostrophe in the text ends the shell string.

To retire atoms without changing files, pass `--allow-empty`: `lore commit --allow-empty --intent "chore(lore): retire obsolete build constraints" --supersedes <lore-id>`. Keep empty commits for `Supersedes`: path queries never show a commit that changes no files, so its `Constraint`, `Rejected` and `Directive` values would be invisible.

Extra trailers such as `Co-Authored-By` go **inside** `trailers` (any key not listed in the schema is kept as a custom trailer). Never append them after the generated message: only the last paragraph is read as the trailer block, so a separate `Co-Authored-By` paragraph hides the Lore trailers.

A `Lore-id` is generated automatically -- do not include one.

`Supersedes` retires the whole earlier atom: every Constraint, Rejected and Directive in it stops applying. Restate in your commit only what still holds and concerns the files you changed.

### What to Include in Trailers

| Situation | Trailers to Add |
|-----------|----------------|
| You chose approach A over B | `Rejected: ["B \| reason"]` |
| There is a rule future code must follow | `Constraint: ["the rule"]` |
| There is something the next developer should know | `Directive: ["the instruction"]` |
| You are not sure this is the right approach | `Confidence: "low"` or `"medium"` |
| The change affects many files/systems | `Scope-risk: "wide"` |
| The change is hard to undo | `Reversibility: "migration-needed"` or `"irreversible"` |
| You tested specific scenarios | `Tested: ["scenario 1", "scenario 2"]` |
| You know something is untested | `Not-tested: ["the gap"]` |
| This replaces a previous decision | `Supersedes: ["<lore-id>"]` |

### Changing a Decision

- Find the atom's id with `lore context <path> --json` (active atoms only, the ones you can supersede).
- `Supersedes` retires everything in that atom, not just the clause you are changing. Restate only the clauses that still hold and concern the files this commit touches.
- Clauses that still hold for other files belong in focused atoms on commits that touch those files. If none is due, leave the old atom active until then.
- Before retiring an atom, list the atoms that reference it with `lore search --text <lore-id> --json`. Their `Depends-on` moves to your superseding atom without a `lore doctor` warning, so restate what they rely on or update them. Keep to 5 or fewer `Supersedes` values per commit.
- To retire without changing files, use `lore commit --allow-empty --intent "..." --supersedes <lore-id>`, with no `Constraint`, `Rejected` or `Directive` on it.

---

## 3. Other Useful Commands

```sh
# Why does a specific line exist?
lore why <file>:<line> --json

# Search across all lore
lore search --text "keyword" --json

# Check for stale/outdated decisions
lore stale <path> --json

# Trace a decision chain
lore trace <lore-id> --json

# Validate commits for protocol compliance
lore validate --from main          # every commit on this branch
lore validate --last 5             # or a range: lore validate HEAD~5..HEAD
lore validate --from main --strict # warnings fail too (for CI)

# One-time setup per repository
lore init                          # create .lore/config.toml
lore hooks install                 # validate every commit message with a commit-msg hook
```

---

## 4. Example Workflow

**Task:** "Add rate limiting to the /api/upload endpoint"

```sh
# Step 1: Query before coding
lore context src/routes/upload.ts --only constraint,rejected,directive --compact --json

# Step 2: Read the results
# Suppose you find:
#   Constraint: "file size validation must happen before upload starts"
#   Rejected: "client-side rate limiting | easily bypassed"
#   Directive: "all rate limits must be configurable via env vars"

# Step 3: Implement respecting what you found
# - Keep file size validation before upload (constraint)
# - Do NOT implement client-side rate limiting (rejected)
# - Make rate limits configurable via env vars (directive)

# Step 4: Stage and commit with Lore
git add src/routes/upload.ts src/middleware/rate-limit.ts

lore commit <<'EOF'
{
  "intent": "feat: add server-side rate limiting to /api/upload",
  "body": "Adds token-bucket rate limiter as Express middleware. Limits configurable via UPLOAD_RATE_LIMIT and UPLOAD_RATE_WINDOW env vars.",
  "trailers": {
    "Constraint": ["rate limit values must come from env vars, not hardcoded"],
    "Rejected": ["per-IP limiting only | fails behind shared NAT, need auth-based limiting too"],
    "Confidence": "high",
    "Scope-risk": "narrow",
    "Tested": ["rate limit triggers 429 after threshold", "authenticated vs anonymous limits differ"],
    "Not-tested": ["behavior under Redis connection failure"]
  }
}
EOF
```

---

## 5. Quick Reference

| Action | Command |
|--------|---------|
| Pre-edit query | `lore context <path> --only constraint,rejected,directive --compact --json` |
| Query constraints | `lore constraints <path> --json` |
| Query rejected approaches | `lore rejected <path> --json` |
| Query directives | `lore directives <path> --json` |
| Full context | `lore context <path> --json` |
| Line-level blame | `lore why <file>:<line> --json` |
| Commit with Lore | `lore commit --file msg.json` (or a `<<'EOF'` heredoc) |
| Retire atoms (no file changes) | `lore commit --allow-empty --intent "..." --supersedes <lore-id>` |
| Search all lore | `lore search --text "query" --json` |
| Check staleness | `lore stale <path> --json` |
| Validate commits | `lore validate --from main` |
