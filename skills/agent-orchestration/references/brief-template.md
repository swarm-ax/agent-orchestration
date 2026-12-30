# Briefs

## Compile and dispatch

Give each child one outcome. Aim each PR at 250–300 added production lines and keep it within 450, unless the repo sets its own limit. Set `brief_inputs` to a file relative to the launch spec. Cite prior reports by path/ID/ref plus a one-line mandate. Name only tools the worker's role and harness expose. Pair investigation with implementation; scout separately only when findings decide the split.

```text
GOAL: <one outcome and its scope>
CONTEXT / KNOWN FACTS: <paths, size budget, constraints, decisions, and evidence>
VERIFICATION: <commands, expected results, and evidence to return>
```

Paste the [cross-repo workspace block](harnesses.md#cross-repository-dispatch) as `WORKSPACE:` when available. Give reviewers the raw diff or an evidence pack. Supply concrete commands in `VERIFICATION:` unless the repo's `Verification` policy supplies them. An authored block overrides the policy.

Run `scripts/orch launch SPEC` to generate the payload and selection receipt. For a preview, use `scripts/orch launch SPEC --print-brief --harness NAME`. A preview writes text on stdout and guidance on stderr. Generate the payload before dispatching and bind the observation with the printed `dispatch-check` command.

*Done when*: the selected harness receives the brief and its observation is bound to the receipt.

## Inputs and defaults

- **Runtime**: a prepared checkout (`scripts/worktree-setup.sh`) or a matching `orch-native` executable in `scripts/` enables compile and lint. On a Python-only installation, set `brief` to a hand-written file.
- **Harness**: `--harness` overrides the spec's `harness`. A preview requires one of these inputs. Dispatch defaults to `t3` for JSON. `codex` adds the CLI command. Other harnesses receive text. `--out` overrides the default `<name>.payload.json` or `<name>.payload.txt`.
- **Scope**: `--ref` defaults to the title slug or orchestrator phase ref. Use one review `--ref` per independent slice throughout its review history: if a PR exists at the first review, use its canonical ref ([Item refs](selection.md#item-refs)); otherwise use a unique local slug and reuse it for `review-round` and `land-check`. Never use a shared parent issue as the review ref. `--head` defaults to checkout HEAD. Add finding details to the evidence pack when the ledger holds only counts. `--run-id` defaults to `auto` for dispatch. `--paths` defaults to an empty list. Pass normalized repo-relative globs for the receipt and concrete changed paths for [Review-skip](repo-policy.md#repository-path-globs).
- **Publish**: `--review-required` defaults to `yes`. Pass `no` after confirming the item may land without independent review. [Repo policy](repo-policy.md) and assets supply publication mode, commands, and defaults.
- **Phase and docs**: `--phase prepare|implement` supplies a staged boundary, omitted by default. The doc loop applies to agent-facing paths or repo instructions that call for it. With undeclared paths, it appears as a conditional. Use `--doc-review` or `--no-doc-review` to override.

## Hand-written briefs

Fill the common line and your role's line. Use `FIELD: value` on its own line. State the size budget in `CONTEXT / KNOWN FACTS` and add workspace, phase, or coordinator details when applicable.

- **All roles** — `GOAL`, `CONTEXT / KNOWN FACTS`, `VERIFICATION`, `OWNER_LANGUAGE`, `ACKS`, `SELECTION`, `SERVICE_TIER`, `CONSTRAINTS`, `WAITING`, `REPORT`, `IF BLOCKED`.
- **Implementer** — `PUBLISH_MODE`, `LANDING`, `WORKER_SELF_REVIEW`, and `SELF_REVIEW_CAP` for cheap or full self-review.
- **Orchestrator** — `PUBLISH_MODE` and `LANDING`.
- **Fix round** (implementer) — add `COUNTEREXAMPLES`: one test per reviewer-prescribed rule, as [fix rounds](review.md#re-reviews-and-evidence-packs) define it.
- **Format rule** (any role that fixes URL or ref parsing, ids, or similar) — add `INPUT_SHAPES` first: an inventory of real inputs from the forges and trackers the skill already supports, gathered before the rule is chosen. Turn the inventory into tests in the project's own suite. A rule picked from one shape breaks the others.
- **Reviewer** — `REVIEWED HEAD`, `PRIOR FINDINGS`, `REVIEWED RANGES`, `REVIEW VERIFICATION`, `REVIEW FINDINGS`, `DELTA BLOCKING CLASSES`, `VERDICT`. Use the [review rules](review.md#re-reviews-and-evidence-packs). Paste the `REVIEWER ONLY` report format from `scripts/orch select --role reviewer` or `scripts/orch review-round --brief`.

Use `scripts/orch launch --check-brief FILE --brief-role ROLE` when the engine is available. The role defaults to a `ROLE:` block or is inferred from reviewer fields. Existing briefs can keep `REPORT (short, required):` with the landing directions in `CONSTRAINTS:` and the four `REVIEWER ONLY:` blocks.

In implementer and orchestrator `REPORT` fields, require the [handback receipt](escalation.md#receipt-format).

*Done when*: each applicable field has a value, the brief preserves scope and policy, and reviewer briefs include the printed report format and preserve independent review.

## Waiting

Use the child's [Wait entry](harnesses.md#harness-matrix) or one blocking command with a long timeout. Every poll is a full model turn that carries the whole conversation and spends quota. If a recheck is necessary, sleep at least 30 s between checks.

## Milestones and handback

**PR-Owner**: An implementation worker owns its PR ephemerally until the PR lands under the brief's LANDING policy or the coordinator verifies the [handback](escalation.md#receipt-format), resolving actionable blockers and reporting only milestone transitions.
Follow [Waiting](#waiting) instead of polling CI in model turns, and end with a concrete next command or decision instead of open-ended menus for the coordinator or owner.

For a worker on a non-notifying surface, use `--parent THREAD` to override the conversation ID inferred from the caller's harness. If the harness exposes no ID, supply it explicitly. For a hand-written brief, put the ID in `COORDINATOR:`. Have the child use the harness continuation tool at PR opening, landing or ejection, blockage, and completion. Peer handoffs ping only the next actor; keep coordinator pings for PR opening/readiness, landings, blockers, escalations, and owner decisions.

Start the report with `STATUS: DONE|BLOCKED|INCOMPLETE|ESCALATE`. Include changes, verification evidence, PR or commit, and `## Obstacles / not verified`. End with the fenced [handback receipt](escalation.md#receipt-format). On `ESCALATE`, stop and report ASSESSMENT (rubric rescore), Goal, Findings, and Attempts. Follow [escalation](escalation.md) for the coordinator's response. File out-of-scope findings separately and link them from the PR.

## Acknowledgment

Resolve owner language and acknowledgment policy with `scripts/orch report`. From a child's report, relay to the user only the one-line summary. Keep evidence and obstacles in the PR or report.

## Self-review and doc review

The orchestrator owns independent review. For `cheap`, the worker runs tests and reads the diff. For `full`, use the review tools the harness allows, or review in-session when delegation is unavailable. For `none`, follow the brief's verification. If repo policy requires delegated review before publication and delegation is unavailable, publish with a hold and record the skipped review.

For agent-facing docs, apply the target repo's writing guide, or `writing-for-agents` when absent. Run review → fix → re-review with at most three passes. Report each pass and list remaining gaps in `## Obstacles / not verified`.
