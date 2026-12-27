# Orchestrator changelog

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
