# Fleet supervisor: parity, measurement, cutover

The engine's local tick and fleet supervisor (#615) evaluate every plan
deterministically. They wake only a plan's owning coordinator, and they leave a
bounded exception digest for a cross-repository orchestrator to pull. This page
covers three things:

- how their decisions were checked against `orch.py tick`;
- what they cost at 100 repositories;
- the generic cutover from an LLM-driven hourly tick.

Operators use the
[local supervisor reference](../../skills/agent-orchestration/references/supervision.md#local-supervisor).

## Parity with `orch.py tick`

`engine/src/supervision/supervisor-parity.process.test.ts` runs three
evaluators tick by tick on the same fixtures: live Python `orch.py tick`, the
TS `tick` (one plans dir) and `supervise` (the fleet supervisor over that dir).
Each keeps its own claim state. For every tick they must agree on:

- the recipients;
- the notice kinds per recipient;
- quiet versus non-quiet;
- the claim map each one persists (`days`).

Each Python block must also appear among the TS crossings. The fixtures are:

- **Recorded scenarios** (`fixtures/*.json`): default caps, a harness listing,
  mixed states, prototype-named keys, a quiet hour.
- **Edges**:
  - an owned plan with a failed thread, a stalled thread, an item with no
    thread, a running thread that later hits quota, and a blocked item with
    Needs;
  - a plan without an owner;
  - a plan whose Items table does not parse;
  - a UTC day change.
- **Seeded fleets** of 0, 1, 3, 30 and 100 repositories (`fixtures/fleet.ts`).
  Each holds a quiet stretch, a thread shared by two plans of one owner, an
  ownerless plan, a #498 self-assignment, quota, stalls, recovery and a day
  boundary. They also use 200-character thread IDs.
- **The 30-repository fleet with every tick run twice at the same instant.**

`fleet-parity.process.test.ts` keeps the recordings in `fixtures/fleet/` in
step with live Python. `fleet-replay.test.ts` replays them through the TS
evaluator without Python. It also checks two properties: input order never
changes the result, and a rerun keeps every claim.

### Intended differences

The tests assert these differences, so a change on either side fails them.

| Case | `orch.py tick` | Engine | Why |
| --- | --- | --- | --- |
| The plan's own Owner thread is an item's finished worker (#498) | `finished-unreported` | `self-assigned`: reconcile the item with its next milestone | There is no child result to collect, so asking for one misleads the owner. |
| A T3 thread has raw status `waiting`, `blockedOnThreadWait !== true`, and every pending task has an explicit non-empty string `kind` | omitted (no `waiting_on` field) | snapshot emits `waiting_on: "work"` when any task is `subagent` or has a non-empty `childThreadId`, and `waiting_on: "external"` only when every task is `monitor`; omitted otherwise | Lets later slices distinguish external waits from child work while keeping legacy and no-`kind` snapshots byte-identical. |
| A lane waits only on external events (`waiting_on: "external"`) for 15 minutes (20 for a single open coordinator row) | not emitted (no `waiting_on` field) | non-fleet `tick` only until slice 4 (`supervise-dir.ts` and `digest-dir.ts` do not pass `assets`, so with `preferences.fleet.supervisor: on` it never fires): emits `waiting-external`, one advisory line per `(thread, last_activity_at)` (deduped across days) when ready work exists (matching `item ready`) or the thread has open coordinator rows, no structured plan-level pause or unexpired pending `resume` followup is active, and at least one usable provider is not exhausted | Keeps lanes from idling on monitors/PR watches while independent work is ready; omitted when the harness supplies no explicit `kind` on every task so snapshots stay byte-identical. |
| Plan without `Owner thread` | `orchestrator: unassigned` block for the caller to route | `tick`: an envelope with `recipient: null`. `supervise`: no envelope; the digest lists an `owner-missing` row | The supervisor wakes only owners. An ownerless plan has nobody to wake, so the pulled digest carries it. Both sides still claim the block. |
| Unparsed plan | nothing on stdout | a stderr note and a digest row; no envelope | Neither side wakes anyone. The engine names the plan so that someone repairs it. |
| Clock more than 5 minutes behind the dir's last `observed_at` | evaluates | `supervise` skips that dir until the clock catches up | This keeps observations in order. Python has no counterpart, so the replay does not cover it. |
| Another run holds the dir's operator turn | not applicable | `supervise` skips that dir with a note naming the holder | Only one supervisor runs per plans dir. |

A same-instant rerun under the default caps is not a difference. Both sides
route the blocks the first run held back, and their claims stay equal.

## Measurement at 100 repositories

To rerun the measurement:

```
node engine/src/supervision/fixtures/bench.ts [--runs N]
```

The script writes the seeded fleet into a temporary home. It reports each
output's UTF-8 bytes with the digest's own `ceil(bytes / 3)` estimate, and
median latencies. The estimate approximates tokens from bytes; it is not a
measured token count.

The fleet has 100 repositories, 100 plans and 199 items (seed 615). The figures
are for its busiest tick, 2026-12-21T23:59:00Z, with 136 alerts, except the
first-tick row.

| Output | Bytes | bytes/3 |
| --- | --- | --- |
| `supervise digest` (default top_k 20) | 5620 | 1874 |
| `supervise digest --full` | 11978 | 3993 |
| synthetic worst case (8000 rows), top_k 50 | 11950 | 3984 |
| synthetic worst case, `--full` | 11950 | 3984 |
| `supervise digest`, first tick (2026-12-21T10:00:00Z, one exception) | 716 | 239 |
| `orch.py tick` output (the per-block text an LLM routine read) | 65268 | 21756 |
| `orch.py board --json`, first 16 KB page | 16293 | 5431 |

The two `orch.py` rows are one run on this host; their sizes vary with the
temp path.

What the table shows:

- At the default top_k the digest is about a twelfth of the bytes of that run's
  tick text, which the LLM routine read and routed.
- On a quiet tick `supervise` prints nothing and appends no envelope, so it
  needs no send. A quiet hour needs no LLM turn at all only once both gaps
  under [Cutover](#cutover-from-an-llm-driven-tick) are closed.
- `--full` and the 8000-row worst case fill the 4000 budget by the estimate.
  The budget bounds the estimate, not a model's token count.

Median wall time of 7 runs, on a machine with 32 logical CPUs, Linux x64,
Node 24 and Python 3.14. Latency varies with the machine and its load.

Runs marked quiet deliver nothing. Under the default caps, a rerun at the same
instant still routes the blocks that an earlier run held back. The bench
therefore reruns `supervise` and `orch.py tick` until a call delivers nothing
(both did from their third pass), and it fails if any timed quiet run delivers.

| Run | Median ms |
| --- | --- |
| `node -e 0` (start-up floor) | 12 |
| plan index, cold rebuild (in process) | 6 |
| plan index, warm (in process) | 2 |
| `supervise` (warm index, quiet) | 110 |
| `supervise digest` | 117 |
| `orch.py tick` (quiet) | 90 |
| `orch.py board --json` | 98 |

A single `supervise` run is not faster than `orch.py tick`. The saving is on
the LLM side: the routine stops reading and routing the tick text, and it sends
nothing on a quiet hour.

## Delivery and snapshot commands

Both are keys under `preferences.supervision`, default `null`: an argv list of 1
to 32 non-empty printable strings, never a shell string. The command gets only
`PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR` and `XDG_RUNTIME_DIR`. Failure reasons
never repeat its output.

| Key | Meaning |
| --- | --- |
| `delivery_command` | Gets one envelope JSON on stdin; non-zero exit or 30 s timeout means not delivered |
| `snapshot_command` | Prints the snapshot contract on stdout within 20 s; `takenAt` within 300 s of now |

`orch hook stop` calls `snapshot_command` with `--thread <id>` (8 s deadline); no supervisor tick calls it yet (#1580).

**Single thread.** A caller that only needs one thread runs the same argv with
`--thread <id>` appended. The command prints the same contract with at most that
thread. It fails open: a missing or failed command, a defective document, or no
row for `<id>` reads as "unknown", never as an error for the caller.

**Delivery guarantee: at least once, in order.** A fleet supervisor run drains
the dir's outbox (`.1`, then the current file) under the tick lock.
`.supervision.delivery-cursor.json` advances only after a delivery succeeds. A
failed delivery is retried next run and holds back the envelopes after it. A
crash between the send and the cursor write, or a damaged cursor, sends an
envelope again, so the receiver drops duplicates by the envelope `id`. A fully
delivered `.1` is removed. A line without an envelope `id` is moved to
`.supervision.rejected.jsonl`. A run stops starting deliveries after 60 seconds;
the next run continues.

**Snapshot contract:** `{"schema": 1, "takenAt": <ISO with offset>, "source":
{"kind", "version", "complete": true}, "threads": [{"id", "status",
"updatedAt"?, "parentId"?, "blockedOnWait"?, "waitingForInput"?,
"pendingTasks"?: [{"id", "awaited"?, "kind"?, "childThreadId"?}],
"children"?: [{"id", "status"}]}]}`. A null or absent flag is unknown and reads
as false. `orch hook stop` treats a thread as waiting only on external work
when every pending task has `"kind": "monitor"` and no non-empty
`"childThreadId"`, and every child has a terminal status (`idle`, `completed`,
`failed`, `interrupted`, `cancelled`, `rolled_back`); absent or unknown `kind`
or child `status` stays quiet. This is not the `.conversations.snapshot.json`
format that `tick` reads.

| Code | Meaning |
| --- | --- |
| `snapshot-command-missing`, `snapshot-command-invalid` | The key is unset, or not an argv list |
| `snapshot-timeout`, `snapshot-exit`, `snapshot-output-too-large` | The command missed its deadline, failed, or printed over 8 MiB |
| `snapshot-invalid-json`, `snapshot-invalid-shape`, `snapshot-schema-mismatch` | Stdout does not follow the contract |
| `snapshot-incomplete`, `snapshot-stale` | `complete` is not `true`, or `takenAt` is missing or too far from now |
| `delivery-command-missing`, `delivery-command-invalid` | Envelopes wait; nothing is sent or removed |
| `delivery-timeout`, `delivery-exit`, `delivery-output-too-large` | Not delivered; retried next run |
| `outbox-unreadable`, `outbox-cursor-invalid`, `outbox-bad-line` | A state file is a link, FIFO or over 64 MiB (an unreadable outbox or cursor sends nothing; an unwritable rejected file holds the cursor, so later envelopes are sent again each run until it is repaired); the cursor was damaged; a line was set aside |

## Cutover from an LLM-driven tick

This is the generic route. Keep the existing `assets.yaml` values: plans dirs,
`tick.stall_minutes` and its per-work-type bounds, and the caps.

Two gaps decide who drives the supervisor:

- **Delivery.** A run prints each envelope it claims once, on stdout. It also
  appends the envelope to the dir's `.supervision.envelopes.jsonl`. A supervisor
  run also [delivers that outbox](#delivery-and-snapshot-commands) when
  `preferences.supervision.delivery_command` is set. Without it, a run whose
  stdout nobody forwards, such as a timer run, only appends to the outbox.
  Whether its stdout is kept anywhere else depends on the scheduler; the cron
  entry discards it (`>/dev/null`).
- **Snapshot.** Some harnesses list conversations only through a tool call
  inside an LLM turn. There, that turn is the only producer of fresh snapshots.

So, until a delivery command is configured, run `supervise` in the turn that
forwards its output. Install the timer only where something forwards or delivers
the outbox.

1. **Snapshot.** Make the producer write `<plans dir>/.conversations.snapshot.json`;
   see [conversation snapshot](../../skills/agent-orchestration/references/conversation-snapshot.md).
   `tick` and the timer read only that path. The digest calls a snapshot stale
   once it is older than twice `tick.timer_minutes`. Keep the cadence the
   producer can meet: 30 minutes gives an hourly producer a 60-minute window.
2. **Dry run.** The real `assets.yaml` still has the pre-migration values.
   Leave it unchanged until the comparison passes.
   - Create two empty dirs, `<copy-a>` and `<copy-b>`, and copy only the plan
     files (`*.md`) and the snapshot into each, so no claim state comes along.
   - Copy `assets.yaml` to `<assets-copy>`. In the copy only, set
     `preferences.tick.sources: local` and `preferences.fleet.supervisor: on`.
   - Run both evaluators on the same snapshot:

     ```
     orch.py tick --plans-dir <copy-a> --snapshot <file>
     entry.ts supervise --assets <assets-copy> --plans-dir <copy-b> --snapshot <file>
     ```

   Expected output:
   - `orch.py tick` prints one `orchestrator: <id>` group per recipient. Each
     group holds a `<kind> for <plan>/<item>: …` line per block and ends with
     `action: send these steps to <id>`.
   - `supervise` exits 0. Its stdout has one JSON envelope per owner, with the
     same `<id>` as `recipient` and the same pairs in
     `crossings[].classification` and `plan`/`item`. Its stderr has only
     `note:` lines.
   - The two differ only as listed under
     [Intended differences](#intended-differences).

   On a one-repository fixture with one failed worker, the output was:
   - `orch.py tick`: `orchestrator: own-0`, `failed for p000/I2: …` and
     `action: send these steps to own-0`;
   - `supervise`: `{"recipient":"own-0", …, "crossings":[{"plan":"p000","item":"I2", …, "classification":"failed", …}], …}`.

   Without the copy, `supervise` reads the pre-migration assets file. It then
   exits 0 with empty stdout and
   `note: fleet supervisor is off; use orch.py board --json --exceptions or per-plan tick`,
   while `orch.py tick` still prints the block. That is a setup error, not a
   parity result.
3. **Switch.**
   - Set `tick.sources: local`, `fleet.supervisor: on` and
     `fleet.supervisor_plans_dirs`.
   - In the routine, replace `orch.py tick` and the per-block routing with
     `entry.ts supervise`.
   - Forward each envelope that `supervise` prints to its `recipient`, keyed by
     the envelope's `id`. When it prints nothing, send nothing.
4. **Pull.** The cross-repository orchestrator runs `supervise digest` on its
   own turn. That digest is where plans without an owner, unparsed plans and
   stale snapshots appear. Unparsed plans rank after every other kind, so
   drafts never push a real alert out of `top_k`. Keep review reports and
   briefs outside the plans dirs: every `*.md` file there except `*.log.md` is
   indexed, and one that cannot be read, or whose Items table cannot be parsed
   in full, shows as unparsed.
5. **Verify.** On the first runs, check three things:
   - `supervise` exits 0 with no `error:` line;
   - a rerun at the same instant prints nothing new for the blocks it already
     claimed;
   - the digest's `action` is `none: every exception is listed`, or
     `rerun supervise digest --full --after <rank> …` when items were omitted.
6. **Timer**, only where the outbox is forwarded: run
   `entry.ts timer install --scheduler <systemd|launchd|cron>`, read what it
   prints, then add `--apply`. Pass the same `--scheduler` to
   `timer uninstall`. Without it, each run detects a scheduler, and two runs
   can detect different ones.
7. **Roll back.**
   - **Stop now:** export `AO_SUPERVISION=0` where the routine or the timer
     runs. The engine's `tick` and `supervise` then exit 0, print nothing and
     write nothing, and `supervise digest` prints
     `note: supervision is off (AO_SUPERVISION=0)`. `orch.py tick` ignores it
     and still prints its notices.
   - If the timer is installed, run
     `entry.ts timer uninstall --scheduler <same as install> --apply`.
   - Then confirm the removal with the listing of the scheduler used at
     install, whatever uninstall printed. The timer is gone when the listing
     exits 0 and no line of its output contains `ao-supervision`. A listing
     that fails confirms nothing.

     | Scheduler | Listing |
     | --- | --- |
     | systemd | `systemctl --user list-timers --all --full --no-pager ao-supervision.timer` |
     | cron | `crontab -l` |
     | launchd | `launchctl list` |
   - Set `fleet.supervisor: off`, restore `tick.sources`, and restore the
     previous routine.

   `AO_FLEET_SUPERVISOR=off` overrides only `fleet.supervisor`:
   - `supervise` and `supervise digest` exit 0 with a `fleet supervisor is off`
     note and write nothing.
   - While `tick.sources` includes `local`, `tick` still runs the single-dir
     local tick on the default plans dir. It prints and appends its envelopes,
     so this switch does not stop a timer.

   Python's tick does not read the engine's claims. On the rollback day it may
   route a block the engine already claimed, once.

## Event-driven Stop hook (`orch hook stop`)

`orch hook stop` runs when a harness turn ends. It reads the harness payload on
stdin and prints one JSON line, always exiting 0 (fail-open). Fast exits
(missing `T3CODE_THREAD_ID`, `AO_HOOK_STOP=off`, `snapshot_command` unconfigured,
continuation guard active, error/cancelled/interrupted `terminationReason`, or
Antigravity `fullyIdle === false`) print `{}` without calling the snapshot.

Otherwise it invokes `preferences.supervision.snapshot_command` with
`--thread <id>` (8 s hard budget) and checks every plan owned by the thread
(reading plans directly with `readPlans`, so it never writes
`.supervision.index.json`, and applying each plan file's dispatch receipts via
`reservedItems`/`withReserved`). Coordinator-linked (non-owner) plans currently
answer `{}` and are tracked as a follow-up. When every child has a terminal
status (`idle`, `completed`, `failed`, `interrupted`, `cancelled`,
`rolled_back`), every pending task has `"kind": "monitor"` and no non-empty
`"childThreadId"` (matching `commands/board/listing.ts`), a non-exhausted
provider exists, and independent ready work exists, it asks the harness to
continue once:

- Claude Code and Codex: `{"decision":"block","reason":"Ready work remains: <id>. Continue with it before waiting."}`
- Antigravity: `{"decision":"continue","reason":"Ready work remains: <id>. Continue with it before waiting."}`

The `reason` names only the sanitized first ready item ID—never message text,
paths, or thread IDs. Optional flag `--harness claude|codex|antigravity`
overrides payload-key detection.

### Entry point and support check

`hook stop` is served **only by the native engine executable** (built from a
version newer than `0.151.0` containing this change) or by
`node <repo>/engine/src/native.ts`.

Do **not** install `skills/agent-orchestration/scripts/orch` (the shell
launcher) or `python3 -S orch.py`: `hook` is not in the launcher's `RELEASED`
set, so both hand `hook stop` to Python, which prints `hook probe` usage and
exits `2`—ignoring `stop_hook_active` and `AO_HOOK_STOP=off`. In Claude Code,
exit `2` blocks the Stop hook on every turn.

`<cache>/current/orch` is a moving symlink: after installing another engine
version, calling it directly can start exiting `2` on every Stop. Save this
wrapper script to `~/.local/bin/ao-hook-stop` (`chmod 755 ~/.local/bin/ao-hook-stop`):

```sh
#!/bin/sh
set -u
target="${AO_HOOK_STOP_BIN:-$HOME/.cache/agent-orchestration/bin/current/orch}"
limit="${AO_HOOK_STOP_TIMEOUT_S:-10}"
case "$limit" in ''|0*|*[!0-9]*) limit=10 ;; esac
[ "${#limit}" -le 6 ] || limit=10
[ "${AO_HOOK_STOP:-on}" != off ] || { printf '{}\n'; exit 0; }
b=$(readlink -f -- "$target" 2>/dev/null) || b=$target
[ -n "$b" ] && [ -f "$b" ] && [ -x "$b" ] || { printf '{}\n'; exit 0; }
if command -v timeout >/dev/null 2>&1; then tbin=timeout
elif command -v gtimeout >/dev/null 2>&1; then tbin=gtimeout
else printf '{}\n'; exit 0; fi
end=$(( $(date +%s) + limit ))
rem=$(( end - $(date +%s) ))
[ "$rem" -gt 0 ] || { printf '{}\n'; exit 0; }
"$tbin" -k 1 "$rem" "$b" hook stop --status </dev/null >/dev/null 2>&1 || { printf '{}\n'; exit 0; }
rem=$(( end - $(date +%s) ))
[ "$rem" -gt 0 ] || { printf '{}\n'; exit 0; }
tmp=$(mktemp "${TMPDIR:-/tmp}/ao-hook-stop.XXXXXX" 2>/dev/null) || { printf '{}\n'; exit 0; }
trap 'rm -f -- "$tmp"' EXIT HUP INT TERM
"$tbin" -k 1 "$rem" "$b" hook stop "$@" >"$tmp" 2>/dev/null || { printf '{}\n'; exit 0; }
out=$(cat -- "$tmp" 2>/dev/null) || { printf '{}\n'; exit 0; }
case "$out" in
  '{}') printf '{}\n'; exit 0 ;;
  '{'*'}') ;;
  *) printf '{}\n'; exit 0 ;;
esac
rem=$(( end - $(date +%s) ))
[ "$rem" -gt 0 ] || { printf '{}\n'; exit 0; }
if command -v python3 >/dev/null 2>&1; then
  printf '%s' "$out" | "$tbin" -k 1 "$rem" python3 -S -c 'import json,sys; d=json.load(sys.stdin,parse_constant=lambda _:1/0); assert isinstance(d, dict)' >/dev/null 2>&1 || { printf '{}\n'; exit 0; }
elif command -v node >/dev/null 2>&1; then
  printf '%s' "$out" | "$tbin" -k 1 "$rem" node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if(!d||typeof d!=="object"||Array.isArray(d)) process.exit(1);' >/dev/null 2>&1 || { printf '{}\n'; exit 0; }
else
  printf '{}\n'; exit 0
fi
printf '%s\n' "$out"
exit 0
```

It resolves the target once (so rotating `current` between `--status` and
`hook stop` cannot swap binaries), never interpolates the binary path into
JSON or `sh -c` (safe for spaces and `"`), enforces a joint timeout across
`--status`, `hook stop` (stdout goes to a temp file so a background child
holding stdout open cannot stall capture), and output validation
(`AO_HOOK_STOP_TIMEOUT_S`, default `10` s, requiring `timeout` or
`gtimeout`—GNU coreutils on macOS; plus up to the 1 s `SIGKILL` grace of
`-k 1` when a process ignores `SIGTERM`), falls back to `10` s for empty,
leading-zero, non-decimal, or oversized timeout values, validates that stdout
is a single finite JSON object (via `python3` or `node`), and prints `{}` with exit `0` if `AO_HOOK_STOP=off`, the binary or timeout tool is
missing, `--status` fails, the deadline expires, `hook stop` exits non-zero, or
output is empty or non-JSON. To pin a specific versioned binary (instead of
`current`), edit `target='/abs/path/to/orch'` in the script using single quotes
(escape `'` inside a path as `'\''`), or set `AO_HOOK_STOP_BIN`.

Before installing, run the support check:

```sh
<orch-native> hook stop --status
```

It must exit `0` and print the counter lines (`invocations: ...`). Exit `2`
(from the launcher, Python, or an older native `orch` without `hook stop`)
means `hook stop` is **not supported—do not install**.

### Install snippets

Generate the shell-escaped and JSON-encoded `command` value for your absolute
wrapper path (safe for spaces, single quotes, and double quotes):

```sh
python3 -c 'import json,shlex,sys; w,h=sys.argv[1:3]; print(json.dumps(shlex.quote(w)+" --harness "+h))' "$HOME/.local/bin/ao-hook-stop" claude
```

Replace `claude` with `codex` or `antigravity`, and replace the wrapper path
if installed elsewhere. Paste the full JSON string printed (including its outer
quotes) as the `"command"` value below:

- **Claude Code** (`~/.claude/settings.json` under `hooks.Stop`):

  ```json
  {
    "hooks": {
      "Stop": [
        {
          "hooks": [
            { "type": "command", "command": "<json-encoded-command>" }
          ]
        }
      ]
    }
  }
  ```

- **Codex** (`~/.codex/hooks.json` under `hooks.Stop`):

  ```json
  {
    "hooks": {
      "Stop": [
        {
          "hooks": [
            { "type": "command", "command": "<json-encoded-command>" }
          ]
        }
      ]
    }
  }
  ```

- **Antigravity** (`hooks.json`, inside a named hook definition object):

  ```json
  {
    "orch-stop": {
      "Stop": [
        { "command": "<json-encoded-command>" }
      ]
    }
  }
  ```

### Verify and disable

- **Verify it ran:** `<orch-native> hook stop --status` prints integer counts
  (`invocations`, `fast_exits`, `snapshot_failures`, `continuations_emitted`)
  and `last_invocation_at` (ISO timestamp or `none`), then `internal_errors` and
  `last_error`, without calling the snapshot command. An unexpected exception
  still answers `{}`; it adds one to `internal_errors` and stores only the error
  class in `last_error` (never its message). A nonzero count is a defect to report. Updates are best-effort and serialized with a lock file
  (1 s retry, 5 s stale expiry); counts may miss invocations when a lock timeout
  occurs, the state directory is read-only/unwritable, or the lock path is
  non-regular (for example a directory, symlink, or FIFO).
- **Disable:** remove the hook entry from the harness config, or export
  `AO_HOOK_STOP=off`.

### Verification status

| Harness | Status |
| --- | --- |
| Claude Code | verified under T3 (block-once test in real T3 threads: guard false then true, `T3CODE_THREAD_ID` present, continues once then stops) |
| Codex | NOT verified, requires the user to approve/trust the hook (Codex skips non-managed hooks until trusted; in a real T3 Codex thread the probe logged nothing, which is consistent with that but not confirmed) |
| Antigravity | documented behavior only (decision `continue`, `fullyIdle`, `continuationActive`, `terminationReason`), not verified live |
