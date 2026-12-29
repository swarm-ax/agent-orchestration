# Repository orchestration policy

Run `scripts/orch policy --check` (add `--repo-dir DIR` outside the checkout) to validate the policy and follow its final line.

Use `--repo-dir DIR` on any command that accepts a checkout. For repository names, use `--repo-name NAME` on `land-check` and `review-round`.

## Contract

Use one `- Key: value` bullet per field. Follow the [example](#example), then run `scripts/orch policy --check`.

### Skill compatibility

Unknown keys in JSON option objects warn and are ignored. Invalid values for known keys still fail validation.

### Typed fields

| Field | Grammar | Effect and validation (`scripts/orch policy --check`) |
|---|---|---|
| `Skill-version` | `>=X.Y.Z`, optional | Set to the first release that enforces a stricter requirement. An older or unavailable installed version holds `land-check`, `review-round`, and `dispatch-check`. Read-only commands such as `policy` and `scope` warn. Follow the update instruction in the diagnostic. |
| `Merge-queue` | `on` or `off` | Omit for [adapter detection](#landing-adapter). Set `on` for a queue that tests the merged result or `off` for direct landing. |
| `Merge-queue-checks` | `auto`, `before-enqueue`, or `in-queue` | Default `auto` (holds on pending required checks before admission). Set `in-queue` to submit immediately while required checks are pending and degrade to `checks-pending` only on an unambiguous HTTP 422 or GraphQL pending-required-checks rejection (permissions, conflicts, failed checks, and ambiguous errors hold as forge failures); set `before-enqueue` to require green checks before calling `enqueue`. |
| `Merged-result check` | JSON array of command arguments | Default unset. Run the command in a temporary directory containing the merged tree when the target has moved. |
| `Merged-result env` | JSON array of environment variable names | Defaults to `[]`. Pass additional caller variables to the merged-result command; list only values safe to expose to candidate code. |
| `Models` | `;`-separated `<task-type> → family:<catalog family>`, optional trailing `(<note>)` | Supply a rated catalog family or record the model for research. |
| `High risk` | `;`-separated items: `<glob>` (`db/migrations/**`), `source:<repo-relative path>` (file defining risky paths), or `class:<short phrase>` (judgment class) | List repository-specific gates and manifests explicitly. See [automatic landing risk](#automatic-landing-risk) for the built-in class. Other classes require judgment. |
| `Known failures` | `;`-separated `/regex/ => <action>` where `<action>` is `rerun` or a command in backticks | Use case-insensitive patterns without regex flags. Apply [failure classification](supervision.md#failure-mode-retries) before investigating code. |
| `Repo-name` | canonical basename, e.g. `example-app` | Canonical name for shared records. |
| `Ledger` | JSON object with optional `daily_min_ratio` (number 0–1), `daily_min_baseline_rows` (positive integer), `daily_timezone` (`local` or IANA name), `friction_default_category` (category), `friction_default_severity` (`P0` through `P3`) | Set user defaults in [assets](../assets/assets.example.yaml). Keep usage records local. Also accepts boolean `usage_enabled` and positive integers `usage_source_bytes` and `usage_max_rows`. |
| `Usage` | JSON object with optional boolean `flag_unapproved_fast` | See [usage telemetry](usage.md). |
| `Context` | JSON object with optional `refresh_percent` (integer 1–100 or `null`) and `refresh_tokens` (positive integer or `null`) | See [context refresh](supervision.md#context-refresh-at-batch-boundaries). |
| `Tick` | JSON object with optional positive integers `interval_minutes`, `stall_minutes`, `max_quiet_ticks`, `pr_hold_hours`, `signal_timeout_seconds`, non-negative `jitter_seconds` (integer), `stall_minutes_by_work_type` (lowercase slug to positive minutes), and `signals` (array of local signal names) | Use the [supervision loop](supervision.md#supervision-loop). |
| `Surface` | JSON object with optional [surface settings](#surface-settings) | Configure [surface settings](#surface-settings). |
| `Supervision` | JSON object with optional `report_progress` (`on-state-change` or `always`) and `child_health` (`off` or a map of positive integer `window_hours`, `cap_closures`, and `escalations`, and integer `repeat_friction` ≥ 2) | Use [completion notices](supervision.md#completion-notices) and [child health](supervision.md#durable-orchestration-state). |
| `Release` | JSON object with optional `notify` (`active-only`, `all`, or `none`) | Legacy: releases use pull-on-turn and push no notices, so `notify` no longer changes `tools/repo.py release`. |
| `Worktrees` | JSON object with optional retirement mode and thresholds | See [worktrees](#worktrees). |
| `Board` | JSON object with the optional [board settings](#board-settings) below | Configure [board settings](#board-settings). |
| `Review-options` | JSON object with optional positive integer `max_rounds`, booleans `stop_on_regression` and `block_followups_before_cap`, `after_cap_blocking` array of distinct `regression-vs-base`, `security`, or `data-loss` values, `after_cap_nonblocking` array containing `follow-up` and optionally `accepted-risk`, and non-negative integer `max_self_passes` | Set `followup_target` to a non-empty single-line aggregate target for minor review findings (default unset; overrides `preferences.review.followup_target`). Include `cross_family_high_risk` (`true`, `false`, or `"strict"`) or boolean `allow_authorized_exception`, or scope the reviewer requirement with `by_harness: {"harness-id": {"cross_family_high_risk": true}}`. Override `preferences.review.round_counting` with `round_counting` set to [`patch` (default) or `review`](review.md#re-reviews-and-evidence-packs). Set `on_cap` to `final-review` (default), `close-and-redesign`, or `ask` to override `preferences.review.on_cap`. For `final-review`, set `post_cap_fix_review` to `"once"` to allow [one corrected candidate](review.md#re-reviews-and-evidence-packs) or `"never"` (default) to pin the original. The target branch overrides `preferences.review.post_cap_fix_review`. Set `chain_automatic_merges` to `false` to disable chaining (default `true`). This setting applies only [before the cap](review.md#re-reviews-and-evidence-packs). Use `reviewer_runs_ci_suites`, `text_only_paths`, and `changelog_fragment_dir` for [verification and text-only deltas](review.md#re-reviews-and-evidence-packs). See [harness precedence](harness-settings.md#review-requirement). |
| `Refusal` | JSON object with optional nonnegative integer `retries`, boolean `reword_first`, and positive integer `max_families` | Use [failure classification](supervision.md#failure-mode-retries). |
| `Review-skip` | `;`-separated `provider-instance -> repo-relative-glob` entries | Pass changed paths at reviewer selection. |
| `Rebalance` | `auto`, `suggest`, or `off` | Verify the target is idle before moving it. |
| `Publish-mode` | `draft+hold`, `ready+hold`, or `queue-on-publish` | Default: `ready+hold` when the item requires review before merge, otherwise `queue-on-publish`. `queue-on-publish` applies only when review before merge is not required. Pass the review requirement to [launch](brief-template.md#inputs-and-defaults). For a hand-written brief, resolve it with `scripts/orch policy --review-required yes|no`; apply the [review hold rule](review.md). |
| `Worker-self-review` | `none`, `cheap`, or `full` | Set the pass depth in the worker brief. |
| `Review-signal` | `status:<context>`, `label:<name>`, or `none` | Defaults to `preferences.review.signal` (`none`). See [review attestation](review.md#review-attestation). |
| `Review-attest` | `reviewer` or `orchestrator-with-run-id` | See [review attestation](review.md#review-attestation). |
| `Prod` | `;`-separated host names or glob patterns | Use the [production gate](orchestrator.md#production-changes). |
| `Prod-remote` | Git remote name: ASCII letters, digits, `_`, `-`, or `.`, starting with a letter, digit, or `_`; no `..` or trailing `.` | Override `preferences.prod_remote` for the [production gate](orchestrator.md#production-changes); unset defaults to the global preference, then `origin`. |
| `Prod-changes` | `delegate`, `direct-on-incident`, or `ask` | Use the [production gate](orchestrator.md#production-changes). |
| `Prod-window-override` | `ask` or `allow` | Set policy for shortening a production observation window. |
| `Owner-language` | language tag, e.g. `es` | Set the repo’s reporting language. |
| `Report-acks` | `true` or `false` | See the skill’s reporting procedure. |
| `Retro lanes` | JSON object mapping repo-relative globs and optional `default` to `direct`, `reviewed-pr`, or `owner-decision` | See [retro policy](#retro-policy) for the minimum version, matching, and defaults. |
| `Priority` | JSON object with `enabled`, `default_reach`, `skill_reach`, and `thresholds` | Override [effective priority settings](improvement.md#friction-and-the-retro-loop). |
| `Retro` | JSON object with `advise_on_land` and `advise_on_item_done` (booleans, default true), `max_groups_per_day` (positive integer), `reservation_hours` (positive integer, default 2), `min_gap_hours` (nonnegative integer), `bypass_severity` (`critical`, `high`, `medium`, `low`, `off`), `cap_exempt_severity` (`off`, `critical`, `high`), `hold_dedupe_minutes` (nonnegative integer, default 60, zero disables cross-second dedupe), `gate_manual_clear_ratio` (0–1), and `gate_min_resolved` (positive integer), all optional | Configure [retro eligibility and the dispatch cap](improvement.md#friction-and-the-retro-loop) and [gate friction](improvement.md#gate-friction). |

**Adopt**: update agent-orchestration to v0.82.0 or later before adding `Merge-queue`, `Merged-result check`, or `Merged-result env`, and update before adding `Merge-queue-checks` (set `Skill-version` when strict enforcement is required). Older installations reject unrecognized top-level keys on receipt-backed landings.

### Repository path globs

`High risk`, `Review-skip`, and `Retro lanes` match paths case-sensitively on every platform. Write normalized repo-relative patterns; a trailing `/` is supported. Avoid repeated separators, `.` path segments, and a leading `!`. Negated character classes (`[!…]`, `[^…]`) are rejected in these fields; list allowed characters instead. Run `scripts/orch policy --check` or `scripts/orch check` to validate these rules.

### Automatic landing risk

Set `High risk: class:auto-activating` to classify changes to CI, hook, release,
and orchestration configuration automatically. Configure the [high-risk review
requirement](harness-settings.md#review-requirement) to enforce cross-family review.
Run `scripts/orch policy --full` in an opted-in repository to print the matcher’s exact
patterns. Documentation and test paths are generally filtered, with
`.agents/orchestration.md` included as policy.

Set `Review-options.auto_activating_exclude` to repo-relative globs (default `[]`).
For example, add `"auto_activating_exclude": ["hooks/react/**", "release/notes/**"]`
to the existing `Review-options` object. Exclusions apply only to the automatic
class. Explicit `High risk` globs, `source:` entries, and stricter retro lanes keep
their effect. For a gitlink or unresolved subtree, use a pattern covering its
whole directory, such as `release/notes/**`. Run `scripts/orch policy --check` to validate
the policy. Older versions warn and ignore the exclusion key.

### Descriptive fields

| Field | Effect |
|---|---|
| `Implement` | Skills or guides the implementing worker must follow (named explicitly in implementation briefs; may reference repo overlap tooling for `references/supervision.md`). |
| `Review` | Review skills or checklists the reviewer must apply (named explicitly in review briefs). |
| `PR` | Skill or workflow used to open or update pull requests (named explicitly in PR briefs). |
| `Land` | Adapter or documented process that consumes the [landing receipt](#landing-adapter) to queue or merge. |
| `Retro land` | Free-text directions for legacy verification, or a verification command or `required-checks` when `Retro lanes` is declared. See [retro policy](#retro-policy). |
| `Conversations` | Use `ask` or `allow` for top-level launches. Apply the [authorization gate](../SKILL.md#7-decide-ask-report). |
| `Verification` | Default command text for a compiled brief's `VERIFICATION` block. Omitted by default. A non-empty authored block overrides it. |
| `Evidence` | Verification evidence expected by change type (`references/verification.md`), scaled by `preferences.evidence` in `assets.yaml` (Precedence 2). |
| `Checkpoints` | User-visible surfaces or taste choices that trigger a design checkpoint (`references/verification.md`). |

Shared retro ledgers require v0.68.0 or later on every reader so `dispatch-exempt` and `dispatch-hold` stay out of implementer attempts.

### Retro policy

- **Adopt**: require agent-orchestration v0.67.0 or later before adding `Retro lanes`. Older versions treat it as an unknown key, so receipt-backed `land-check` holds every PR governed by that base policy. Legacy `Retro land` requires v0.25.0 or later. Upgrade every reader before adopting `required-checks`; older readers treat it as a command.
- **Classify**: for each path, use its strictest matching rule in the order `direct`, `reviewed-pr`, `owner-decision`.
  Unmatched paths and pathless findings use the repository's `default`, then `preferences.retro.default_lane` (`reviewed-pr`).
  Matching `High risk` rules, including [automatic landing risk](#automatic-landing-risk), set a floor of `reviewed-pr`.
  For a directory, consider descendant rules and include the default unless a rule covers every descendant.
  Dispatch keeps the entry lane as a floor for gitlinks, absent paths declared with a trailing `/` or `/.`, and directories under symlinked parents.
  It also keeps that floor when reading or decoding Git index output fails.
  For a gitlink in the final diff, take the stricter lane from classifying its entry as a path and as a directory.
  Use the strictest lane across all paths.
- **Supply paths**: pass literal repo-relative paths without `*` or `?` to `--paths`, or use a Markdown `--issue-body` with one `Files` section and one such path per bullet.
  Use a trailing `/` to declare a directory even before it exists. In `--paths`, a trailing `/.` also declares a directory. Existing checkout directories also represent subtrees.
  In `Files`, write a plain path without spaces or enclose it in a code span. Both forms reject commas, semicolons, and a final period in the path.
  After a code span, introduce an explanation with a spaced dash. Start multiline HTML comments on their own line.
  Pass an empty `--paths` for a pathless finding.
- **Restore policy access** when `retro-check --dispatch` reports an unreadable policy.
  The command exits 1 before recording the dispatch, even without `Retro lanes`. Follow its `action:` line to check the repaired policy.
- **Verify**: with `Retro lanes`, set `Retro land` to a local pre-check command, optionally in backticks, or `required-checks` when the forge enforces required checks on the merged result. The forge gate is authoritative in either case; a local pre-check need not be stronger. The landing recheck reads policy from the target base tip and classifies the diff from the merge base to the PR head. Fill command placeholders with the live landing inputs. With legacy lanes, the free-text directions describe how to obtain the final-SHA lane and verifier. Follow the applicable [retro landing steps](improvement.md#friction-and-the-retro-loop).

### Board settings

Set `preferences.board` in [example assets](../assets/assets.example.yaml) or use the same keys in the policy’s `Board` object. Use a plan-specific `Repo: owner/repo` when plans cover different repositories. Run `scripts/orch board --reconcile` and follow its final line for a one-off reconciliation.

## Landing adapter

Run trusted installed tooling.

```sh
scripts/orch land-check --ref ITEM --risk LEVEL --target ITEM --adapter ADAPTER --operation merge
```

Use the canonical `HOST/REPO-PATH#ITEM` for `--target` and record from a checkout whose
effective fetch URL matches that repository. A fork checkout can use its upstream remote.
Use [captured discovery](harnesses.md#capture-discovery) and the PR ref for attestation attempt logs.
`scope` and `review-round` can use a forge-confirmed linked issue for the same reviewed range.

Fetch the live target tip and PR head; live adapters auto-fetch missing base or head SHAs
read-only while keeping local refs intact. Preflight reads policy and ledger identity from the
base tip's `.agents/orchestration.md` or `AGENTS.md` Orchestration section. Add `--wait-checks`
to one-call `--operation merge` (without `--receipt`) for bounded polling while required checks
finish. Follow the final `held: …; action: …` line for recovery. Reuse the one-call command to
check a queued PR.
*Done when*: the decision is `merged`, or a hold gives the next command.

### Receipt fallback

Run preflight with `--write-receipt FILE` in place of `--operation merge`. For a live adapter,
reuse the preflight inputs with `--receipt FILE --operation merge`. Use the same canonical ref
for both `--ref` and `--target`. After queue admission, use the printed `--status` command to
verify the live outcome when the adapter supports it. Otherwise use the repository's queue
status process.
*Done when*: the reviewed head is merged, removed with a reason, or held with a next command.

For decision-only `land-check`, fetch the remote default branch immediately before running the
command. Pass `--base` on that branch to identify the reviewed range. If the target is unknown,
follow the printed remote setup command or use a forge adapter for the PR's exact target.

### Merged-result check

The merged-result check runs PR code unsandboxed with the operator's permissions. It has a
60-second timeout per Git command and a 300-second timeout for the configured command. It
inherits `PATH` and `LANG` and uses temporary `HOME` and `TMPDIR` paths. `Merged-result env`
adds explicitly named variables to the configured command only; `GIT_INDEX_FILE` is excluded.

Stop and wait for every background process started by the check before it exits. On POSIX,
`land-check` warns about descendants it observed that are still alive after the check finishes
or times out. A process that detaches between snapshots can escape detection.

### Adapter contract

- **GitHub**: use `--adapter github` with authenticated `gh >= 2.48` (required for `gh api --paginate --slurp`), a canonical
  `HOST/OWNER/REPO#NUMBER`, and an effective review signal of `none`.
  Direct merge defaults to squash and can be set with `--merge-method`. GitHub.com fetch URLs can use SSH over `ssh.github.com:443`.
  The adapter reads the exact base ref at preflight and before merge. GitHub enforces the
  expected head. The base branch or tip can still change between the final read and the write.
  Set `preferences.landing.github_check_evidence: true` in assets to read the PR's
  GraphQL check rollup as advisory evidence for its exact head. The preference defaults to
  `false`. Opting in adds one read per eligible `land-check` invocation. Clearing a
  follow-up reuses the result.
  `CI at <head>` lists passed, failed, skipped, and pending checks. An `advisory: CI failed`
  line names failures. An unavailable or stale rollup produces an advisory. Advisory checks
  include `required` when the source provides a boolean `isRequired`, which the `gh`
  status rollup typically omits. A failed run takes precedence over other runs with the
  same name.
  Queue admission uses a separate status and check-rollup read before enqueue. Give the
  token access to check runs and commit statuses. The query retrieves up to 100 contexts
  per page. If `--status` cannot read the rollup, it reads queue status alone and notes
  the missing check evidence. If the rollup names a different commit, use the printed
  checks command to verify the reviewed head and follow the repository's `Land` process.
- **Executable adapter**: pass a trusted executable path outside the candidate checkout as
  `--adapter`. The executable reads one JSON request on stdin. For `{"operation":"read","target":"HOST/REPO-PATH#ITEM"}`,
  return the canonical `repo` (`HOST/REPO-PATH`), `target`, branch name `base_ref`, and full
  commit SHAs `base` (live branch tip) and `head` (item). Writes also receive `repo`,
  `expected_base_ref`, `expected_base`, and `expected_head`. Check those values before writing,
  apply forge preconditions where available, and exit zero on success.
  One-call landing requires live `status` with the write preconditions. Report `pending` or
  `merged` with the full source `head` and branch `base_ref`; include merged commit `sha` for
  receipt status. Report `removed` with `reason` and a stable, unique `removal_id` for the
  removal event, or `not admitted` with an optional `reason` when the forge has no
  admission for the requested range. Report write errors on stderr and exit nonzero.
  **Receipt queue recovery.** An uncertain `queue` failure causes the next merge attempt
  with that receipt to call `status` first. Surface a definite rejection as the forge's
  HTTP 4xx response other than 408, or as a GraphQL rejection with a message and no
  mutation result. If status cannot confirm the outcome, verify the printed target,
  branch, and head in the forge queue and run the printed `--queue-confirmation`
  command for what you observed. A pending confirmation records admission. An absent
  entry permits one retry after you resolve any removal reason.
  The queue lock `land-queue.<hash>.lock.sqlite`, named by the SHA-256 of the attempt path
  `<receipt>.queue-<range-hash>`, stays beside the receipt after admission so concurrent
  invocations can use the same lock; when its path would pass SQLite's 504-byte limit, it
  stays in the nearest ancestor directory where it fits.
  To transfer evidence from an issue, return
  `linked_issues` in `read` as an array of canonical forge-confirmed issue refs. Omit the field
  or return an empty array when the adapter has no verified links.
  When the same read supplies CI for `head`, include optional `draft` (boolean) and
  `checks` (array). Each check has a `name` and a case-insensitive `status` of
  `passed`, `failed`, `skipped`, or `pending`. The adapter also accepts `success`
  as passed, `failure`, `error`, `cancelled`, and `timed_out` as failed, and
  `neutral` as skipped. Set `required` to a boolean when known. A failed check
  with missing or invalid `required` is reported as having unknown required status.
  For a configured review signal, the request also carries `attestation`. Verify its item,
  head, signal, author, and run from the live forge. Own live verification and available
  atomic preconditions. Return the verified attestation as the `attestation` field in the read response and recheck it before each write.
- **Documented process**: use receipt preflight with `--forge-state FILE` and the range and any available CI fields
  above. Reuse the saved response with `review-round --forge-state FILE` when it has
  a `checks` array for the reviewed item and commit. The
  repository's `Land` process verifies live signal provenance when configured, reruns
  preflight with current evidence, and compares the receipts immediately before each write.
  The consumer owns live provenance and applying the forge's available atomic preconditions.
- **Queues**: follow [precedence](#precedence). When the target omits `Merge-queue`,
  `preferences.landing.merge_queue` defaults to `auto`. It reads GitHub's branch queue
  once per run or the adapter's optional `merge_queue` boolean. A failed GitHub queue
  lookup holds one-call landing. Use `required` to require confirmation or `off` to disable
  detection and explicit admission.
  With a queue and no `Merged-result check`, `--operation merge` submits the reviewed head
  through `queue` and keeps receipts (with valid `policy_blob_oid` and `linked_issues` anchors)
  and in-flight admission valid across fast-forward target advances (`M1 -> M2`) when `head`,
  `base_ref`, `linked_issues`, `merge-base(M2, head)`, and the committed regular-file policy
  blobs (`.agents/orchestration.md` and `AGENTS.md`) stay unchanged. Missing or malformed
  anchors, symlinked policy files, policy edits, linked-issue drift, force-pushes, merge-base
  shifts, or a configured `Merged-result check` fail closed.
  Keep merge-time gates on the forge. Configure `Merge-queue-checks` ([typed fields](#typed-fields)) to
  control admission when required checks are pending. GitHub receipt status identifies pending
  required checks, the merge state, or a removal reason when available. Without a live adapter,
  use the target's `Land` process to verify the receipt before admission.
- **Attestation input**: supply JSON with `target` (the canonical item the signal came from),
  `head` (the full SHA it attests to), `signal`, `run_id`, `provider`, `model`, and `posted_by`
  (`reviewer` or `orchestrator`). Supply `author_run_id` for a reviewer post or `report` for a relay.
  Decision-only `land-check` still accepts older files without `target`.

### Legacy review state

For a pending review or approved exception recorded under a legacy ref, the owner can associate
that ref with a canonical forge item in base `assets.yaml`. `preferences.review.legacy_item_refs`
is base-only and defaults to `{}`. Use the canonical ledger repository name in `repo`.

```yaml
preferences:
  review:
    legacy_item_refs:
      "forge.example/team/example#7": {repo: example, ref: PR-7}
```

Use the stored spelling. For an unscoped follow-up, use the printed `followups --rekey`
command once its item is verified. For stale work, run the printed clear-and-retry command.
If several entries share a ref, choose one by the printed origin and `--entry` command.
Record receipt evidence under the canonical forge item from a matching checkout. Decision-only
checks also accept historical ledger labels.

*Done when*: `scripts/orch check` accepts the associations and `land-check` reports the current decision.

## Surface settings

| Key | Type | Default |
|---|---|---|
| `delegate_high_risk` | boolean | false |
| `orchestrator_min_phases` | positive integer | 3 |
| `orchestrator_min_children` | positive integer | 4 |
| `orchestrator_min_hours` | positive integer | 4 |
| `orchestrator_on_stacked` | boolean | true |
| `orchestrator_on_other_repo` | boolean | true |
| `orchestrator_on_owner_steers` | boolean | true |

## Invalid policy

Only the typed format is accepted; free-text `Models`, `High risk`, and `Known failures` values are errors. When policy validation directs you to use defaults, tell the user once. The owner decides whether to convert existing policy.

Follow the reported repair before retrying retro filing or dispatch. `scripts/orch policy --check`
checks repository policy and validates retro cap settings and the default lane in base assets
and the active harness overlay. Use `scripts/orch check` to inspect every overlay. Repair an invalid
`preferences.retro.default_lane` in the reported scope even when the repository sets `Retro lanes.default`.

## Precedence

1. **User's explicit instruction** — overrides everything for the current request.
2. **User's `assets.yaml` and harness rules** — keep authority over quota limits (`low_threshold`, `exhausted_threshold`, `exhausted_until`), `preferences.ui_fallback` when a preferred family is exhausted, `preferences.below_tier` when every tier-meeting model is out of quota (`references/fallbacks.md`), `preferences.evidence` (user-wide evidence priorities and deprioritized checks), `preferences.owner_language`, `pay_per_use`, `policy: avoid`, the ask-once gates in `SKILL.md` Step 7 (`preferences.new_conversations`, `preferences.design_checkpoints`, `preferences.approved_emergency`), and service tier (`providers[].service_tier`, `preferences.approved_fast`). Assets and harness rules win on these, except new top-level conversations, where the stricter of `preferences.new_conversations` and the repo's `Conversations:` line applies.
3. **Repository policy (`.agents/orchestration.md` or `AGENTS.md` `## Orchestration`)** — overrides process preferences and skill defaults for the fields above. The target tip’s `Merge-queue: on|off` overrides every `preferences.landing.merge_queue` value. Omitted keys in typed maps use `assets.yaml`, then skill defaults.

## Applying policy in briefs

Load repo policy via `scripts/orch policy` during Step 1 (Discover). In Step 4 (Brief), [compile the active phase](brief-template.md#compile-and-dispatch) from this policy. In hand-written briefs, forward the phase's skills, commands, evidence and checkpoints.

## Example

```markdown
## Orchestration
Repository policy for the agent-orchestration skill; it overrides the skill's defaults here.
- Implement: [implement-feature](.agents/skills/implement-feature/SKILL.md) per [repo guide](docs/guide.md)
- Review: [code-review](.agents/skills/code-review/SKILL.md)
- PR: [open-pr](.agents/skills/open-pr/SKILL.md)
- Land: `make land PR=<n>` per [release guide](docs/release.md#land)
- High risk: source:policy/risky-paths.txt; db/migrations/**; class:payments; class:auth
- Models: UI/UX work → family:anthropic; SQL migrations → family:openai
- Conversations: cross-repo follow-ups may open a new thread when user permits
- Evidence: UI changes → screenshots; API changes → red→green integration tests
- Checkpoints: new screens and public CLI flags
- Known failures: /forge (?:502|503)|lost runner/ => rerun; /lockfile corrupt/ => `rm -rf node_modules && npm ci`
- Retro lanes: {"default": "reviewed-pr", "db/migrations/**": "owner-decision"}
- Retro land: `make retro-verify`
```

## Worktrees

Set `Worktrees: {"retire":"advise","min_idle_hours":24,"advise_over":20}` to override `preferences.worktrees`. Both thresholds are non-negative integers. `scripts/orch worktrees` lists and retires checkouts through `swarmready`, which needs the TypeScript engine. Board and tick advise, from the cached `swarmready` summary, when the eligible count exceeds `advise_over`; on Linux an unfiltered `scripts/orch worktrees` refreshes it. The advice is limited: macOS has no command that refreshes the summary, and the Python `board` and `tick` (also the route taken under `preferences.worktrees` or a `Worktrees` override) read only the older `.worktrees-*.json` file. The TypeScript engine no longer writes it; only a direct run of the legacy `scripts/orch.py worktrees` still does. In both cases, run `scripts/orch worktrees` to see the current list.

When `swarmready` is missing, unverified or fails before retiring, every checkout is kept. A failure or timeout after retirement started is reported as indeterminate: checkouts may have been removed, so check `git worktree list` before rerunning. Follow the printed line. A host whose libc is detected wrong takes `AO_SWARMREADY_TARGET`, for example `linux-x64-musl`.

Retirement requires a configured sessions exporter and positive ownership evidence for the exact checkout. Run `scripts/orch worktrees ownership --help` for the T3 Code exporter command (`--harness t3`) and the argv format for exporters from other harnesses. A saved `--sessions-file` supports preview only. To retire a single checkout after configuring the exporter, run `scripts/orch worktrees --retire --path <checkout>` and follow its checks.

- **`advise` (default)**: follow the retirement command after merge.
- **`auto`**: a confirmed merge attempts retirement when the head branch is unique and GitHub evidence is available, with an installed `swarmready` only (it downloads nothing) and 30 seconds for all its calls. On macOS it lists candidates; retire each with `scripts/orch worktrees --retire --path <checkout>`. Follow the printed command when a manual step remains.
- **`off`**: retirement is disabled, including explicit `--retire` calls. A user preference of `off` takes precedence over repository policy.
