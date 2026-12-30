# Batching, durable state, and supervision loop

Reach this file when coordinating multiple work items, acting on a child's completion or blocker, refreshing a large orchestrator context, supervising non-notifying children, deferring work after a user hold or a `defer`/`select` hold, retrying a failed child, or replacing one.

## Control plane and data plane

Keep the coordinator in the **control plane** (planning, selection, batching, supervision, review routing) and delegate **data plane** edits to workers. As a heuristic guideline (advisory, not an enforced CLI gate), keep inline micro-work in the coordinator only when every bound holds: `<= 2` files, `<= 30 LOC`, `risk: low`, no PR loop, and `< 45%` context. Outside those bounds, delegate to a worker. Low- and medium-risk coordinator edits default to `warn` rather than `hold`.

*Done when*: coordinator edits stay inside the inline micro-work bounds or dispatch to a worker.

## Conflict-aware batching

Follow the backlog order unless an owner decision or deadline changes the sequence. Before launching items in parallel, compare each item's expected target paths, modules, schemas, lockfiles, and shared entrypoints:

1. **Detect overlap**: when repo policy (`references/repo-policy.md`) or repo scripts provide overlap tooling, run that tool; otherwise compare target paths and coupled modules directly.
2. **Partition into batches**:
   - **Independent items** (disjoint target areas) run in parallel in the current batch, by default at most two children per quota pool at once (a user or repo instruction may change the cap) so one batch does not drain a pool; place the rest on other pools or in the next batch. Treat a full pool as a batch cap rather than a quota wait: run `scripts/orch defer --ref <item> --pool-busy <pool>=<n> --pool-cap <cap>` with the selection arguments — it queues when `select`'s pool is at cap and no free pool gives an equally good pick — and follow its `action:` line.
   - **Overlapping items** (touching the same files or coupled module) run sequentially across ordered batches. Keep dependent items queued in durable state and launch each one only after the earlier item lands (or its branch becomes the dependent item's base).
   - **Instance cap**. Set `providers[].max_concurrent` in assets to apply one cap across the instance's quota groups. Share the ledger across coordinators. Use the same `--repo NAME`, `--ref`, and role on `select`, `defer`, or `exhaust` as on the selection receipt. The default repo is the checkout’s ledger identity. The cap applies to `select`, `defer`, and `exhaust`. Capacity for `launch` and `escalate` is caller-managed. Slots count for 24 hours or until completion. After confirming a child stopped, use its printed completion command, or run `defer --user-hold` for a user hold. Before any child retry or replacement, rerun `select` and log the new selection. Concurrent selections can race before their receipts are logged.

*Done when*: every item sits in a batch, overlapping items are ordered across batches, each batch's independent items stay within the pool cap, and items whose `select` pool is at cap with no equally good free pool are queued for the next batch via `defer --pool-busy`.

### External waits

Keep the lane open while CI runs, a merge is queued, or an already-dispatched review is pending.
Before going idle, dispatch the next ready independent item if quota capacity is available.
If an item depends on the merge or review, record the prerequisite's item ID under `After`
in the Items table. Use `scripts/orch item <plan> <dependent-id> --after <prerequisite-ids>`
with the full comma-separated list. `item ready` and supervision exclude the dependent item until its prerequisites are done.

*Done when*: prerequisites are recorded and ready independent work is dispatched within available capacity.

## Owner pause

Use `scripts/orch pause --plan <plan> --reason <reason>` when the owner asks to stop work until they explicitly release it. Scope the pause to the item or ref if the owner singled one out. Follow its cancellation action and verify the child and wakeup states through the harness and scheduler. At any wakeup, check the same plan and ref through `select` before continuing. Run `scripts/orch resume --plan <plan>` with the original scope only when the owner releases it.

*Done when*: the pause is recorded and the listed cancellations are confirmed, or the owner's release is recorded for the specified scope.

## Deferred launch

To record a hold or resume follow-up from `select`, pass `--ref <item>` or `--run-id <id>`. Use `--ref` to scope the entry to the item.

1. Run `scripts/orch defer` and follow its `action:` line. For an owner wait with a defined retry condition, pass `--user-hold`, `--ref`, and any known `--needs` and `--after` values.
2. When the harness supports delayed scheduling (`Scheduled resume` in `references/harnesses.md`), schedule a one-shot wakeup at `reset_or_renews + 2m` to launch the batch; otherwise report the renewal timestamp to the user. Remove it with `delete_scheduled_task` on T3 Code; elsewhere removal is unverified (see [Harness matrix](harnesses.md#harness-matrix)).
3. [Clear the follow-up](fallbacks.md#follow-up-kinds-and-due-rule) once the batch launches.

**Managed batch**. Give `select` or `defer` the managed `--plan <file>` and `--ref <item-id>`. Follow the selector's wakeup and apply the same selection and capacity gates to each listed independent item in this turn. Mark held Items blocked until the saved follow-up permits a retry. Use `item ready <plan>` to resume after an interruption.

**Short quota reset (`queue only this step`)**: use the printed retry time and the recorded `resume` entry for this step's `--ref`. Keep the other work running. At wakeup, probe again and rerun selection for the step with the same inputs. Without a scheduler, keep it queued for the next supervision tick or report the retry time. Clear the entry when the step starts.

*Done when*: the held item or queued step has a `resume` entry and a retry is scheduled, tracked by the tick, or reported. Clear the entry once the item or step starts.

## Durable orchestration state

Store multi-item batch and staged-run state in a user-local plan file (such as `~/.config/agent-orchestration/plans/<slug>.md`; keep it outside the target repository and public trackers), and keep a short state summary in the orchestrator's own context. This applies whether the children notify or not.

Put the owning conversation ID in the first field of `Current state`:

```markdown
## Current state
- Owner thread: <owning-thread-id>
- Reports to: <coordinator-thread-id>
```

For a child orchestrator, set `Reports to` in its plan to route approval requests from `select`, `defer`, and `escalate` to that coordinator. Use one open plan per owner thread; automatic lookup requires a known current thread and exactly one matching open plan. An explicit `--plan` must belong to the current thread when it is known. Follow the action line's non-blocking default, record the choice in the plan, and hold only irreversible or outward-facing actions while awaiting the answer. When a child asks what to do next or whether to park work, check its plan and open tracker refs yourself before forwarding the question. Give the child the next authorized action. Route unresolved decisions through [Owner decisions](#owner-decisions). For child-health attribution, set `Reports to`, or record its owner ID in the `Threads` column of an open item in the coordinator's Items table (a done row stops attributing it). Keep the child's PR and issue references in its Items table, including completed rows: references absent from the plan cannot be attributed. Set `Repo: owner/repo` for bare `#N` refs or use qualified refs. When child-health advice appears on the board or tick, read the child's thread and plan and send a concrete reprioritisation before the owner needs to ask. Configure `preferences.supervision.child_health` with `window_hours` (24), `cap_closures` (2), `repeat_friction` (2), and `escalations` (2), or set it to `off`.

**Pace and peers.** The coordinator owns each child's pace: check its rounds, caps, and repeated friction, and act before the owner has to ask. A peer coordinator is not a child. Launching it for one item does not make it a child, so close that row and keep `Reports to` out of its plan. Child health then stops reporting it, and you coordinate with it as an equal.

**Architecture before patches.** When child health reports repeated cap closures in one area, stop patching that path. Open or route to a redesign epic and put further fixes in its layers. Keep an old-path fix only for a security leak or a P1 landing blocker; make it minimal and add the regression case from the incident as a test.

Carry everything required to resume cold after context compaction or a new session:

1. **Provider quota snapshot**: current status, `used_percent`, and `resets_at` from `scripts/orch probe`.
2. **Batch-relevant preferences**: active `assets.yaml` settings (`ui_fallback`, `below_tier`, `new_conversations`, `design_checkpoints`, `evidence`), repo policy lines (`references/repo-policy.md`), and user instructions for the batch.
3. **Open children**: each active child's ID/link, role, `provider / model @ effort`, target paths, worktree, branch, `scope` inputs (base ref, size budget, `--expect` globs), status, and Phase 2 model and check time when staged (`references/fallbacks.md`).
4. **Approved checkpoints**: concrete design or scope decisions the user already approved (`references/verification.md`), so resumed sessions reuse the recorded approval directly.
5. **Remaining batches**: ordered pending batches with their conflict dependencies and briefs, or the user-local plan file path holding them.
6. **Supervision handles**: `OWNER_LANGUAGE`, orchestrator thread ID, schedule ID, `coordination` score, discovery scope, and the run decisions and replay outcomes in [quota recovery](orchestrator.md#quota-recovery-from-a-tick).
7. **Self-healing rule**: put the literal line *"If the plan file is missing, rebuild it from this summary before continuing."* at the top of the plan file and in the orchestrator's own state summary.
8. **Items**. Keep the [Items table](#items-table) and its adjacent dispatch receipts with the plan.
9. **Recovery fields**. Record `Verified head` (full commit SHA), `Phase`, `Remaining checks`, `Approvals`, `Blockers`, `Owner decisions`, `Artifacts`, and `Skills` as labeled fields in `Current state`. Use repo-relative artifact paths.

Refresh durable state whenever a batch launches, a child switches models, completes, or lands, quota state changes, or a checkpoint is approved. After each refresh, run `scripts/orch plan-check <plan>` and follow its `action:` line.

*Done when*: the plan file's `Current state` and the state summary carry the listed state, refreshed at the latest launch, switch, completion, landing, quota change, or checkpoint approval, and `plan-check` prints `action: ok`.

**Cold start**. Run `scripts/orch item handoff <plan>` and follow its `action:` line. For a managed batch, use the launch header's checked command, or pass `--multi-item` with the board's plan root. The brief stays local and redacts secret-like values.

### Items table

Create or edit rows with `scripts/orch item <plan> <id-or-title>` and follow its `action:` line. Use `--owner-thread <id>` when the harness cannot infer the owner. Capture worker changes through [lifecycle events](#completion-notices).

### Owner decisions

Ask the owner for the specific decision that requires their authorization or materially changes the agreed outcome. State the missing decision and keep authorized work moving.

Find the plan path, item ID, and owning thread on the `board` row. When updating another thread’s plan, pass `--source <receiving-thread>` to `scripts/orch item` and use any `decision route:` it prints. Record the answer in the same turn with `scripts/orch decide <plan> <id> "<decision>" --source <receiving-thread>` and follow its `action:` line. Send the generated message to the owning thread even if the plan write fails.

Before repeating a question, run `scripts/orch board --mine <thread>` or use `select --plan <plan> --ref <id>`. On `action: reuse decision`, run the printed command after confirming the answer covers the question. Reuse requires the same item ID and question text, and the answer must be at least as recent as a recorded question timestamp. An earlier-decision note leaves the question open. To dismiss current advice for that question, run `scripts/orch decide --reject <plan> <id>` and follow its `action:` line. Mirrored items are found by shared forge ref or an identical external ref. Set `Repo: owner/repo` for bare issue numbers. A state that explicitly waits for the owner moves to the configured blocked state until the owning thread applies the answer. Other states are preserved.

*Done when*: the answer is recorded on the item and the owning thread has it. If the plan is unwritable, the owning thread has the answer and the request to record it.

### Plan closure

Before declaring a plan complete or idle, check every required tracker ref, including refs on rows marked done and each required ref on a row with multiple refs. Compare the batch-boundary `item sync` evidence with those refs. Check skipped refs directly and report any remaining coverage gap. If work can advance within the plan, give the next action.

When the board flags a finished plan (all items done and owner flags clear for `preferences.board.close_after_days`, default `2`), verify completion across all required refs and run `scripts/orch plan close <plan> --note "<reason>"`. Pass `--outcome dropped` if the unfinished work was dropped. The default `done` marks unfinished rows as completed. Read archived rows with `scripts/orch item <plan> <id> --json`. Run `scripts/orch plan reopen <plan>` to return the plan to the board with its closure notes and row states intact. Update states for any work that resumes. Keep briefs in `plans/briefs/` when organizing a batch.

*Done when*: each plan is closed with completion verified or an authorized drop, or stays open with a next action or a recorded blocker or evidence gap.

### Skill updates

Every release uses **pull-on-turn**: `tools/repo.py release` pushes no `release notice:` lines (a breaking release prints one note saying so). After updating the installed skill, the next `scripts/orch board --mine <thread>` surfaces changes from `.skill-versions.json` while skipping `"No orchestrator-facing changes."`. On an update notice, read the changed references named in the [changelog](changelog.md) and run the printed `scripts/orch board --ack-version` command.

*Done when*: the owner thread acknowledges any pulled update notice.

### Dispatch receipt

Before sending a managed child launch, run `scripts/orch item <plan> <id> --dispatch <step>` and follow `action:`. Choose a stable step ID for this logical launch and pass the printed request ID to the harness. Record the child in the same turn with the same item and step plus `--thread <child-id> --thread-harness <harness>` and the returned `--worker-run <id>` when available. Include [the dispatch check](harnesses.md#verify-dispatch) in that call and follow its action. Pass `--state` for a custom in-progress state. Keep the adjacent `.dispatch.json` with the plan.

On a reconciliation action, recover the child by request ID or replay the same request on a harness that deduplicates it. On other harnesses, confirm no match before retrying. When the harness confirms no child was created and the step should be dropped, repeat the preparation command with `--abandon-dispatch`. Closing an item retires pending receipts and clears them from handoff. A late child ID can still be recorded for a closed item. Use a new step ID for authorized work after a receipt retires.

*Done when*: the receipt and plan record the child, state changes made while dispatch was in flight are preserved, and the verification action is applied.

## Context refresh at batch boundaries

At a batch boundary, refresh on whichever comes first:

- The harness reports that its own context reserve has been reached or warns that its context limit is near.
- The harness warns of compaction.
- Input tokens reach the effective threshold. Run `scripts/orch policy --context-tokens <count> --context-window <size>` and follow its `action:` line. Use `--context-model <catalog-id>` when the catalog supplies the window and `--repo` for another checkout.

**Migration from pre-0.60 assets.** If you copied `refresh_tokens: null` from the old example, use `refresh_tokens: auto` to adopt the provisional default or keep `null` to stay on harness signals.

Early ledger evidence found rework in 51 of 91 measured turns at 75–100% and 46 of 835 below 50%. Revisit after each measured bucket reaches 200 eligible turns ([calibration](https://github.com/osnoser1/agent-orchestration/issues/125)).

To refresh, checkpoint the plan, keep **one pinned chat per repo**, and pick the first tier your harness supports:

1. **T3 Code**: at a batch boundary when any of the three triggers above fires (follow `scripts/orch policy`'s `action:` line for the effective threshold; lower targets such as `45–50%` are user-configured options), call `t3_thread_send(threadId: <this-thread-id>, freshContext: true, mode: "queue", message: <Capsule>)` pointing at the durable plan.
2. **Native hooks**: when the harness has `SessionStart` / `PostCompact` capsule reinjection installed and configured (`#611`), reinject the capsule automatically after `/clear` or compaction.
3. **Command-layer fallback**: on standalone harnesses or `AO_NO_DAEMON=1`, start a fresh context via the harness's mechanism (or follow the new-conversation route in `references/orchestrator.md` when a new conversation is the only way) and reload the capsule printed by `scripts/orch item handoff <plan>`.

*Done when*: the active conversation reloads the durable plan (passing `plan-check`) and capsule in a fresh context (in place on tiers 1–2, or via the harness's new-conversation route on tier 3 when in-place refresh is unavailable).

### Automatic refresh (opt-in)

`AO_CONTEXT_AUTO_REFRESH=on` lets `orch board` and `orch hook stop` request the refresh. It needs T3 Code, `preferences.supervision.snapshot_command`, and `AO_CONTEXT_OWNER_STREAM`: a JSON file of this thread's `t3_thread_read` result, every item from position 0 with full text, written within the last 5 minutes. `AO_CONTEXT_STANDING_FILES` (path-list, optional) adds standing files to the capsule; owner messages older than both 2 hours and the newest of those files are left to them. A refused refresh prints one `action:` line; follow it.

### Target context budget

Planned target (automated enforcement arrives separately): cap context at `min(150_000, floor(0.5 * context_window))` tokens and refresh only at a batch boundary with hysteresis (`>= 25` calls since refresh on providers with a cache-write surcharge such as Anthropic prompt caching; `>= 10` calls on implicit-cache providers such as Gemini or Codex). When no token telemetry exists, fall back deterministically to harness warnings, turn count (`>= 40` turns since refresh), or transcript size (`>= 600_000` bytes). Until enforcement ships, set `context.refresh_tokens` (e.g. `150000`, or half a smaller window) so `scripts/orch policy --context-tokens` applies the target. Hysteresis limits only the token trigger; harness reserve and compaction warnings still refresh.

### Refresh telemetry

When local usage capture is enabled, [link the turns around the refresh](usage.md#refresh-calibration).

## Completion notices

For a final implementer report, run [early handback triage](escalation.md#early-implementer-handback) before applying a completion notice. Bind the turn's run ID in its selection or dispatch receipt so its handback can be attributed unambiguously. Verify the result and any scope or review gates in [verification](verification.md). Apply verified notices and milestones in the same turn.

- **Terminal shortcut**. Run `scripts/orch item <plan> <id> --complete-event <run-id> --thread <worker> --state <state>`. Use the verified plan state and the run ID observed by both delivery routes. Record the run with `--worker-run` in the existing [dispatch acknowledgement](#dispatch-receipt) when the harness exposes it.
- **Structured notices**. Run `scripts/orch item lifecycle <plan> --event-file <json>` or pipe the notice to `--event-file -`. Include `item`, `worker`, `harness`, `run_id`, and `kind` (`terminal` or `milestone`). A terminal notice supplies `state`. A milestone supplies a stable `event_id` and observed `state`, `owner` (the Needs owner cell), `ref`, or `note`. To record a milestone during dispatch, confirm the `request_id` with the harness and include it.
- **Delivery**. Follow `action:` for reservations and reports. Replay after interruption. If a milestone conflicts with a newer edit, reconcile the listed fields and replay that event. A snapshot can still apply its other events.
- **Batch boundary**. Run `scripts/orch item sync <plan> --receipt` and follow `action:`. Use `--apply` to apply the observed forge states to the local plan.

*Done when*: verified events are recorded, listed actions are handled, and the batch boundary has a current `plan receipt:`.

Before relaying a child's environment or "cannot" blocker to the user (a device reserved, a tool missing, no capacity, access denied), check it against the tool or evidence: run the tool's own status or list command, or read the error. When capacity exists or the tool is at fault, steer the child onto the working path instead of relaying the claim.

## Supervision loop

Use supervision for orchestrator quota recovery and children without automatic wakeups (top-level conversations, detached CLI runs, or harnesses without completion notices). Ask children to report milestones as their harness allows ([milestone routing](brief-template.md#milestones-and-handback)).

**All plans**. Run `scripts/orch tick --plans-dir <dir> --snapshot <file>` and follow the `action:` lines. A routine can collect the [conversation snapshot](conversation-snapshot.md) and route each block. To evaluate without an LLM on a timer, use the [local supervisor](#local-supervisor).

**Single plan**. Schedule `scripts/orch tick <slug>.threads.json` for quota replay, signals, review crossings, or rebalancing. Follow its `action:` line and use `preferences.tick.interval_minutes` or the repo’s `Tick.interval_minutes` for cadence. Remove it with `delete_scheduled_task` on T3 Code; elsewhere removal is unverified (see [Harness matrix](harnesses.md#harness-matrix)).

**Managed fallback**. Run `scripts/orch tick --managed` with the single plan snapshot. Use the Items ID as `ref` and include the observed `harness` and `run_id`. After verifying the result through the available harness route, add the observed fields under `verified` (`state` for a closed worker, the milestone fields otherwise) and follow the printed `scripts/orch item lifecycle <plan> --snapshot <file>` action. Use the [terminal shortcut](#completion-notices) when the harness cannot bind the legacy worker's run at dispatch. During quota stops use the bound or unbound route allowed by the [harness matrix](harnesses.md) and reuse the existing quota recovery receipt. Keep the assignment when live resources prevent a switch and resume from that receipt via the allowed route.

**Progress**: set ISO `progress_at` on milestones and when a known wait clears. While awaiting a command, owner approval, or provider reset, set `wait_kind` to `command`, `approval`, or `provider-reset`. Omit it when the wait clears. Set `notifies: true` for harness-native completion delivery and `pending_work: false` for idle threads without work. Use `work_type` (lowercase slug, defaults to `role`) to select an inactivity bound.

**Rebalance**: at each observation and completion, run `scripts/orch rebalance <snapshot>` with effective `current` (`provider:model@effort`) and `can_switch` in the snapshot. Follow `action:`. In `auto`, apply only `move` entries for idle threads and verify the instance afterward. `preferences.rebalance` defaults to `suggest`.
Rebalance ranks pools without task context or history and skips threads covered by an owner pause.

- `action: none`: leave the run quiet. On `wake orchestrator`, send one idempotent message with the crossings. Use the harness's completion or verification flow for stage transitions and completions, including `scripts/orch scope` with the saved inputs when required.
- `action: recover orchestrator quota`: use [quota recovery](orchestrator.md#quota-recovery-from-a-tick) in the tick itself. Retry pending recoveries from the plan on later ticks.
- `action: stop supervision`: remove the schedule with `delete_scheduled_task` on T3 Code; elsewhere removal is unverified (see [Harness matrix](harnesses.md#harness-matrix)).
- **Stall alerts**: report an unchanged stall to the owner once; stay quiet on consecutive ticks until state changes.
- **Board**: run `scripts/orch board --publish <file>` for a local JSON dashboard. Delivery routines run `scripts/orch board --nudge` and follow its closing `action:` line. Use [on-demand supervision](conversation-snapshot.md#refresh-on-demand) for stalled conversations. Readiness uses recorded states and dependencies. See [Board policy](repo-policy.md#board-settings) for opt-in reconciliation and defaults.

*Done when*: each claimed all-plans block reaches its recipient. For a single plan, each crossing wakes or recovers its orchestrator once, and closure or the quiet limit removes its schedule.

### Board JSON

Run `scripts/orch board --json` across repositories. Add `--repo OWNER/REPO` for one repository and `--exceptions` for exception-only reads. Read `data.plans` on each page (16 KB by default). Repeat with the same filters and `--cursor <next_cursor>` until `next_cursor` is null or absent. On a stale-cursor error, restart the scan without `--cursor`.

### Local supervisor

The engine evaluates every plan without an LLM. It wakes only a plan's owning coordinator and never acts on a worker or a PR.

To enable it, include `local` in `preferences.tick.sources` and set `preferences.fleet.supervisor: on`. List the dirs in `fleet.supervisor_plans_dirs`; by default it is the `plans` dir next to `assets.yaml`. Defaults and bounds are in [assets.example.yaml](../assets/assets.example.yaml).

1. **Run**: write the snapshot to `<plans dir>/.conversations.snapshot.json`. In the turn that delivers, run `node engine/src/supervision/entry.ts supervise`. It evaluates each plans dir on its own: one envelope per owner with new crossings in that dir, each also appended to that dir's `.supervision.envelopes.jsonl`. With `preferences.supervision.delivery_command` set, the run delivers the outbox itself (one envelope JSON on stdin; a non-zero exit is retried next run; the receiver drops repeated `id`s). Unset, forward each printed envelope to its `recipient`, keyed by its `id`. A quiet run prints nothing and needs no send.
2. **Pull**: on its own turn, the cross-repository orchestrator runs `entry.ts supervise digest` (narrow it with `--repo OWNER/NAME`) and follows its `action`. A plain read moves each dir's read mark, `.supervision.digest-read.json`, but never past an exception it did not show; a shown exception can be listed as new again until the omitted ones are shown. Reads with `--repo` or `--after` leave the mark unchanged.
3. **Timer**, only where new outbox lines reach someone (`preferences.supervision.delivery_command` with `fleet.supervisor: on`, or your own forwarder): run `entry.ts timer install --scheduler <systemd|launchd|cron>`, read the unit it prints, then rerun it with `--apply`. The unit runs `entry.ts tick` on a period derived from `tick.timer_minutes`; the exact cadence depends on the scheduler, as the dry run shows. To remove it, run `timer uninstall --scheduler <same as install> --apply`, then confirm the removal with that scheduler's own listing, whatever uninstall printed. The timer is gone when that listing (`systemctl --user list-timers --all --full --no-pager ao-supervision.timer`, `crontab -l` or `launchctl list`) exits 0 and no line of its output contains `ao-supervision`; a listing that fails confirms nothing.

*Done when*: each printed envelope has reached its recipient, and the digest's `action` is `none: every exception is listed`.

- **One dir**: `supervise --plans-dir DIR` narrows a run to one dir. With `fleet.supervisor: off`, `entry.ts tick` runs the single-dir local tick.
- **Plans without `Owner thread`**: `supervise` wakes nobody for them. The digest lists them as `owner-missing`.
- **Switches**: `AO_SUPERVISION=0` stops the engine's `tick`, `supervise` and digest; use it to stop now. `scripts/orch tick` ignores it. `AO_FLEET_SUPERVISOR=on|off` overrides only `fleet.supervisor`. With `off`, `tick` still runs the single-dir local tick and sends its envelopes while `tick.sources` includes `local`.
- **Exit codes**:
  - exit 0 with `error:` lines: one per plans dir that failed (its inputs or state files), plus a global one for an argument problem. Follow the repair each line names; the timer keeps running.
  - exit 2: a usage error.
  - exit 1: an invalid `AO_FLEET_SUPERVISOR`, or a bug.

## Failure-mode retries

Run `scripts/orch failure "<error text>" --ref <item> --role <worker role> --repo <item checkout>` and follow its `action:` line. A provider refusal takes precedence over an overlapping known infrastructure signature. Run `scripts/orch log` with the printed `log:` flags to keep the completion tied to the same repo, item, and role. Use a short item label for `--ref`.

**Rate limit**. For per-minute token or request errors, pass `--provider` to use its optional `tpm_limit` when the error reports requested tokens. Follow the recovery steps in `action:`. For a fresh-context resume, carry the checkout, commit, completed steps, evidence, remaining scope, and verification still due.

**Provider refusal**. Pass `--provider`, `--model`, and the effective turn’s `--run-id` to `failure` and follow its `action:` line. Add `--select "<original select arguments>"` for a replacement decision and `--long-running` for a long-running thread. Use the new turn’s provider and run ID for a new refusal.

A reworded brief states the task's real, legitimate purpose plainly, such as a defensive review, an authorized deploy, or the owner's product decision. It describes the same work accurately and never hides or changes what the task does. A long-running thread resumes in a fresh child with a short brief instead of repeating in the blocked thread.

*Done when*: each failed child follows the action and its outcome is logged.

## Confirm stop before replacement

Before a replacement child writes to the same paths or branch as an old child, cancel the old child and confirm it stopped as the Cancel column in `references/harnesses.md` says. This covers every replacement, including the quota flow's new child (`references/harnesses.md` step 3); a quota-stopped child the harness resumes on its own counts as running until cancelled. Launch the replacement only after that confirmation: never run two writers on one checkout.

For a managed dispatch mismatch, remove the stopped child's assignment with `scripts/orch item PLAN ID --thread ID`, repeating `--thread` for each assignment to keep. Pass `--thread ""` to clear the last one. Reserve a new dispatch step for the replacement.

*Done when*: the confirming read shows the old child stopped before the replacement's first write, and a managed dispatch mismatch no longer lists that child's assignment.

## Idempotent child messages

When sending a launch, continuation, steer, or cancel request in a harness that supports idempotency keys (`references/harnesses.md`), derive the key deterministically from the target, action, and the child's last observed turn or message ID (for example `continue-<childId>-<lastTurnId>` or `launch-<batchRef>-<itemSlug>`) so retries for the same observed child state carry the identical key and deduplicate into a single turn.

## PR event waits

Wait for non-queue terminal PR states over an event stream with `swarmready pr-event-filter` instead of polling (`gh >= 2.108.0` for `gh event listen`):

```bash
# Live mode (30m default safety timeout)
swarmready pr-event-filter --pr <pr-url> --until <checks|merged>

# Pipe mode (no default timeout; pass --stdin so stdin is read)
gh event listen --resource <pr-url> --follow --event <types> | swarmready pr-event-filter --stdin --pr <pr-url> --until <checks|merged>
```

`--until` accepts `checks` or `merged` (default `merged`). Use `--head <sha>` to bind the wait to a specific commit, `--timeout <duration>` to override the live-mode `30m` default safety timeout (or add one to pipe mode), and `--json` for structured output (`--help` lists supported options).

**Merge-queue exception.** Queue ejection has no dedicated GitHub CloudEvent. Keep the repository's merge-queue waiter as the temporary bridge only for merge-queue waits until an event covers ejection.

*Done when*: non-queue PR waits consume an event stream through `swarmready pr-event-filter` with a safety timeout, and the repository's merge-queue waiter is used only for merge-queue waits.

## Worktree retirement

After a PR merges, check the [retirement setting](repo-policy.md#worktrees). If retirement is enabled and cleanup remains, run `scripts/orch worktrees --retire --branch <head>` from another checkout. Pass `--adapter github` to verify GitHub PR state.

*Done when*: the checkout is retired or the command gives a reason to keep it, or retirement is disabled.
