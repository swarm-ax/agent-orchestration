# Orchestrator changelog

## 0.152.13

- Native `land-check` now verifies automatic merge chains, records `merge-review-chain` rows with their `ref_identity`, and holds non-chainable or conflict-resolved merges identically to Python (#3429).
- Native `escalate` runs on a host without an assets file or a ledger folder, on the shipped defaults and any local catalog, and creates the ledger folder when it records. It also prints the review cap advisories Python prints and marks the rows it writes with `ref_shadow`. A label such as `pr-41` used to get its answer without the advisory or the marks. These calls used to go to Python, which a host without Python cannot run (Part of #3623).
- Native `escalate` takes a `--repo` value that names a directory as the checkout, as Python does: its name, remotes and policy decide the call, and the review cap command repeats it. It used to take the path for the repository's name, and could record a pull request as proven by a remote of another folder. A number whose identity cannot be proven at its review cap now holds every role, an orchestrator too. The review cap command also repeats `--assets` and `--catalog` as typed, with or without `--repo`; it used to leave them out, so the cap could be recorded in another ledger (Part of #3623).
- A JSON-RPC batch that only reads and then ends in `snapshot` runs in TypeScript instead of going to Python whole. It also works with `AO_ALLOW_PYTHON=0`, which used to refuse it (Part of #617, #3528).
- Share provider and model-group identity and configuration rules across the restricted and full assets readers in native selection, accepting empty root `providers` placeholders and unreadable-group diagnostics while deferring unsupported shapes before recording.
- Handle direct `dispatch-check --final-review` edge cases natively in the engine: non-reviewer roles (`implementer`, `orchestrator`) hold on the review cap, `preferences.dispatch.verify: off` runs observation binding and final-review claim without writing a `dispatch-check` row, empty `--worker-run ""` adopts an observed turn or holds with the `--worker-run "$REVIEW_RUN_ID"` retry command, and `%`-encoded `--worker-run` turns claim natively beside exact review rounds (Refs `#618`).
- Native `dispatch-check` evaluates avoided-model, emergency, metered-pool, and provider/effort mismatches in `verdict-settings.ts` without intermediate deferrals, allows approved `pay_per_use: ask` dispatches and `extra-high`/`x-high` effort aliases natively, and keeps unported sub-cases deferring with zero writes (Part of `#618`).
- Preserve numeric child exit status and captured stdout/stderr in `spawnOutcome` and `spawnUtf8Exec` when `spawnSync` reports `EPIPE` after a subprocess exits without reading stdin (matching Python's `subprocess.run(..., input=...)`), preventing `VersionObservation.isolatedGit` from missing Git `< 2.41` `--no-lazy-fetch` `rc=129` deferrals and acquiring `ledger.jsonl.reviews.lock.sqlite` before defer.
- Resolve and validate coordinator `parent` (`--parent`, `T3CODE_THREAD_ID`, and `CODEX_THREAD_ID`) natively in compiled launches so `launch` runs under T3/Codex coordinators with `PATH ANTIBODIES:` and `COORDINATOR:` matching Python.
- Wire pure linked-issue edge verification (`engine/src/commands/review/linked-issue-edge.ts`) into production landing review and execution recheck (`engine/src/commands/landing/linked-issue-check.ts`, `engine/src/commands/landing/node-reviews.ts`), failing closed on linked-issue blockers and execution drift with zero writes, and remove `engine/knip.d/linked-issue-edge.json` (Refs `#1716`, `#618`).
- Admit non-GitHub forge shorthand ref spelling mixes (such as `host/owner/repo#N` with cleaned `host-owner-repo#N`, hostless, and `.git` spellings) and distinct-authority non-GitHub rows in native `review-round` scope admission, matching Python's `orch_gate_identity_kind.py` shorthand rules while preserving fail-closed defers on legacy, truncated, contradictory, and hyphen-ambiguous spellings.
- Handle alternate verified-forge `implementation` rows (URL, `proof.route`, `proof.adapter`, flattened URL, `ref_shadow`, aliased repo, and `github.com` `issue`), own-verified `review-cap`, and `path#N`, uppercase, aliased-repo, and legacy qualified forge history rows natively in `scope` while preserving `identity-correction`, control/blocking, non-GitHub `pull`-vs-`issue`, malformed `proof.fetch`, and `ctx.locked` safety boundaries (Refs `#618`).
- Apply the reviewer `select` short-reference hold when `select` is invoked behind a global `--harness` (including abbreviations and `=value` forms) or `--` prefix, preserving the prefix in printed repair commands.

## 0.152.12

- Release `scope` to the native engine by default. Unsupported forms still defer to Python. Pin the command to Python with `preferences.runtime.slice_overrides.scope: python` in `assets.yaml` (Part of `#618`).
- Defer selection, emergency access and approval checks to the local Python interpreter when supported versions can disagree on an authorization timestamp. Keep standard offset timestamps and microsecond expiry comparisons native.
- Gate `VersionObservation.replay()` with `git-effects.ts` before `git merge-tree --write-tree`, deferring effectful or partial replays (drivers, clean/smudge filters, LFS, `merge.renormalize`, divergent attributes, promisor/missing objects including index-only `.gitattributes`) before invocation so hybrid runs never exceed Python's effect count.
- Reorder `movedHold()` to run `VersionObservation.transition()` before `patchFiles()`, isolate `nodePatchId()` with `GIT_FLAGS`/`GIT_ENV`, and reuse `VersionObservation` in `buildPatchHooks()`.
- Replace `Map`/`Set` iterator spreads and `Map` entries-iterator loops in `git-effects.ts` so it compiles and runs under `scriptc` native builds.
- Port `inheritedRef` in `engine/src/commands/review/review-append.ts` to mirror Python's `_claim`, 64-code-point digest rule, and local filesystem path stripping for legacy rows without `ref_identity` (Part of `#617`, `#618`).
- Share `service_tier`, `approved_emergency`, and `approved_fast` validation rules between main validation (`check-data.ts` / `check-prefs.ts`), the closed assets reader (`assets-shape.ts`), and select refusal checks (`quiet-assets.ts`). Keep default `quiet-assets` and `plainPool` strict, and defer unmodelled or non-portable approval inputs before any effect.
- Share `followups`, `preferences` container, and non-approval preference field rules between the closed assets reader and the full-select check projection, and ignore non-mapping `followups` entries when checking for undated records.
- Use the same provider and model-group quota field rules for the restricted and full assets readers in native selection. Keep original readings for ranking and defer unsupported shapes before recording.
- Native `dispatch-check` can verify a matching `--repo-name` `--final-review` receipt natively after local-plan checks while keeping range-retry, implementer/shorthand/orchestrator, foreign-checkout, and shadowed-history cases cleanly deferred to Python (Refs #618).
- Native `dispatch-check` can verify a matching `--repo-name` shorthand receipt alongside unrelated implementation rows while deferring overlapping local plans, plan transfers, and colliding item rows to Python.
- Preserve archived and rolled-up ledger rows in shadow routing when the active ledger file is absent, and create an empty active file (mode `0666` masked by `umask`) during Python ledger rotation (`recreate=False` on `_switch_locked` to match the native engine's `archiveLedger`) (#3561, #618).
- Record flaky tests when both parallel land-queue probes pass and surface gaps in blocking test lint after fixes reach main.
- Dispatch issue reporting separately from the queue and retain distinct batch observations even after a recent recovery report.
- Let the land queue read pull request check runs with its scoped workflow token.
- Resolve Git against the current PATH and working directory on each native engine call.
- Skip missing PATH entries without starting a child process for each entry.
- Support symlinked decision ledgers and symlinked parent directories natively in `ledger-scan` while pinning the symlink hop chain, resolved path, and target descriptor identity across scan and verify.
- Reject dangling symlinks, symlink loops, non-regular targets, forbidden suffix targets (`.order`, `.rollup*`, `.usage.jsonl`), and mid-scan or pre-lock repoints before any write.
- Add pure TypeScript linked-issue edge verification module (`engine/src/commands/review/linked-issue-edge.ts`) porting `evaluate_linked_issue_edge`, `recheck_linked_issue_edge`, and blocker collection from `orch_gate_identity_issue_edges.py` with differential tests against Python.
- Native `review-round` admits numbered local PR refs (`pr-N` / `PR-N`) with own canonical `ref_identity` history on non-`--cap` rounds (including `--delta-from`, `--resolves`, and `--adjudicate`), and `reviewAuthorRuns` skips runless rows before calling `shadowMatch`, matching Python.
- Handle native `log --event complete --full` when `--ref` is a forge URL or short ref with a resolved `pr` or `issue` identity from a fetch remote in the checkout (deferring `unknown` and `unverified` identities to Python).
- Fix land queue `metrics` dropping every batch that lists the skipped backoff wake job.
- Answer `review-round` candidate tree SHAs natively in `reviewedRange`, matching Python's eligibility validation, evidence checks, and pre-lock deferral for `--from-report` candidates.
- Resolve unique fetched remote default tips and format unverified-base refusals natively in `reviewedRange` while preserving promisor deferrals.
- Handle URLs in native `log --note` with the same redaction and ledger output as Python.
- Handle aliased probe targets sharing the same canonical account in order instead of deferring with `overlapping probe accounts`: reuse one live request when identity, credential fingerprint, request parameters, and cache rules match (keeping per-target policy, thresholds, `manual_reset`, and quota rows), run two ordered evaluations for injected doubles and `--fresh` (still honoring 429 cooldowns), and defer ambiguous overlaps pre-effect naming the conflicting provider IDs.
- Canonicalize Claude usage-cache keys on the resolved realpath so symlinked aliases share a single cache file and distinct real accounts sharing a lexical path stay isolated.
- Include normalized `group` in Antigravity probe target identity so distinct group filters on the same `home` run independently.
- Warn about newly added short process-test timeouts and use a shared hang cutoff for the MCP CLI help and merged-result pump tests.
- Preserve long local event IDs and colon-delimited thread IDs in native `report` rows and duplicate detection.
- Wire git-based delta, cross-range, and range-diff/merge-resolution evidence checks into linked-issue `--resolves` validation in `review-round` (Refs #618, Refs #1716).
- Native `review-round` now handles merge-resolution delta recovery and cross-base merge history resolution (`_reviewed_merge_sources`, `_pending_merge_resolutions`, `_record_merge_resolution_advice`, `_full_review_after_target_merges`), removing the remaining `merge-resolution` defers from `range-diff-git.ts` (Refs #618).
- Native `review-round` now verifies mixed `merge-resolution`, `range-diff`, and `delta_from` histories during `--resolves` and `--merge-from` validation instead of deferring to Python (Refs #618).
- Handle `NO_CANDIDATE` and `OUTSIDE_NO_LOCALITY` rows natively in `scope` across all events (including `review-cap`, `dispatch-check`, `select-receipt`, `implementation`, and `review-round`), `unverified` rows with empty `item_id`, `linked_issues: null`, 64-character foreign refs, and mixed GitHub/non-GitHub remotes while keeping locality, `ctx.locked`, control-flag, `MOVE_HOLD`, cohort, and advisory-emitting rows deferred.
- Native `scope` now checks the ancestry of reviewed local plans before it takes the reviews lock.
- If a locked recheck needs ancestry, `scope` leaves the admission decision to Python without writing a receipt.
- Handle same-label `ref_shadow` history rows, unverified same-label targets without `--full` (including `PR-12` `ref_shadow` parity), and plain same-label non-implementation work rows natively in `scope` (Refs `#618`).
- Record reviewer selections with an explicit catalog and review range in the TypeScript engine. Preserve the catalog and ledger in final review commands and recheck inputs under the reviews lock.
- Answer reserve reviewer picks and orchestrator ladders in native `select`. Leave possible short-reset follow-ups to Python before taking the reviews lock.
- Let Python report invalid reviewer selection arguments before the engine can hold an unverified reference or suggest a retry.
- Record the expected unverified reviewer selection hold in the twin parity cases and test that unrelated answers and extra writes remain visible.
- Twin parity cases detect Python fallback when the child drops the bridge marker environment variable.

## 0.152.11

- Link land queue failure comments to the jobs that supplied the failure evidence.
- Let the concurrent handback receipt test accept a deferral that writes no ledger row.
- Handle approval deadlines with second-resolution offsets or X separators and years 0001 through 9999 in native `probe`. Preserve invalid next-reset grants with an empty baseline or a timezone-free backstop without activating them. Defer version-dependent approval timestamps to Python before sampling.
- Preserve filesystem path resolution in probe for an assets file followed by `/.` and Codex account homes containing parent segments.
- Handle explicit reporting checkouts in the TypeScript engine, using their repository identity and policy and preserving the checkout in follow-up commands.
- Handle `report --conversation-language` in the TypeScript engine with Python's language precedence and validation.
- Native `scope` now leaves conflicting local project evidence to Python before writing a numbered receipt (#618, #2018).
- Match Python's 60-second review-lock timeout per acquisition when recording a native scope receipt.
- Keep ledger writes on their separate timeout and honor the existing review-lock environment override.
- Native `select` accepts boolean `unparsed` on providers and model groups, preserving the recorded exhaustion and reset time when ranking offers.

## 0.152.10

- Native `land-check` now carries findings across equivalent predecessor patches and checks the author of a full review before dropping contained findings on linear histories (#3429).
- Native keyed calls (`--idempotency-key` over `--rpc`, `pipe`, the daemon and MCP) read the receipt store before they create, open or lock anything. They refuse, or leave the call to Python, where Python refuses, instead of running the command and answering success (Part of #617, #3565).
- Native keyed calls clean the receipt store before they run the command, in the order Python uses. A store that another process breaks meanwhile is refused instead of answered as a success, and a call that has changed the store is no longer left to Python (Part of #617, #3565).
- Answer recorded fast service tiers in `history` and `history --usage` using the effective catalog once (after policy precedence), preserving `#3647` streaming with bounded eager pruning and evicted-row deferral safety, and probing the write lock once via `tryLockDb` (Supersedes #3658, Part of #618).
- Replay behaviour scenarios in parallel with repository validation when replay inputs change, and require a successful replay decision before a merge batch can land.
- Retry batches when the behaviour runner is interrupted and its dependent check reports failure.
- Native `scope` clears the remaining unrelated historical ledger blocker classes (rows without `ref`/`repo` or with `ref: null`, long unrelated labels `>= 64` characters, unrelated `unverified` rows with empty `item_id`, non-overlapping `review-cap`/local/legacy plan rows, and same-PR non-implementation verified or unlinked unverified receipt rows) while keeping colliding rows deferred without writing (#618).
- Let Python handle probe paths or sampler homes that TypeScript cannot resolve during preparation, without recording an engine failure.
- Preserve the quota-history advisory and probe status when ledger writes lose permission after assets are saved.
- Add Python differential tests for probe approval deadlines and effect-free native deferral.
- Make the merged-result pump test wait until its background writer fills the output tail before the check exits.
- Retry diagnosed dependency-download network failures in the land queue without splitting the batch.
- Record queue-watch send intents before notifying T3 and label retries of unconfirmed attempts without changing their fact keys.
- Native `scope` checks local review chains on the effective merge base and defers uncertain matches (#618, #2018).

## 0.152.9

- Stream `history --usage` row by row into accumulators or compact numeric `--last` summaries without retaining raw ledger rows or metric strings, and defer on out-of-range metrics only for surviving rows after `--last` slicing (Refs #618; Part 1 of split from #3643).
- Audit plain repository names longer than 50 characters in native `ledger-check`, truncating displayed labels with an ellipsis to match Python `_shown` (part of #618).
- Sample Claude usage on native live `probe` routes with the caller's account, cache and retry window. Check the whole batch before sending a request (#618).
- Native commands no longer act on an approval whose `until` date Python cannot read, such as one with a non-ASCII character before the offset. One strict reader now decides every approval, grant, quota window and follow-up date.
- Skip retries and backoff for a live land-queue batch with no member still queued. Cancel its run, keep the batch until that run completes, then release it.
- Native `dispatch-check` can verify a matching `--repo-name` alongside unrelated local plans while leaving overlapping or uncertain ranges to Python.
- Native `dispatch-check --selection` now handles legacy unverified `select` rows for the same pull request while retaining identity and review cap checks.
- Digest the full active ledger prefix when verifying appends and racy snapshots over 2 MiB instead of sampling three 4 KiB windows (Part of #2018).
- Native `scope` shares the `dispatch-check` item-relation predicate so unrelated item rows, legacy `#N` / store-metadata rows, and old unverified `select` / `dispatch-check` rows with `ref_shadow` are decided natively with Python parity (#618).
- Batch ready queue-watch notices into one bounded message per thread, with each notice retaining its own fact key, delivery record, and retry state.
- When GitHub confirms that the same head returned to the queue, restore its queue-watch registration and discard the obsolete dequeue notice in one write. If the service cannot restore the watch, the notice remains eligible for delivery.
- Stream only landing-relevant ledger events in `review-round --land` precheck and release review-phase archive memos before `land-check`, cutting peak native RSS on large archived ledgers from ~3.9 GiB to under 1 GiB.
- Native `scope` refuses a receipt when checkout evidence or the assets policy changes before writing (#618, #2018).
- Native `scope` can record a numbered receipt alongside unrelated legacy selection and completion rows (#618, #2018).
- Give earlier local verification, native-build, and replay waiters a short head start when a slot becomes available, and show the waiter count alongside slot holders.

## 0.152.8

- Native `land-check` now reports inherited findings in review order when a blocking delta ends a linear history on one base without explicit fixes (#3429).
- Native `select` counts the occupied slots of a provider with `max_concurrent`: it picks an equivalent offer on a free provider or queues the step with the command that closes each stopped occupant (part of #618).
- Release verification compares recorded native answer counts per command across the two latest published versions. It warns for a drop greater than 20 percentage points and reports insufficient samples when either version has fewer than 20 calls. Set `AO_NATIVE_COVERAGE_DROP_PP` or `AO_NATIVE_COVERAGE_MIN_CALLS` to adjust those defaults.
- Keep native review ledger parsing on compiled methods by comparing prototypes directly, and lint against materializing prototypes in engine code (Part of #618).
- Reduce native review ledger parsing time with a typed JSON cursor and a direct string scan.

## 0.152.7

- Include visible Linux slot holders' PIDs, command names, and process ages in the existing local verification, native-build, and replay wait notice.
- Install the verified musl engine when the GNU binary cannot start. Reject release binaries whose glibc requirements exceed the declared ABI.
- Hold land-check before writing a receipt if a concurrent fetch changes the target branch, even when the merge base stays the same.
- Native `dispatch-check` handles unrelated local plans in the ledger and leaves overlapping or uncertain ranges to Python (#3388).
- Review subject classification treats duplicate parent citations as a conflict for locality propagation and preserves unique parent bindings (Part of #618).
- Native `select` now shows reusable owner answers before ranking and flags earlier decisions when selection continues.
- Native `scope` bounds lock waits, checks the ledger path and all segments before writing, and rereads changed history under the reviews lock (#618, #2018).

## 0.152.6

- Native `land-check` compares merged file contents as bytes, skips signature verification during remerge evidence, and reports cleanup failures without repeating the operation in Python (#3429).
- Native `land-check` can approve a corrected rebase after an upstream rename when a full review of the exact range qualifies without an implementation receipt (#3429).
- Native `dispatch-check --selection --observed` replays a bound receipt with a partial observation, or with a worker that is not an ID, and refuses a worker that differs from the bound one as Python does (Part of #618).
- Use default assets when the optional assets file is absent during native `dispatch-check`.
- Bind reset approvals to observed quota windows during native `probe`, saving the grants and provider readings together (#618).
- Report ready follow-ups and owner holds during native `probe`, using the active harness's offers or the host's configured inventory (#618).
- Observe undated follow-ups in the assets refresh, preserving comments and merging concurrent entries without changing their existing dates (#618).
- Answer an untracked `select` for a worker or orchestrator natively when no offer meets the tier and none waits on quota: a gated pool, an unknown or unrated model, or scores below the tier.
- Warn that Codex on T3 kills commands still running in the background at turn end; await needed commands within the turn or use a harness-tracked watch (part of #618).
- A native build's coverage run no longer blocks the event loop, so the 600 s limit of the IR emit can end a stuck emit while coverage is still running.
- Restore the default or configured P0–P4 severity scale in native `failure --full --help` when Python is available (Part of #618).
- Native `select` records an implementer or reviewer pick for a `--ref` and `--run-id` ranked from an alternate `--catalog`, and ordered ledger writes check their guard before they create the ledger folder (part of #3413 and #3447).
- Preserve decision history when the native board prints JSON or publishes a board file, including after reconciliation.
- Optionally wake the land queue after a backoff without holding a runner during the wait. Configure `land-queue-backoff` for `main` with a five-minute wait timer and no secrets, then set `LAND_QUEUE_BACKOFF_WAKE=true`.
- Expire the shortened file deadline of the deadlock recovery test only after the attempt has reported ready, so a slow start on a loaded runner no longer fails it.
- Give `enqueue` up to 900 s for its `land-check`, waiting for the review ledger lock up to 780 s unless `AO_REVIEWS_LOCK_TIMEOUT_MS` is set, and print the retry command when it still times out. `enqueue` reads the pull request again before publishing and refuses when its head, base or queue labels changed meanwhile.
- Price fast log entries using the active catalog and provider configuration, preserve inherited quota multipliers, and handle friction flags before appending (Part of #618).
- Check full reviews, findings and recorded fixes on the previous range natively in `review-round --rebase-from`, including verified text-only changes and unchanged trees (#618).
- Carry clean full reviews across verified text-only changes when recording a native `review-round --rebase-from` (#618).
- Show the configured review plan on local land-check holds in the native engine, including the next review command when evidence is missing or stale.
- Honor trusted container mount rules in Linux `orch worktrees --path` previews by using the same eligibility check as retirement.
- Use one verified SwarmReady binary for worktree ownership and report failed sources. Require exact checkout ownership evidence for retirement.
- Defer cyclic garbage collection while the standalone CLI reads and projects review history for `scope` and `dispatch-check` (#2018).
- Handle report plan binding, validation and daily refresh hints in the native ledger command (Part of #618).
- Record binary and non-UTF-8 patch IDs and read the dirty state of uninitialized submodule checkouts in native `review-round`.
- Local native builds are no longer limited by CPU count or load: only free host memory and the unreclaimable memory of the cgroup hold one back. `AO_NATIVE_BUILD_SLOTS` still caps the pool; `AO_NATIVE_BUILD_MAX_LOAD` no longer has an effect.
- Size the heavy verification pool at two slots per five CPUs instead of one, up to eight, counted from the host or container and not from the caller's CPU affinity, so a command pinned with `taskset` competes for every slot.

## 0.152.5

- Native `select` can choose a reserve implementer and report missing pacing data, use manual-reset pools when no reset is needed, and compare reviewer identities with a single model route.
- Distinguish confirmed queue notice delivery from unrelated thread activity in a standalone decision. Sending remains disconnected.
- Enable opt-in T3 queue-watch notices with question safety and send retries. When T3 delivery is active, the service finishes any in-progress send and exits successfully on skill updates so its supervisor can restart it.
- Add an optional read-only T3 safety check for queue notices. Pending questions and uncertain snapshots defer delivery. Sending remains disconnected.
- Answer changed patches, unreadable diffs and merges after the review cap when `land-check` runs without Python, and never fetch or read a diff for a patch that a rebase preserved.
- Native `dispatch-check` resolves supported held gates and reports the recovery command for resumed settings mismatches and lower observed effort (Part of #618).
- Native `dispatch-check` records settings and spend approval holds for supported flag-based observations, including model avoidance, metered pools and fast tiers (Part of #618).
- Resolve explicit and bridge-injected availability in native probe, including text and capabilities files, and add capability evidence to the shared refresh pipeline (#618).
- Let native `probe --capabilities` report from stable ledger evidence when the existing selection cache matches and Python would leave it untouched (#618).
- Verify explicit worker turns on native `dispatch-check --expected --final-review`, including partial observations on an unclaimed final-review slot.
- Add an optional T3 queue notice sender that follows the active CLI version and gives timed-out sends time to clean up. Queue notice delivery remains disconnected.
- Add dry-run and apply commands to install or remove the queue watch user service on Linux and macOS while preserving pending watches and notices.
- Show observed queue notice holds in `orch queue-watch status` and `orch board`, with the earliest hold, reasons and next actions.
- Complete implementer handbacks from numbered ledger archives natively with `log --full`, a supported custom catalog, or a supported fast service tier (Part of #618).
- Open the extra local native-build slots while the one-minute load is below three times the CPU count instead of below the CPU count, so a busy host no longer serializes every build; `AO_NATIVE_BUILD_MAX_LOAD` sets another ceiling. The memory headroom rule is unchanged.
- Apply reviewer discovery during native `review-round --rebase-from` and `--merge-from` evidence checks, including the stricter policy for offered cross-family reviewers (#618).
- Engine: an unverified `friction` row (or another observation-only row) no longer makes `land-check`, `select`, `review-round` or `dispatch-check` defer or hold on identity; unverified review rows still hold (#908).
- Let native land-check use local selection and implementation records when the checkout identifies the project and the records match the requested label.
- Handle dirty reviews and local review labels shared across projects in the native engine. A shared commit prompts for the canonical project before recording a review.
- Honor the caller's global harness for native probe in the CLI, daemon, and MCP, including non-T3 discovery cache injection and retry commands (#618).
- Keep live `probe` edits scoped to the active harness, preserve a leading BOM and untouched comments, and report invalid group fields before sampling.
- Merge live `probe` samples with concurrent assets updates and request a retry when the sampled account or harness view changes.
- Make native `retro-check --dispatch --release` create the same private SQLite lock as Python and recheck reservations after concurrent writers finish.
- Evaluate pending queue-watch notices against fresh GitHub and thread safety observations before recording, dropping, or passing them to an injected sender.
- Give the queue watch user service room for the processes it starts (512 MB, half a core) and leave them running when the service exits, so a notifier or an engine download is never killed with it.
- Keep checking the other queue watches when one state record cannot be read, and report that record instead of stopping the whole check.
- Prepare ordered ledger batches for single and split layouts. Ordered reviews now wait for admission and destination checks under the writer lock before creating a missing host ID.

## 0.152.4

- Native `dispatch-check --expected` leaves a forge ref to Python when the ledger has both `implementation` and `review-round` rows that can belong to a local plan, and a receipt check reloads when either appears during the call, so neither writes an `ok` over a local plan's hold (#3388).
- The engine now accepts a leading `--harness` for supported forms of `classify`, `severity`, `surface` and `policy`. Launch suggestions, policy repairs and help hints keep the explicit harness.
- Stamp native `report` rows in the caller's system time zone when the installed zone file provides the offset, and hand unsupported clocks to Python before recording.
- Native `dispatch-check` now answers without Python under a `harnesses:` section (overlays whose whole effect it applies), for aliases scoped to another harness, and with the hold of a malformed `Skill-version` (Part of #618).
- Native `dispatch-check` answers without Python in three more cases: `preferences.dispatch.verify: off` with no `models.avoid` entry, an orchestrator receipt without `#` shorthand, and a `~` left in `--assets`/`--catalog` or a `--repo-dir` that is a subdirectory or a symlink of the checkout (Part of #618).
- Native `dispatch-check` compares a T3 observation's provider stripped, as Python does; a provider with surrounding whitespace is no longer answered as `unverified` (Part of #618).
- Native `escalate` counts the escalations, early handbacks and blocking findings recorded under another spelling of the same number (`41`, `#41`, `pr-41`, the proven pull request) or label (`fix/x`, `fix-x`), as Python does. It used to miss some of them and allow one escalation too many (Part of #618).
- Native `escalate` answers without Python for `github.com/owner/name#N`, a pull request or issue URL, a local plan ref and a label typed with slashes or spaces (`fix/x`), and when it runs in a subdirectory of the checkout (Part of #618).
- Match ledger audit snapshots using their literal repository spelling on an alias miss, and normalize explicit repository paths in the native retro routes.
- The TypeScript engine answers more read-only `policy` and `classify` calls, including custom and local policy catalogs, checkout arguments, JSON escapes, supported Python regex groups and harness-specific orchestrator tiers (#618).
- Give native `probe` Python-compatible flag parsing, help, and usage diagnostics, and apply explicit quota thresholds to live samples (#618).
- Warn about overlapping open pull requests before final review with `land-queue overlap` and repeat the warning at enqueue.
- Native `review-round` checks a moved base after a final cap verdict, names changed paths, and verifies a fresh independent reviewer before recording a full rebase (#617, #618).
- The land queue runs the full process tests in at least 4 shards, so a busy runner pool no longer makes a batch exceed the job timeout.
- Register durable queue watches from land-queue enqueue and wait, and cancel the caller's watches on withdraw.
- Record outcome-specific queue wait receipts on a terminal first poll and restore a watch when its same head returns to the queue after a recorded departure.
- Record an automatic handback completion after its receipt in the TypeScript engine and archive reports with invalid run or effective flags without logging them.
- Verify handback receipts against the worker checkout or bound pull request and record deliveries by run in the TypeScript engine.
- Record implementer handback reports and bind verified dispatches in the TypeScript engine. Count recent handbacks for plain ledger items before choosing continuation or escalation.
- Size the local native-build pool at one slot per ten available CPUs (minimum one), with an `AO_NATIVE_BUILD_SLOTS` override. Extra slots require Linux host memory and load headroom and account for other admitted builds. The first slot still coordinates with older checkouts.
- Restore the native `retro-check --dispatch --release` refusal when no reservation matches and the retro lock is absent, without creating the lock.
- Internal: the conditional `gh api` reader of the coming queue watch service. Nothing calls it yet.
- Internal: the durable state of the coming queue watch service. The launcher does not offer `queue-watch` yet; keep using `wait`.
- TypeScript `probe --capabilities` reads published rollups and later ledger segments in order, skips malformed records, and gives migration steps for split storage.
- The TypeScript quota history writer checks ledger layout and host identity before publication, then compares the latest samples and rotates numbered archives under the writer lock.
- Save sampled assets in the native `probe --now` path and print the history skip note when no explicit ledger or assets location is set. The skipped probe leaves the quota ledger untouched.
- Add a foreground queue watch service that records notices and reports health. Run a single check with `orch queue-watch serve --once`.
- Resolve ISO week dates and compact timestamps in native probe, preserve microseconds for quota and capability decisions, and defer unsupported caller zones before sampling.

## 0.152.3

- Answer the plain `retro-check --repo R [--claim C]` report natively; input the port does not model still goes to Python.
- `retro-check --release` reads the whole rotated ledger natively instead of deferring once it has archives or passes 1 MiB (part of #3374).
- Report the defer reason of the last route `retro-check` tried instead of the upstream route's reason.
- Native `dispatch-check --selection` leaves a pull request receipt to Python when the ledger has both `implementation` and `review-round` rows, instead of answering `ok` over an overlapping local plan's hold (#3388).
- `select` for a reviewer refuses a `--ref` that names no verified repository (`#N`, `N`, `PR-N`, `name#N`), writes nothing and prints the same command with the full ref the checkout's remotes prove, or with a local label and a form for a pull request when no remote names the repository. `review-round --selection` could never bind a review selected that way. An item that already has review rounds under the short ref goes on as before (part of #3391).
- Refusals of a flattened `--ref` print a command that runs when an argument cannot be shown: a variable stands in for it, and the action says which argument to set it to.
- `report`, `history`, `ledger-check` and `handback` apply the calling harness's preferences and pool overrides natively and read ledger storage settings from the unscoped assets file (#3403).
- `handback` uses Python's integer bounds and defaults for the early-handback window and limit.
- Native `dispatch-check --selection` answers a full GitHub ref whose item also has older `select` and other work rows stored as `#N` without an identity, under the review cap, without Python (Part of #618).
- Native `dispatch-check --selection` answers `--ref owner/repo#N`, a GitHub issue URL and `PR-N` receipts without Python where no other ledger row spells the number (Part of #618).
- Native `dispatch-check --selection` answers `--repo-name` for a shorthand receipt of the named repository, and holds a pull request receipt named by an unrelated repository as Python does, without Python (Part of #618).
- Native final-review dispatch replays proven legacy bindings and accepts a selection receipt whose cap slot already names that turn. Correction dispatch checks binding ownership in the replayed cycle, including when older rows have been superseded (Part of #618).
- Native `dispatch-check --selection … --final-review` answers without Python when the call leaves out `--base`/`--head` or names a range that moved from the receipt's: it prints the same retry command with the receipt's range (Part of #618).
- Native `dispatch-check` answers a paused plan that holds the ref (`action: hold ... until the owner resumes it`) without Python (part of #618).
- Native `history --context` reads item owners from `plans/`, so thread-less quality events no longer defer beside a plans folder (part of #618).
- Without Python, the engine holds (`action: hold …`, exit 3) only for retired features: `preferences.review.repo_transfers` and identity corrections. A route it has not ported now defers instead of posing as a hold (Part of #617, #618).
- A second `review-round` on the same non-GitHub forge ref is recorded natively instead of being refused (Part of #618).
- Answer `launch` natively for an explicit orchestrator ladder, an explicit `caps.max_escalations` and `preferences.orchestrator`, matching Python (part of #618).
- `launch` reads more spec values natively: decimal and very large numbers, collections and non-text offers are refused with Python's wording, and a reviewer spec with `--available` no longer echoes the unknown implementer (part of #618).
- Pipe steps now execute accepted CLI forms (`--json`, generated and explicit `--idempotency-key`, `item --help` with a key, and blank `snapshot` path flags) in the TypeScript worker with unchanged CLI stdout, stderr, and exit codes, and `AO_ALLOW_PYTHON=0` now blocks Python fallback in pipe before effects.
- `probe` and `probe --capabilities` answer natively when `--assets`, `--ledger`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` or a pool's account folder contains `..`. A `..` that follows a symlink or a missing folder still defers without writing.
- `report` on a host with no host identity yet creates it natively, as Python does (part of #618).
- Native `select` ranks a first run with no assets.yaml, checks an untracked `--rubric`, ignores `--ui` for reviewer and orchestrator as Python does, and ranks with `preferences.review.max_rounds` or `preferences.dispatch.verify` set when the call has no item (Part of #618).
- Native `review-round` and `land-check` read every valid policy field of the target tip, warn about an unknown policy key and hold on a `Skill-version` newer than the install, each with the install's update command (part of #618).
- Read long ledgers natively in `backlog` and board ranking: stream each segment through the shared ledger reader and cache archive lines, bounding what is kept instead of the file size.
- Native `review-round --cap` answers numbered `pr-N` refs at or past the cap, including an existing cap decision, and writes `ref_shadow` on rows that inherit an identity, as Python does. A local plan holds such a ref only when the range overlaps the plan's base (part of #618).
- Native `review-round` now answers when a local plan may own the requested range: it names the plan and the `review-round --cap` command as Python does, holds for the canonical project when several plans match, and records the round when the plan is not on that range (Part of #617, #618).
- Answer in the native engine the `escalate` calls that depend on quota pacing: ranking and advisories with over-pace or spare quota, emergency proposals skipped on an over-pace pool, model lock notes written in UTC, and an early-handback advisory before a search that finds no higher rung (part of #618).
- Land queue plans only urgent pulls while the newest push publication of main that reached the engine build failed it, does not eject the held pulls, and resumes after a newer publication succeeds (Part of #1580).
- `dispatch-check --final-review` now counts a round amended with `review-round --resolves` once in a corrected-candidate cycle, as Python does. Before, the native engine could refuse a valid final review with `restore the original spend receipt`, or accept one whose decision named an earlier turn.
- A final review whose rounds or `review-cap` rows mix encoded (`%2D`) and legacy turn spellings is now answered by Python, which folds both kinds of rows together. Fully exact histories stay native.
- Process-test weights: the 151 missing weights are filled from recent CI runs, and unweighted files or stale keys now warn instead of failing a land batch.
- Complete implementer handbacks from numbered ledger archives in native `log`, preserving the latest-outcome deduplication when the active ledger rotates.
- Fix the installed Node bundle (#3379): `mcp` reads `SKILL.md` from the installed skill, `mcp` and `pipe` start their TypeScript workers from the bundle, the daemon no longer stops itself or fails to watch engine sources, and the bundle carries `bridge.py`, so calls that defer to Python work again.
- Without Node 26+ or the bundle, `daemon`, `mcp` and `pipe` name what is missing instead of `orch.py`'s `invalid choice`.
- Route `NODE_ONLY` transports (`daemon`, `mcp`, `pipe`, `--rpc`, `--rpc-worker`) through the Node 26+ bundle (or checkout `engine/src/cli.ts`) in `orch-launcher.sh`, keeping `AO_ENGINE=python` rollback and no-Node-26 Python hosts working while `orch.py` exists and `AO_ALLOW_PYTHON!=0`, never refusing `hybrid`, and failing closed with an actionable Node 26+ / `AO_NODE` message when `AO_ALLOW_PYTHON=0` or Python is unavailable.
- Fail closed before `main()` in `engine/src/native.ts` for `daemon`, `mcp`, `pipe`, and `--rpc-worker` with exit 1, zero writes, no Python, and `error:` / `action:` pointing to `scripts/orch <cmd>` on Node 26+.
- Native `check` reports malformed approvals and quota group names alongside existing assets diagnostics, with Python-compatible ordering, output caps, and retry commands (part of #618).
- Read `--available @file` natively in `review-round` and `land-check`, with Python's refusals for a missing, unreadable or invalid file.
- Apply the calling harness's `assets.harnesses` overlay to the review options, the `--selection` reads and the worktree advice after a merge.
- Hand `review-round` and `land-check` to Python when `--available @file` names a device, a pipe or a file larger than 1 MiB.
- When ownership is unknown for every checkout, `orch worktrees` now prints the read-only command that shows why, instead of listing them all as `unknown-orchestration-owner` with no explanation.
- Check named claims (`github.com/owner/repo#task-1`, `#task-1`) against plan pauses natively in `select`, so an unrelated paused plan no longer hands the call to Python.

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
