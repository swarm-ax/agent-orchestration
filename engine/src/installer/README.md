# Native engine installer

`bin/orch` starts the native engine from the host cache. `install` fills that cache from a pinned
manifest, and `collectGarbage` removes old releases. No engine release is published yet, so nothing
calls `install` in production.

## Launcher

`bin/orch` is a POSIX `sh` script. It runs `<cache>/current/orch` when that is a non-empty
executable file with an `orch.verified` marker beside it. Otherwise it prints the reason on stderr
and runs `engine/src/cli.ts` on Node 26+ from the same checkout. It exits 2 on Windows and other
non-POSIX hosts.

| Setting            | Default                                                                                       | Effect                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `AO_BIN_CACHE_DIR` | `${XDG_CACHE_HOME:-$HOME/.cache}/agent-orchestration/bin` (`$HOME/Library/Caches/…` on macOS) | Replaces `<cache>`                                                                                            |
| `AO_BIN_PATH`      | unset                                                                                         | Runs this executable (a path with a `/` and no leading `-`) instead of the cached one, without a marker check |
| `AO_NATIVE`        | on                                                                                            | `0` skips the native binary                                                                                   |
| `AO_ENGINE`        | unset                                                                                         | `node` or `python` skips the native binary; `python` runs `orch.py` when Node is absent                       |
| `AO_OFFLINE`       | unset                                                                                         | `1` forbids downloads                                                                                         |

`AO_ENGINE=node` reaches the TypeScript CLI as `AO_ENGINE=ts`, because the slice router only knows
`python`, `hybrid` and `ts`.

## Cache

```text
<cache>/install.lock.sqlite                     one lock for installs, activation and collection
<cache>/current -> <version>/<target>-<sha12>
<cache>/current.blocked                         `current`, after the host refused to run its binary
<cache>/<version>/<target>-<sha12>/orch
<cache>/<version>/<target>-<sha12>/orch.verified  the pinned SHA-256, written last
```

An install stages the download as `orch.tmp.<uuid>`, checks its size and SHA-256, runs
`orch --self-check` and compares the reported `engine_version` and `source_tree`. It then renames
the file, syncs the directory, writes the marker and moves `current`. A failure returns
`{ status: "fallback", engine, reason, detail, action }` and never activates the rejected binary.
An install that finds the lock held falls back at once with `lock_busy`.

`provenance` in the manifest is only a reference. It is checked when the caller passes
`verifyProvenance`, and a manifest without one is then refused. Otherwise the pinned SHA-256
decides.

Collection keeps the release `current` selects, the 2 most recent others and any release changed in
the last 24 hours. It deletes `orch.tmp.*` files older than 1 hour. It ignores releases that are
links or contain files the installer does not write. The caller must hold the install lock.
