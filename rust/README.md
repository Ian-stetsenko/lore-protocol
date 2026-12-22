# Lore CLI (Rust)

Native implementation of the [Lore CLI](../README.md). It is a parity port of
the TypeScript implementation in `../src`, at parity with TS v0.9.0: same
commands, same flags, same text and JSON output, same exit codes, same
`.lore/config.toml`, same hook script. The protocol is unchanged; only the runtime is.

## Why a native binary

- **Startup.** The commit-msg hook runs `lore validate` on every commit and
  agents call `lore` in tight loops. A native binary starts in a few
  milliseconds; Node needs tens of milliseconds before any code runs.
- **Distribution.** A single static binary has no runtime dependency. Hooks
  stop breaking when Node is missing or the wrong version.
- **Headroom.** In-process git access (gitoxide) and a persistent atom index
  become possible without a language boundary. Neither is in this port; it
  shells out to `git` exactly like the TypeScript client so behaviour stays
  byte-for-byte comparable.

## Build

Requires Rust 1.85 or newer (`rustup` recommended) and `git` on `PATH`.

```sh
cd rust
cargo build --release          # binary at target/release/lore
cargo install --path .         # installs `lore` into ~/.cargo/bin
```

## Test

```sh
cd rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test                     # unit tests + git integration tests
```

Unit tests mirror the TypeScript suite case-for-case and live next to each
module in `src/<module>/tests.rs`. Integration tests under `tests/` drive the
real `git` binary against throwaway repositories and run the built `lore`
executable end to end. Their hermetic git fixtures live in `tests/common`.

### Differential parity

`tests/parity.rs` runs this binary and the TypeScript CLI on identical
repositories (fixed identities and dates, so both get the same commit hashes)
and compares exit codes, stdout and stderr after normalising what legitimately
differs (listed below), then the state each CLI left behind: every commit
message, `git status --porcelain`, `.lore/config.toml` and the commit-msg
hook. It covers every command in text and `--json` modes. It is skipped unless
`LORE_TS_CLI` points at a built TypeScript CLI:

```sh
npm ci && npm run build        # in the repository root
cd rust
LORE_TS_CLI="$PWD/../dist/main.js" cargo test --test parity
```

The `parity` job in `.github/workflows/rust.yml` runs it on `ubuntu-latest`
and `windows-latest` for every change to either implementation. It is advisory
(`continue-on-error`) until the Rust binary replaces the TypeScript CLI; see
the Rust Parity section of `CONTRIBUTING.md`. Normalised before comparing:
Lore-ids and commit hashes that a case generated (anything already in the
fixture history, such as the Lore-id an amend must keep, is compared exactly),
every spelling of the temporary repository root (as given, resolved, as git
reports it, and on Windows with backslashes and JSON-escaped), the JSON
parse-error suffix, and clap's usage and help text (exit code only).

## Layout

```
src/
  main.rs          composition root: the ONLY place concrete types are wired
  cli.rs           clap definitions for every command and flag
  commands/        thin handlers, one module per command
    helpers/       shared path-query pipeline and query meta
  formatters/      OutputFormatter implementations (text, JSON)
  services/        business logic (parsing, querying, validation, staleness, ...)
  interfaces/      traits/ports (GitClient, ConfigLoader, OutputFormatter, Prompt, ...)
  types/           domain models, config schema, query/output shapes
  util/            constants, error/exit-code mapping, update-check gate
  test_support/    shared mocks and fixtures (test builds only)
```

The dependency rules are the ones in the repository `CLAUDE.md`: commands
depend on services and interfaces, services on interfaces and types, and
nothing in `services/` imports from `commands/` or `formatters/`.

Module names map 1:1 onto the TypeScript files (`atom-repository.ts` is
`atom_repository.rs`, and so on), so a reviewer can diff behaviour side by
side.

## Behavioural notes

Where the two implementations differ it is deliberate and listed here.

- **Update notifier.** The Node package checked the npm registry for a newer
  version. The native binary honours every opt-out (`--no-update-notifier`,
  `LORE_NO_UPDATE_CHECK`, `NO_UPDATE_NOTIFIER`, `CI`, JSON output,
  `[cli] update_check = false`) but performs no network check until a release
  channel for binaries exists.
- **Usage errors.** Unknown flags and missing arguments exit with code 1, as
  Commander did, and `--help` and `--version` exit 0. The usage and help text
  itself is clap's, not Commander's, so only the exit codes are identical.
  An invalid `--limit` / `--max-commits` value or an empty
  `validate --commit-msg-file` is not a usage error in either CLI: it
  renders through the output formatter (a JSON envelope when the arguments
  contain `--json` or `--format=json`), as in TS.
- **Global options as option values.** Every count option matches TS:
  `--limit`, `--max-commits`, `trace --max-depth` and the `stale` overrides
  use the same strict parsers, and `validate --last` reads its value like
  TS's bare `parseInt` (`3x` is 3; `abc` or `-1` falls back to the last
  commit). A value starting with `-` is taken as the value, as Commander
  does. One edge remains: Commander claims any global option (`--json`,
  `--format`, `--no-color`, `--no-update-notifier`) before the subcommand
  sees it, so `--limit --json` and `--last --json` are "argument missing"
  usage text in TS. In Rust `--limit --json` is an invalid-value error
  (exit 1 in both), and `--last --json` takes `--json` as a count of none
  and validates the last commit in text form.
- **Repeated options.** As in Commander, the last value of a repeated
  option wins (`--limit 1 --limit 2` is 2). The exception is a repeated
  `validate --last`: Commander passes the previous value to `parseInt` as
  the radix, so `--last 3 --last 12` reads `12` in base 3 (5 commits) in
  TS and 12 commits in Rust.
- **Config arrays.** Array options in `.lore/config.toml` (for example
  `trailers.required`) keep only their string elements. The TypeScript loader
  kept the array as-is, untyped, so a non-string element reached the code that
  used it.
- **Hook permissions.** `lore hooks install` marks the hook executable
  (`0o755`) only on Unix (`cfg(unix)`). Node's `chmod` ran on every platform
  and had no effect on Windows; the Windows result is the same.
- **Formatter selection.** The TypeScript code deferred formatter creation
  because Commander parsed global options lazily. clap parses everything up
  front, so `main.rs` builds the formatter once and passes it down.
- **Dates.** Author dates are parsed from git's ISO output and, for `-L`
  queries, from git's default date format. A date that fails to parse is
  reported as the Unix epoch instead of crashing (`new Date(x).toISOString()`
  threw in Node).
- **Intent length.** Counted in Unicode scalar values rather than UTF-16 code
  units; identical for all text outside astral planes.
- **JSON commit input errors.** Schema errors (non-object input, unknown or
  wrong-typed top-level keys) are byte-identical to the TypeScript CLI. Only the
  text after `Commit input is not valid JSON: ` differs, because it comes from
  the parser: serde reports e.g. `key must be a string at line 1 column 3`,
  V8 reports e.g. `Expected property name or '}' in JSON at position 2`.
- **Unknown-key order.** Unknown top-level keys in commit input are listed in
  document order. V8's `Object.keys` lists integer-like keys (`"1"`) first, so
  the two messages differ only when such a key is present.
- **JSON key order.** Every `--json` envelope emits its keys in the same order
  as the TypeScript formatter; `json_output_preserves_key_order` in
  `tests/cli_e2e.rs` pins it.
- **`NO_COLOR`.** Honoured by the Rust CLI only: with `NO_COLOR` set, text
  output is uncoloured even on a terminal. TS looks at `isTTY` and
  `--no-color` only.
- **`--since` on path queries.** After git's committer-date filter, both
  CLIs re-check each atom's author date. Rust parses the value for that
  re-check only as RFC 3339 or `YYYY-MM-DD`; other shapes git accepts
  (`2024-06`, `2024`, `2024/06/01`) skip it, so a rebased or cherry-picked
  commit authored before the bound still shows. TS re-checks whatever
  `new Date()` parses. `lore log --since` without paths has no re-check in
  either CLI.
- **Integer config fields.** A non-integer, negative or out-of-range value
  (`3.5`, `-1`) falls back to the default; TS accepts any number.
- **Invalid UTF-8 commit input.** `commit --file` or stdin that is not UTF-8
  exits 1 with an I/O error; TS decodes it with replacement characters.
- **Whitespace and line terminators.** JavaScript's whitespace (`\s`,
  `trim`) includes U+FEFF but not U+0085; Rust's `White_Space` is the
  reverse. JavaScript's regex `.` stops at `\r`, U+2028 and U+2029; the
  regex crate's stops only at `\n`. The hook-mode subject, the trailer
  parser (trailer and continuation lines, value trims, blank lines), the
  validator's message line count and the `--since` / `--until` date check
  use the JavaScript rules, so they match TS. Rust's rules still apply to
  parsing git output (`GitClient`, author dates, splitting the body from
  the trailers), `path:line` arguments, interactive prompt answers, the
  empty-intent check in `lore commit` and the bodies `lore squash` merges,
  so those code points are treated differently there.
- **Unparsable git output.** A `git blame` line number that is not numeric
  skips that line (TS kept `NaN`), and a non-numeric `rev-list --count` is a
  git error, exit 2 (TS reported a `NaN` drift count).
- **Git output size.** No cap; TS fails with a git error once a git command
  writes more than 10 MB to stdout.
- **Failing path queries.** `context`, `constraints`, `rejected`,
  `directives` and `tested` start their HEAD-wide superseding-atom walk
  before their own query in TS and never await it when that query fails. On
  an unborn HEAD both fail, and Node exits 1 on the unhandled rejection with
  a stack trace. Rust reports the git error through the formatter, exit 2,
  like every other git failure. The parity suite leaves those cases out of
  the unborn-repository fixture.
- **Superseding-atom walk.** Rust runs the walk only once the query has
  found atoms (TS starts it beside the query and discards it when there are
  none), and runs it after the query instead of concurrently. Output is the
  same; only the number of git processes differs.
- **Batched drift.** `lore stale` counts drift in one `git log` pass like
  TS. TS falls back to per-file counts when that pass exceeds its 256 MB
  output buffer; Rust has no cap, so it only falls back on a git failure.
- **Git failure text.** When git fails with empty stderr, Rust appends the
  exit status (`git log failed: exit status: 128`); TS prints the bare
  prefix (`git log failed: `).

## Status and migration plan

This directory is additive: the npm package in the repository root keeps
shipping unchanged, and both implementations share the same test fixtures in
spirit (the Rust unit tests are a port of `tests/`). The plan is:

1. Ship this port, build it in CI on Linux, macOS and Windows.
2. Publish prebuilt binaries from tags and an npm shim that installs the
   matching binary, so `npm install -g lore-protocol` keeps working.
3. Once a release has been exercised by the hook and by agents, retire the
   TypeScript sources and move `rust/` to the repository root.
