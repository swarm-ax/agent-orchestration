- Implement: follow [AGENTS.md](../AGENTS.md) for maintainer checks, tests, and change fragments.
  For implementation probes of `orch.py`, set `AGENT_ORCHESTRATION_ASSETS` to an assets file path inside a temporary directory.
- Review: Check Generality, Configurability (keys/defaults), Determinism (scripts) against diff. Cross-family for ordinary changes. Mechanical releases use `python3 tools/repo.py check-pr` as the review. [Output tests](../tests/test_output_contract.py), [doc loop](skills/agent-doc-review-loop/SKILL.md).
  For review probes of `orch.py`, set `AGENT_ORCHESTRATION_ASSETS` to an assets file path inside a temporary directory.
- PR: use the [PR template](../.github/pull_request_template.md), including Verification and Not verified. Two-parent merge commits via ao-land-queue.
- Land: after checks pass, run `node engine/tooling/land-queue/cli.ts enqueue <pr> --head <sha>` (add `--urgent` for urgent fixes). Enqueue runs the installed `orch land-check` automatically before publishing `ao/review-gate`. Pass `--risk low|medium|high` (default medium), `--ref <item>` or `--plan-ref <slug>` as needed. On hold, follow its `action:` line. Check queue state with `node engine/tooling/land-queue/cli.ts status`.
- Merge-queue: on
- Retro lanes: {"default": "reviewed-pr", ".github/workflows/**": "owner-decision", "tools/pinned-rules.json": "owner-decision", "tools/repo.py": "owner-decision", "skills/agent-orchestration/catalog.yaml": "owner-decision", "skills/agent-orchestration/scripts/orch_dispatch_*.py": "owner-decision", ".agents/orchestration.md": "owner-decision",
  "tools/repo_checks.py": "owner-decision",
  "tools/repo_common.py": "owner-decision",
  "tools/repo_golden.py": "owner-decision",
  "tools/repo_markdown.py": "owner-decision",
  "tools/repo_pr.py": "owner-decision",
  "tools/repo_release.py": "owner-decision",
  "tools/repo_self_test.py": "owner-decision",
  "tools/repo_versions.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_core.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_failure.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_landing_check.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_landing_preflight.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_exhaust.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_approvals.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_quota_probes.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_probe.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_reset.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_escalation.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_gate_defer.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_tick.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_retro.py": "owner-decision",
  "skills/agent-orchestration/scripts/orch_policy*.py": "owner-decision",
  "skills/agent-orchestration/references/harnesses.md": "owner-decision",
  "skills/agent-orchestration/references/selection.md": "owner-decision",
  "skills/agent-orchestration/references/fallbacks.md": "owner-decision",
  "skills/agent-orchestration/references/quota-errors.md": "owner-decision"}
- Priority: {"default_reach": "skill"}
- Retro: {"max_groups_per_day": 8}
- Retro land: `orch.py land-check --ref ITEM --risk LEVEL --base BASE --head SHA`
- Review-options: {"changelog_fragment_dir": "changes", "followup_target": "#861", "post_cap_fix_review": "once"}
- High risk: .github/workflows/**; tools/pinned-rules.json; skills/agent-orchestration/scripts/orch_policy*.py; skills/agent-orchestration/scripts/orch_landing_queue_receipt.py; class:release publishing; class:changes to quota or selection rules
