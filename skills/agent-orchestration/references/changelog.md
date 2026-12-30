# Orchestrator changelog

## 0.152.2

- Native `dispatch-check` answers without Python for observations and flags it handed over before: `--expected @FILE`, a malformed `--expected`, an unreadable or partial `--observed`, raw Claude and Codex transcripts, empty settings, standard service tiers, `--catalog`, `--pay-per-use-approved`, the checkout's own `--repo-name`, `--role orchestrator` and the review cap without a receipt (Part of #618).
- Add strict small-grammar Codex TOML reader (`engine/src/commands/assets/probe-toml.ts`) and wire it into `hasFastTierDefault` in `probe-accounts.ts` (part of #3237).
- Defer any assignment directly under `[profiles]`, record implicit ancestor header prefixes in `definedTables` to catch overwrites, and trim only ASCII space and tab so non-ASCII whitespace defers cleanly to Python.
- `probe` answers natively when Codex or Claude settings default to a fast tier: it prints the restore action or note, weighs `approved_fast` grants (deadline, `ultrafast`, `min_headroom`) and keeps an expired grant while the settings file is still fast.
- `probe` reads the bundled catalog without `--catalog`, so standard tiers such as `flex` need no restore, and it skips a Codex config with an impossible date such as `0000-01-01`, as Python does.
- `dispatch-check` now handles flag-based `--expected` observations natively in TypeScript (including `--harness`, `--repo-dir`, `--role`, `--complexity`, `--risk`, `--service-tier`, and `--worker-run`), matching Python byte-for-byte without handing off `"an observation records a gate"`.
- Preserve the advertised model route when native escalation raises effort or selects a stronger model.
- The engine now handles more `handback` calls itself: receipts in adapter JSON or standard input, `~` report and sidecar paths, `--repo` at receipt intake, and `--query` with `--repo`, `--repo-dir` or `--ledger` (refs #618).
- Fix engine receipt intake that printed an unquoted or incomplete `orch.py log` command, ordered the ledger row differently from Python, or recorded an uncleaned `--ref` (refs #618).
- Native `history --by model,effort` answers every role, and `history --context` answers configured quality signals and names the next command for unbucketed or unlinked turns (part of #618).
- Read ledger assets natively for more rotation values, provider pool spellings and harness preferences, and use Python-compatible friction defaults (part of #618).
- `retro-check --file` (reserve, link and release a filing group) now answers natively on a plain host, and `--dispatch` accepts `--assets` and `--ledger` (part of #618).
- Answer `select --paths` with `--repo-dir` natively when no review target (`--base`, `--head`, or `--final-review`) is passed, matching Python by reading `Review-skip` from the current working checkout policy rather than `--repo-dir`.
- When `AO_DAEMON_BACKEND=ts` (or a TypeScript RPC worker is started with `--durable`), the TypeScript backend now syncs keyed mutations and retries before replying when `preferences.daemon.durability` is `on`. The default daemon start with `durability: on` stays Python until a follow-up switches it. Each durable mutation syncs separately. The TypeScript daemon ignores `preferences.daemon.group_commit_ms`, and `check` notes when it is set (Part of #618).
- Compute the caller's time zone natively for `surface` holds, `status` and `probe` instead of running `/bin/date`, with `date` from `PATH` only for unusual `TZ` forms (part of #3253).
- `dispatch-check --selection` accepts a bare number (`--ref 782`) when it is exactly the ref given to `select`, as it already does for `#782`. A different number, spelling, repository or identity is still refused. This intentionally differs from the frozen Python engine, which still refuses a bare number.
- Record native `escalate` switches in a missing or empty ledger, including outside Git when the project is named. Keep the paired receipt and event, the explicit ledger and assets in the follow-up command, and the Python error when a directory blocks the write (part of #618).
- Allow `harnesses:` overlays in native `exhaust` via `admitAssetsMapping(..., { allowHarnesses: true })` and guard under-lock `preferences.ledger` mutations with a type-tagged key treating absent `assets.yaml` as an empty mapping (PR 3/3 of #3235, fixing R2b and R5).
- Keep checkout-verified forge refs in targetless `land-check` recovery commands and friction rows (Part of #2104).
- Guard byte reads in the native engine so short discovery files, blank ledger rows, and truncated records follow the same paths as in Node.
- Fix `orch hook stop` in the native engine, which always answered `{}` because the snapshot command failed before it started; `--status` now also counts internal errors.
- Check managed launch plans and pause scopes natively, including Codex resume sessions bound by a plan's thread snapshot. Preserve pause decisions and payload cleanup for brief previews and explicit output paths.
- Preserve Python host ID values and JSON escaping across native ledger and usage writes, including concurrent host ID creation (Part of #3243).
- Route hybrid engine selections through TypeScript in the daemon and MCP, with Python fallback for deferred calls. Reject invalid engine selections in MCP and honor AO_ALLOW_PYTHON=0 before forwarding or invoking Python.
- Keep native worktree ownership and shard log reads consistent with Node when Git or a truncated file returns no bytes.
- Check that the Node bundle shares Python's keyed-call lock and receipt store (`must-native.ts --keyed-shared`) instead of requiring it to defer keyed calls as the native binary does; this unblocks the `engine-build` smoke step since the bundle is built from `src/cli.ts`.
- Build the signed Node bundle (`agent-orchestration-node.mjs`) from `engine/src/cli.ts` and include the `engine/src/cli.ts` closure (plus `engine/contracts/cli-v1.json`) in `SOURCE_HASH_INPUTS` and `.github/workflows/native-engine.yml`.
- Add bundle-safe entry/owner resolution (`self-entry.ts`), extract `buildStamp()` into `build-stamp.ts`, share bundled daemon identity via build stamp + `AO_SKILL_DIR`, resolve `references/` via `skillFile()` in `mcp/guides.ts` and `tools-cli.ts`, and emit `sh '<skill>/scripts/orch' mcp --token-helper <mode>` when installed without a checkout in `mcp/install.ts` / `mcp/install-config.ts`.
- Match Python's untracked `select` results for unreadable provider groups and policies, and for per-dispatch service tiers with standing or conditional approvals.
- Report non-iterable follow-ups, invalid calibration model IDs, invalid cooldown configuration and overflowing calibration preferences with native `error:` and `action:` lines. `select --surface-rule stacked` and `--ui --prefer-family` now answer natively, with Python's exit codes, when every offer is gated or missing from the catalog, and refuse unreadable follow-ups only when they have an offer to dispatch.
- Answer more of `policy` and `check` without Python: argparse errors, large and signed numbers, text in any settled script, time zones, invalid nested options, glob repairs, most Known failures patterns, unknown keys, automatic landing notices and stale installs.
- Fix the TypeScript `policy` notice for `class:auto-activating`, which ignored the policy's own Review-options and `by_harness` entries.
- Run board JSON reconciliation, daily nudge claims, and version acknowledgements in the engine. Read cached issue flow and report the matching pause scope for each item.
- Match Python's `orch_scope._scope_receipts()` and `orch_review_policy._review_options()` during final-review `select` correction checks: ignore foreign-row `ref_shadow` and `scope` fields, let `elsewhere()` classify `ref_identity`, and allow non-boolean `block_other_in_delta` values instead of deferring with `final review correction policy`.
- Check `plan:`, GitHub issue URL, short `owner/repo#N`, valid `.threads.json` sidecars, and ref-derived `requireNoPause` calls against Python's `work_hold` pause scope in `commands-dispatch/pause-check.ts` instead of falling back on unrelated pauses.
- Native policy field parsing accepts `Board.default_repo`, `Board.state_prefixes`, `Review-options.auto_activating_exclude`, `Review-options.hygiene_paths`, `Review-options.cross_family_high_risk`, `Review-options.by_harness` (with nested unknown-key projection matching Python), `Priority.skill_reach`, `Priority.thresholds`, the remaining `Retro` options (`advise_on_land`, `advise_on_item_done`, `min_gap_hours`, `bypass_severity`, `reservation_hours`, `hold_dedupe_minutes`), and safe `High risk` character-class globs containing `.`, `_`, or `-` without handing off to Python.
- `select` now counts the review rounds of a pull request natively when they were recorded under another spelling of it (its URL or `github.com/owner/repo#N`), with the same advisory, review cap and `ref_shadow` mark as Python, instead of handing off `"other rows name the pull request"`.
- `select` in the TypeScript engine now matches Python when plain non-cap ledger rows share the requested ref instead of deferring `other rows name the pull request` (or holding exit 3 when `AO_ALLOW_PYTHON=0`), while preserving holds for cross-repo forge refs, `review-round`/`review-cap`/`implementation` rows, controls, parent links, `linked_issues`, and shadowed rows.

## 0.152.1

- Validate non-blank `--catalog` paths in native `probe`, treat missing `--catalog` files as empty, and thread `--catalog` into `followupSummary` and default samplers (part of #3237).
- RPC, the daemon, MCP and pipe now use TypeScript by default for supported keyed gate calls and share receipts with Python. Durable RPC requests still use Python.
- Match proven pull request review history in native `dispatch-check`, including repository aliases, adapter proof, and a final-review decision stored under the full legacy ref.
- Handle plain handback reports without a ledger write, including blocked and incomplete reports, JSON adapters on disk or stdin, and repository-qualified delivery evidence.
- Resolve repository identities natively for more checkout and remote forms, including Git worktrees with no origin and normalized repository paths (part of #618).
- Handle more `defer --user-hold` calls natively, including provider aliases, holds on a quiet host without an assets file, and repeat holds with compact or short ISO timestamps. Prepare the assets update before taking its write lock.
- Native `dispatch-check --final-review --observed` reports a missing worker turn directly without deferring to Python for unbound final-review receipts while leaving mismatches, bound slots, and missing cap decisions to Python (Part of #618).
- Native `select` verifies the ledger once before committing and caches archive summaries across selection roles. Large ledgers can accept unrelated concurrent appends without rehashing the ledger under lock (#618).
- Report Codex service-tier defaults and selected profile overrides in the TypeScript check, including approval expiry and corrective actions.
- Resolve automatic and configured orchestrator escalation ladders, including provider-switch and emergency approval requests, in the native engine.
- Native `log` records unqualified forge references with a named repository even when no fetch remote can verify the reference.
- Let the Stop hook continue independent ready work during a live run with only external monitors or no pending tasks, with a 30-minute guard per item and plan revision.
- Rotate single-stream ledgers in native launch at the configured size and keep native report writes active when retention rollups exist (Part of #618).
- Resolve the installed skill directory from `AO_SKILL_DIR` first when it is a valid absolute directory containing `SKILL.md`, falling back to `AO_PYTHON_CLI` and then the module tree; invalid `AO_SKILL_DIR` values are treated as unset for parity with base behavior across CLI, RPC, daemon, and MCP transports.
- Export `AO_SKILL_DIR` from `orch-launcher.sh`, allow it in board/tick/backlog steering filters, preserve `"unknown"` receipts when `SKILL.md` lacks a version in `scope`, fall back to CLI/module version in `board`, and thread request `env` through `skillFile` so RPC/daemon/MCP honor a valid client `AO_SKILL_DIR`.
- Publish a board file and return a JSON page in one native command. Match Python's JSON envelopes for board argument and publication refusals.
- Report malformed provider groups, model preferences, review settings and retro settings directly in `orch.py check`, including harness locations and model overlap warnings.
- Reuse existing final-review reservations in the native engine and check eligibility against the authors of the reviewed changes.
- Match Python's dispatch recovery actions for versioned correction reservations and occupied reviewer turns.
- Resolve literal plan refs and standard GitHub pull and issue URLs in native selection, and recognize the same plan refs when binding a dispatch receipt.
- The engine recognizes repeated local PR labels in review history and preserves the canonical project retry when a landing override hides findings. Unsupported range and cross-project projections defer before writing (part of #618).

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
