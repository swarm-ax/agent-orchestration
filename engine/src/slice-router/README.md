# Slice router

`routeCommands` decides, per CLI command, whether it runs `native`, on
`node`, or through the `python-bridge`. It is pure: callers pass the parsed
assets, the environment and the probed availability of a parity-green native
target and of the pinned Node (Active LTS, major 26 or later). It is not wired
into the CLI yet.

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
