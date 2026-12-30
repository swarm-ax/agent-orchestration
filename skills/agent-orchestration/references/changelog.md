# Orchestrator changelog

## 0.151.2

- The native engine now refuses a lock database exactly where Python does (not a regular 0600 file of yours with one link), main file included, and checks it before creating or opening any lock (#618, #3000).
- Rank native implementer and reviewer escalation offers across providers and handle exhausted upward ladders and capacity waits.
- The native `check` command validates escalation thresholds and phase preferences for additional assets files (Part of #618).
- Run more `exhaust` reselections natively: `--available @file`, existing resume follow-ups, due follow-ups on a worker dispatch and selection-flag refusals.
- engine (`item lifecycle`): validate Codex session UUIDs natively, accept `milestone-<32hex>` dispatch receipts with canonical `Receipt` key ordering (`SC6014`), and apply verified terminal lifecycle events (pre-write receipt durability, pending launch retirement, successor `reserve:` advance, retro advisory, and harness-aware `Owner thread:` action) without deferring to Python (Part of #618; milestone apply follows in PR A2).
- Answer more `defer` calls natively: `--user-hold --plan`, `--plan` followed by an argument refusal, more `--after` spellings and invalid ones, an empty `--pool-busy`, and an unaliased provider in `--needs`.
- Native `probe` no longer hands off to Python for approval grants its refresh leaves unchanged (no `until`, or a deadline ahead), for dated follow-ups under a harness, or for a pool's own `probe.config_dir`; live `probe` also writes `seen_at` on undated follow-ups. Part of #618.
- Render manual launch payloads at explicit output paths, support Codex profile and worktree checks, and apply repository reviewer exclusions to manual launches (#618).
- Native `select` records non-numeric GitHub and bare shorthand claims with Python's identity rules, including fetch-remote proof where available (#618).
- Add three auto-loaded orchestrator token-cost rules in `SKILL.md` (two-priority `interrupt` vs `digest` routing honoring `ACKS`, single background terminal wait, and batched/offloaded turns) plus the planned target context budget note in `references/supervision.md` with `context.refresh_tokens` guidance.
- Discovery uses the dispatch host's capture in hosted sessions and asks for an explicit harness when valid captures disagree (Part of #618).
- Handle invalid `Owner-language` and `Report-acks` policy values, unrelated policy errors, checkout policy without assets, rotated `.rollup` ledger segments, and repo/checkout resolution fallbacks natively in `report` (O10, Part of #618).
- `tick --from codex` now answers error events, completion errors, quota resets, non-string abort reasons, UTF-8 non-ASCII rollouts, and skipped invalid rollout notes natively, matching Python (#618).
- Handle follow-up pause associations, discovery files, URL refs, and historical archive timestamps in the native engine.
- Use an explicit catalog with its local overlay in native failure handling, preserve selection arguments with Unicode paths and coordination values, and support leading Python regex flags in known failures and refusal patterns.

## 0.151.1

- Add `waiting-external` advisory rules, provider/resume-followup guards, canonical ref matching (host, owner/repo, kind, number, labels, shorthand `o/r#N`), and cross-day claim namespace `[null, "waiting-external", thread, last_activity_at]` (#2761 slice 3; part of #618, #1580).
- Add autonomous coverage for native escalation effort steps, dry runs, and findings thresholds.
- Without Python (`allowPython: false`), an identity check the engine cannot prove in `land-check`, `review-round`, `select` or `dispatch-check` now exits 3 with one `action:` line and writes nothing: a local plan to pass with `--plan-ref`, `preferences.review.repo_transfers` to move to `preferences.ledger.repo_aliases`, or a repository name or fresh review to supply. Identity-correction rows are passed over, as are a named project's own plain `implementation` and `select` rows. With Python allowed nothing changes (#618).
- **Native engine `orch launch` compiled reviewer dispatch (LN-5c, #618):** Launch reviewers with `brief_inputs` without Python, for each reviewer independence stage. Apply `Review-skip` rules to `--paths`, and add the reviewed head, prior rounds and review settings to the brief. Shapes the engine cannot reproduce still defer to Python before any payload or ledger write.
- **Native engine routing defer clearance (NP-1d Waves 2a v2, #618, closes #2967):** Clear live `deferNow` paths in `select-implementer.ts` (skipped implementer offers without unmet UI/family preference, explicit `--role implementer`, and all valid complexity/risk pairs), `select-orchestrator.ts` (immutable `quotaReasonMask` from `ladder.excluded` on `orchestrator-self-*` selections and explicit `--run-id`), and `defer-gate-choice.ts` (orchestrator `--pool-busy` replacement and queue-for-next-batch decisions, deferring fail-closed whenever any pair of offers ties on `key[0..8]` before reset/renewal tie-breaking). Unportable and pinned cases continue to fail closed to Python with zero writes.
- Port coordinator routing (`orch_coordinator_routing.py`) into the native TypeScript orchestrator ladder (`ladder-coordinator.ts` and `ladder.ts`), so single open owned plans route provider-switch prompts to `ask coordinator <id>` without deferring to Python (Part of #618).
- The engine answers `escalate` natively in more cases: with quota, pacing and pool-limit settings, custom escalation caps and findings thresholds, live cooldown notes, earlier escalations of the item, early handbacks and the review cap. A call that reaches the escalation cap still runs in Python, which records its friction signal (Part of #618).
- The engine answers `escalate --approved --to` natively, with Python's refusals, cooldown wait and emergency-grant request. It also moves a reviewer off the implementer's own model, and leaves an avoided, metered, exhausted or cooling pool when one other offer steps up. Several possible offers still need Python's ranking, and the escalation cap still runs in Python (Part of #618).
- **Native engine `orch launch --now` and `--paths` parsing (P-Select-Now+Tel 1b-A, #618, #2966):** Parse `launch` CLI flags with the shared `parseArgsWith` reader and strict `clock.ts` parser, supporting `--now` (last-wins, `Z`/`±HH:MM`, forwarded into model ranking and receipts in exact `RoutingEnv` property order) and repeated `--paths` (`--paths a b` and `--paths=a`). Unparseable/naive `--now`, empty/missing `--paths`, `--ledger` (deferred until PR B), and unsupported `--repo` defer cleanly to Python with zero writes.
- The engine handles `launch --ledger` natively: ranking, the compiled brief, the selection receipt, gate resolution and the printed `dispatch-check` command all use that ledger. Gate resolution records the `--now` clock and an `idempotency_key` (#2966, part of #618).
- The engine's `review-round` now records `paths`, the files changed in the reviewed range (sorted, at most 64), on a round with blocking findings, so launch briefs can warn about recently affected paths (#618).
- The reviewer reference now says how to build the shared evidence pack with the `review-pack` command, with its lineage inputs and exit codes (Part of #618).
- Release `select` to the native engine by default via `RELEASED` in `orch-launcher.sh` (delete `select` from `RELEASED`, set `preferences.runtime.slice_overrides: {select: python}`, or export `AO_ENGINE=python` to roll back). Evidence (G1): 15 real-host cases, weight 842, 0 defers, 0 semantic divergences; cutover design §10.14 G1 gaps 1–5 and the deterministic compiled-binary admission check (7/7) are closed and approved (Architect #131 GO) (Part of `#618`).
- **A missing signed engine fails closed with its cause (D5-c, #842):** `orch install` retries an unreachable GitHub once after 2 s, then prints one `note:` and one `action:` line that tell apart an unpublished engine, no network and a failed verification. No engine of another fingerprint runs in its place. A background install records `not_published`, retries after 5 minutes and prints nothing.
- Document that `--ref` for a forge pull request is the full `HOST/OWNER/REPO#N`, never bare `#N` (#2104).
- The TypeScript engine refuses a flattened `--ref` (`https:-…`) on every ledger writer before writing, and prints the URL instead of a flattened label in suggested commands (#2104).
- Replay observed dispatch checks using the bound turn, preserve unique historical aliases, and reject conflicting workers and turns. Leave archive-only ledgers to Python before writing (#618).
- Check observed settings against an inline expectation without a selection receipt and reserve eligible final reviews using the observed turn (#618).
- Preserve reference shadow diagnostics on pending select gates when eligible providers are exhausted.
- Use the checkout named by `dispatch-check --repo-dir` to verify exact shorthand receipt scope when called from another directory.
- Inspect Codex `config.toml` and Claude `settings.json` for active fast-tier defaults before deferring `probe` and `probe --capabilities`, handle untargeted `codex`-harness probes via the existing codex filter, and allow untargeted string `probe.codex_home` entries when non-fast.
- Persist bound post-cap rebase rejections (`full_rebase: true`, `cap_decision: "close-and-redesign"`) for blocking findings, `regression`, and `unexecuted` items and give `close-and-redesign` rows absolute precedence over `V_LAND` across `land-check`, `select`, `dispatch-check`, and `review-round` in both Python and TypeScript (Fixes #2969, Part of #2863).
- Retain intermediate `full_rebase: true` round authors and commits in `authors()` so intermediate conflict-resolution implementers and their families stay excluded under `High risk` after later rebases in both Python and TypeScript.
- Keep the native `land-check`, `select`, `dispatch-check`, `review-round` and `scope` from deferring or failing when unrelated work runs beside them: a file or ledger that changes during a read is read once more, and a sibling worktree's `[branch "<name>"]` section no longer changes the Git inputs they watch.
- Keep `land-check` from deferring when only the `updated` line in the header of `assets.yaml` changes; any other change still defers.
- Keep `board` from deferring when a plan changes once while it reads: it reads everything once more, and defers only if a plan changes again.
- Add the pure per-host quota allocator and causal membership rules for future native fleet integration (Part of #628).
- Answer the `prod-check` holds `pending-land`, `observation-window`, `prod-approval` and `prod-policy` in the native engine, with Python's order, output, ledger row and gate index (Part of #618, #2876).
- Report High risk source and glob diagnostics, Known failures format errors, and Models policy diagnostics in the native policy command.
- The engine answers `policy` for unknown map keys (including `Supervision.child_health` ones) and `Skill-version` requirements.
- Align native `select` receipt telemetry (`quota_reason_mask` canonicalization/omission/fail-closed validation and `task_shape` backslash normalization, empty omission, and orchestrator path features) and Path Antibodies A2 path filtering (`selectPathAntibodies` rejects control characters, nonprintable chars, and colons while keeping literal dot-prefixed `~`; `compileBrief` short-circuits empty paths and rejects non-finite `nowMs`). Adds differential parity tests in `select-telemetry.process.test.ts` and unit tests in `select-antibodies.test.ts` (Part of #618).
- Redact revert notes using the same rules as friction notes and cover quota sample history without Python (part of #617).
- Add Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`) to the shared model catalog with Artificial Analysis Intelligence Index v5.1 scores for low through max reasoning efforts and verified API pricing.

## 0.151.0

- The engine supervisor can deliver its envelope outbox with `preferences.supervision.delivery_command` (at least once, with an atomic cursor) and validates the snapshot contract of `preferences.supervision.snapshot_command`. `check` accepts both keys.
- Let the TypeScript ledger audit read an explicitly named ledger and handle providers with model lists, including with `--now` (Part of #617).
- Let `orch worktrees ownership` report complete snapshots on hosts with history: completed and reviewed runs close, a reviewer stays protected until its verdict, an open ledger attempt without a locator is omitted when a valid sessions export is passed or it is at least 24 h old, idle plan items need no locator, an active one is left to the export when it lists the item's thread, a plan without `Repo:` is another repository's only when nothing in it names this one, a user's own plan symlinks are read, and failures name `file:line` (Part of #1062). Out of scope: the shared Items parser (`plan-catalog/boundary.ts`) still rejects a plan that only quotes a marker inline or in an indented comment.
- Answer two more `dispatch-check` forms natively with Python parity: a receipt that pins a final range without `--final-review`, and a final review that is already bound, consumed or recorded (Part of #618).
- Under the `ts` engine, `dispatch-check --selection` now answers the hold for a pull request at its review cap without Python, with the same `review-round --cap` command and no ledger write (#618).
- **Native engine `orch launch` plan-path resolution, pause gating, and `plan-check` cleanup (LN-5b1, #618, #2796):** Resolve plan paths component-by-component with strict fatal UTF-8 symlink decoding (`pyRealPath`), preserve raw quoted `plan` strings without trimming, gate launch pauses through `checkLaunchPause`, clean only the stale payload file Python deletes on managed `plan-check` failure, and return before printing notes on missing `effort_key`.
- **Native engine `orch launch` reviewer and orchestrator dispatch (LN-5b2, #618, #2796):** Launch manual reviewers (different-family, same-family and same-model stages) and manual or compiled orchestrators, with or without a single-item or multi-item plan, without Python. Match Python's `/` or `:` separator in model references, and defer to Python when the reviewer ranking records skip notes that the native scan cannot reproduce.
- The TypeScript engine now answers `select --now`, `--ledger` and `--paths` without Python, and applies emergency approvals that end at a date.
- Handle `--available @<file>` on `select --override` in the native engine for both implementer and reviewer selections (Part of #618).
- Answer `select` natively with Python parity when every offer that meets the tier is exhausted: exit 4 with the hold, its resume follow-up and pending gate, and no receipt. An untracked reviewer call also answers with a same-family offer (Part of #618).
- Answer `select` natively when a bare number has proven pull request rounds, or a local item has its own review cap decision, with the same advisory, hold and receipt as Python (Part of #618).
- Handle review correction and range update holds natively in `select` (Part of #618), preserving `--assets` and `--repo-dir` and failing closed on unsupported range updates, falsy disabled `cap_v1` rows, and overrides.
- `scripts/orch` resolves the signed engine of the skill folder by default, and the skill no longer ships `engine.txt`, `engine-node.txt` or `engine.mjs`. The first install requires Node 18 or later; a cached engine runs without Node, Python or a network. Set `AO_ENGINE_FINGERPRINT=0` to turn the signed lookup off. Without Node 18, no background install starts, and `scripts/orch check` prints the `action:` line. `AO_ENGINE_FINGERPRINT=require` never runs an `engine.txt` engine.
- Document that `#N` item refs are for an item's own pull request or issue number, and parts of an item take a local label (#618).
- Document that a pull request or issue is named `owner/repo#N` from the first `select`, never `PR-N` (#618).
- Record unverified standalone `dispatch-check --expected` observations for supported local labels and default-tier settings in the native engine (#618).
- Bind a selection natively from an observed turn when only the executed model is reported, effort is missing, or a verified observation carries an unusable worker ID. Leave archive-only admission to Python (#618).
- Accept the checkout alias `--repo-dir` in the native policy command.
- Native `land-check` records the merged PR's lineage before it computes worktree advice, runs that advice with the landing lock released, and turns an advice failure (including unreadable assets on `--status`) into the inspect hint instead of a failure after the merge (#617).
- Keep the native `land-check` from deferring with "landing inputs changed" when only a `[branch "<name>"]` section of `.git/config` changes, as linked worktrees do.
- Treat gate index write/unlink failures after the ledger row append (and `review-round` index lock creation failures after its row is written) as telemetry warnings instead of exiting 1 without an `action:` line (Part of #618, #2876).

## 0.150.3

- Keep review rounds and post-cap review slots for verified rebases that resolve adjacent insertion conflicts by retaining both sides verbatim. Landing on the updated range still requires a fresh independent review (Part of #617).
- The TypeScript engine now answers `review-round --selection` when `preferences.selection.receipt_ttl_hours` is set, and when the receipt asks for a fresh reviewer select, with the same output as Python.
- Handle bound selection receipts carrying a string `worker` natively in `dispatch-check` with Python parity, including `childThreadId` advisory fallback and observed-worker mismatch refusal (Part of #618).
- Accept `--worker-run` and `--state` in native `item --dispatch`, matching Python validation and receipt guard refusals before delegating prepared-dispatch recording, and defer non-`EACCES`/`EPERM` `ErrnoException` codes in `item --complete-event` instead of throwing an uncaught handler error.
- Native `land-check` shares a 30-second reviews-lock budget across admission and rechecks, capped by the remaining `--wait-checks` deadline. It reports contention in engine-call telemetry, releases the lock before reloading changed evidence, and stops before writing when the lock wait expires (#618).
- Under an explicit `ts` engine on Node, a keyed retry whose stored receipt holds `NaN`, `Infinity` or integers past 2**53, or only that text in its saved output, replays without Python.
- Native `review-round` reuses cached ledger archives and prepares review and cap decisions before taking the reviews lock. It meters its lock wait for the call record and stops with an action and no ledger writes if the 30-second wait budget runs out (#618).
- Handle non-`ok` implementer quota statuses natively in `select` (removing the `implementer quota status` defer in `reviewer-rank.ts`) and include `, status <value>` in `select-implementer.ts` fallback notes to match Python (#618).
- Pin the verified engine 0.150.2 binaries and Node 26 bundle.
- Answer `board` natively over ledger friction, showing the backlog ranking lines and filing proposal as Python does; a `--mine` view that would rank still runs in Python (#618).
- Native shorthand `dispatch-check` reads past numeric ledger rows whose repository is unrelated to the checkout. Previous `Repo-name` declarations and their aliases still reach Python for the admission decision (#618).
- The engine no longer reads a generated item ID as a plan label, so `select` cannot dispatch past a pause on a plan table without an `ID` column (#618).
- Hold native `land-check` when unresolved review history needs a canonical project. Delegate uncertain identity and spend evidence to Python (Part of #618).
- Two first writers on a new ledger no longer make one of them defer with `ledger rotated while reading` (#618).
- Implementer launches with `brief_inputs` can now compile the dispatch payload and record its selection in the engine. Matching review findings from the active repository ledger appear in the brief when paths are supplied.
- Keep tracked selection overrides native when baseline ranking emits advisories, preserving skipped grants and quota counts in their original order.
- Keep each slice’s review ref stable and document landing a reviewed local plan.
- Honor explicit assets paths and trailing help in native select, and record tracked overrides with reviewer independence, surface rules and path statistics.
- Check shipped shell entry points for POSIX and macOS launcher portability regressions in Linux CI.
- `board` owner state (`.skill-versions.json` and `.board-nudges.json`) now shares permanent `.lock.sqlite` lock files between TypeScript and Python instead of POSIX `flock`, removing `spawnSync("flock")` from `owner-lock.ts` and protecting both `.lock.sqlite` files and their sidecars in `board --publish` (#618).

## 0.150.2

- Add opt-in `"base-rewrite-preserving-patch"` version comparison in `record_patch` (`orch_gate_version.py`, `orch_gate_version_io.py`, `orch_review_cap.py`) and its TypeScript mirror (`engine/src/commands/landing/version-observation.ts`) so unchanged rebases onto a non-ancestor or retargeted base (e.g., stacked PRs after squash-merge of the parent, `#2644`) keep `charge_v1 = 0` and `preserved_from = key` without charging a spurious review round. Anti-rollback, disjoint history, conflicts, any edit, `preserves()`, and post-cap gates remain fail-closed (Part of `#617`).
- `select` and `dispatch-check` keep reading when another command appends to the ledger mid-read. Rows that can change the decision still make them read again, and a torn row, truncation, replacement or rotation still stops the read.
- A retry of `select` or `dispatch-check` reuses the summaries of unchanged ledger archives instead of reading them again.
- Checks made under the reviews lock no longer hash an active ledger over 2 MiB in full.
- Under an explicit `ts` engine on Node, `select`, `dispatch-check`, `review-round` and `land-check` answer `--idempotency-key` calls without Python when they can check a stored success again before returning it; every other case still goes to Python with the same receipt.
- Where Python is not allowed, `--help` for `board`, `decide`, `failure`, `plan`, `policy`, `prod-check`, `report`, `scope`, `usage` and `worktrees` prints one canonical text from the engine; with Python allowed nothing changes.
- `dispatch-check` shares a 30 s lock wait across retries. On timeout it exits 1 with a retry action and writes nothing. Only three conflicts on the same pull request with less than 5 s of waiting allow a final check of cached evidence under the lock (#618).
- Record bounded `err_class` (error constructor name, or `NonError`) and safe errno-style `err_code` (`/^[A-Z0-9_]{1,32}$/`) on `handler failed` rows in `engine-calls-*.jsonl`, never messages, paths, arguments, or stack traces.
- `select` waits for a busy reviews lock with a short jittered backoff and at most 30 s in all, over up to 3 attempts. When the wait runs out it exits 1 with one `action:` line and writes nothing, instead of handing the call to Python and lengthening the queue. A tracked implementer pick no longer starts over because of an unrelated ledger row, such as a usage sample or another item's round (#618).
- Comment out the three retired preference keys (`evidence_store`, `ledger.session_export_skip_ratio`, `review.repo_transfers`) in `assets.example.yaml` using the legacy-default format so fresh copies no longer emit retirement warnings, and update the pinned `EXAMPLE_SHA` and ops check tests.
- Warn about all nine obsolete preferences in the TypeScript `check` output, including explicit values copied from an older assets example. The warning names the keys to remove.
- Name lock and ledger-conflict defer reasons in `engine-calls` instead of `other`, and record the reviews-lock wait (`lock_wait_ms`) and write tries (`attempts`) of `select` and `dispatch-check`; `shadow-counts.ts` reports the wait apart from the engine's own time.
- Record the scope shadow advisory when a final-review correction encounters a distinct foreign repository's item, while deferring uncertain scope evidence to Python.
- Keep native select and dispatch-check decisions valid across unrelated plan, gate and Git branch updates while rechecking the current item's holds and checkout identity.
- With `AO_ENGINE_FINGERPRINT` set, `scripts/orch install` also downloads and verifies the Node bundle of the signed engine, and hosts without a published binary install that bundle alone. Without a network, a first install names the command to rerun and leaves no partial file or record.
- Fix a syntax error that stopped `scripts/orch` on macOS, whose `sh` is bash 3.2.
- Signed engine resolution supports Node 18 and later, uses an executable absolute path from `AO_NODE` when supplied, and explains how to proceed when Node is missing or too old.
- The opt-in signed engine launcher resolves and verifies engines in background installs. Waiting commands share the install and use the verified cache record after publication.
- Pin the verified engine 0.150.1 binaries and Node 26 bundle.
- Answer `board --json` natively on a host with a review ledger, with Python's review advisories.
- Native `dispatch-check --final-review` reports a proven implementer receipt range mismatch before validating the observation file, matching Python's retry and leaving the ledger untouched (#618).
- Native `dispatch-check` answers implementer and reviewer shorthand receipts, and reads past ledger rows that name the item without deciding the dispatch; rounds, cap decisions and rows carrying a control still go to Python (#618).
- Native `item` now creates a new row for a missing title without `--new` (matching Python's `_item_target` and `_apply_item`), and `missingItem` counts Unicode code points for astral paths (#618; astral CLI arguments and paths may still defer earlier at argument or path validation).
- `land-check` and `review-round` reload a changed ledger outside the reviews lock, so agents no longer queue behind a full ledger rescan.
- A wait on a landing or reviews lock backs off with jitter and ends after 60 s with an action line instead of polling forever.

## 0.150.1

- Under an explicit `ts` engine on Node, `log --event friction`, `item --state "in progress"` and the refused `operator-turn acquire` answer `--idempotency-key` calls without Python, with the same shared receipts, lock and `daemon.durability: on` syncs.
- Writers of `.forge-states.json` in Python and the engine now take one SQLite lock, `<cache>.lock.sqlite`, and `board --publish` refuses that file and its sidecars.
- Answer the plan, stacked-surface and UI-family implementer forms of `select` natively when the ledger holds mismatched checks, naming a quarantined capability as Python does; a capability row with an unusual timestamp still goes to Python.
- Pin the verified engine 0.150.0 binaries and Node 26 bundle.
- Native shorthand `dispatch-check` reads past a well-formed `ref_shadow` mark on ledger rows instead of handing the call to Python; a damaged mark still goes to Python (#618).
- Keep `skill_identity` in `scripts/orch-launcher.sh` compatible with macOS `/bin/sh` (bash 3.2) by parenthesizing the `case` pattern inside command substitution, fixing the syntax error introduced in `v0.149.0` (`#2529`) that broke `scripts/orch` on macOS even when `AO_ENGINE_FINGERPRINT` is unset.
- Run exact-range local plan transfers and read-only landing discovery in the engine, including plan cap decisions without a base.
- Use the newest valid repository worktree advisory from orch.py or swarmready. Set `preferences.worktree_advisory_path` to an absolute path or a path relative to assets.yaml to use another file, or to `false` to disable the extra lookup.

## 0.150.0

- Answer `land-check` and `review-round` natively for assets with per-harness provider `aliases`.
- Port the board's issue flow reading and formatting to the engine; live forge fetches still run in Python.
- Native reviewer `select` counts adjudicated review rounds instead of handing the call to Python; refused or malformed adjudication evidence still goes to Python.
- Answer `launch SPEC --print-brief` natively for spec problems, a missing harness and a spec without `brief_inputs`, writing nothing; compiled briefs still go to Python.
- With `AO_ENGINE_FINGERPRINT` set, `scripts/orch install` can look up the signed engine from an installed skill, without a repository checkout.
- Pin the verified engine 0.149.2 binaries and Node 26 bundle.
- Answer `board` natively for plans that name a repository, showing their issue flow lines as Python does (#618).
- Port dispatch-check passes with a valid gate index to the TypeScript engine and revalidate the index before binding the receipt (#618).
- The native `dispatch-check` now answers, instead of falling back to Python, for a ref that names no number and is no plain label (for example `123-my-task`), when no paused plan spells it.
- Serialize `report` duplicate checks in Python (`orch_ledger_writes.py`) on `.write.lock.sqlite` using `("event", "repo", "ref")` dedup keys so concurrent Python and TypeScript `report` calls never emit duplicate rows or notifications.
- Add `orch worktrees ownership` to export fail-closed worktree ownership snapshots from plans, ledger entries, and an optional session export.

## 0.149.2

- Add parity helpers for board friction signals and backlog observation notes.
- Handle shorthand receipt scope refusals alongside plainly non-controlling reports from other repositories.
- Accept the global `--full` switch in dispatch-check refusal paths.
- Handle missing launch specs for supported launch options without writing files, preserving Python's output streams.
- Pin the verified engine 0.149.1 binaries and Node 26 bundle.
- Add `land-check --plan-ref LABEL`: with a live `--adapter`, land a change on the reviews recorded under its local plan label when the reviewed base and head match the live change exactly. A wrong, ambiguous or outdated label holds.
- Name the runnable `land-check --plan-ref` command when a reviewed local plan overlaps the change.
- Carry the plan's whole review history to its change, so a `close-and-redesign` or `ask` cap decision or an open finding on an earlier base still blocks.
- Clarify the review reference for independent slices.
- Answer `select` natively when the only other rows under the number are shadow-marked own picks or another repository's unclaimed work, with no review round or cap decision.

## 0.149.1

- Fix dispatch-check unnecessarily deferring bare issue and pull request references when paused plans concern unrelated references.
- Handle clean model routing policy fields during selection without a catalog, deferring diagnostics and catalog validation to Python.
- Answer a quiet `tick <slug>.threads.json [--managed]` of an existing snapshot and plan under `engine: ts` without requiring Python; every other shape still goes to Python.
- Pin the verified engine 0.149.0 binaries and Node 26 bundle.
- Refuse an implementation receipt used for a proven final-review range without invoking Python or binding the receipt.
- Skip `usage` and `quota-sample` telemetry rows in identity shadow comparison and admission, so a repository-less `#N` row no longer adds a `ref_shadow` advisory or an engine defer.
- Stop reporting `ambiguous_plan_transfer` when repeated `orch scope` updates of one local plan on the same base form a linear head chain.

## 0.149.0

- Preserve land-check review shadow observations in the native binary and admit review-only canonical refs without an explicit target.
- Validate available offers' assets before checking queue status and defer unsupported land-check arguments before scanning past reviews.
- Set `AO_ENGINE=ts` to run eligible Node MCP calls (stdio and HTTP unkeyed fallback) without Python. Python remains the default. Set `AO_ENGINE=python` to roll back. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` take precedence. An enabled daemon keeps its existing dispatch policy. Native and bundled entry points are unchanged.
- Set `AO_ENGINE=ts` to run eligible direct `--rpc` requests in the Node CLI without Python. Python remains the default. Set `AO_ENGINE=python` to roll back. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` take precedence. An enabled daemon keeps its existing dispatch policy. Native and bundled entry points are unchanged.
- Answer board reports with future backlog events in offset and fractional timestamp forms in TypeScript (Part of #618).
- Answer common `check` forms on hosts with scoped provider aliases and Unicode repository aliases without requiring Python; preserve the same help and flag errors.
- Handle canonical GitHub host references when checking unrelated plan pauses (Part of #618).
- Handle additional deterministic typed policy fields during dispatch checks (Part of #618).
- Answer dispatch checks for an implementer receipt with no review range when the requested final-review commits are unavailable.
- Allow dispatch checks to read plain legacy local work and review history when identity admission is unambiguous.
- Handle simple flow-style receipt TTL preferences in native dispatch checks (Part of #618).
- Answer the plain `history --models` text view under `engine: ts` without requiring Python when every finished attempt lacks a stated review; JSON and other shapes still go to Python.
- Handle orchestrator self-selection with a ref in the native engine, including automatic receipts whose ladder and scores match Python (Part of #618, Part of #2477).
- Answer tracked implementer, reviewer, and rubric-default `select` forms on host-shape assets with scoped provider aliases, legacy local review history, gates-lock ordering parity, and locked cap-refusal snapshot freshness verification across pending-defer inputs (Part of #618, Part of #2477).
- Handle tracked implementer selections with an explicit override and reason in the engine.
- Answer untracked implementer and orchestrator selections with harness-scoped provider aliases, including the default orchestrator supervise phase, in TypeScript (Part of #618).
- Answer additional snapshot options and log argument errors through the native engine.
- Add an opt-in engine lookup by the signed fingerprint of the skill folder (`AO_ENGINE_FINGERPRINT=1`, off by default); `engine.txt` stays the default and the fallback (Part of #842).
- Pin the verified engine 0.148.0 binaries and Node 26 bundle.
- Refuse a distinct local selection receipt for a verified pull request natively when its history is unambiguous.
- Handle canonical GitHub pull request URLs in native dispatch checks when the checkout proves the reference.
- Resolve supported harness-scoped provider aliases in native dispatch checks.
- Register pinned skill file mismatch reasons in engine call records.
- Ignore transiently unlinked (`st_nlink == 0`) SQLite sidecars during lock-database safety checks in `orch_ledger.py`.

## 0.148.0

- Verify canonical GitHub pull request references against checkout remotes before recording review rounds. Recheck inputs before writing and leave conflicting identities to Python (Part of #617).
- Keep fast Python fallbacks independent of slow daemon batch members in the internal TypeScript backend. Preserve per-call working directories and recover lost query replies locally without repeating uncertain mutations. Python remains the default.
- Set `AO_DAEMON_BACKEND=ts` when starting the Node CLI with `daemon --foreground` to run eligible requests in TypeScript. Python remains the default and handles durable mode and deferred requests.
- Set `AO_ENGINE=ts` for the Node CLI to run eligible `pipe` and `pipe batch` steps in TypeScript. Python remains the default and handles keyed steps, forced color output and explicit deferrals. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` take precedence. Set `AO_ENGINE=python` to switch back.
- Preserve Python's exit code and argparse output for unknown commands in the internal TypeScript pipe runner. Public pipe commands continue to use Python.
- Preserve JSON-RPC Invalid Request errors with a null ID when daemon requests have malformed headers. A lost reply after a valid mutation on the internal TypeScript backend still prevents automatic retry.
- Answer board natively when backlog events are dated after the report time (Part of #618).
- Handle cross-repository dispatch shadows that inspect Git objects by rebuilding the decision under the reviews lock, preserving Python parity when object reads cannot be journaled (Part of #618).
- Handle additional deterministic repository policy fields in the native dispatch and policy paths (Part of #618).
- Answer model history with readable assets and no statistical or capability evidence in the TypeScript engine, including event-only ledgers with caching disabled. Explicit `--now` enables byte-identical JSON. The engine leaves evidence replay and cache updates to Python (Part of #618).
- Keep reviewer and implementer selection in the TypeScript engine when plain foreign work cannot affect the cap advisory. Honor saved cap decisions for a verified pull request, including its cleaned ref and equivalent adapter proof, with Python's decision ordering and action text (Part of #618).
- Answer reviewer `select` natively with shell-quoted `Retro land` commands and committed `High risk` activation classes, leading-dot globs and simple character classes (Part of #618).
- Accept UTF-8 labels in capabilities discovery files on the read-only native select path when identifiers remain ASCII (Part of #618).
- Recover truncated Antigravity PostToolUse discovery results when the event uses `transcript_full.jsonl` (Part of #618).
- Document how to dispatch ready independent work during external waits and record prerequisites under `After` (Part of #2436).
- Pin the verified engine 0.147.2 binaries and Node 26 bundle.
- Answer supported inline `check --available` calls in the TypeScript and native engines.
- Let supported dispatch checks proceed past unrelated paused plans while deferring ambiguous pause states.
- Handle resumed dispatch checks with matching or unverified settings in the native engine.
- Allow supported final-review dispatches when the target policy safely disables correction or has a satisfied skill requirement.
- Resolve global provider aliases in native landing and review checks, including emergency approvals for a shared provider pool.
- TypeScript selection groups and truncates candidate notes and orchestrator ladder notes the same way as Python.
- Resolve harness-scoped provider aliases when recording provider status in the native engine.
- Extend native `select` to handle ordinary `--fallback` and `--below-tier` requests when the chosen route does not use those policies, `--fail-on-low` when all pools are healthy and there is no ranking history, and `--full` on argument refusals with plain assets. Handle early `--override` and `--reason` refusals for inline discovery. Python still owns override receipts, detailed rankings, and unsupported argument forms (Part of #618).
- Handle pinned post-cap correction reservations natively in the TypeScript engine with an all-5-`scope`-events guard (`implementation`, `review-round`, `select`, `complete`, `self-review`) that defers before output, write, or lock creation whenever a foreign unverified scope row requires a `scope` `ref_shadow` mark (Closes #2419, part of #618, refs #2233).
- Resolve read-only select review ranges (`HEAD`, uppercase full SHAs, implicit ordinary endpoints, and compatible `--plan` flags) and harness-scoped target `Review-options.by_harness` in the TypeScript engine, leaving post-cap correction reservation writes with Python (Part of #618, refs #2419, #2233).
- Answer `history --role implementer --by model,effort` in the TypeScript engine on supported ledgers.
- Report the missing reviewer run ID in the native engine when `review-round` receives only a reference and `--forge-state`.
- Answer plain `review-round --ref REF --text-only` inspections in the native engine.

## 0.147.2

- Add the daemon worker-lifecycle core for TypeScript and Python fallback source watching, startup watch cleanup, interpreter identity checks, and bounded worker reuse (including worker cap 1) while preserving the default Python daemon behavior.
- Answer `policy --check` in the TypeScript engine when assets hold retro preferences or harness overlays and when a policy field holds links, with the same broken-link, retro-preference and `Publish-mode` repair lines as Python. A local catalog, `--repo` spelling or link name that the engine cannot prove equal to Python still goes to Python (Part of #618).
- Fix `policy` answers that differed from Python on some Unicode text, on an unpaired backtick in `Retro land` and on a checkout whose name ends in an unusual character: text outside printable ASCII, Latin-1 letters and common symbols now goes to Python (Part of #618).
- `policy` goes to Python before it reads anything when the locale, `PYTHONUTF8`, `PYTHONIOENCODING` or `PYTHONCOERCECLOCALE` may keep Python from reading and writing UTF-8 (Part of #618).
- Pin the verified engine 0.147.1 binaries and Node 26 bundle.
- Handle canonical auto-activating repository policies in native dispatch checks.
- TypeScript `check` warns about retired assets preferences and shows how to remove them without blocking the check.
- Print retired preferences in one line from the TypeScript check and stop comparing check against Python in hybrid mode.
- Recover truncated Antigravity discovery results on Linux and suppress hook rejection notices while a fresh discovery snapshot is available.

## 0.147.1

- Enable native `select` for hosts that opt into the hybrid engine. Default hosts continue to use Python.
- Add internal TypeScript-only routing options and explicit Python migration diagnostics while preserving the active Python defaults.
- Preserve the first argument error in the internal RPC worker when an idempotency key interrupts a friction log's note. Part of #618.
- Share receipts for simple keyed plan edits in the internal TypeScript RPC worker. Validate keyed operator turn requests before refusing to issue a token. Part of #618.
- Apply harness preferences to native usage capture and history reports and handle additional manual and empty bulk captures in the native engine.
- `severity` goes to Python before it reads anything when the locale, `PYTHONUTF8`, `PYTHONIOENCODING` or `PYTHONCOERCECLOCALE` may keep Python from reading and writing UTF-8, or when another variable of Python such as `PYTHONPROFILEIMPORTTIME` may make it print a diagnostic or stop (Part of #618).
- Pin the verified engine 0.147.0 binaries and Node 26 bundle.
- Answer default board JSON and exception pages natively where the plan projection and all advisories are available.
- Answer eligible `defer` calls with local catalogs and provider-wide batch caps, preserving Python's gate records and queue decisions.
- Answer plan and item pauses natively when the engine can determine which follow-ups need cancellation.
- `select` and `defer` with `--plan` no longer crash when more independent items are ready than the output cap; the list is capped with its "more" line. Fixes #2367.

## 0.147.0

- Decide review caps natively in `land-check`: a reached limit, a recorded cap decision and a final review of the landing range. Landings inside the post-cap correction cycle still use Python.
- Leave a landing to Python when any ledger row has a label or stored item identity that names the pull request without verifying it. The check runs before the reviews lock and does not depend on the event.
- Prepare the native brief compiler to project path antibodies from the admitted repository's active ledger at the launch reference time. SPEC launch continues through Python admission. Part of #618.
- Validate dispatch brief paths before rendering and pass canonical repo-relative paths to the existing Path Antibodies selector. Part of #618.
- Normalize Codex snapshot rollouts containing supported Unicode text, including escaped JSON strings.
- Close Markdown plans natively on configured hosts, honoring board state labels and unblock preferences when no dispatch receipt needs retirement.
- Record qualified issue references and GitHub issue URLs in native friction logs using the same normalization and validation as the Python CLI.
- Answer handback summary and error queries natively on single-stream ledgers configured to scan without an index.
- Read closed ledger archives from the shared summary cache for calibration and include model changes and reversions in walk-forward checks beyond 2,048 samples.
- The TypeScript ledger writer blocks automatic Python fallback from the moment it attempts to create a missing ledger, even if the first row has yet to be written.
- Record a failed completion and its friction signal in one native ledger append when a dispatch or delegate failure stage is supplied.
- Suppress duplicate report events natively in configured checkouts, including events stored in numbered ledger archives.
- Add an internal TypeScript RPC worker for supported command forms. Existing launchers and transports keep their current behavior.
- Share Python receipts for keyed friction logs in the internal TypeScript RPC worker. A deferral before the first domain write leaves the key available for Python. Part of #618.
- Separate shared RPC wire helpers from Python dispatch and recognize TypeScript source checkouts in the launchers.
- Rank implementers natively after early handbacks, preserving the configured threshold, time window, design-block option and demotion notes in selection output.
- Rank native select offers using quota windows, including group readings, reserve penalties and spare capacity advisories.
- Match Python's snapshot help and common usage errors, support explicit repository and assets paths, and resolve Codex rollout links before deduplication.
- Refuse malformed T3 listing JSON before writing a snapshot.
- Serve selection, quota and diagnostic command help directly from the TypeScript CLI, with byte-for-byte tests against the Python CLI (Part of #618).
- Serve portable help for plan, ledger, and workflow commands in the TypeScript CLI and compare it against Python and the CLI v1 contract (Part of #618).
- The TypeScript usage writer now blocks automatic Python fallback before attempting to create a missing ledger, even if the first append fails.
- For a ledger owned by another user in a sticky directory writable by the group or others, TypeScript now leaves the append to Python so the kernel applies its file creation rules.
- Fail native builds whose code iterates a Map with its entries iterator, which optimized scriptc builds can miscompile into wrong numbers or crashes, and iterate those Maps by value, key, `forEach` or a copied array instead.
- Report commits that land after the verified release cut and continue publishing without a separate approval command.
- Review rules: a safe fallback is a follow-up, a defect from the first commit is not a regression, `contrived` goes only with `follow-up` or `accepted-risk`, and round 3 is a full review after a delta round 2 with findings. Briefs aim each PR at 250–300 added production lines.
- Pin the verified engine 0.146.6 binaries and Node 26 bundle.
- Include supported plans, item dependencies, owner holds, and explicit plan filters in engine backlog ranking.
- Resolve textual catalog quirk keys in native dispatch checks and verify that the receipt pool permits the default service tier.
- Rank plans with supported UTF-8 prose and paths in native backlog queries.
- Handle UTF-8 plan closing notes, owner decisions, plan reopens, plan checks, and ledger notes natively for supported Unicode text.
- Answer supported decide and item edits natively beside a readable gate index, with locked decide telemetry.
- Resolve passing `prod-check` gate records in the TypeScript engine when the local gate index and repository scope are supported.
- Record and resolve conversation approval holds from `surface` natively when the existing gate index and repository scope are supported.
- Answer eligible same-model effort escalations on hosts with Markdown plans or a local catalog, and record the selection receipt and escalation together.
- `select` with a long-history `--ref` no longer reclassifies the whole ledger for every matching row. Fixes #2347.
- `dispatch-check` accepts an executed model reported as `<id>-<effort>`: the suffix counts as the executed effort, so another effort is an effort mismatch and not a model mismatch.
- Run Git without a deadline in native final-review dispatch checks. Reject unsafe SQLite lock sidecars before creating a missing reviews lock so Python can take over without a partial write. Part of #618.
- Capture T3 discovery without a thread environment signal, recognize Codex hook registration, and show safe capture rejection reasons on the next selection.
- Capture unfiltered capability snapshots from native Antigravity eager and lazy MCP hooks.
- Run review-pack through the skill launcher and native engine. Use --out FILE to save the same text or JSON normally printed to stdout.

## 0.146.6

- Hold same-family reviewer selection when a partial offer list omits a potentially usable cross-family provider whose availability cannot be verified. Recognize compact quota offsets and unambiguous Unicode provider names in the discovery cache.
- Resolve provider aliases consistently when checking emergency reviewer access and binding reviewer receipts.
- Use the shared provider view when selecting without a reference, preserving dispatch aliases and showing spare quota before candidate notes.
- Select implementers natively for tracked repository items with automatic, explicit or omitted run IDs. Only requests with a run ID record a receipt.
- Select reviewers and implementers natively for tracked items in simple plans. Leave plans with orchestration markers, sidecars or unsupported cells to Python.
- Match full reviews across commits in native `land-check`, honor amended rounds and report unresolved findings before landing.
- Handle `dispatch-check --repo-name` natively when `--selection` is present and the named repository (or alias) matches the receipt, deferring mismatches, shadowed ledgers, shorthand receipts, and non-selection forms to Python.
- Read calibration history with the current time and valid model avoidance lists in the native engine when ledger caching is disabled.
- Route supported T3 and Codex snapshot forms through the released engine by default.
- Fail the released-engine health report on any handler failure, including a single recorded call.
- Handle first-time `dispatch-check --selection` checks for an orchestrator receipt with exact shorthand and unambiguous repository scope, including the identity advisory and binding rows.
- Support explicit `worktrees --retire` in the engine, including branch filters and GitHub evidence. Recheck each checkout immediately before unforced removal.
- Pin the verified engine 0.146.5 binaries and Node 26 bundle.
- Decode backlog forge observations and rotated ledger evidence with microsecond timestamp precision.
- Add native backlog formatting for supported ledger-only queries and defer plan-backed queries to Python.
- Admit engine backlog configuration in one step before ranking, deferring numbers, unknown keys and very deep YAML that Python reads differently. No command is newly released.
- Handle explicit checkout directories in native `log`, including checkout-derived repository names, refs, and implementer HEAD. Accept attempt notes and other ignored friction fields, and honor alternate attempt ledger paths.
- Guard native retro policy and severity values and defer unlistable plan or ledger directories before writing (Part of #618).

## 0.146.5

- Capture unfiltered provider discovery with a native PostToolUse hook or a harness export at `AO_HARNESS_DISCOVERY_FILE`. Use an unambiguous local profile when available and keep verified snapshots usable during temporary refresh failures.
- Show the discovery setup hint on stderr after a successful installed `check` in unconfigured T3 sessions, at most once per hour.
- Check native review identity witnesses against Python while keeping review-round admission unchanged.
- Honor emergency approvals written with a provider alias when filtering reviewers for a range and recording usable families for final review.
- Defer reviewer selection before recording a receipt when the native cross-family discovery check cannot evaluate a provider.
- Match Python landing receipt fingerprints for catalog decimals, including whole-number decimals in local catalog overrides.
- Check reviewer configuration, catalogs and merge worktree advice before taking the reviews lock. Read typed Models rules from the target policy.
- Honor standing emergency reviewer grants and retain eligible offers on fast service tiers.
- Show review protocol reminders from the current ledger snapshot in native `land-check`, and defer capped histories before locking.
- Let native `land-check` skip unrelated ledger history and read verified selection and implementation receipts under normalized GitHub PR labels.
- Port pool quirk resolution and missing-tier unverified handling into native `dispatch-check --observed` by sharing `providerQuirk` and `inferProbe` with board tick (Part of #618).
- Answer `dispatch-check --observed -` natively from bounded standard input, and give Python the same bytes when the engine defers after reading them (Part of #618).
- `dispatch-check` leaves the released set for this version and runs in Python again, until a representative replay proves its native answers.
- Verify the read journal on the serialized `dispatch-check` retry when the selection is already bound, so a change made during that attempt is never admitted (Part of #618).
- No orchestrator-facing changes. The TypeScript engine answers `land-check --help` itself (Part of #618).
- Honor repeated provider exclusions in native `select` while preserving the full discovery list for reviewer advice (part of #618).
- Let native selection skip unrelated legacy work in other repositories while preserving the review cap advisory.
- Keep local review limits and receipt advisories when native selection can distinguish same-number pull requests in other repositories.
- Keep native `select` available for literal references when unrelated plan text, legacy rows or configured ranges need Python. Continue to defer uncertain matches before recording a selection.
- Preserve skipped grant notes during high-risk reviewer previews in native implementer selection.
- Read the fetched target policy for native reviewer selection over committed ranges, promote risk, and bind eligible final reviews to their reviewed range (part of #618).
- Record native implementer selections for verified pull requests with automatic run IDs, including measured costs and calibration details.
- Run native selection in ordinary shallow Git checkouts and recheck missing foreign objects before recording the selection.
- The engine answers explicit T3 snapshots on workspaces without assets even when plans, a ledger, worktree summaries or a repository policy are present. A policy that overrides Board options still defers.
- T3 snapshots can write UTF-8 JSON with printable Unicode IDs and a single Unicode separator in supported ISO timestamps. Python still handles uncertain Unicode IDs, encodings, paths and timestamp forms.
- No orchestrator-facing changes. The TypeScript engine answers `tick --help` itself (Part of #618).
- Handle `tick` argument refusals natively on hosts with assets, plans, and ledger by validating with `tickHost` before returning refusals.
- Support `tick --full` natively in the TypeScript engine, uncapping owners, blocks, assignments, worker IDs, commands, and unobserved thread IDs.
- Port Codex recovery steps (`alert.harness === "codex"`) in `tick` recovery blocks.
- Port child-health settings (`supervision.child_health` in `assets.yaml` and `Supervision.child_health` in repo policy) and child-plan discovery (`Reports to:` header and delegated open item threads, including `hecho`) into `engine/src/commands/board/child-health.ts`.
- Handle `tick --mine` (with `--snapshot` and `--from t3`) and `board --mine` natively when a coordinator has no child plans or child health is `"off"`, deferring cleanly before any lock or write when child summaries are needed.
- `tick --mine` and `board --mine` answer natively the child-health summary of a coordinator's child plans (caps, escalations, repeated friction and items done or open, read from the ledger in a stream). Rows only Python reads, such as a range-diff round outside the common shape, a URL ref that is not a GitHub pull request or issue, or a split or rotated ledger, still defer before anything is written.
- `tick --mine` orders the child-health action after the pause holds and counts it when sizing the refresh of unobserved threads, and an invalid `Supervision` policy object is ignored as Python ignores it.
- `tick` now accepts and emits valid UTF-8 in `.conversations.tick.json` (rejecting only lone surrogates), releases the claim lock and defers cleanly if an unmodelled-but-valid claim state shape appears inside the lock before the write, and exits 1 without overwriting on corrupt or unreadable claim JSON.
- `tick` releases `.conversations.tick.json.lock.sqlite` before the best-effort `stalled-tick` ledger append so contention on the ledger lock does not block sibling `tick` calls.
- Add worktree inspection, branch filtering, GitHub evidence and private board summaries to the TypeScript engine. Retirement and unsupported settings or argument forms stay with Python.
- Pin the verified engine 0.146.4 binaries and Node 26 bundle.
- Add a native backlog identity and occurrence-deduplication core for future backlog consumers.
- Add pure backlog preference handling, priority evaluation, and deterministic score ordering for future backlog consumers.
- Retry busy or locked WAL transitions on a fresh SQLite connection when concurrent processes open a state store or plan catalog (Part of #2180).
