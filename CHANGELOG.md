# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **The Lore skill lives in the repo**: `plugins/lore/skills/lore-protocol/SKILL.md` is now the canonical Agent Skill, updated for v0.10.0 (the one-call `lore context <path> --only constraint,rejected,directive --compact --json` pre-query, `--follow-renames`, whole-atom `Supersedes` and `--allow-empty` retirement, and no pre-approved `allowed-tools`). Install it for Cursor, Codex, GitHub Copilot, Windsurf, Gemini CLI, OpenCode and other agents that read Agent Skills with `npx -y skills add Ian-stetsenko/lore-protocol --skill lore-protocol --global`. It also ships in the npm package under `plugins/lore/skills/`.
- **Claude Code plugin and marketplace**: the repo is now a Claude Code plugin marketplace, `lore-protocol`, with one plugin, `lore`, that installs the Lore skill. Install it with `claude plugin marketplace add Ian-stetsenko/lore-protocol` and `claude plugin install lore@lore-protocol`, or `/plugin marketplace add Ian-stetsenko/lore-protocol` and `/plugin install lore@lore-protocol` inside Claude Code. The plugin version follows the CLI version.

### Fixed

- **`lore commit --json` errors carry the rule id**: when validation fails (for example an over-long intent under `[validation] strict = true`), each entry in the JSON error document's `messages` now has a `rule` field (`intent-length`, `trailer-count`, `reference-resolves`, ...), as success `warnings` and `lore validate --json` issues already did. Errors that come from no validation rule have `"rule": null`. Text output and exit codes are unchanged. ([#143](https://github.com/Ian-stetsenko/lore-protocol/issues/143))
- **Lore works before the first commit**: in a repository whose current branch has no commits yet (right after `git init` and `lore init`, or on a `git checkout --orphan` branch), `context`, `constraints`, `rejected`, `directives`, `tested` / `coverage`, `search`, `log`, `stale`, `why` and `validate` (default and `--last`) now return empty results in their usual text and JSON shape and exit 0. They used to exit 2 with `git log failed: fatal: your current branch 'main' does not have any commits yet` (or `git blame failed: fatal: no such ref: HEAD` for `why`), and `lore log --json` printed an error document instead of results. `lore doctor` now reports `INFO  Atom retrieval: No commits on the current branch yet; atoms appear after the first commit` and exits 0, instead of an `ERROR` and exit 1. Ranges that name revisions (`validate --from <ref>`, `validate <range>`, `squash <range>`) still fail when git cannot resolve them, now with the hint `The current branch has no commits yet.` Other git failures (not a repository, a corrupt branch ref) still exit 2. The commit-msg hook is unaffected and keeps validating the very first commit.

## [0.10.0] - 2026-12-22

Smaller query payloads for agents, tools to retire and re-find decisions as code moves, and a commit-msg hook that reads your message the way git stores it. Behaviour changes worth checking before you upgrade are under **Migration notes**.

### Added

- **`--compact` on query commands**: `context`, `constraints`, `rejected`, `directives`, `tested` / `coverage`, `why`, `search` and `log` take `--compact`. JSON results leave out `commit`, `author`, `body` and `files_changed` (the keys are absent, not null), the document is printed on one line, and `meta` gains `"compact": true`. Text output prints each atom's intent instead of its body. Output without the flag is unchanged and `lore_version` stays `"1.0"`. ([#118](https://github.com/Ian-stetsenko/lore-protocol/pull/118), closes [#107](https://github.com/Ian-stetsenko/lore-protocol/issues/107))
- **`lore context --only <keys>`**: picks the trailers to show, comma-separated, for example `--only constraint,rejected,directive`. Keys match in any case, with `-` or `_` (`Not-tested`, `not_tested`); duplicates collapse. Atoms that carry none of the selected trailers are dropped, as on the narrow verbs. Custom trailers such as `Co-Authored-By` are still shown on the atoms that remain, as on the narrow verbs, and never select an atom. An unknown key, an empty entry or `lore-id` exits 1 and lists the allowed keys. With `--compact`, one `lore context <path> --only constraint,rejected,directive --compact --json` replaces the three-command agent pre-query at a fraction of the size; the agent skills in `skills/` now recommend it. ([#119](https://github.com/Ian-stetsenko/lore-protocol/pull/119), closes [#107](https://github.com/Ian-stetsenko/lore-protocol/issues/107))
- **`lore trace --only <relationships>`**: follows only the named references, comma-separated from `supersedes`, `depends-on` and `related` (same spelling rules as `context --only`). The other edges are neither listed nor traversed, so `--only supersedes,depends-on` follows the binding lineage without the `Related` fan-out. The default is still all three. Any other key exits 1. ([#120](https://github.com/Ian-stetsenko/lore-protocol/pull/120), closes [#107](https://github.com/Ian-stetsenko/lore-protocol/issues/107))
- **`lore doctor` checks the commit-msg hook**: it warns ``commit-msg hook is out of date; run `lore hooks install` `` when the installed Lore hook differs from the one the current CLI and `[hooks]` config would write, for example a hook installed by an older version. A current hook is ok; no hook, or a hook Lore does not manage, is info. Warnings do not change the exit code.
- **`lore doctor` reports orphaned atoms**: an info check lists active atoms with a `Constraint`, `Rejected` or `Directive` whose changed files are all gone from HEAD, so path queries on current files never show them. Each detail line names the atom, its intent and up to three of its files. A renamed file counts as gone: restate the decision on the new file and supersede the old atom. An atom on a commit that deleted all its files is reported too; leave it as is (path queries on the deleted path still find it) or supersede it with an atom on a surviving file. Atoms without decision trailers, atoms that changed no files and superseded atoms are not reported. The exit code is unchanged. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))
- **`lore commit --allow-empty`**: records a commit that changes no files, for example one that only retires atoms: `lore commit --allow-empty --intent "chore(lore): retire obsolete build constraints" --supersedes <id>`. Retirement already worked in every query, because supersession resolves across all of `HEAD`; there was just no way to make the commit with `lore commit`. Path queries never show a file-less commit, so when one carries `Constraint`, `Rejected` or `Directive` values, `lore commit` prints a new `empty-commit-trailers` warning (stderr in text mode, the `warnings` array in JSON) that names them and their counts. `--amend --allow-empty` amends an empty commit, and `--amend --no-edit --allow-empty` passes the flag to git. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))
- **`--follow-renames` on path queries**: `context`, `constraints`, `rejected`, `directives` and `tested` / `coverage` take `--follow-renames` to also find atoms recorded under a file's earlier names, through `git log --follow`. After `git mv src/app.js src/main.js`, `lore constraints src/main.js --follow-renames` lists the constraints recorded on `src/app.js`. It follows renames git detects (at least 50% similar content); it does **not** follow file splits or code extracted into a new file. It takes exactly one file: a directory (`src/` or `src`) or glob exits 1, as does combining it with `--scope`. Line-range targets already follow renames, so the flag changes nothing there. The existing `--follow` (follow Related / Supersedes / Depends-on links) is unrelated and combines with it. `--author` and `--max-commits` work as without the flag, even when the rename commit has no Lore-id or another author. Output without the flag is unchanged. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))
- **`lore log --follow-renames <path>`**: follows one file through its renames, as on the path queries. It takes exactly one path: none or several exit 1 (`--follow-renames takes exactly one path (git can follow one file).`), as do a directory, a glob or a line range (`lore log takes paths; use lore context <file:line>`). Renames only, not file splits. `lore log` without the flag is unchanged. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))
- **`lore validate` flags decision trailers on commits that change no files**: range modes (`[range]`, `--from`, `--last`) report the `empty-commit-trailers` warning that `lore commit --allow-empty` gives, with the same message, when a commit with no changed files carries `Constraint`, `Rejected` or `Directive` values. Path queries never show such a commit, so those decisions are invisible. Warnings exit 2; `--strict` makes it an error (exit 1). Merge commits are never flagged: git lists no files for them, yet a merge that resolved a conflict does show up in path queries. The commit-msg hook (`--commit-msg-file`) never reports it, because the commit's files are not known yet. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))

### Changed

- **`Supersedes` is documented as retiring the whole atom**: the README trailer table and every agent instruction file in `skills/` now say that `Supersedes` retires the whole earlier atom, so every `Constraint`, `Rejected` and `Directive` in it stops applying, and that the new commit restates only what still holds and concerns the files it touches. A new README section, "Changing or retiring a decision", covers finding the id (`lore context <path> --json`), moving clauses about other files into focused atoms, finding the atoms that reference it with `lore search --text <id> --json` first (their `Depends-on` moves to the superseding atom without a `lore doctor` warning), renamed or split files, and keeping retirements to 5 or fewer `Supersedes` values per commit. The trailer table's Supersedes row now says atoms that depended on the earlier atom depend on the superseding one. Behaviour is unchanged. ([#108](https://github.com/Ian-stetsenko/lore-protocol/issues/108))
- **Narrow queries list only matching atoms**: `lore constraints`, `rejected`, `directives` and `tested` / `coverage` drop atoms that carry none of the trailers the command shows, in text and JSON. They used to list every atom on the path, most of them with an empty `trailers` object. `meta.total_atoms` counts the matching atoms before supersession and `--limit`, and `--limit N` returns up to N matching atoms. Supersession is still worked out over every atom, so an atom without the trailer still retires the atoms it supersedes. `lore context` is unchanged. ([#117](https://github.com/Ian-stetsenko/lore-protocol/pull/117), closes [#107](https://github.com/Ian-stetsenko/lore-protocol/issues/107))

### Fixed

- **Real file names for non-ASCII and unusual paths**: with git's default `core.quotePath`, Lore stored names such as `café.ts` C-quoted (`"caf\303\251.ts"`) in `files_changed` (JSON and text), and per-file drift (the `lore stale` fallback) counted 0 for them. Names with a tab or a double quote were quoted the same way. Lore now reads every path list from git NUL-separated (`-z`), so `files_changed`, drift and `lore doctor`'s orphaned-atom check use the real names, including names with spaces, tabs, quotes or newlines. Per-file drift also matches its path literally, so `[` or `*` in a file name no longer act as a glob. ([#134](https://github.com/Ian-stetsenko/lore-protocol/issues/134))
- **Git settings no longer break queries**: a user `log.date` setting (for example `relative`) made line-range queries such as `lore context a.ts:1-2 --json` fail with `Invalid time value`, because Lore read the date from git's default `-L` output. Line-range queries now read every commit with Lore's own format, which also takes their trailers from git's trailer parser like every other query, so `format.pretty`, `log.abbrevCommit` and git notes no longer change them either. Lore also pins `log.follow=false` (a single-path query no longer fails or silently follows renames under `log.follow = true`; `--follow-renames` still does), `log.showRoot=true` (a root commit lists its files under `log.showRoot = false`), `log.showSignature=false` and `i18n.logOutputEncoding=UTF-8` on the git commands whose output it reads. `lore commit` is not affected, so your commit hooks still see your own settings. ([#135](https://github.com/Ian-stetsenko/lore-protocol/issues/135))
- **The commit-msg hook reads the message the way git stores it**: git runs the hook before it cleans up the message, so `lore validate --commit-msg-file` saw git's `#` comment lines, and with `git commit -v` the scissors line and the diff. A valid message typed in the editor above git's template failed with `[lore-id-present] Lore-id trailer is missing`, as did `git commit -v` and `core.commentChar=';'`. Hook mode now cuts at git's scissors line, strips comment lines and whitespace as git will (honouring `core.commentChar`, including `auto`, `core.commentString` and `commit.cleanup`; `git commit -m` keeps `#` lines as git does), and reads trailers from the body only. In the usual flows it now reports what range mode reports after the commit: a subject-only `Lore-id: deadbeef` or `Confidence: bogus` is no longer read as a trailer, and `message-length` counts the cleaned message. The hook cannot see a `git commit --cleanup=<mode>` flag (set `commit.cleanup` instead), and with `GIT_EDITOR=:` exported it keeps the comment lines of git's template when there is no `-v`; trailers are still found then. ([#122](https://github.com/Ian-stetsenko/lore-protocol/issues/122))
- **`superseded_by` no longer depends on the command**: when two atoms supersede the same atom, `log`, `search`, `why` and the path queries (`log <path>`, `constraints <path> --all`, ...) all report the earliest superseder, by author date and then Lore-id. Path queries used to report the latest one when it touched another file. In rebased histories where author and committer dates differ, `log` and `search` may name a different superseder than before. Supersession is still resolved against HEAD under `search --since` / `--until`, so an atom can show as superseded by a commit after `--until`; the `--since` / `--until` / `--max-commits` help text and the README now say so. ([#123](https://github.com/Ian-stetsenko/lore-protocol/issues/123))
- **`lore stale` drift no longer changes meaning on large repos**: when the one-pass drift count fails (for example over the buffer limit) and `stale` falls back to counting per file, the fallback now counts the same commits as the batch pass. It used `git rev-list --count`, which prunes side-branch history, so a side-branch change that a merge discarded or a later commit reverted was missed (2 commits became 1 or 0). Drift is the number of commits since the atom that touched the file, on every branch; a merge counts when its result differs from each parent. `stale --drift` help and the README now say so. ([#124](https://github.com/Ian-stetsenko/lore-protocol/issues/124))

- **`diff.relative = true` no longer hides files**: with that git setting, running Lore from a subdirectory listed changed files relative to it and dropped files outside it, so `lore commit` could report no staged changes and `doctor` could report false orphans. Lore now reads repository-relative paths whatever the setting. ([#127](https://github.com/Ian-stetsenko/lore-protocol/pull/127))

### Migration notes

- **Narrow queries return fewer results.** `constraints`, `rejected`, `directives` and `tested` no longer list atoms without the trailer, and `meta.total_atoms` counts only the matching atoms. Scripts that used these commands to list every atom on a path should use `lore context` or `lore log` instead.
- **`[validation] strict = true` blocks decision trailers on empty commits.** Under strict, the `empty-commit-trailers` warning is an error, so `lore commit --allow-empty` with `Constraint`, `Rejected` or `Directive` exits 1 and commits nothing. An empty commit that carries only `Supersedes` (and other non-decision trailers) is unaffected.
- **`lore validate` can newly exit 2 on existing history.** Empty (non-merge) commits that carry `Constraint`, `Rejected` or `Directive` now get the `empty-commit-trailers` warning, so a CI step such as `lore validate --from main` may exit 2 (or 1 with `--strict`; range mode honours `--strict` only, not `[validation] strict`) where it exited 0. Only ranges that include such commits are affected; on a branch, move those decisions onto a commit that changes the files they apply to before merging.
- **`No staged changes` message changed.** It now ends `..., or pass --allow-empty for a decision-only commit (for example, one that only retires atoms with --supersedes).` The exit code is still 3. Scripts that match the whole message text need updating.

## [0.9.0] - 2026-12-12

Supersession across files, a much faster `lore stale`, correct message-length counts, and one switch that decides whether warnings block commits. Behaviour changes worth checking before you upgrade are under **Migration notes**.

### Fixed

- **Cross-file supersessions on path and filter queries**: `context`, `constraints`, `rejected`, `directives`, `tested`, `stale <path>`, `search`, `log <path>` and `why` now resolve supersession against every `HEAD` commit that carries `Supersedes:`. They used to look only at their narrowed set of commits, so an atom superseded by a commit that touched other files (or did not match the `search` filters) was still reported as active. `why` reports real `superseded` / `superseded_by` values instead of always `false`. ([#109](https://github.com/Ian-stetsenko/lore-protocol/pull/109), closes [#105](https://github.com/Ian-stetsenko/lore-protocol/issues/105)) — thanks @TommyC81
- **Message length counted once**: the `message-length` rule in `lore validate` counted the trailer block twice in range mode, and the subject, separators and trailers twice in hook mode (`--commit-msg-file`). A 37-line message could be reported as 52 or 55 lines. Both modes now count the message's real lines. ([#113](https://github.com/Ian-stetsenko/lore-protocol/pull/113), closes [#111](https://github.com/Ian-stetsenko/lore-protocol/issues/111)) — thanks @TommyC81
- **`lore commit` and the commit-msg hook agree**: with the default config, `lore commit` let length and trailer-count warnings through, printed a Lore-id and ran `git commit`, and then the hook's hardcoded `--strict` rejected the commit. `[validation] strict` is now the one switch: under `strict = true` every warning is an error in `lore commit` (which fails before `git commit` runs) and in the hook; under `strict = false` the hook blocks only on errors. ([#115](https://github.com/Ian-stetsenko/lore-protocol/pull/115), closes [#112](https://github.com/Ian-stetsenko/lore-protocol/issues/112))

### Changed

- **`lore stale` is much faster**: drift counts come from one `git log` pass instead of one `git rev-list` per atom and file. If that pass fails, it falls back to per-file counts. `--low-confidence` and `--older-than` without `--drift` skip the drift scan entirely. On a 649-commit repository, `lore stale <file>` went from 10 s to 0.4 s, and a full `lore stale` that used to take minutes now takes 0.5 s. ([#110](https://github.com/Ian-stetsenko/lore-protocol/pull/110), closes [#106](https://github.com/Ian-stetsenko/lore-protocol/issues/106)) — thanks @TommyC81
- **`--max-commits` help** no longer warns that supersession may be incomplete. ([#109](https://github.com/Ian-stetsenko/lore-protocol/pull/109))

### Removed

- **`[hooks] enforce`**: its only effect was adding `--strict` to the hook. Configs that still set it load fine, and the key is ignored. `lore init` no longer writes it. ([#115](https://github.com/Ian-stetsenko/lore-protocol/pull/115))

### Migration notes

- **Rerun `lore hooks install`.** Hooks installed by earlier versions still pass `--strict`, which makes every warning block. The new hook passes no flag; `lore validate --commit-msg-file` reads `[validation] strict` itself.
- **If you used `enforce = true` to make warnings block commits**, set `[validation] strict = true`. That now also makes `lore commit` reject `intent-length`, `message-length` and `trailer-count` before committing.
- **Path and filter queries can return fewer atoms**: atoms superseded by commits on other files no longer appear as active. Pass `--all` to include them.

## [0.8.2] - 2026-11-30

Bug fixes for commit-message hooks, `lore commit` warnings and `--since` / `--until` dates. Behaviour changes worth checking before you upgrade are under **Migration notes**.

### Fixed

- **CRLF commit messages validate**: `lore validate --commit-msg-file` accepts a message file with CRLF line endings. It used to miss the trailer block and fail with `[lore-id-present] Lore-id trailer is missing` (exit 1), so a hook with `[hooks] enforce = true` blocked the commit. The trailer parser now accepts CRLF (and repeated CRs before a line feed) everywhere it reads message text, which also covers `lore commit --amend` keeping the Lore-id of a CRLF HEAD commit. ([#97](https://github.com/Ian-stetsenko/lore-protocol/pull/97)) — thanks @TommyC81
- **Empty `--commit-msg-file` is an error**: `lore validate --commit-msg-file ""` exits 1 with `Expected a file path, got an empty value` (text or `--json`). It used to fall back silently to validating HEAD, so a hook with an unset variable checked the wrong commit. ([#98](https://github.com/Ian-stetsenko/lore-protocol/pull/98))
- **`lore commit` warns on more than 5 values for one trailer**: the `trailer-count` warning that `lore validate` gives (for example `More than 5 values for Related (got 6)`) is now printed by `lore commit` too, on stderr in text mode and in the JSON `warnings` array. It does not block the commit. ([#99](https://github.com/Ian-stetsenko/lore-protocol/pull/99))
- **Year-first dates named like refs**: `--since` / `--until` accept year-first dates such as `2024/01/01` or `2024.01.01` even when a branch or tag has that name, as git does. They used to exit 1 with "is a git ref". ISO dates such as `2024-01-01` were already accepted. A value counts as a date only if it is a whole year-first date that git reads as exactly that day: a real day in a year from 1970 to 2099, optionally followed by a valid `T` time. Refs that only look like dates, such as `2024.1.0`, `2026.01.31-rc1`, `2026-02-31` or `2024-01-01-hotfix`, are still rejected, as are `v1.2` and `1.2.3`. ([#100](https://github.com/Ian-stetsenko/lore-protocol/pull/100))

### Changed

- **Package `files`**: removed the `schemas/` entry from `package.json`; the directory never existed and the published package is unchanged. ([#101](https://github.com/Ian-stetsenko/lore-protocol/pull/101))
- **Tests**: `lore commit` JSON input has a test for a top-level `null` payload, which is rejected like any other non-object. ([#102](https://github.com/Ian-stetsenko/lore-protocol/pull/102))

### Migration notes

- **`validate --commit-msg-file ""` exits 1.** Pass the message file path, or drop the flag to validate HEAD.
- **`--since` / `--until` with a ref whose name starts like an ISO date but is not exactly a real date** (for example a branch `2024-01-01-hotfix` or a tag `2026-02-31`) now exits 1. 0.8.1 passed it to git as a date. Pass the date itself.
- **`lore commit` prints `trailer-count` warnings on stderr** in text mode. Scripts that require an empty stderr should check the exit code instead.

## [0.8.1] - 2026-11-27

Six bugs found while auditing the docs for 0.8.0, plus small fixes. Behaviour changes worth checking before you upgrade are under **Migration notes**.

### Fixed

- **Hook mode treats warnings as advisory**: `lore validate --commit-msg-file` (the commit-msg hook) now exits 0 on warnings and 1 only on errors, so `[hooks] enforce = false` no longer blocks commits that have warnings. Range validation is unchanged (exit 2 on warnings, `--strict` turns them into failures), and `enforce = true` still adds `--strict`. The fix is in `validate`, so installed hooks pick it up without reinstalling. ([#84](https://github.com/Ian-stetsenko/lore-protocol/pull/84))
- **Invalid enum values are reported**: `lore validate` now flags `Confidence`, `Scope-risk` and `Reversibility` values outside the allowed set. They used to be dropped while parsing, before validation could see them. Query output is unchanged. ([#85](https://github.com/Ian-stetsenko/lore-protocol/pull/85))
- **Full "(pending)" label**: `lore validate --commit-msg-file` prints the complete `(pending)` label for a not-yet-committed message instead of the truncated `(pending`. ([#86](https://github.com/Ian-stetsenko/lore-protocol/pull/86))
- **`lore commit` shows its warnings**: validation warnings are printed as `warning: ...` lines on stderr in text mode, and JSON output always includes a `warnings` array. They were computed and then discarded. ([#87](https://github.com/Ian-stetsenko/lore-protocol/pull/87))
- **Config discovery stops at the repository root**: `.lore/config.toml` lookup no longer walks above the nearest `.git` file or directory, so a config in a parent folder or your home directory can't leak into an unrelated repo. ([#88](https://github.com/Ian-stetsenko/lore-protocol/pull/88))
- **Commit hash in `lore commit` output**: the hash is read with `git rev-parse`, fixing the empty hash after root commits, on a detached HEAD and on branch names containing dots. ([#89](https://github.com/Ian-stetsenko/lore-protocol/pull/89))
- **`lore trace --max-depth` bounds edge depth**: `--max-depth N` lists edges whose source is fewer than N hops from the start, so it no longer shows one level too many. `--max-depth 0` lists none. Non-integer values exit 1. ([#90](https://github.com/Ian-stetsenko/lore-protocol/pull/90))
- **Git refs passed to `--since` / `--until` are rejected**: git only accepts dates there, so `--since v1.2` used to be silently ignored. A value that resolves to a git ref now exits 1 with a hint to pass a date such as `2026-01-31` or `"2 weeks ago"`. Dates and digit-only values are passed through. Help text says `<date>`. ([#91](https://github.com/Ian-stetsenko/lore-protocol/pull/91))
- **`lore stale --older-than` / `--drift` take effect**: the flags override `[stale] older_than` and `drift_threshold` for that run instead of being ignored. Invalid values (`--older-than` must look like `30d`, `2w`, `6m` or `1y`) exit 1. ([#92](https://github.com/Ian-stetsenko/lore-protocol/pull/92))
- **`--scope` without a target**: `context`, `constraints`, `rejected`, `directives` and `tested`/`coverage` accept `--scope <name>` with no path. Passing neither exits 1 with `Missing target: pass a <target> path or --scope <name>.` ([#93](https://github.com/Ian-stetsenko/lore-protocol/pull/93))

### Changed

- **Agent instruction files (`skills/`)**: commit examples use a quoted heredoc instead of `echo '...'`, which broke on apostrophes, and mention `--file` for PowerShell. They now say that extra trailers such as `Co-Authored-By` go inside `trailers`, and they document the strict commit-input errors, `validate --from` / `--last`, `lore init` and `lore hooks install`. README install paths work for a global install. A unit test keeps every file in step with the trailer list. ([#94](https://github.com/Ian-stetsenko/lore-protocol/pull/94))

### Migration notes

- **Hooks no longer block on warnings** unless `[hooks] enforce = true` (which adds `--strict`). If you relied on warnings blocking commits, set `enforce = true`.
- **CI ranges can now fail on old commits** that contain invalid enum values (for example `Confidence: very`). Fix or exclude those commits, or validate from a later ref with `--from`.
- **`--since` / `--until` with a git ref exit 1.** Pass a date, or use `lore validate --from <ref>` for revision ranges.
- **Config files above the repository root are no longer merged.** Move any shared settings into the repo's own `.lore/config.toml`.
- **`lore trace` shows one level fewer** for the same `--max-depth`. Add 1 to keep the old output.
- **`lore commit` writes warnings to stderr** in text mode. Scripts that require an empty stderr should check the exit code instead.

## [0.8.0] - 2026-11-09

### Added

- **`lore commit` reference validation**: `Supersedes`/`Depends-on`/`Related` Lore-ids are now resolved against repository history (the shared all-refs Lore-id index, HEAD-preferred) before the commit is created. An id that resolves on no ref fails the commit with exit 1 and nothing committed; format errors and unresolvable ids are reported together in one batched error, with near-match suggestions (Hamming distance <= 2) and hints for pasted git hashes or upper-case ids. `--no-verify-refs` skips the check for the rare legitimate case (an atom that exists only on an unfetched branch). The gate is best-effort: if the index cannot be built, validation is skipped with a warning so "could not check" stays distinguishable from "check failed". ([#78](https://github.com/Ian-stetsenko/lore-protocol/issues/78), [#79](https://github.com/Ian-stetsenko/lore-protocol/pull/79)) — thanks @TommyC81

### Changed

- **`lore doctor` reference check split by severity**: dangling `Supersedes`/`Depends-on` references report under `Reference resolution (supersedes/depends-on)` at warning status (always present, ok message unchanged), while dangling `Related` references report under `Reference resolution (related)` at info status, emitted only when there are findings. Reference ids now resolve through the shared all-refs Lore-id index, so references to atoms living only on a side branch no longer false-dangle and `doctor` agrees with `lore trace`. An index that cannot be built yields one `Reference resolution (skipped)` warning and the remaining checks still run. JSON consumers keying on the old `Reference resolution` check name need to update. ([#80](https://github.com/Ian-stetsenko/lore-protocol/issues/80), [#81](https://github.com/Ian-stetsenko/lore-protocol/pull/81)) — thanks @TommyC81
- **`lore doctor` dependency check resolves supersession chains**: the check is renamed from `Orphaned dependencies` to `Superseded dependencies` and now follows `Depends-on` targets through supersession chains before flagging. A dependency whose chain reaches a live atom is silent (the supersede carries the decision forward, including dependencies on it); only dead-end chains (cycles, self-supersession) keep the info finding. `lore stale` and its `orphaned-dep` signal are unchanged. The README trailer table now states the carries-forward rule. ([#82](https://github.com/Ian-stetsenko/lore-protocol/issues/82), [#83](https://github.com/Ian-stetsenko/lore-protocol/pull/83)) — thanks @TommyC81

### Removed

- **`lore validate --since <ref>`**: the alias deprecated in 0.7.0 is gone; `lore validate --since` is now rejected as an unknown option. Use `--from <ref>` (or a positional range). `--since` keeps its date meaning on every other command. ([#69](https://github.com/Ian-stetsenko/lore-protocol/issues/69))

## [0.7.1] - 2026-11-03

### Performance

- **Lore-id index build**: the shared index now walks the pinned HEAD commit once and runs `git log --all --not <head>` for the delta, instead of re-walking and re-parsing all of HEAD's history in the `--all` pass. Falls back to a plain `--all` walk on an unborn HEAD or a failed first pass, so coverage never shrinks. Semantics are unchanged: HEAD-reachable atoms still win a shared Lore-id. ([#75](https://github.com/Ian-stetsenko/lore-protocol/pull/75)) — thanks @TommyC81
- **Scope queries pushed down to git**: `lore` scope lookups add a case-insensitive `--grep` for `(scope)` ANDed with the Lore-id pre-filter via `--all-match`, so git skips commits that never mention the scope. The exact conventional-commit scope filter stays authoritative. Completes the scope half of the filter pushdown from #55. ([#76](https://github.com/Ian-stetsenko/lore-protocol/pull/76)) — thanks @TommyC81

### Fixed

- **Lore-id index retry after a failed build**: a rejected index build no longer stays memoized for the lifetime of the `AtomRepository` instance, so a transient git failure is retried on the next call instead of being replayed forever. ([#77](https://github.com/Ian-stetsenko/lore-protocol/pull/77)) — thanks @TommyC81

## [0.7.0] - 2026-11-02

### Added

- **`lore validate --from <ref>`**: explicit revision-range flag that validates `<ref>..HEAD`, so `--since` can keep its date meaning on every other command. Passing both a positional range and `--from` is an error instead of silently dropping one. ([#69](https://github.com/Ian-stetsenko/lore-protocol/issues/69), [#73](https://github.com/Ian-stetsenko/lore-protocol/pull/73)) — thanks @TommyC81
- **`lore doctor --all`**: opts the Lore-id uniqueness check into scanning every ref, reporting ids shared with side branches. The default stays current-branch only to avoid backup-branch noise. ([#57](https://github.com/Ian-stetsenko/lore-protocol/issues/57), [#74](https://github.com/Ian-stetsenko/lore-protocol/pull/74)) — thanks @TommyC81

### Deprecated

- **`lore validate --since <ref>`**: still works with ref semantics but prints a warning to stderr; it will be removed in 0.8. Use `--from <ref>`. ([#69](https://github.com/Ian-stetsenko/lore-protocol/issues/69))

### Fixed

- **Lore-id shadowing across refs**: `lore trace` and every Lore-id lookup now prefer the HEAD-reachable atom and consult other refs only on a miss, so a side branch (or a future-dated commit) sharing a Lore-id can no longer shadow the current branch's decision. The shared Lore-id index is built the same way, keeping trace, follow-link resolution and reference validation consistent. ([#57](https://github.com/Ian-stetsenko/lore-protocol/issues/57), [#74](https://github.com/Ian-stetsenko/lore-protocol/pull/74)) — thanks @TommyC81
- **`lore commit` JSON input validation**: unknown top-level keys (for example a flat `{"intent": ..., "Constraint": [...]}` schema), wrong-typed `intent`/`body`/`trailers`, non-object payloads and invalid JSON now fail with exit 1 and an actionable error naming the allowed schema, instead of silently committing a barren atom. Inner trailer parsing stays lenient. ([#72](https://github.com/Ian-stetsenko/lore-protocol/pull/72)) — thanks @TommyC81

### Maintenance

- **Windows CI**: build, typecheck and tests now run on `windows-latest` alongside `ubuntu-latest`. ([#68](https://github.com/Ian-stetsenko/lore-protocol/issues/68), [#70](https://github.com/Ian-stetsenko/lore-protocol/pull/70)) — thanks @KingEmma7
- The shipped `lore-validate` advisory workflow uses `validate --from origin/main`.

## [0.6.0] - 2026-10-29

### Added

- **`lore hooks install` / `lore hooks uninstall`**: commit-msg hook that validates each commit via `lore validate --commit-msg-file`, with a `[hooks]` config section (`enforce`, `allow_fixup`, `skip_authors`, `skip_patterns`), a pre-commit framework hook definition, and an advisory GitHub Actions workflow. ([#41](https://github.com/Ian-stetsenko/lore-protocol/issues/41), [#52](https://github.com/Ian-stetsenko/lore-protocol/pull/52))
- **Lore-id in `lore commit` output**: text output shows `| Lore-id: <id>` and JSON output includes `loreId`, so agents can reference the new atom without a follow-up query. ([#59](https://github.com/Ian-stetsenko/lore-protocol/pull/59)) — thanks @c-ferrier
- **`lore init` drift detection**: re-running init on an existing project reports missing options, lists customized keys, and gives recovery hints for corrupted TOML. ([#56](https://github.com/Ian-stetsenko/lore-protocol/pull/56)) — thanks @c-ferrier

### Performance

- **Bulk file collection**: changed files are collected in one extra `git log --name-only` pass instead of one `git diff-tree` spawn per Lore commit. `lore log --json` on an 840-atom repository went from 36s to 0.7s on Windows. Root commits now report their files; `--full-diff` keeps the complete file list on path-scoped queries. ([#65](https://github.com/Ian-stetsenko/lore-protocol/issues/65), [#66](https://github.com/Ian-stetsenko/lore-protocol/pull/66)) — thanks @TommyC81
- **Shared Lore-id index**: `lore trace`, follow-link resolution and reference validation resolve ids against one lazily built index (a single `git log --all` pass) instead of one full-history grep per reference. A full-depth trace went from 148s to 0.86s. ([#67](https://github.com/Ian-stetsenko/lore-protocol/pull/67)) — thanks @TommyC81
- **Git-level Lore-id pre-filter**: discovery queries (`log`, path commands, `search`, `trace` index) pass a `--grep` for the `Lore-id` trailer line, so git skips non-Lore history natively. Lore's work now scales with the number of atoms rather than total commits; a 1.4M-commit repository that previously crashed scans in seconds. The trailer parser remains authoritative. ([#55](https://github.com/Ian-stetsenko/lore-protocol/pull/55)) — thanks @c-ferrier

### Fixed

- **Windows test suite**: two tests hard-coded `/tmp`; the suite is now green on Windows.
- **`lore stale` from a subdirectory**: drift was silently reported as zero when run from a nested directory because repository-relative paths were resolved against the current directory. Paths are now anchored at the repository root via the `:(top)` pathspec. ([#60](https://github.com/Ian-stetsenko/lore-protocol/issues/60), diagnosed in [#61](https://github.com/Ian-stetsenko/lore-protocol/pull/61)) — thanks @c-ferrier

### Maintenance

- npm publishing is gated to the project owner via the publish workflow and an `npm-publish` environment; maintainers listed in CODEOWNERS can review and merge.

## [0.5.0] - 2026-05-11

### Added

- **Update notifier**: Non-blocking check for new versions on subsequent runs. Suppressed automatically in CI, non-TTY, JSON output, or via `--no-update-notifier` / `LORE_NO_UPDATE_CHECK` env var. ([#42](https://github.com/Ian-stetsenko/lore-protocol/issues/42)) — thanks @c-ferrier
- **`shouldCheckForUpdate` utility**: Extracted to `src/util/update-check.ts` to avoid side-effect-on-import from `main.ts`.

### Fixed

- **`--no-edit` silently discards input**: When `--amend --no-edit` was combined with any input flags or piped JSON, the input was silently ignored. Now detects conflicting input via exclusion-based check and throws an actionable error. ([#48](https://github.com/Ian-stetsenko/lore-protocol/issues/48)) — thanks @c-ferrier
- **Duplicate trailers in body display**: Fixed `stripTrailersFromBody` for commits with no narrative body paragraph — trailers no longer appear twice in text output. ([#43](https://github.com/Ian-stetsenko/lore-protocol/issues/43)) — thanks @c-ferrier

## [0.4.0] - 2026-04-30

### Added

- **`lore commit --amend`**: Amend the last commit while preserving the existing Lore-id, keeping knowledge-graph references (Related, Supersedes, Depends-on) valid. ([#39](https://github.com/Ian-stetsenko/lore-protocol/issues/39))
- **`lore commit --amend --no-edit`**: Add staged files to the last commit without changing the message or trailers — passes through directly to git.
- **`HeadLoreIdReader` service**: Reads the Lore-id from HEAD's commit message for reuse during amend.
- **Command-level tests for amend**: 8 tests covering all amend code paths including Lore-id preservation, --no-edit passthrough, validation, and edge cases.

### Fixed

- **`--no-edit` Commander.js registration**: Fixed option registration to use `.option('--no-edit')` (Commander's boolean negation pattern) instead of `.option('--edit', ..., true)` which didn't recognize `--no-edit` from the CLI.

## [0.3.0] - 2026-04-26

### Fixed

- **`--version` flag stuck on old version**: Now reads dynamically from `package.json` via `createRequire` instead of a hardcoded string. Added smoke test to prevent regression. ([#27](https://github.com/Ian-stetsenko/lore-protocol/issues/27))
- **`--limit` semantics and query pipeline**: Hardened query pipeline edge cases for limit handling. ([#24](https://github.com/Ian-stetsenko/lore-protocol/issues/24), [#26](https://github.com/Ian-stetsenko/lore-protocol/issues/26))

### Added

- **CI/CD**: GitHub Actions for CI (typecheck + tests) and npm publish workflow with OIDC trusted publishing.

## [0.2.0] - 2026-04-25

### Fixed

- **Custom trailers in JSON input**: Custom trailers (e.g., `Assisted-by`, `Ticket`) passed in JSON input to `lore commit` were silently stripped. Now collected and persisted in the commit message. ([#20](https://github.com/Ian-stetsenko/lore-protocol/issues/20))
- **Validation error detail in text mode**: `ValidationError` now shows each specific issue (e.g., "Required trailer 'Assisted-by' is missing") instead of a generic "Commit input validation failed" message.
- **`hasTrailer` for custom trailers**: Required trailer validation now correctly recognizes custom trailers as present.

### Added

- **`CustomTrailerCollection` value object**: Encapsulates all custom trailer logic — extraction from JSON, presence detection, line counting, iteration, and serialization. Replaces scattered `Map` handling across `CommitBuilder` and `JsonInputReader`.
- **`lore coverage`**: Alias for `lore tested`, matching the paper's CLI interface (Figure 2).
- **Agent skill files**: Drop-in instruction files for Claude Code, Cursor, GitHub Copilot, Windsurf, and Aider. Teach AI agents to query Lore before modifying code and write Lore-enriched commits.
- **String-to-array coercion**: JSON input now accepts `"Directive": "value"` (string) in addition to `"Directive": ["value"]` (array) for array trailers.

### Changed

- **`CommitInput.trailers.custom`** type changed from `Record<string, readonly string[]>` to `CustomTrailerCollection`.
- **`LoreTrailers.custom`** type changed from `ReadonlyMap<string, readonly string[]>` to `CustomTrailerCollection`.

## [0.1.0] - 2026-03-20

Initial release implementing the Lore protocol ([arXiv:2603.15566](https://arxiv.org/abs/2603.15566)).

### Added

- **Core protocol**: 12 trailer types (Lore-id, Constraint, Rejected, Confidence, Scope-risk, Reversibility, Directive, Tested, Not-tested, Supersedes, Depends-on, Related) with parsing and serialization.
- **`lore init`**: Initialize `.lore/config.toml` with default configuration.
- **`lore commit`**: Create Lore-enriched commits via interactive mode (`-i`), CLI flags, JSON file (`--file`), or JSON on stdin.
- **Path-based queries**: `lore context`, `lore constraints`, `lore rejected`, `lore directives`, `lore tested` -- query decision context for files and directories.
- **`lore why`**: Line-level blame integration showing Lore context for specific lines (`file:line` or `file:line-line`).
- **`lore search`**: Cross-cutting search with filters (confidence, scope-risk, reversibility, author, text, trailer presence).
- **`lore log`**: Lore-enriched git log showing all annotated commits.
- **`lore stale`**: Staleness detection based on age, file drift, and confidence level.
- **`lore trace`**: Decision chain traversal via Supersedes, Depends-on, and Related references.
- **`lore validate`**: Protocol compliance validation for commit ranges with strict mode.
- **`lore squash`**: Merge Lore atoms from a revision range for squash merge workflows.
- **`lore doctor`**: Repository health checks (config validity, Lore-id uniqueness, reference integrity).
- **Supersession resolution**: Automatic filtering of superseded atoms in query results.
- **Dual output formats**: Human-readable text (with color) and structured JSON for AI agents.
- **Custom trailers**: Extend the vocabulary via `config.toml` without code changes.
- **Configurable validation**: Required trailers, strict mode, message length limits.

[0.5.0]: https://github.com/Ian-stetsenko/lore-protocol/releases/tag/v0.5.0
[0.4.0]: https://github.com/Ian-stetsenko/lore-protocol/releases/tag/v0.4.0
[0.3.0]: https://github.com/Ian-stetsenko/lore-protocol/releases/tag/v0.3.0
[0.2.0]: https://github.com/Ian-stetsenko/lore-protocol/releases/tag/v0.2.0
[0.1.0]: https://github.com/Ian-stetsenko/lore-protocol/releases/tag/v0.1.0
