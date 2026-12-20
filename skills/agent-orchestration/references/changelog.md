# Orchestrator changelog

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
