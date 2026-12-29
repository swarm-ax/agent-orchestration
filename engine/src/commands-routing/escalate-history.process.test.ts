// The policy, quota, findings and history cases of `escalate`, each against Python on the same host.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  ledgerRow,
  pool,
  pref,
  replace,
  runCases,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const [recent, old] = [ago(60), ago(60 * 30)];
const identity = (ref: string, namespace = "orchard") => ({
  ref_identity: { version: 1, kind: "local", namespace, local_id: ref },
});

const spent = (fields: Record<string, unknown> = {}): Edit =>
  ledgerRow({
    event: "escalate",
    role: "implementer",
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...fields,
  });
const cooling = (fields: Record<string, unknown> = {}): Edit =>
  ledgerRow({
    event: "capacity",
    provider: "claude",
    model: "claude-opus-5-5",
    step: 0,
    until: "2099-01-01T00:00:00+00:00",
    ...fields,
  });
const handback = (fields: Record<string, unknown> = {}): Edit =>
  ledgerRow({
    event: "complete",
    role: "implementer",
    outcome: "incomplete",
    effective: "codex:gpt-6-2-sol@medium",
    run_id: "early-1",
    ts: recent,
    ...fields,
  });
const cap = (fields: Record<string, unknown> = {}): Edit =>
  ledgerRow({ event: "review-cap", decision: "close-and-redesign", ...fields });

const oneRound = replace(
  "../../../orchard/.agents/orchestration.md",
  "- Land: queue",
  '- Land: queue\n- Review-options: {"max_rounds": 1}',
);

const status = { "--cause": "status" };
const findings = (count: string) => ({ "--cause": "findings", "--findings": count });
const orchestrator = {
  "--role": "orchestrator",
  "--coordination": "1",
  "--complexity": null,
  "--risk": null,
};
const reviewer = { "--role": "reviewer", "--implementer": "claude-opus-5-5" };
const dry = ["--dry-run"];
const needsPython = "escalation history needs Python";

const policy: Case[] = [
  { name: "quota pacing on", edit: pref("quota: {pacing: on, high_risk_reserve_percent: 40}") },
  {
    name: "select pacing",
    edit: all(
      replace("assets.yaml", "used_percent: 10", "used_percent: 95"),
      pref("select: {pace_aware: true, pace_margin_pct: 0, tie_margin: 2}"),
    ),
  },
  { name: "an empty emergency list", edit: pref("approved_emergency: []") },
  { name: "a standing emergency grant", edit: pref("approved_emergency: [gpt-6-2-sol@max]") },
  {
    name: "a standing grant does not open the emergency effort",
    edit: pref("approved_emergency: [gpt-6-2-sol@max]"),
    flags: { "--current": "codex:gpt-6-2-sol@xhigh", "--available": "codex:gpt-6-2-sol" },
    code: 3,
    quiet: true,
    says: "only emergency models or efforts are higher",
  },
  {
    name: "a conditional emergency grant needs Python",
    edit: pref("approved_emergency: [{target: gpt-6-2-sol@max, when: {risk: [high]}}]"),
    reason: "conditional escalation grant",
  },
  {
    name: "a conditional fast grant names the tier",
    edit: pref("approved_fast: [{target: codex, when: {risk: [high]}}]"),
    reason: "the assets file needs the full check",
  },
  { name: "a pool with a manual reset", edit: pool("manual_reset: true") },
  { name: "a pool with a concurrency limit", edit: pool("max_concurrent: 1") },
  { name: "a pool with a token limit", edit: pool("tpm_limit: 1000") },
  {
    name: "an approved target ignores quota settings too",
    edit: all(pref("quota: {pacing: on}"), pool("manual_reset: true")),
    append: ["--approved", "--to", "codex:gpt-6-2-sol@xhigh"],
  },
  {
    name: "an approved target with a conditional grant needs Python",
    edit: pref("approved_emergency: [{target: gpt-6-2-sol@max, when: {risk: [high]}}]"),
    append: ["--approved", "--to", "codex:gpt-6-2-sol@xhigh"],
    reason: "conditional escalation grant",
  },
  {
    name: "repository transfers need Python",
    edit: pref("review: {repo_transfers: {}}"),
    reason: "repository transfers",
  },
  { name: "the default orchestrator policy", flags: orchestrator },
  {
    name: "an orchestrator's own cap",
    edit: pref("orchestrator: {max_escalations: 3}"),
    flags: orchestrator,
    says: "escalation 1 of 3",
  },
  {
    name: "an orchestrator overrides the coordination tier",
    edit: pref("orchestrator: {tiers: {1: T3}}"),
    flags: orchestrator,
  },
  {
    name: "an orchestrator caps the automatic ladder at medium",
    edit: pref("orchestrator: {max_effort: medium}"),
    flags: { ...orchestrator, "--available": "codex:gpt-6-2-sol" },
    code: 2,
    quiet: true,
    says: "no non-emergency escalation",
  },
  {
    name: "an explicit orchestrator ladder",
    edit: pref('orchestrator: {ladder: ["codex:gpt-6-2-sol@high"]}'),
    flags: orchestrator,
    says: "codex/gpt-6-2-sol @ high",
  },
  {
    name: "an invalid escalation cap needs Python",
    edit: pref("escalation: {max: 4}"),
    reason: "the assets file needs the full check",
  },
  {
    name: "a configured cap is printed",
    edit: pref("escalation: {findings: 5, max: 3}"),
    says: "escalation 1 of 3",
  },
];

const belowThreshold: Case[] = [
  { name: "findings at the threshold escalate", flags: findings("3") },
  { name: "no findings", flags: findings("0"), quiet: true, says: "0 < 3" },
  {
    name: "findings under a configured threshold",
    edit: pref("escalation: {findings: 5}"),
    flags: findings("4"),
    quiet: true,
    says: "4 < 5",
  },
  {
    name: "a reviewer below the threshold",
    flags: { ...reviewer, ...findings("1") },
    quiet: true,
    says: "1 < 3",
  },
  {
    name: "an orchestrator below its own threshold",
    edit: pref("orchestrator: {unflagged_findings: 2}"),
    flags: { ...orchestrator, ...findings("1") },
    quiet: true,
    says: "1 < 2",
  },
  {
    name: "an approved call below the threshold still continues",
    flags: findings("1"),
    append: ["--approved", "--to", "codex:gpt-6-2-sol@xhigh"],
    quiet: true,
    says: "1 < 3",
  },
  {
    name: "the threshold is read before the escalation cap",
    edit: all(spent(), spent()),
    flags: findings("1"),
    quiet: true,
    says: "1 < 3",
  },
  {
    name: "a model with no higher effort still answers below the threshold",
    flags: { ...findings("1"), "--current": "codex:gpt-6-2-sol@xhigh" },
    quiet: true,
    says: "1 < 3",
  },
];

const capacity: Case[] = [
  { name: "another offer is cooling", edit: cooling(), says: "note: claude:claude-opus-5-5: cap" },
  { name: "a cooldown that ended", edit: cooling({ until: recent }) },
  {
    name: "a success ended the cooldown",
    edit: all(
      cooling(),
      ledgerRow({
        event: "complete",
        outcome: "ok",
        provider: "claude",
        model: "claude-opus-5-5",
        ts: recent,
      }),
    ),
  },
  {
    name: "a cooldown under an alias from another harness leaves the offer available",
    edit: cooling({ provider: "bramble-account" }),
    says: "escalation 1 of 2",
  },
  {
    name: "the current model is cooling",
    edit: cooling({ provider: "codex", model: "gpt-6-2-sol" }),
    says: "-> claude/claude-opus-5-5 @ xhigh",
  },
  {
    name: "a cooling current model below the threshold",
    edit: cooling({ provider: "codex", model: "gpt-6-2-sol" }),
    flags: findings("1"),
    quiet: true,
    says: "note: codex:gpt-6-2-sol: capacity backoff",
  },
  {
    name: "a cooldown note comes before a review cap",
    edit: all(cooling(), oneRound),
    code: 3,
    quiet: true,
    says: "note: claude:claude-opus-5-5: capacity backoff",
  },
];

const escalations: Case[] = [
  { name: "one spent escalation", edit: spent(), says: "escalation 2 of 2" },
  {
    name: "one spent escalation with its identity",
    edit: spent(identity("item-7")),
    says: "escalation 2 of 2",
  },
  {
    name: "a spent escalation under a repository alias",
    edit: spent({ repo: "orchard-old" }),
    says: "escalation 2 of 2",
  },
  { name: "another role's escalation", edit: spent({ role: "reviewer" }), says: "1 of 2" },
  {
    name: "another item's escalation",
    edit: all(spent({ ref: "item-70", ...identity("item-70") }), spent({ ref: "item-8" })),
    says: "escalation 1 of 2",
  },
  {
    name: "another repository's escalation of the same label needs Python",
    edit: spent({ repo: "meadow", ...identity("item-7", "meadow") }),
    reason: "other rows name the pull request",
  },
  {
    name: "a malformed parent digest cannot hide a local escalation",
    edit: spent({ parent_digest: "abc" }),
    says: "escalation 2 of 2",
  },
  {
    name: "a linked escalation can require its parent identity",
    edit: spent({ parent_digest: "a".repeat(64) }),
    reason: needsPython,
  },
  {
    name: "a legacy escalation counts under its cleaned label",
    edit: spent({ repo: "orchard-old", ref: "item 7" }),
    says: "escalation 2 of 2",
  },
  {
    name: "the spent cap on a dry run",
    edit: all(spent(), spent({ ts: recent })),
    append: dry,
    code: 3,
    says: "escalation cap reached",
  },
  {
    name: "a zero cap on a dry run",
    edit: pref("escalation: {max: 0}"),
    append: dry,
    code: 3,
    says: "escalation cap reached",
  },
  {
    name: "an orchestrator's spent cap on a dry run",
    edit: all(pref("orchestrator: {max_escalations: 1}"), spent({ role: "orchestrator" })),
    flags: orchestrator,
    append: dry,
    code: 3,
    says: "escalation cap reached",
  },
  {
    name: "the spent cap records a friction signal",
    edit: all(spent(), spent({ ts: recent })),
    code: 3,
    says: "escalation cap reached",
  },
  {
    name: "a correction without a target digest leaves the cap count alone",
    edit: all(spent(), ledgerRow({ event: "identity-correction" })),
    says: "escalation 2 of 2",
  },
  {
    name: "a possible forge correction defers",
    edit: ledgerRow({
      event: "identity-correction",
      row_digest: "f".repeat(64),
      identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "fixture/orchard",
        item_id: "7",
        proof: { fetch: "github.com/fixture/orchard" },
      },
    }),
    reason: needsPython,
  },
];

const caps: Case[] = [
  {
    name: "the item's recorded review cap stops a worker",
    edit: cap(identity("item-7")),
    code: 3,
    quiet: true,
    says: "action: run orch.py review-round --cap --ref item-7 --repo-name orchard",
  },
  {
    name: "the item's recorded review cap lets an orchestrator escalate",
    edit: cap(identity("item-7")),
    flags: orchestrator,
    says: "escalate: orchestrator",
  },
  { name: "another item's cap decision", edit: cap({ ref: "item-8", ...identity("item-8") }) },
  {
    name: "a cap decision under a longer label needs Python",
    edit: cap({ ref: "item-70", ...identity("item-70") }),
    reason: "other rows name the pull request",
  },
  {
    name: "a review round that carries a cap decision",
    edit: ledgerRow({
      event: "review-round",
      run_id: "cap-1",
      result: "clean",
      cap_decision: "final-review",
    }),
  },
];

const statusCases: Case[] = [
  { name: "a status escalation without a handback", flags: status },
  {
    name: "one early handback continues",
    edit: handback(),
    flags: status,
    quiet: true,
    says: "continue (1 of 2) on codex/gpt-6-2-sol @ medium",
  },
  {
    name: "a limit of one continues to the next candidate",
    edit: all(pref("select: {early_handback_limit: 1}"), handback()),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  },
  {
    name: "two early handbacks move to the next candidate",
    edit: all(handback(), handback({ run_id: "early-2" })),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  },
  {
    name: "two early handbacks with no other offer escalate",
    edit: all(handback(), handback({ run_id: "early-2" })),
    flags: { ...status, "--available": "codex:gpt-6-2-sol" },
    says: "advisory: select would demote codex:gpt-6-2-sol@medium (2 early handbacks in 24h)",
  },
  {
    name: "two rows of one run count once",
    edit: all(handback(), handback()),
    flags: status,
    quiet: true,
    says: "continue (1 of 2)",
  },
  {
    name: "handbacks without a run each count for the item",
    edit: all(handback({ run_id: null }), handback({ run_id: null, note: "again" })),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  },
  {
    name: "one run under two repository spellings keeps both handbacks",
    edit: all(handback({ repo: "orchard-old" }), handback({ outcome: "blocked-design" })),
    flags: status,
    quiet: true,
    says: "continue (1 of 2)",
  },
  {
    name: "one run under two repository spellings counts twice",
    edit: all(handback({ repo: "orchard-old" }), handback()),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  },
  {
    name: "handbacks with an empty run each count for the item",
    edit: all(handback({ run_id: "" }), handback({ run_id: "", note: "again" })),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  },
  ...[456, 123].map((run): Case => ({
    name: `handbacks with the numeric runs 123 and ${run} count for the item without an advisory`,
    edit: all(handback({ run_id: 123 }), handback({ run_id: run, note: "again" })),
    flags: status,
    quiet: true,
    says: "remove codex:gpt-6-2-sol from --available",
  })),
  {
    name: "another item's numeric runs do not advise",
    edit: all(handback({ ref: "item-8", run_id: 123 }), handback({ ref: "item-8", run_id: 456 })),
    flags: status,
    says: "escalation 1 of 2",
  },
  {
    name: "a numeric repository does not advise",
    edit: all(
      handback({ ref: "item-8", repo: 999 }),
      handback({ ref: "item-8", repo: 999, run_id: "early-2" }),
    ),
    flags: status,
    says: "escalation 1 of 2",
  },
  {
    name: "another item's handbacks only advise",
    edit: all(
      handback({ ref: "item-70", ...identity("item-70") }),
      handback({ ref: "item-8", run_id: "early-2" }),
    ),
    flags: status,
    says: "advisory: select would demote",
  },
  { name: "an old handback", edit: handback({ ts: old }), flags: status },
  {
    name: "an old handback inside a wider window",
    edit: all(pref("select: {early_handback_window_hours: 48}"), handback({ ts: old })),
    flags: status,
    quiet: true,
    says: "continue (1 of 2)",
  },
  {
    name: "a disabled limit",
    edit: all(pref("select: {early_handback_limit: 0}"), handback()),
    flags: status,
  },
  {
    name: "another rung's handback",
    edit: handback({ effective: "codex:gpt-6-2-sol@low" }),
    flags: status,
  },
  {
    name: "a design block replaces the run's incomplete",
    edit: all(handback(), handback({ outcome: "blocked-design" })),
    flags: status,
  },
  {
    name: "a counted design block",
    edit: all(pref("select: {count_design_blocks: true}"), handback({ outcome: "blocked-design" })),
    flags: status,
    quiet: true,
    says: "continue (1 of 2)",
  },
  { name: "a reviewer's handback", edit: handback({ role: "reviewer" }), flags: status },
  { name: "a handback does not stop a rework", edit: handback() },
  {
    name: "an approved status escalation skips the handback",
    edit: handback(),
    flags: status,
    append: ["--approved", "--to", "codex:gpt-6-2-sol@xhigh"],
  },
  {
    name: "a handback is read before the escalation cap",
    edit: all(handback(), spent(), spent({ ts: recent })),
    flags: status,
    quiet: true,
    says: "continue (1 of 2)",
  },
  {
    name: "a handback of the same label in another repository needs Python",
    edit: handback({ repo: "meadow", ...identity("item-7", "meadow") }),
    flags: status,
    reason: "other rows name the pull request",
  },
];

const unterminated: Case = {
  name: "a history answer still needs a complete last row",
  edit: all(spent(), (config) => {
    const file = join(config, "ledger.jsonl");
    writeFileSync(file, readFileSync(file).subarray(0, -1));
  }),
  flags: findings("1"),
  reason: "the ledger lacks a final newline",
};

runCases([
  ...policy,
  ...belowThreshold,
  ...capacity,
  ...escalations,
  ...caps,
  ...statusCases,
  unterminated,
]);
