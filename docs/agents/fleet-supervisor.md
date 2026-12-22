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
- quiet versus non-quiet.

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
| Plan without `Owner thread` | `orchestrator: unassigned` block for the caller to route | `tick`: an envelope with `recipient: null`. `supervise`: no envelope; the digest lists an `owner-missing` row | The supervisor wakes only owners. An ownerless plan has nobody to wake, so the pulled digest carries it. Both sides still claim the block. |
| Unparsed plan | nothing on stdout | a stderr note and a digest row; no envelope | Neither side wakes anyone. The engine names the plan so that someone repairs it. |
| Clock more than 5 minutes behind the dir's last `observed_at` | evaluates | `supervise` skips that dir until the clock catches up | This keeps observations in order. Python has no counterpart, so the replay does not cover it. |
| Another run holds the dir's operator turn | not applicable | `supervise` skips that dir with a note naming the holder | Only one supervisor runs per plans dir. |

A same-instant rerun under the default caps is not a difference. Both sides
route the blocks the first run held back, and their claims stay equal.

## Measurement at 100 repositories

To rerun the measurement:

```
node engine/src/supervision/fixtures/bench.ts [--runs N] [--tokenizer DIR]
```

The script writes the seeded fleet into a temporary home. It reports two
things:

- each output's UTF-8 bytes, the digest's own `ceil(bytes / 3)` estimate and,
  with `DIR`, a byte-level BPE count;
- median latencies.

`DIR` holds a GPT-2-style tokenizer: `vocab.json`, `merges.txt`, and a
`tokenizer.json` with `pre_pattern`. The numbers below used the open-weight
Qwen 4 tokenizer files. The bench counts them with its own merge loop; that loop
was checked on sample strings, not token by token against the reference
library. The model that reads the digest may tokenize differently.

The fleet has 100 repositories, 100 plans and 200 items (seed 615). The figures
are for its busiest tick: 2026-12-21T23:59:00Z, with 136 alerts.

| Output | Bytes | bytes/3 | BPE tokens | bytes/3 ÷ BPE |
| --- | --- | --- | --- | --- |
| `supervise digest` (default top_k 20) | 5620 | 1874 | 2332 | 0.80 |
| `supervise digest --full` | 11978 | 3993 | 4955 | 0.81 |
| synthetic worst case (8000 rows), top_k 50 | 11950 | 3984 | 4693 | 0.85 |
| synthetic worst case, `--full` | 11950 | 3984 | 4693 | 0.85 |
| `supervise digest`, every thread running | 971 | 324 | 344 | 0.94 |
| `orch.py tick` output (the per-block text an LLM routine read) | 65268 | 21756 | 18428 | 1.18 |
| `orch.py board --json`, first 16 KB page | 16293 | 5431 | 5196 | 1.05 |

The last two outputs embed the run's temporary plans path, so their BPE counts
vary by about 1 % between runs.

What the table shows:

- At the default top_k the digest is about 2.3k tokens, under the 4k bound. It
  is about an eighth of the tick text that the LLM routine read and routed.
- On a quiet tick `supervise` prints nothing and appends no envelope, so it
  needs no send. A quiet hour needs no LLM turn at all only once both gaps
  under [Cutover](#cutover-from-an-llm-driven-tick) are closed.
- `bytes / 3` undercounts digest JSON by 15–20 % under this tokenizer. The
  pre-tokenizer makes every digit its own token, and the digest is dense in
  timestamps, ranks and counts.
- `--full` and the 8000-row worst case fill the 4000-token budget by the
  estimate, and measure 4.7k–5.0k BPE tokens. The budget bounds the estimate,
  not one model's count.
- This slice changes no estimator. A follow-up decides whether to apply a
  margin or a lower cap.

Median wall time of 7 runs. The machine had 32 logical CPUs and ran Linux x64,
Node 24 and Python 3.14. Repeated runs on it varied by about 15 %.

Runs marked quiet deliver nothing. Under the default caps, a rerun at the same
instant still routes the blocks that an earlier run held back. The bench
therefore reruns `supervise` and `orch.py tick` until a call delivers nothing
(both did from their third pass), and it fails if any timed quiet run delivers.

| Run | Median ms |
| --- | --- |
| `node -e 0` (start-up floor) | 15 |
| plan index, cold rebuild (in process) | 7 |
| plan index, warm (in process) | 2 |
| `supervise` (warm index, quiet) | 96 |
| `supervise digest` | 94 |
| `orch.py tick` (quiet) | 76 |
| `orch.py board --json` | 87 |

Most of each process run is start-up and module loading. A single `supervise`
run is not faster than `orch.py tick`. The saving is on the LLM side: the
routine stops reading and routing the tick text, and it sends nothing on a
quiet hour.

## Cutover from an LLM-driven tick

This is the generic route. Keep the existing `assets.yaml` values: plans dirs,
`tick.stall_minutes` and its per-work-type bounds, and the caps.

Two gaps decide who drives the supervisor:

- **Delivery.** A run prints each envelope it claims once, on stdout. It also
  appends the envelope to the dir's `.supervision.envelopes.jsonl`. No command
  reads that outbox yet; a route adapter is future work. A run whose stdout
  nobody forwards, such as a timer run, leaves its envelopes in the outbox and
  the scheduler log only.
- **Snapshot.** Some harnesses list conversations only through a tool call
  inside an LLM turn. There, that turn is the only producer of fresh snapshots.

So, until a route adapter exists, run `supervise` in the turn that forwards its
output. Install the timer only where something forwards the outbox.

1. **Snapshot.** Make the producer write `<plans dir>/.conversations.snapshot.json`;
   see [conversation snapshot](../../skills/agent-orchestration/references/conversation-snapshot.md).
   `tick` and the timer read only that path. The digest calls a snapshot stale
   once it is older than twice `tick.timer_minutes`. Keep the cadence the
   producer can meet: 30 minutes gives an hourly producer a 60-minute window.
2. **Dry run.** The real `assets.yaml` still has the pre-migration values.
   Leave it unchanged until the comparison passes.
   - Copy the plans dir twice, to `<copy-a>` and `<copy-b>`.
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
   stale snapshots appear.
5. **Verify.** On the first runs, check three things:
   - `supervise` exits 0 with no `error:` line;
   - a rerun at the same instant prints nothing new for the blocks it already
     claimed;
   - the digest's `action` is `none: every exception is listed`, or
     `rerun supervise digest --full --after <rank> …` when items were omitted.
6. **Timer**, only where the outbox is forwarded: run
   `entry.ts timer install --scheduler <systemd|launchd|cron>`, read the unit it
   prints, then add `--apply`. Record the scheduler: uninstall takes the same
   `--scheduler`. Without it, each command detects one, and the detection can
   differ between the two runs. For example, systemd is detected only while
   `systemctl --user show-environment` succeeds; otherwise cron is picked.
7. **Roll back.**
   - **Stop now:** export `AO_SUPERVISION=0` where the routine or the timer
     runs. This is the global kill switch. `tick` and `supervise` then exit 0,
     print nothing and write nothing. `supervise digest` prints
     `note: supervision is off (AO_SUPERVISION=0)`.
   - If the timer is installed, run
     `entry.ts timer uninstall --scheduler <same as install> --apply`.
     - Without `--apply` it prints its plan; with no timer installed, that plan
       is `unchanged: <scheduler> timer`.
     - Uninstall looks only at the scheduler it is given or detects. With a
       different scheduler than install, it prints
       `unchanged: <that scheduler> timer`, exits 0 and leaves the installed
       timer in place.
     - So the removal check is mandatory. Run the listing of the scheduler
       used at install:

       | Scheduler | Command | Expected |
       | --- | --- | --- |
       | systemd | `systemctl --user list-timers --all ao-supervision.timer` | `0 timers listed.` |
       | cron | `crontab -l \| grep -E '# ao-supervision-timer$'` | no output |
       | launchd | `launchctl list \| grep io.github.swarm-ax.ao-supervision` | no output |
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
