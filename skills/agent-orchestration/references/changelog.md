# Orchestrator changelog

## 0.152.0

- Add `orch hook stop` to ask a harness to continue once when a thread ends waiting only on external work while independent ready work remains.
- Run the Node daemon, MCP server, `pipe` and direct `--rpc` in TypeScript by default, with Python for calls that defer. Set `AO_DAEMON_BACKEND=python` or `AO_ENGINE=python` to roll back. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` still apply to each call.
- The opt-in TypeScript RPC worker, daemon and MCP now run supported keyed gate commands with the caller's working directory, environment and file creation permissions. RPC keeps standard input reserved for request frames.
- **`dispatch-check --final-review` under `post_cap_fix_review: once`** is answered without Python: the first binding of the corrected-candidate reservation, its replay, and the holds before and after the verdict ([#618](https://github.com/swarm-ax/agent-orchestration/issues/618)).
- Use captured discovery in orchestration guides and reserve explicit model inputs for the manual route.
- **`orch worktrees` retires through `swarmready` (G10-c, #618):** it is now an engine-only command (no Python fallback), accepts `--path`, and keeps every checkout when the engine or `swarmready` is missing or fails. Under `retire: auto`, `land-check` retires the merged branch's checkout with an installed `swarmready` only, never downloading one or failing the landing.
- Handle worker escalation approval requests for eligible emergency rungs and unrated current rungs in the native engine.
- Handle ISO week dates, capability evidence, Unicode efforts and follow-ups, and additional calibration inputs in the TypeScript outcome engine. Preserve capacity cooldown offsets and report malformed outcome inputs with repair actions.
- File supported local scope labels natively while deferring unmodelled identities without changing state (#618, #3000).
- engine (`plan close`): handle `.forge-states.json` cached open-ref advisories read-only and port the retired `evidence_store` "store cannot act" predicate (no spawn, no lock; defers read-only only when an executable store could run; Part of #618).
- engine (`item lifecycle`): apply single-event verified milestone events natively (unsettled `request_id` dispatch assignment, `asked_at`/`rejected_decisions`, `supervision.report_progress`, replay idempotency/mismatch, done-item refusal, pre-write receipt durability, and `milestone-conflict` gate holds with read-only `#3000` lock/index preflight via `deferOnUnsafeLock` and `precheckStrictGateIndex`; Part of #618).
- `orch.py log` answers more calls natively: managed orchestrator phase refs (one row per event), `--requested`/`--effective` with the mismatch warning, `--surface-rule`, and repository `Ledger` friction defaults without `--repo-dir`; an unsafe writers' or retro lock file goes to Python before anything is made (Part of #618).
- Native `probe` and `probe --capabilities` prune expired approval deadlines with explicit offsets. Capability probes also initialize a missing provider section in existing assets and stamp undated follow-ups for a detected harness. Part of #618.
- Native `surface` records the first conversation approval hold, infers checkout identity, and preserves policy and preference types in gate decisions. Native `hook` answers help and usage directly. Part of #618.
- Native `select` shares one wait budget across the reviews, gates, and ledger writer locks. Contention reports the lock path, holder details when available, and the command to rerun (#618).
- Native escalation validates role inputs, derives blocking findings from local review history, and records a friction signal when the item reaches its escalation cap. Approved routes retain the offer spelling and check configured pools and reviewer independence (Part of #618).
- Preserve ignored role-input notes on every handled escalation answer, including capacity waits and calls with no higher non-emergency rung.
- Extend native `log` handling for implementer and orchestrator handbacks, completion rubrics, service tiers, forge and free-ref reverts, checkout-derived note repositories, `--full`, and custom catalogs in supported cases (part of #618).
- Prepare manual Codex resume payloads and compile brief previews natively when launch can use static offers.
- Document `swarmready pr-event-filter` (live and `--stdin` pipe modes) for event-driven non-queue PR waits and keep the repository's merge-queue waiter scoped to merge-queue waits until ejection has a dedicated CloudEvent.
- Native `dispatch-check` binds matching selections for suffixed GitHub refs while preserving review and identity holds (Part of #618).
- Classify child-completion notices (finished child, failure, `ESCALATE`, quota) as `interrupt` handled in the same turn, and keep small diffs or single cheap checks (~1k tokens) inline while offloading multi-file/multi-thread or large read-only audits.
- Refuse unsafe discovery files natively and report invalid UTF-8 as unreadable during routing (Part of #618).
- Match Python reviewer selection for quota timestamps, catalog spellings and tier floors. Resolve conflicting provider aliases only when a caller uses the name.
- Resolve Git origins and Unicode repository names in native `report`. Refuse unreadable checkout policies and unsafe report locks before recording an event (Part of #618).
- Run `exhaust` natively for worker holds across multiple quota resets, model and group locks, and unknown reset times. Reuse the orchestrator ladder for cross-provider switches, and match Python's capability discovery and resume follow-up handling (#618).
- Resolve follow-up readiness using emergency approvals, harness preferences, and each partition's quota. Rotate gate telemetry past retained ledger segments in the native engine.
- Keep repository-policy refusals at the select command boundary, preserve exhaust quota recording, and send invalid capability probe arguments to stderr.
- Native `select` checks Unicode where it can affect forge owner-decision matching, so plan prose and notes no longer force a Python handoff (Part of #618).
- **`orch worktrees` requires Swarmready Tools 0.18.0 (#618).** Explicit retirement passes `--apply` on Linux and macOS. Automatic post-merge retirement continues to use `--mode auto`.
