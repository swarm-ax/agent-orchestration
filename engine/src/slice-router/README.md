# Slice router

`routeCommands` decides, per CLI command, whether it runs `native`, on
`node`, or through the `python-bridge`. It is pure: callers pass the parsed
assets, the environment and the probed availability of a parity-green native
target and of the pinned Node (Active LTS, major 26 or later). `wire.ts` connects
it to the CLI (see CLI wiring).

## Settings

| Setting                               | Default  | Override                                                                     |
| ------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| `preferences.runtime.engine`          | `python` | `AO_ENGINE`; an explicit `python` in either wins                             |
| `preferences.runtime.native`          | `true`   | `AO_NATIVE=0`; a stale `AO_NATIVE=1` cannot undo `false`                     |
| `preferences.runtime.slice_overrides` | `{}`     | per command: `native`, `node` or `python`                                    |
| release `node_slices`                 | `[]`     | caller-supplied list of commands whose native build has a compiler gap       |
| `AO_NO_DAEMON`                        | unset    | `1` sets `daemonAllowed: false` (direct execution); the runtime is unchanged |

## Precedence

1. Invalid engine or native settings: `python-bridge` for every command.
2. A command not in `PORTED_COMMANDS`: `python-bridge`.
3. Engine `python`: `python-bridge`.
4. Override `python`, or an invalid override entry or map: `python-bridge`.
5. Native disabled or unavailable, or listed in `node_slices`: `node`.
6. Override `native` or `node`, else `native`.
7. A `node` route without an available Node falls back to `python-bridge`.

A gap in one command moves only that command to Node; the others stay native.
Invalid override entries produce the same removal warnings as the Python dry
run, and valid siblings stay effective.

`resolveSlices` is a direct port of `orch_slice_resolver.resolve_slices`;
`parity.process.test.ts` runs both on the same inputs. The `python` override
value and the bridge fallbacks are router-only, because the Python resolver is
frozen.

## CLI wiring

`main()` (`main.ts`) calls `runPorted` (`wire.ts`) before it starts the Python bridge, for every
command except `hook`. `runPorted` returns the exit code of a command the TypeScript engine handled
(its stdout and stderr are already written) or `undefined`, and `undefined` means run the bridge as
before. It is the only place that reads `assets.yaml` for this: a missing `HOME`, an unreadable or
non-mapping assets file, a lossy argument, a command that is not in `PORTED_COMMANDS`, invalid
runtime settings and the default engine `python` all return `undefined` before any handler module
loads, so a host that sets neither `preferences.runtime.engine` nor `AO_ENGINE` runs exactly what
it ran before. `AO_ENGINE=ts` or `hybrid` (or the assets preference) opts in; an explicit `python`
in either place wins.

| Entry                           | Runner                             | Commands            | Hosting                       |
| ------------------------------- | ---------------------------------- | ------------------- | ----------------------------- |
| `cli.ts` (`orch` on Node)       | `wire-node.ts` `runNodePorted`     | Slice A and Slice C | `native: false`, `node: true` |
| `native.ts` (the native binary) | `wire-native.ts` `runNativePorted` | Slice A only        | `native: true`, `node: false` |

Both runners load the handlers lazily, after the settings opt in. A Slice C command in the native
binary defers to the Python bridge: the dispatcher is not in that executable, because scriptc 0.5.2
cannot compile these sites yet (each blocks `scriptc coverage --fail-on divergences`):

- `spawnSync` with a file descriptor in `stdio` for the flock helper: `commands/ledger/store.ts`,
  `commands/ops/turn-python.ts`, `plan-catalog/lock.ts` (SC2020);
- `JSON.parse` reviver with source text: `commands/board/read.ts` (SC2020);
- `Buffer.at`: `commands/ops/usage-store.ts` (SC2020);
- `.join()` of bigint and string arrays: `plan-catalog/files.ts` (SC1090);
- dynamic keyed reads of a typed record: `commands/ops/operator-turn.ts` (SC1090).

Closing a site and adding its command to `wire-native.ts` is one small change. A compile gap in
one command never moves the others: in the Node source all of Slice C stays on Node, and a command
the native binary lacks runs on the Python bridge.

## Slice A dispatcher

`dispatchSliceA(command, argv, ctx)` (`slice-a.ts`) runs the ported `classify`,
`surface`, `policy`, `select`, `defer`, `escalate`, `dispatch-check` and
`launch` commands behind `routeCommand`. It returns `{ status: "handled",
exitCode, stdout, stderr }` or `{ status: "defer", reason }`; `defer` means
run the Python command. A command routed to `python-bridge` defers before any
TypeScript handler runs, so the default `python` engine changes nothing. It
also defers when it cannot resolve the assets path (no `HOME` and no
`AGENT_ORCHESTRATION_ASSETS`) or the git checkout root, for an unknown
command, and when a handler throws. Callers may pass `assetsPath`, `repoRoot`
and `home`; otherwise `core` and `git rev-parse --show-toplevel` supply them.
`slice-a.process.test.ts` runs every command against the real `orch.py`.

## Slice C dispatcher

`dispatchSliceC(command, argv, ctx)` (`slice-c.ts`) has the Slice A contract for the 20 plan,
ledger, board, retro and ops commands: `plan`, `item`, `decide`, `pause`, `resume`, `plan-check`,
`log`, `history`, `report`, `ledger-check`, `handback`, `digest`, `board`, `tick`, `snapshot`,
`retro-check`, `backlog`, `usage`, `check` and `operator-turn`. It returns `{ status: "handled",
exitCode, stdout, stderr }` or `{ status: "defer", reason }`, and `defer` means run `orch.py`.

- The router decides first. A command routed to `python-bridge` (the default `engine: python`, a
  `python` override, unavailable Node) defers before any TypeScript handler runs and writes
  nothing. `router.ts` stays pure; the 20 commands only join `PORTED_COMMANDS`.
- Exactly one handler runs per call and its result is returned as it is. A `handled` result with
  exit code 1 after a write (a failed append, a failed lease commit) is final: it is never retried,
  never turned into a `defer` and never followed by a fallback handler. The handlers already chain
  their own halves (`commands/ledger` runs the `commands-ledger` refusals before `log` writes, and
  `commands/plans` hands a plan that is not there to `commands-plans`), so nothing is chained here.
- It defers, without running a handler, for a command that is not in `HANDLERS` (own property
  check, so `constructor` or `__proto__` never match), when no assets path resolves (no `HOME` and
  no `AGENT_ORCHESTRATION_ASSETS`, for all 20 commands), when git cannot give the checkout root
  (`plan`, `item`, `decide`, `pause`, `resume` only; `repoRoot` skips it) and, for the ledger
  commands, when the skill version is unknown. A handler or context that throws also defers.
- `ctx` is the Slice A context plus `skillVersion`, the `metadata.version` stamped on ledger rows
  (default: the checkout's `SKILL.md`). `home` reaches only the plan and board commands (as given,
  empty when unknown: they defer wherever they would print a path relative to it); ops reads `HOME`
  from `route.env` itself, and an explicit `assetsPath` reaches it as `AGENT_ORCHESTRATION_ASSETS`
  (an `--assets` flag still wins). A `log` row without `--now` defers unless `route.env.TZ` equals
  this process's `TZ` (unset and empty differ). `pause`, `resume` and `plan reopen` look for
  `python3` on the absolute entries of `route.env.PATH` and the board asks git with `route.env`;
  the plan lock helper in `plan-catalog/lock.ts` still resolves `python3` from this process's PATH.

### Slice C coverage

Four classes. `full parity (mutating)` and `full parity (read-only)` mean the listed form, under
the listed conditions, is decided in TypeScript and matches `orch.py` on exit code, stdout, stderr
and the whole file tree (type, mode, bytes). `refusal-only / empty-sandbox` means TypeScript decides
only the refusals, usage errors and empty views that `orch.py` prints when the sandbox has no
assets file, plans folder, ledger or repository policy for that command; it never writes.
`defer` means `orch.py` runs. Every form or flag not named in a table defers: no command is ported
as a whole. The last column names the cases of `slice-c.process.test.ts`, which replays each one
through `dispatchSliceC` next to the real `orch.py` (`ORCH_BIN`, else the checkout's).

#### Plans

| Command and form                                                                       | Class                        | Conditions, and what defers                                                                                                                                                                                                                                                        | Process cases                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan-check <plan> [--full]`                                                           | full parity (read-only)      | printable-ASCII plan, absolute `home`; an unreadable plan is the refusal. Defers: `--multi-item`, `--max-lines`, `--max-kb`, `--plans-dir`, `--assets`, any other flag, non-ASCII plans, Items rows the oracle warns about                                                         | `plan-check reads a plan`, `--full`, `of a missing plan`, `--max-lines`                                                                                                                              |
| `pause --plan P --reason R`, `resume --plan P` (whole-plan hold)                       | full parity (mutating)       | existing plan with a Current state section, bare or relative plain path, no assets file, plans folder or ledger beside it, no child threads (a Current state table row that mentions a thread, or `<plan>.threads.json`). Defers: `--item`, `--ref`, `--plans-dir`, any other flag | `pause`, `resume`, `pause then resume`, `engine hybrid with a node slice`, `pause of one item`, `pause of one item of a missing plan`, `pause of a plan with child threads`, `pause beside a ledger` |
| `pause --plan P --reason R`, `resume --plan P` of a plan that does not exist           | refusal-only / empty-sandbox | no assets file, plans folder or ledger; exit 1 with the plan path echoed. Defers: `--item`, `--ref`, `--plans-dir` even here                                                                                                                                                       | `pause of a plan that is not there`, `resume of a plan that is not there`                                                                                                                            |
| `plan reopen <plan>`                                                                   | full parity (mutating)       | as `pause`, and no `AGENTS.md` or `.agents/orchestration.md` at the checkout root (found with git, so a subdirectory sees them); drops the `orch:closed` marker                                                                                                                    | `plan reopen`, `plan reopen in a git subdirectory`, `plan reopen under a checkout policy`                                                                                                            |
| `plan reopen <missing>`, `plan close <missing> --note N` (and their argument refusals) | refusal-only / empty-sandbox | plan is a bare name that is absent; no assets, plans folder or ledger                                                                                                                                                                                                              | `plan reopen of a plan that is not there`, `plan close of a plan that is not there`                                                                                                                  |
| `plan close <existing plan>`                                                           | defer to `orch.py`           | writes the Items table and the evidence ledger                                                                                                                                                                                                                                     | `plan close`                                                                                                                                                                                         |
| `item <plan> <item>`                                                                   | refusal-only / empty-sandbox | plan absent: the refusals for a missing or invalid item and for an unreadable plan. Defers: an existing plan and the `lifecycle`, `sync`, `handoff`, `ready` modes (every real update)                                                                                             | `item of a plan that is not there`, `item on a plan`, `item lifecycle mode`                                                                                                                          |
| `decide <plan> <item> [--reject]`                                                      | refusal-only / empty-sandbox | plan absent, invalid item ID, `--reject`, empty decision. Defers: a recorded decision (a gate and a ledger row), an existing plan                                                                                                                                                  | `decide --reject of a plan that is not there`, `decide on a plan`, `decide that records a decision`                                                                                                  |

#### Ledger

| Command and form                                                                                                                                                                                       | Class                        | Conditions, and what defers                                                                                                                                                                                                                                | Process cases                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `log --event select`, `log --event complete` (no `--ref`)                                                                                                                                              | full parity (mutating)       | appends one row to the plain `ledger.jsonl` beside an absent assets file; host identity file present; no rotation or split layout; plain `--repo`; a failure class given for `failed`/`quota`/`stall`; an implementer role records the checkout HEAD (git) | `log --event select`, `log --event select then complete`, `log --event select by an implementer outside a checkout`, `log --event select by an implementer in a checkout` |
| `log` refusals: `--event friction`, `retro`, `revert` without their required flags; `--repo-dir` of a missing checkout; `--handback` with select or complete                                           | refusal-only / empty-sandbox | the read-first flags only (`--event --ref --note --repo --repo-dir --role --handback`); nothing is written                                                                                                                                                 | `log --handback with select`, `log --event friction without its flags`, `log --event retro without --repo`                                                                |
| `log --ref`, `log --event friction`/`retro`/`revert` with their flags, `log --handback` with selection flags                                                                                           | defer to `orch.py`           | `friction` writes the ledger and the friction store; `retro` and `revert` read it; `--ref` anchors on an existing selection                                                                                                                                | `log --ref`, `log --event friction`, `log --event retro`, `log --event revert`, `log --handback with real flags`                                                          |
| `history` (empty listing, unknown `--ref`, flag-combination refusals for `--all`, `--check`, `--quality-events`, `--no-quality-events`, `--complexity`/`--risk`, `--since`/`--repo`, `--hide-amounts`) | refusal-only / empty-sandbox | no assets file, plans folder or ledger. Defers: any ledger, assets or plans on disk, every view that reads rows (usage, models, gates, compare, context, JSON) and any flag not listed                                                                     | `history of an empty ledger`, `history of an unknown ref`, `history --all`, `history with rows`                                                                           |
| `report` without `--event` and `--kind` (usage error)                                                                                                                                                  | refusal-only / empty-sandbox | argparse's required-flag error; with both flags a report appends to the ledger, so it defers                                                                                                                                                               | `report without its flags`, `report`                                                                                                                                      |
| `ledger-check` (no flags)                                                                                                                                                                              | refusal-only / empty-sandbox | `ok: no ledger gaps found` on a sandbox without assets, plans or ledger. Defers: any flag (repair, migration, scoping) and any real row                                                                                                                    | `ledger-check of an empty ledger`, `ledger-check with rows`                                                                                                               |
| `handback --ref R --query errors\|summary` with no receipt; flag refusals; a `--report` file that is not there                                                                                         | refusal-only / empty-sandbox | no assets, plans or ledger. Defers: a `--report` file that exists (reading, classifying or recording it)                                                                                                                                                   | `handback --query without a receipt`, `handback of a report`                                                                                                              |
| `digest --from codex\|t3`: source-flag refusal, a source file that is not there                                                                                                                        | refusal-only / empty-sandbox | no assets, plans or ledger. Defers: a source that is present, unreadable or defaulted                                                                                                                                                                      | `digest of a missing input`, `digest with the wrong source flags`, `digest of a present input`                                                                            |

#### Board

| Command and form                                                                                                                     | Class                        | Conditions, and what defers                                                                                                                                                                                                       | Process cases                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot --from t3 LISTING... --out FILE`                                                                                           | full parity (mutating)       | quiet host (no assets file, plans folder, ledger, worktree summary or repository policy); printable-ASCII listings; the file is written atomically (mode 0600)                                                                    | `snapshot --from t3 --out`                                                                                                                                     |
| `snapshot --from t3 LISTING...` (to stdout)                                                                                          | full parity (read-only)      | as above                                                                                                                                                                                                                          | `snapshot --from t3 prints`                                                                                                                                    |
| `snapshot` argument refusals (no listing, no `--from`)                                                                               | refusal-only / empty-sandbox | quiet host                                                                                                                                                                                                                        | `snapshot without a listing`                                                                                                                                   |
| `snapshot --from codex ...`                                                                                                          | defer to `orch.py`           | Codex rollouts need the harness adapter                                                                                                                                                                                           | `snapshot --from codex`                                                                                                                                        |
| `board` (`--mine`, `--plans-dir`, `--nudge`, `--all`, `--publish` refusals; no plans folder)                                         | refusal-only / empty-sandbox | quiet host; prints `board: 0 plan(s)...` and `no plans folder`. Defers: a plans folder that exists, `--publish` without `--nudge`, any other flag (`--json`, `--models`, version acknowledgement, forge or ledger reconciliation) | `board without a plans folder`, `board --all without --models`, `board --nudge with --publish`, `board with a plans folder`, `board --publish`, `board --json` |
| `tick <snapshot>`, `tick --snapshot FILE`, `tick --from t3 LISTING...`: argument refusals, unreadable inputs, a missing plans folder | refusal-only / empty-sandbox | quiet host. Defers: a plans folder that exists (the oracle locks it and writes the tick state) and every readable snapshot that would be evaluated                                                                                | `tick of a missing snapshot`, `tick of a listing without a plans folder`, `tick with a plans folder`                                                           |

#### Retro

| Command and form                                                                                        | Class                        | Conditions, and what defers                                                                                                                                                                                                                                                 | Process cases                                                                                                        |
| ------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `retro-check` without `--repo` (usage error, exit 2), mode refusals, the empty-ledger report            | refusal-only / empty-sandbox | no assets, ledger, plans, git or checkout policy. Defers: `--dispatch` and `--file` (reservations and dispatches write the ledger), `--owner-approved` with `--dispatch`, every flag outside its spec (`--upstream`, `--landing-lane`, `--full`, `--help`), any real ledger | `retro-check without --repo`, `retro-check of an empty ledger`, `retro-check mode refusal`, `retro-check --upstream` |
| `backlog` without `--repo` (usage error, exit 2), the empty ranking, `--plan` for a plan that is absent | refusal-only / empty-sandbox | as above. Defers: a plan file in the working directory, other flags, any real plan or ledger                                                                                                                                                                                | `backlog without --repo`, `backlog of an empty sandbox`, `backlog of a plan that is absent`, `backlog with a ledger` |

#### Ops

| Command and form                                                            | Class                        | Conditions, and what defers                                                                                                                                                                                                                                                                                                                                                                                                     | Process cases                                                                                                                                |
| --------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator-turn acquire`, `renew`, `release`, `break`                        | full parity (mutating)       | `python3` with `flock` on `PATH`; `--now` absent or `YYYY-MM-DDTHH:MM:SS` with `Z` or `±HH:MM`; the token is printed once by `acquire`, read from `--token-file` or `--token`, and never written to a file or to stderr                                                                                                                                                                                                         | `operator-turn acquire, verify, renew, status, release`, `operator-turn break`                                                               |
| `operator-turn status`, `verify`                                            | full parity (read-only)      | as above. Defers: `--json`, other `--now` forms, a lease with fields the port would not rewrite                                                                                                                                                                                                                                                                                                                                 | `operator-turn status of a free turn`, `operator-turn --json`                                                                                |
| `usage --from SOURCE` with telemetry off                                    | full parity (read-only)      | `assets.yaml` absent or readable without `providers` or `harnesses` and without `usage_enabled: true`; no `AGENT_ORCHESTRATION_HARNESS`, `T3CODE_THREAD_ID` or `CODEX_THREAD_ID`. Defers: `--refresh` with `--refresh-from`, any flag outside the spec (`--repo`)                                                                                                                                                               | `usage with telemetry off`, `usage with an assets file that disables telemetry`, `usage --repo`                                              |
| `usage --from manual --run-id ID --role ROLE` with telemetry on             | full parity (mutating)       | `ops/usage.ts`: plain single ledger, host id present, no repository policy, no plan files, `python3` with `flock` on an absolute `PATH` entry, `--now` or the process `TZ`. One `O_APPEND` row; a failure after the first byte exits 1 and never defers. Defers: other sources, `--model`, `--quality`, `--refresh*`, a `--ref` with `://` (Python strips credentials), other ledger layouts or preferences, odd ledger content | `usage with telemetry on without a run identity`, `usage of another source with telemetry on`; parity in `ops/usage-active*.process.test.ts` |
| `check --available @FILE` unreadable, `check --previous-discovery` refusals | refusal-only / empty-sandbox | the refusal text only. Defers: every catalog, assets or lockfile check (the full `check`) and a readable discovery file                                                                                                                                                                                                                                                                                                         | `check of an unreadable --available file`, `full check`                                                                                      |

#### Known gap

`pause`, `resume` and `plan reopen` replace the plan and then fsync its directory
(`plan-catalog/files.ts`, `replaceChecked`). In a plan directory that can be written but not read
(mode `0300`) the fsync throws after the rename, so the handler reports `defer` for a plan that has
already changed and the caller would run `orch.py` on the edited plan. It needs a fix in the plan
catalog, outside this router, and no test pins it.
