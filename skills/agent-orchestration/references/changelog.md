# Orchestrator changelog

## 0.139.0

- `orch.py operator-turn status|acquire|renew|verify|release|break` adds an opt-in operator turn for any shared resource (`#607`). A tokenized TTL lease refuses a second holder with exit 3 and the holder's owner, operation and expiry. Only a SHA-256 of the token is stored, `break` needs an audited reason, and `--fingerprint` reports drift. No OS lock is held between calls, and normal tasks pay nothing.
- `retro-check --upstream` auto-filing now adopts an open upstream issue that carries the draft's `orch:friction-signature` marker (after the tracking marker, before a title match), holds a new filing when an issue with that signature closed within `preferences.retro.closed_dedup_days` (default 30; reads the local forge cache, ignores unverified entries), and holds a sixth new issue per target and UTC day (`preferences.retro.upstream_new_cap_per_day`, default 5). Adopting an issue never counts against the cap; each hold names `--upstream-issue URL`. Routed ledger rows now record `created` (part of `#608`).
- Polish CRA Slice 3d: honor `carb_decision == "redesign-required"` in `orch_review_policy._review_outcome`, retain `carb_decision`/`carb_state` in `orch_selection_history`, keep `orch_brief_bridge.recent_path_antibodies` active under `AO_NO_DAEMON=1`/`AO_ENGINE=python`, require `dirty is False` for `hygiene_delta`, and handle gitlinks (`160000`) in `is_hygiene_delta`. Part of #1329.

## 0.138.0

- `plan close` now prints non-blocking `advisory:` lines for what the close just settled: non-done rows it marked done (not when `--outcome dropped`), pending dispatch receipts it retired, and done rows whose cached forge refs are still open (local cache only, no forge call). Each names the exact next command (part of `#1260`).
- Wire `orch_review_carb` hot-path helpers (`annotate_round`, `delta_blocks_cap_landing`, `check_divergence`) into `orch_review_cap`, skip round-count increments for verified `hygiene_delta` rounds, preserve `hygiene_delta`/`lineage_depth` in `orch_selection_history`, and join `select.paths` onto `review-round` rows in `orch_brief_bridge.recent_path_antibodies` (single-pass O(N)). Part of #1329.
- `retro-check` prints one advisory line per signature that recurs in the ledger, with its count, repo spread and `skill_version` rate trend (`#608`). It is read-only: nothing is filed and clean ledgers print nothing new.
- Fix CRA Slice 3c-1 P2/P3 defects: enforce `High risk: source:` and safe `--no-replace-objects` refs in `orch_review_carb.is_hygiene_delta`, register opt-in `hygiene_paths` with empty default, include subtree OIDs and align Python/TypeScript `compute_deps_fingerprint` parity, keep pure Python CARB/lineage/ratchet rules active under `AO_NO_DAEMON`/`AO_ENGINE=python`, batch `collapse_certified_blobs` Git lookups, update `carb_state` on adjudicated `cap_decision` flips, and allow `final_pending` with zero hard blockers to land. Part of #1329.
- Print the pasted forge URL, not its ledger key (`https:-github...`), in the `orch.py scope` and `review-round` commands that `review-round --rebase-from` suggests. Running the old hint recorded an `unverified` ref identity that the rebase check rejected, so the same hint came back every time (`#1390`).

## 0.137.0

- The daemon wakeup services now isolate state per `targetThreadId`: `daemon.wakeup.expect`, `.cancel`, `.record` and `.poll` accept an optional `targetThreadId`, so an urgent flush, a completed or cancelled group, or an expiry on one thread never drops or mixes another thread's pending wakeups or expected groups. Omitting it keeps the previous shared behaviour, `daemon.services.status` still reports `wakeup.pending` and `wakeup.groups` summed across threads, and idle threads are dropped with at most 256 live (oldest evicted) (part of `#1260`).
- Report `done` plan rows whose tracker refs are still open. `item sync` and `board --reconcile` now query the refs of non-dropped `done` rows. `item sync` prints an `advisory:` line naming the open ref and the `orch.py item <plan> <id> --state pending` command, and `item sync --receipt` adds an `open_done` list (only when non-empty). `board` adds the same advisory as a note and no longer lists a plan in `close_due` while a done row has an open ref. Done rows are never rewritten or reopened by `--apply`, and `dropped` rows are ignored (part of `#1260`).
- Add `preferences.plans.overlap` (`off | advisory | hold`, default `advisory`): a new `item --dispatch` reservation now checks other in-progress items and unsettled dispatch reservations, in the same plan and in other open plans, for the same issue or PR ref. A bare `#N` is scoped only to its plan's declared `Repo:` (never `board.default_repo`); done, dropped, paused, blocked and unclaimed rows never conflict. `advisory` prints the conflicting plan, item and ref; `hold` refuses the reservation and names the `--dispatch STEP --abandon-dispatch` command that retires a stale one (`#492`, `#1334`). `--abandon-dispatch` now says whether the requested dispatch is unknown or already has a recorded child (part of `#492`, `#1334`).
- Add `preferences.plans.state` (`markdown | structured`, default `markdown`). With `structured`, every `orch.py` plan write (`item`, `item lifecycle`, `item sync --apply`, `--dispatch`, `decide`, `pause`, `plan close` and `plan reopen`) commits through `<plan>.catalog.sqlite` using the TypeScript engine from a prepared checkout or `ORCH_BIN` (a path or a bare name on `PATH`). An Items table edited outside `orch` is kept and reported, a plan in Markdown rollback refuses writes until `plan sync --file <plan.md> --resume-structured`, and `markdown` never reads the catalog (part of `#606`, `#1296`).
- Add `plan sync --file <plan.md> [--rollback | --resume-structured] [--json]` to the TypeScript CLI. It exits `2` when the catalog defers, including diverged tables and malformed `orch:items` markers when rollback is already active. TypeScript catalog writes now take the same kernel `flock` on `<plan>.items.lock` as the Python writers, so the kernel releases it when a writer is killed (part of `#606`, `#1296`).

## 0.136.0

- Add `#492` slice 1 scoped by-ref lookup and atomic update: `item <plan> --by-ref <ref> [--json]` / `--state <state>` in Python (under existing `.items.lock`, with strict `Repo:` scoping, `--from` parity, and Unicode-aware trailing ref boundaries) and `plan lookup --file <path> --ref <ref>` in TypeScript (part of `#492`, `#606`, `#1296`, `#1334`). Reference-style and bracketed shortcut links in `PR / issue` cells are ignored; use bare refs like `owner/repo#42` or inline GitHub URLs.
- Order `item ready` by critical path (longest downstream dependency chain first, plan order breaks ties; iterative, cycle-safe) and add `item ready <plan> --json`, which also prints the pending dispatch requests and the normalized `board.state_prefixes` (configured and casefolded) for other runtimes (part of `#492`, `#1334`).
- Add `plan ready --file <plan.md> [--state-prefixes-json <json>] [--json]` to the TypeScript CLI: pending items whose prerequisites are finished, longest downstream chain first, with Python's `item ready` rules for states, owner decisions and dependency problems (pause scopes and dispatch receipts follow in the next slice). Pass the output of `orch.py item <plan> ready --json` as `--state-prefixes-json` to use configured `board.state_prefixes`; the defaults are Python's, and `plan lookup` and `plan ready` now treat only column-0 headings as section bounds, so an indented heading no longer hides the Items table or adds a second Current state (part of `#492`, `#1334`).
- `plan ready` in the TypeScript CLI now reads the plan's `orch:paused` record (fences ignored, column-0 marker inside Current state, same item and ref scopes and repository inference as `orch_pause.py`) and `<plan>.dispatch.json` (strict schema, fails closed on malformed receipts), so held and reserved items are not listed as ready. `--json` adds `pending` (`request`, `item`, `step`), like `orch.py item <plan> ready --json` (part of `#492`, `#1334`).

## 0.135.0

- Add pure-Python `orch_review_carb` convergence evaluator and `hygiene_paths ∩ ¬High risk` delta check, and wire single-call `surgical_clean -> final_pending -> landed_review` resolution into `orch_review_correction.accept_verdict`. Part of #1329.
- Add pure-Git PR lineage metrics, sibling-and-base dependency fingerprinting, monolith split guard, certified blob carry-over (`orch_review_lineage.py`), and `v2+` Scope Ratchet projection in `orch_review_adjudicate.py` while keeping hard blocking classes unchanged and degrading cleanly under `AO_NO_DAEMON=1` / `AO_ENGINE=python` (Part of #1329).

## 0.134.2

- Require relevant substantive delta evidence when a `--delta-from` review resolves a blocking finding that predates a merge, holding non-empty post-merge deltas with only unrelated file edits, whitespace-only edits, file-mode-only edits, or add-then-revert changes as well as deltas spanning an unreviewed merge, and guiding recovery through missing `--merge-from` review(s) and a full review of the current range while keeping ordinary linear deltas and post-merge findings unaffected (#873).
- Reject unambiguous negation tokens (`no`, `not`, `none`, `never`, `neither`, `without`) before matching `known_pending` check names in `is_pending_checks_rejection` so literal check names like `"not"`, `"are not"`, `"No checks"`, or `"No CI"` cannot trigger a pending-checks retry, while preserving positive `not yet ...` templates and hyphenated check names (#1322).
- Accept strict single-line GitHub/GraphQL pending-check wrappers (`gh: Pull request Required status check "<name>" is expected.`, `gh: Required checks are pending (HTTP 422)`, and `GraphQL: Required checks are pending (enqueuePullRequest)`) when no non-422 HTTP code or partial GraphQL data is present (#1322).
- Reject duplicate JSON keys via `_no_dup_pairs` in `_gh` and `github_check_evidence` on `gh` exit code `0`, treating duplicate keys on `enqueuePullRequest` as `QueueOutcomeUnknown` with the `pending` attempt marker preserved (#1322, #1353).
- Validate raw GraphQL error messages with `_single_line` before `_forge_message` compaction in `_graphql`, fail closed whenever an `"errors"` key is present (including `[]`, `false`, or `null`), and reserve 400-char `_forge_message` truncation for display so multiple or long errors cannot hide a non-pending error and trigger a retry (#1322, #1353).
- Persist and reconcile the durable `pending` attempt marker across the `--receipt` GitHub queue path while preserving existing `admitted` markers across alternating single-call and `--receipt` flows without mutating or deleting them (#1322, #1353, #1359).
- Classify incomplete `enqueuePullRequest` acknowledgments (`mergeQueueEntry: null`, `{}`, or blank `id`) as `QueueOutcomeUnknown` unconditionally in both single-call and `--receipt` flows, reconcile already-merged PRs before preflight rejects `PR is closed` (preserving missing-`--target` validation and matching receipt `ref`), and omit invalid `--queue-confirmation` instructions when `--adapter github` is used (#1322, #1359, #1365).

## 0.134.1

- Mirror the structured `ITEMS:` line in the Python reviewer report contract (`review_report_contract`) and wire read-only `path_antibodies` projection into `orch_brief_bridge.compile_payload` with graceful degradation under `AO_NO_DAEMON=1` and `AO_ENGINE=python` (Part of #1329).
- Align `--merge-from` fix verification with `--resolves` by reusing `_delta_coverage` and `VersionObservation.preserves` in `_verified_merge_fixes` so clean deltas resolving `regression` or `design-gap` targets and verified delta chains (`H1 -> H2 -> H3`, clean or follow-up) carry across target merges while still failing closed on unverified roots, unqualified intermediate deltas, unresolved findings, and non-equivalent targets, skip qualifying reviews outside `relevant` (or recorded after the delta link that consumes their range) so conflicting `scope` author receipts on discarded branches or late patch-equivalent reviews do not block `land-check`, and preserve optional unscoped intermediate delta resolution qualification under low-risk policies (#862, #1337, #1351).
- Treat non-blocking merge-resolution reviews (`follow-up` and `accepted-risk` under landing policy) as merge evidence across merge-chain checks, resolution range validation, and landing recovery while rejecting blocking, policy-blocked, unvalidated, missing-scope, and malformed merge-resolution rows (#876, #1342, #1347).
- Emit missing merge-resolution review steps in `land-check` recovery actions and `--plan` output using the same helper as `review-round`, so following printed actions reaches `action: land now` without looping (#876).
- Allow `post_cap_fix_review: once` corrected final reviews to land when all projected findings are in `after_cap_nonblocking` (`follow-up`, `accepted-risk`), while still aborting to `close-and-redesign` for blocking classes, mixed findings, `regression` / `design-gap`, unclassified findings, or `unexecuted` checks (Part of #1329).
- Fix `final_pending` blocking findings returning `illegal-transition` by emitting `surgical_hard_fail`, skip generated/lockfile paths and handle multi-language comments in `debugFindings`, avoid endless `depth` resets for zero-LOC parents in `inferLineage`, and allow `sizeBudgetLoc: 0` to disable `size-budget` (Part of #1329).

## 0.134.0

- Gate `dual-engine-smell` behind opt-in `parityPairs` (default `[]`), exclude standard lockfiles/generated files and optional `generatedGlobs` from sieve heuristics, support `#`/`--`/`//`/`/* */` comment stripping without breaking Rust lifetimes, and allow custom `concurrencyLayers` keywords in `engine/src/review-pack/sieve.ts`.
- Emit `post_land_ci_delta` (transitioning to `final_pending`) when `state === "landed_review" && ciHygieneOnly`, and parameterize surgical and divergence thresholds on `ConvergenceInput`.
- Add threshold overrides and `allFiles` fallback to `engine/src/state-store/lineage.ts`, plus pure `computeDepsFingerprint` and `suggestSplitGroups` helpers in `engine/src/state-store/lineage-pack.ts`. Part of #1329.
- Request structured `ITEMS: <id>:<class>:<real|ci|contrived>` lines for non-clean reviewer verdicts and sharpen `REVIEW VERIFICATION:` to trust exact-SHA green CI when `rerun` is `false` in `engine/src/brief.ts`, and update `skills/agent-orchestration/references/review.md` to reflect existing `ITEMS:` parsing and `--adjudicate` support (Part of #1329).
- Extend Pre-Review Sieve v2 (`engine/src/review-pack/sieve.ts`) with optional mechanical failure blocker fields (`ciFailures`, `lintFailures`, `workflowFailures`) and pure heuristic warnings (`size-budget`, `dual-engine-smell`, `multi-layer-concurrency-smell`).
- Add pure `scriptc`-compatible convergent review budget state machine (`engine/src/review-budget/convergence.ts`) with exhaustive transition table, 0-cost hygiene deltas, verified clean `r3` delta handling, 2-round divergence circuit-breaker, and bounded surgical fix slot rules. Part of #1329.
- Wire `selectPathAntibodies` into `engine/src/brief.ts` via optional `antibodies` and `nowMs` fields on `BriefRequest`, emitting `PATH ANTIBODIES:` in Zone B (right after `PATHS:`) only when matching antibodies exist and registering it in `generatedFields` (Part of #1329).
- Add state-store v4 schema (`pr_lineage` and `certified_blobs` tables) with atomic `v1/v2/v3 -> v4` migration, deterministic Jaccard + linked-issue PR lineage inference with simplification reset, `v3+` unsplit monolith guard (`lineage-split-required`), and exact blob/deps carry-over certification (Part of #1329).
- Require contained fix reviews and intermediate reviews retiring pending findings to remain preserved across every merge on every ancestry path to the landing head, validating empty-interval SHAs and verifying non-automatic merge resolutions against fix paths and chained automatic-merge prefixes (#558, #1328).
- Fail closed on unreviewed or fix-touching non-automatic merges—including `-s ours`, `-X ours`, evil merges, renamed fix paths, octopus merges, and conflict merges that touch files modified by the fix—while keeping fast-forwards, automatic conflict-free two-parent merges, and reviewed conflict merges in unrelated files eligible (#558, #1328).
- Add multi-repo batched GraphQL observer (`BatchObserver`) with freshness-critical (`land-check` conditional 304 revalidation) vs aged-cache (`board`) modes, W2-23 #17 monotonic transition cursor and `{ requiresResponse: false, requestsWork: false }` informational envelopes, zero-API-call open-PR file overlap detector (`detectPrOverlaps`), additive daemon RPC routes (`daemon.forge.cursor.get`, `daemon.forge.cursor.advance`, `daemon.forge.overlap`), and optional observer-cache read hook in `orch_item_refs.py` (#607, #610).

## 0.133.0

- Resolve reviewer and implementer models by canonical catalog IDs, explicit aliases, and declared namespaces so mis-familied aliases, underscore variants, and namespace duplicates cannot satisfy independent review.
- Store verbatim catalog IDs in dispatch receipts while accepting unique legacy `norm()`-rewritten IDs when reading historical receipts, check fallback `norm()` collisions in shared `resolve_implementer` priority order (stopping at the first matching spelling), keep `handback` `dispatch-check` matching case-insensitive for tagged IDs, and name the next `land-check` command on attestation holds.
- Print `catalog_id=` on `select` dispatch lines when the offered spelling differs from the catalog ID, strip `@ effort` and dispatch pool prefixes on `review-round --implementer`, and warn on near-miss `class:auto-activating` spellings in `policy --check`.
- Anchor Merge Queue landing receipts and in-flight admission to `Policy-Blob-Hash` (`sha256` of committed `.agents/orchestration.md` and `AGENTS.md` blob OIDs, fetched in the same GraphQL preflight query) plus `merge-base` and ancestor checks, with safe read-only `--refmap=` auto-fetch for missing commits; fail closed on policy edits, force-pushes, merge-base shifts, or linked-issue drift.
- Release `ledger.jsonl.reviews.lock` before gate evaluation and forge network calls, acquiring `.reviews.lock` only for atomic ledger snapshot/append and isolating concurrent PRs on per-target `land.<sha256(target)>.lock` locks.
- Add optional `Merge-queue-checks: auto | before-enqueue | in-queue` repository policy key (default `auto`) with 4xx pending-check degradation in `in-queue` and bounded `--wait-checks` polling on `land-check --operation merge`.
- Add single-pass in-memory ledger snapshots in `review-round` and `land-check`, and composable `review-round --land` (compatible with `--adapter`, `--target`, `--risk`, `--wait-checks`) returning `queued`/`merged`, `waiting_checks`, or `held:<reason>` with the exact next `action:` command.
- Allow `orch.py correct-identity` to re-home misattributed `external: "unverified"` bare `PR-N` rows to a different repository when run from the destination checkout with fetch-proven canonical target evidence, recording an append-only `identity-correction` event with `rehome_from` (#1299, #1314).
- Fail closed on re-homing already fetch-proven, adapter-proven, legacy, or `kind: "unverified"` rows, blank or padded `ref_identity.namespace`, padded `repo`, `rehome_from`, or source `row["repo"]` values, missing or adapter-only target proof, mismatched targets, and conflicting corrections across both `bindings()`/`load_bindings()` and `Scope` projections.
- Point users who supply an unproven cross-repository `--ref` on an `external: "unverified"` row to rerun with `--repo-dir <its checkout>`, and bump `_INDEX_FORMAT` to `4` so cached identity indexes rebuild with `rehome_from`.

## 0.132.0

- Exclude `@swarm-ax/swarmready-tools` and its 5 active native POSIX packages from `minimumReleaseAge` in both `engine/pnpm-workspace.yaml` and `engine/tooling/cross/pnpm-workspace.yaml`.
- Replace the unbounded local `unittest discover` instruction in `AGENTS.md` with bounded `python3 tools/repo.py unit-shards --base origin/main --run`, and add a two-line ephemeral PR-Owner contract to `references/brief-template.md`.
- Add persistent read-only `index-store` ledger RPC sessions (`daemon.ledger.ref`, `daemon.ledger.usage`, `daemon.ledger.close`) mounted in `orchd` with bounded LRU eviction, idle/shutdown handle cleanup, tail-replay parity, strict param validation, `AO_LEDGER_INDEX=0` / `AO_NO_DAEMON=1` disablement, and zero-`fsync` immutable SQLite reads (#601, #621).
- Reuse `daemon.ledger.*` from `orch_projection.py` over the existing UDS socket with transparent fail-open fallback to the subprocess/JSONL path (`WRITES_ENABLED` remains `False`).
- Unlock live `pipe` DAG execution and add `pipe batch` JSONL stop-on-first-hold batching (#605), preserving primitive `orch.py` exit codes and `action:` lines, supporting `StateStore` idempotency-key replay, and honoring `--dry-run` and `AO_PIPE=0`.
- Add deterministic CI failure classifier (`infra > env > intermittent > defect`), write safety taxonomy (`read | idempotent | once`) that restricts `"idempotent"` retries to intrinsically idempotent HTTP methods or verified deduplication allowlist endpoints and never retries ambiguous once-only writes on `ForgeClient`, and the AST-based `tooling/forge-call-guard.ts` direct-call guard (#610, #1288).
- Add a dedicated `native-release.yml` workflow to build, checksum, and upload the five active POSIX native executables on published `v*` releases with artifact-only `workflow_dispatch` dry runs (#622).
- Expand opt-in automatic risk coverage for CI, repository policy, hooks, and release paths. Allow repository glob exclusions and apply the same rules to retro lanes.
- Bind clean dirty-tree `review-round` candidate-hash manifests automatically to matching commits in `land-check` without extra reviewer turns, and reject delta-only review chains that lack a full pass.
- Switch non-breaking release notices to pull-on-turn (0 push `release notice:` lines; `.skill-versions.json` pull path preserved), exclude closed/retired/non-active plans even under `release.notify: all`, and document the Control Plane / Data Plane boundary and 3-tier in-place context refresh.
- Refine `evaluateCleanLand` to accept non-negative follow-up counts and in-queue pending CI checks while failing closed on missing cross-family verification and failing/unknown CI (#1286).
- Hold `land-check` when a later dirty-tree blocking finding covers a range contained inside the landing range, emitting a full-review command for the committed landing range (#724).
- Run repeated CLI calls in-process with per-subcommand smoke checks in heavy test modules.

## 0.131.0

- Reserve retro fixes by cause and count them toward the daily cap when their worker runs are bound. Pending reservations expire or can be released when resolved by an evidence comment.
- Scope numeric owner pauses to their repository so matching issue or PR numbers in other repositories can proceed.
- Reuse verified CI results for title and body edits and for identical merge queue commits pushed to main.
- Cache rotated ledger summaries separately and compress shadow evidence to reduce writes on append.
- Allow AO_TEST_TMPDIR for test scratch and use shared memory when space permits.

## 0.130.0

- Let dispatch-check bind and replay selection receipts for exact bare refs in the same project while retaining their unverified forge identity.
- Resolve routine plan decisions within existing authority and verify required tracker refs before declaring work complete or idle.
- Add an engine forge client with one-request GraphQL preflight, conditional REST reads with ETag persistence hooks, and shared request admission and backoff.
- Add a resumable pipe runner with atomic journal checkpoints, byte-bounded results, and a read-only Git fetch auto-heal executor.
- Add bounded command output summaries with raw log digests, asymmetric review cascade decisions, and decaying path-scoped review invariants to the engine review pack.
- Add a standalone Adaptive Routing v2 library for quota pricing, ability fitting, reviewer selection, queue estimates, and offline policy evaluation.
- Add a synchronous wakeup snapshot evaluator for daemonless harnesses.
- Add a standalone shadow projection for obligation evidence, authority decisions, and replay-safe plan closure.
- Compare replay command outputs and include optional parity metrics in release notes.
- Add the npm wrapper launcher and release asset staging helper (#622).
- Accept case-insensitive `FINDINGS: none` and blank `FINDINGS:` as zero findings on clean report imports.
- Clarify review follow-up destinations, omit empty follow-up clauses, and document pending required CI as check status.
- Avoid invalidations for parser help and recognize repository name aliases in event labels.
- Skip advisory gate replay for release metadata and suite weight edits, and replay gate stories in a bounded process pool.
- Reuse repeated Git reads within an orchestration command and speed up admission and snapshot tests.

## 0.129.0

- Expose daemon JSON-RPC routes for service counters, wakeups, ambient probes, ETags, effort ceilings, and advisory autopilot decisions over the existing transports.
- Retry optional SQLite attachment after a busy open and align in-memory effort ceiling ordering with SQLite.
- Add local `reviewers` CLI commands for calibration tables, ranking, delta rotation, and orchestrator abuse evaluation.
- Record the reason and review round count in landing friction notes for review-cap holds.
- Print the reviewer report contract at dispatch and include a corrected header example when report import fails.

## 0.128.0

- Require GitHub CLI 2.48 or later for the GitHub adapter and warn about older installations in `orch.py check`.
- Give each daemon shared singleflight, burst shaping, wakeup coalescing, and ambient probe services. Report aggregate counters in daemon health and support optional persistent ETags and effort ceilings via `AO_DAEMON_STATE_STORE` (a SQLite path in a private directory).
- Add standalone reviewer over-severity scoring, warm delta rotation advice, sampled shadow audits, and sequential adjudication abuse detection.

## 0.127.0

- Show seven-day issue inflow, outflow, net change, and the open total per repository on the board, with a priority breakdown when available. During reconciliation, cache the forge snapshot and advise coordinators when net inflow grows on consecutive days.
- Remove the temporary swarmready#566 idempotency mismatch workaround now that @swarm-ax/swarmready-tools@0.6.0 excludes actor from the put fingerprint. Real mismatches report `evidence: store command failed (exit N)` without writing a receipt.
- Accept optional pull request body text during landing preflight so existing clean reviews count toward landing.

## 0.126.0

- Import optional review items, block CI failures, and audit evidence-backed finding dispositions through landing.
- Warn and continue when repository policy JSON contains undeclared option keys. Set an optional minimum skill version to hold landing, review, and dispatch until the installation is updated.

## 0.125.0

- Add engine CLI commands for compact rule lookup and version differences, review packs and sieve checks, and dry-run pipeline validation.
- Persist REST ETag entries and runtime effort ceilings in the SQLite WAL state store.
- Add standalone singleflight, conditional ETag caching, and fair-share request shaping.
- Add standalone wakeup coalescing, ambient probe scheduling, and opt-in autopilot policy evaluators.
- Record a full review that resolves earlier findings after a verified linear rebase. If the ranges cannot be paired, print one full-review or Git recovery action.
- Isolate engine tooling test fixtures from parallel source scans.

## 0.124.0

- Add standalone helpers to compile and look up compact rule cards and summarize changelog entries within a semantic version range.
- Add a standalone declarative pipeline executor, preflight repair planner, and effort ceiling evaluator.
- Add a standalone mechanical review sieve and semantic diff pack library.
- Opt into one corrected candidate after the review limit with `post_cap_fix_review: once`. Recover the exact reviewer and range across retries. The default remains `never`.

## 0.123.1

- Use one decision for selection, dispatch verification, landing and review plans. Isolate reminder failures and suggest counterexample tests after findings or regressions.

## 0.123.0

- Store review adjudications and incremental reviewer calibration and orchestrator audit rollups in the WAL state store.
- Extract review cap reporting and add a pure cap transition model. Existing CLI decisions and configuration remain unchanged.
- Hold reviews and landing when required verification is marked unexecuted, and record exact-range owner waivers in landing evidence.

## 0.122.0

- Record numeric and boolean task features and distinct quota exclusion counts on selection receipts.
- Inspect active capability quarantines with `probe --capabilities`, compare discovery captures with `check --available @discovery.json --previous-discovery FILE`, and surface quarantine advisories during selection (Part of #541).
- Use typed VersionFacts for ordinary reviews, replay from the normalized historical merge base (#819), and ignore checkout_head telemetry in decisions.
- Verify review carry across rebases, pin final reviews to explicit ranges and require fresh approval when the landing target moves.

## 0.121.0

- Record explicit model and effort overrides with a reason in selection receipts while enforcing eligibility and existing approval grants. Keep automatic orchestrator effort defaults within the over-pace guard and show the earliest known quota reset when no T4 offer can dispatch.
- Attribute live dispatch checks and explicit capability failures to their harness and provider so model views can report capability quarantines and recovery.
- At the ordinary review limit, require the eligible clean receipt for the exact landing range. Recheck review admission before replaying a successful selection or binding.
- Isolate retro reminders from gate decisions and suggest a counterexample test after review findings. Set `preferences.review.counterexample_advisory` to `off` to disable the default `warn`.
- Reuse the parsed catalog in gate-budget test replays while giving each command an independent copy, and reuse Git checkout probes across control commands until the checkout changes.
