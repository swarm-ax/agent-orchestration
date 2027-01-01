// `--approved --to`, reviewer independence and pool restrictions of `escalate`, each against
// Python on the same host. A `quiet` case and a `reason` case both prove that no file changed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import {
  argsOf,
  ledgerRow,
  pool,
  pref,
  replace,
  root,
  runCases,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const to = (rung: string, ...more: string[]) => ["--approved", "--to", rung, ...more];
const [opus, sol, sonnet, astra] = [
  "claude:claude-opus-5-5",
  "codex:gpt-6-2-sol",
  "claude:claude-sonnet-5-5",
  "codex:gpt-6-3-astra",
];
const offers = (...pairs: string[]) => ({ "--available": pairs.join(",") });
const claude = (value: string) =>
  replace("assets.yaml", "- id: claude", "- id: claude\n    " + value);
const group = (value: string) =>
  replace("assets.yaml", 'name: "Huerto pequeño"', `name: "Huerto pequeño"\n        ${value}`);
const exhausted = (id: string, until: string) =>
  replace(
    "assets.yaml",
    `- id: ${id}\n    plan: Fixture subscription\n    policy: ${id === "claude" ? "normal" : "spend-first"}\n    status: ok`,
    `- id: ${id}\n    plan: Fixture subscription\n    policy: ${id === "claude" ? "normal" : "spend-first"}\n    status: exhausted\n    exhausted_until: ${until}`,
  );
const avoided = (id: string) => pref(`models: {avoid: [${id}]}`);
const cooling = (provider: string, model: string, until = "2099-01-01T00:00:00+00:00"): Edit =>
  ledgerRow({ event: "capacity", provider, model, step: 0, until });
const reviewer = (implementer: string) => ({
  "--role": "reviewer",
  "--implementer": implementer,
});
const orchestrator = {
  "--role": "orchestrator",
  "--coordination": "1",
  "--complexity": null,
  "--risk": null,
};
const oneRound = replace(
  "../../../orchard/.agents/orchestration.md",
  "- Land: queue",
  '- Land: queue\n- Review-options: {"max_rounds": 1}',
);
const together = "error: --approved and --to (a catalog provider:model@effort) go together";
const unavailable = "error: --to is unavailable under current selection policy";
const grant = "action: activate the user-approved preferences.approved_emergency grant for ";
const refused = { quiet: true, code: 1 } as const;
const held = { quiet: true, code: 3 } as const;

const targets: Case[] = [
  {
    name: "a suffix-only approved target requires a pool",
    flags: offers(sol, "vendor-pool:vendor/gpt-6-2-sol"),
    append: to("vendor-pool:vendor/gpt-6-2-sol@high"),
    ...refused,
    says: "needs a provider entry in assets.yaml",
  },
  {
    name: "an approved target keeps the case and the suffix of the advertised route",
    flags: {
      ...offers("CoDeX:gpt-6.2-sol", "claude:vendor/claude-opus-5-5"),
      "--current": `${sol}@medium`,
    },
    append: to("CLAUDE:claude-opus-5-5@xhigh"),
    says: "CoDeX/gpt-6.2-sol @ medium -> claude/vendor/claude-opus-5-5 @ xhigh",
  },
  { name: "approved same model", append: to(`${sol}@xhigh`), says: "; approved)" },
  { name: "approved other provider", append: to(`${opus}@xhigh`), says: "claude/claude-opus-5-5" },
  { name: "approved dry run", append: to(`${opus}@xhigh`, "--dry-run"), says: "dry run" },
  { name: "approved slash spelling", append: to("codex/gpt-6-2-sol @ high") },
  { name: "approved dotted spelling", append: to("codex:gpt-6.2-sol@high") },
  { name: "approved provider in another case", append: to("CODEX:gpt-6-2-sol@high") },
  { name: "approved without --to", append: ["--approved"], ...refused, says: together },
  { name: "--to alone", append: ["--to", `${sol}@high`], ...refused, says: together },
  { name: "--to outside the catalog", append: to("codex:nope@high"), ...refused, says: together },
  { name: "--to without an effort", append: to(sol), ...refused, says: together },
  {
    name: "an unpaired approval comes before the cooldown notes",
    edit: cooling("claude", "claude-opus-5-5"),
    append: ["--approved"],
    ...refused,
    says: together,
  },
  {
    name: "--to is not offered",
    append: to(`${sonnet}@high`),
    ...refused,
    says: "--to pair does not match current discovery",
  },
  {
    name: "--to names two offers",
    flags: offers(sol, "claude:claude-opus-5.5", "claude:anthropic/claude-opus-5-5"),
    append: to(`${opus}@xhigh`),
    ...refused,
    says: "--to pair is ambiguous",
  },
  {
    name: "an approved offer keeps the advertised model spelling",
    flags: offers(sol, "claude:claude-opus-5.5"),
    append: to(`${opus}@xhigh`),
    says: "claude/claude-opus-5.5 @ xhigh",
  },
  {
    name: "an approved offer keeps its provider alias",
    flags: offers(sol, "bramble-account:claude-opus-5-5"),
    append: to("bramble-account:claude-opus-5-5@xhigh"),
    says: "bramble-account/claude-opus-5-5 @ xhigh",
  },
  {
    name: "--to scores lower",
    append: to(`${opus}@high`),
    ...refused,
    says: "--to scores 51.84, not above the current 52.68",
  },
  {
    name: "a whole score prints as Python's integer",
    flags: { ...offers("codex:fixture-quartz"), "--current": "codex:fixture-quartz@high" },
    append: to("codex:fixture-quartz@medium"),
    ...refused,
    says: "--to scores 30, not above the current 40",
  },
  {
    name: "a decimal whole score keeps its point",
    edit: replace("catalog.local.yaml", "medium: 30", "medium: 30.0"),
    flags: { ...offers("codex:fixture-quartz"), "--current": "codex:fixture-quartz@high" },
    append: to("codex:fixture-quartz@medium"),
    ...refused,
    says: "--to scores 30.0, not above the current 40",
  },
  {
    name: "a lower unrated effort of the same model",
    append: to(`${sol}@none`),
    ...refused,
    says: "the same or a lower effort",
  },
  { name: "an approved unrated effort", append: to(`${opus}@none`), says: "@ none" },
  {
    name: "an approved step from an unrated effort",
    flags: { "--current": `${sol}@none` },
    append: to(`${sol}@low`),
  },
  {
    name: "a cooling target waits",
    edit: cooling("claude", "claude-opus-5-5"),
    append: to(`${opus}@xhigh`),
    ...held,
    says: "wait for capacity backoff until 2099-01-01T00:00:00+00:00",
  },
  {
    name: "a refused target comes before the review cap",
    edit: oneRound,
    append: to(`${opus}@high`),
    ...refused,
    says: "--to scores",
  },
  {
    name: "the review cap still stops an approved target",
    edit: oneRound,
    append: to(`${opus}@xhigh`),
    ...held,
    says: "review-round --cap",
  },
  {
    name: "an orchestrator's approved provider switch",
    flags: orchestrator,
    append: to(`${opus}@xhigh`),
    says: "action: at this phase boundary switch the orchestrator",
  },
  {
    name: "an orchestrator's approved effort",
    flags: orchestrator,
    append: to(`${sol}@high`),
    says: "action: switch the orchestrator",
  },
  {
    name: "an approved coordinator target for an orchestrator",
    flags: { ...orchestrator, ...offers(sol, "gemini:gemini-pro-orchestrator-neon") },
    append: to("gemini:gemini-pro-orchestrator-neon@high"),
    ...refused,
    says: "note: coordinator mode excluded",
  },
  {
    name: "an approved coordinator with a pool is refused to an orchestrator",
    edit: replace(
      "assets.yaml",
      "providers:",
      "providers:\n  - id: gemini\n    plan: Fixture subscription\n    policy: normal\n    status: ok",
    ),
    flags: { ...orchestrator, ...offers(sol, "gemini:gemini-pro-orchestrator-neon") },
    append: to("gemini:gemini-pro-orchestrator-neon@high"),
    ...refused,
    says: "note: coordinator mode excluded",
  },
];

const spent = ledgerRow({
  event: "escalate",
  role: "implementer",
  from: `${sol}@low`,
  to: `${sol}@medium`,
  cause: "rework",
});

const grants: Case[] = [
  {
    name: "grant prompt canonicalizes a vendor-prefixed effort",
    flags: offers(sol, "codex:vendor/gpt-6-2-sol"),
    append: to("codex:vendor/gpt-6-2-sol@max"),
    code: 3,
    says: grant,
  },
  {
    name: "grant prompt canonicalizes an alias effort",
    flags: offers(sol, "claude:claude-opus-5.5"),
    append: to("claude:claude-opus-5.5@max"),
    code: 3,
    says: grant,
  },
  {
    name: "grant prompt canonicalizes a vendor-prefixed emergency model",
    flags: offers(sol, "codex:vendor/gpt-6-3-astra"),
    append: to("codex:vendor/gpt-6-3-astra@high"),
    code: 3,
    says: grant,
  },
  {
    name: "an emergency effort asks for its grant",
    append: to(`${sol}@max`),
    ...held,
    says: grant + "gpt-6-2-sol@max;",
  },
  {
    name: "an emergency model asks for its grant",
    flags: offers(sol, astra),
    append: to(`${astra}@high`),
    ...held,
    says: grant + "gpt-6-3-astra;",
  },
  ...["gpt-6-2-sol@max", "gpt-6-2-sol", '"codex:*"'].map((entry): Case => ({
    name: `the grant ${entry} admits the effort`,
    edit: pref(`approved_emergency: [${entry}]`),
    append: to(`${sol}@max`),
    says: "gpt-6-2-sol @ max",
  })),
  {
    name: "a grant admits an emergency model",
    edit: pref("approved_emergency: [gpt-6-3-astra]"),
    flags: offers(sol, astra),
    append: to(`${astra}@high`),
    says: "gpt-6-3-astra @ high",
  },
  {
    name: "a grant that has yet to expire",
    edit: pref(
      'approved_emergency: [{target: gpt-6-2-sol@max, until: "2099-01-01T00:00:00+00:00"}]',
    ),
    append: to(`${sol}@max`),
    says: "gpt-6-2-sol @ max",
  },
  {
    name: "a grant that expired",
    edit: pref(
      'approved_emergency: [{target: gpt-6-2-sol@max, until: "2026-01-01T00:00:00+00:00"}]',
    ),
    append: to(`${sol}@max`),
    ...held,
    says: grant,
  },
  {
    name: "a grant for another effort does not admit it",
    edit: pref("approved_emergency: [claude-opus-5-5@max]"),
    append: to(`${sol}@max`),
    ...held,
    says: grant,
  },
  {
    name: "an effort the pool does not offer",
    edit: pool("efforts: [low, medium]"),
    append: to(`${sol}@high`),
    ...refused,
    says: unavailable,
  },
  {
    name: "an emergency model at an effort the pool does not offer",
    edit: pool("efforts: [low, medium]"),
    flags: offers(sol, astra),
    append: to(`${astra}@high`),
    ...refused,
    says: "note: emergency, skipped: codex:gpt-6-3-astra",
  },
  {
    name: "the escalation cap of an approved target records friction",
    edit: all(spent, spent),
    append: to(`${sol}@xhigh`),
    code: 3,
    says: "escalation cap reached",
  },
];

const independence: Case[] = [
  {
    name: "stage 1 steps the reviewer's effort",
    flags: reviewer("claude-opus-5-5"),
    says: "gpt-6-2-sol @ high",
  },
  {
    name: "stage 2 steps the reviewer's effort",
    flags: { ...reviewer("claude-sonnet-5-5"), "--current": `${opus}@medium` },
    says: "claude-opus-5-5 @ high",
  },
  {
    name: "stage 3 moves the reviewer to another family",
    flags: reviewer("gpt-6-2-sol"),
    says: "escalate: reviewer codex/gpt-6-2-sol @ medium -> claude/claude-opus-5-5 @ xhigh",
  },
  {
    name: "stage 3 prefers another family to the author's",
    flags: { ...reviewer("gpt-6-2-sol"), ...offers("codex:gpt-6-1-terra", sol, opus) },
    says: "-> claude/claude-opus-5-5 @ xhigh",
  },
  {
    name: "stage 3 moves to another model of the author's family",
    flags: {
      ...reviewer("claude-sonnet-5-5"),
      ...offers(sonnet, opus),
      "--current": `${sonnet}@high`,
    },
    says: "-> claude/claude-opus-5-5 @",
  },
  {
    name: "stage 3 ranks two eligible other families",
    flags: {
      ...reviewer("claude-sonnet-5-5"),
      ...offers(sonnet, sol, "gemini:gemini-3-8-flash"),
      "--current": `${sonnet}@low`,
      "--complexity": "trivial",
    },
    says: "-> codex/gpt-6-2-sol @ low",
  },
  {
    name: "stage 3 without another offer keeps the current rung",
    flags: { ...reviewer("gpt-6-2-sol"), ...offers(sol) },
    quiet: true,
    code: 2,
    says: "action: no non-emergency escalation; keep",
  },
  {
    name: "stage 3 from an unrated effort",
    flags: { ...reviewer("gpt-6-2-sol"), "--current": `${sol}@none` },
    code: 3,
  },
  {
    name: "stage 3 keeps the advertised spelling of the next model",
    flags: { ...reviewer("gpt-6-2-sol"), ...offers(sol, "claude:claude-opus-5.5") },
    says: "-> claude/claude-opus-5.5 @ xhigh",
  },
  {
    name: "an approved reviewer of the author's family",
    flags: { ...reviewer("claude-sonnet-5-5") },
    append: to(`${opus}@xhigh`),
    says: "; approved)",
  },
  {
    name: "an approved reviewer on the implementer's model",
    flags: reviewer("claude-opus-5-5"),
    append: to(`${opus}@xhigh`),
    ...refused,
    says: "--to is the implementer's model",
  },
];

const PAST = "2026-12-01T00:00:00+00:00";
const FUTURE = "2099-01-01T00:00:00+00:00";
const limits: { name: string; current: Edit; target: Edit; note: string }[] = [
  {
    name: "a listed avoid",
    current: avoided("gpt-6-2-sol"),
    target: avoided("claude-opus-5-5"),
    note: "note: pay-per-use/avoid, skipped: claude",
  },
  {
    name: "pay_per_use",
    current: pool("pay_per_use: true"),
    target: claude("pay_per_use: true"),
    note: "note: pay-per-use/avoid, skipped: claude",
  },
  {
    name: "an exhausted provider",
    current: exhausted("codex", FUTURE),
    target: exhausted("claude", FUTURE),
    note: "note: provider exhausted: claude",
  },
];

const policies: Case[] = [
  ...limits.flatMap(({ name, current, target, note }): Case[] => [
    { name: `${name} on the current pool`, edit: current, says: "-> claude/claude-opus-5-5 @" },
    {
      name: `${name} on every pool keeps the current rung`,
      edit:
        name === "a listed avoid" ? avoided("gpt-6-2-sol, claude-opus-5-5") : all(current, target),
      quiet: true,
      code: 2,
      says: "action: no non-emergency escalation; keep",
    },
    {
      name: `${name} on the current pool of an orchestrator keeps the stronger rung`,
      edit: current,
      flags: orchestrator,
      code: 2,
      quiet: true,
      says: "no non-emergency escalation",
    },
    {
      name: `${name} on the approved pool`,
      edit: target,
      append: to(`${opus}@xhigh`),
      ...refused,
      says: note,
    },
    { name: `${name} on the pool left by an approval`, edit: current, append: to(`${opus}@xhigh`) },
  ]),
  {
    name: "a group's avoid on the approved model",
    edit: group("policy: avoid"),
    append: to(`${sol}@high`),
    ...refused,
    says: unavailable,
  },
  {
    name: "an exhaustion that ended",
    edit: exhausted("codex", PAST),
    says: "gpt-6-2-sol @ high",
  },
  {
    name: "an ended exhaustion is noted with the refusal",
    edit: all(exhausted("claude", PAST), claude("efforts: [low]")),
    append: to(`${opus}@xhigh`),
    ...refused,
    says: "previous exhaustion expired -> treating provider as ok",
  },
  {
    name: "a locked model",
    edit: group(`exhausted_models: {gpt-6-2-sol: "${FUTURE}"}`),
    append: to(`${sol}@high`),
    ...refused,
    says: "model individually exhausted (until 2099-01-01T00:00:00+00:00)",
  },
  {
    name: "a model lock at another offset needs Python",
    edit: group('exhausted_models: {gpt-6-2-sol: "2099-01-01T00:00:00-04:00"}'),
    append: to(`${sol}@high`),
    reason: "a model lock ends at another offset",
  },
  {
    name: "the restricted pool's model on the same provider wins",
    edit: avoided("claude-sonnet-5-5"),
    flags: { ...offers(sonnet, sol, opus), "--current": `${sonnet}@high` },
    says: "-> claude/claude-opus-5-5 @",
  },
  {
    name: "two other offers are ranked by precedence",
    edit: avoided("claude-sonnet-5-5"),
    flags: { ...offers(sonnet, sol, "codex:gpt-6-1-terra"), "--current": `${sonnet}@low` },
    says: "-> codex/gpt-6-2-sol @ low",
  },
  ...[[], to(`${sol}@xhigh`)].flatMap((append): Case[] => [
    {
      name: `fast-when-approved without a grant (${append.length})`,
      edit: pool("service_tier: fast-when-approved"),
      append,
      says: "gpt-6-2-sol @",
    },
    {
      name: `fast-when-approved with a grant needs Python (${append.length})`,
      edit: all(pool("service_tier: fast-when-approved"), pref("approved_fast: [codex]")),
      append,
      reason: "the assets file needs the full check",
    },
    {
      name: `a fast pool needs Python (${append.length})`,
      edit: pool("service_tier: fast"),
      append,
      reason: "service tier",
    },
  ]),
];

runCases([...targets, ...grants, ...independence, ...policies]);

// Without assets, plans or a ledger the pairing rule is all Python needs.
for (const [label, extra] of [
  ["--approved alone", ["--approved"]],
  ["--to alone", ["--to", `${sol}@high`]],
  ["an unknown target", to("codex:not-a-model@medium")],
] as const)
  void test(`a quiet host refuses ${label}`, (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-quiet-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cwd = join(dir, "orchard");
    mkdirSync(cwd);
    writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const env = {
      HOME: dir,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      TZ: process.env.TZ,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    };
    const argv = argsOf({ name: "", append: extra });
    const actual = dispatchSliceA("escalate", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
    });
    const oracle = spawnSync(
      "python3",
      [join(root, "skills/agent-orchestration/scripts/orch.py"), "escalate", ...argv],
      { cwd, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.ifError(oracle.error);
    assert.ok(oracle.stdout.includes(together), oracle.stdout);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: oracle.status,
      stdout: oracle.stdout,
      stderr: oracle.stderr,
    });
  });
