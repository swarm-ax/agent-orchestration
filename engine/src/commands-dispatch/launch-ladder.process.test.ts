// Differential parity for `launch --role orchestrator` with an explicit ladder, max_escalations and
// `preferences.orchestrator` (Part of #618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const OFFERS = "codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5, claudeAgent:claude-sonnet-5-5";
const ARGS = ["task.launch.yaml", "--now", "2026-11-26T12:00:00Z"];

type Case = {
  role?: string;
  ladder?: string;
  caps?: string;
  prefs?: string;
  coordination?: number;
  offers?: string;
  pool?: string;
  approvals?: string;
};

function box(t: test.TestContext, given: Case) {
  const cwd = mkdtempSync(join(tmpdir(), "launch-ladder-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  const assetsPath = join(state, "assets.yaml");
  const prefs = [
    ...(given.prefs === undefined ? [] : [`  orchestrator:\n    ${given.prefs}\n`]),
    ...(given.approvals === undefined ? [] : [`  approved_emergency: [${given.approvals}]\n`]),
  ];
  writeFileSync(
    assetsPath,
    `version: 1\nproviders:\n  - id: codex\n    status: ok\n${given.pool === undefined ? "" : `    ${given.pool}\n`}  - id: claudeAgent\n    status: ok\n${prefs.length === 0 ? "" : `preferences:\n${prefs.join("")}`}`,
  );
  writeFileSync(
    join(cwd, "brief.txt"),
    "GOAL: Run the wave.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
  );
  const spec = [
    `role: ${given.role ?? "orchestrator"}`,
    "title: coordinate orchard",
    ...(given.role === "reviewer" ? ["implementer: claude-opus-5-5"] : []),
    "repo: .",
    "brief: brief.txt",
    `rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: ${given.coordination ?? 1} }`,
    `available: [${given.offers ?? OFFERS}]`,
    "workspace: { strategy: root }",
    ...(given.ladder === undefined ? [] : [`ladder: ${given.ladder}`]),
    ...(given.caps === undefined ? [] : [`caps: ${given.caps}`]),
  ];
  writeFileSync(join(cwd, "task.launch.yaml"), `${spec.join("\n")}\n`);
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    TZ: "UTC",
    AO_ENGINE: "python",
  };
  return { cwd, env, assetsPath, repoRoot: cwd, payload: join(cwd, "task.payload.json") };
}

function compare(t: test.TestContext, given: Case): { stdout: string; defer?: string } {
  const ctx = box(t, given);
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...ARGS], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  const read = () => (existsSync(ctx.payload) ? readFileSync(ctx.payload, "utf8") : undefined);
  const expected = read();
  rmSync(ctx.payload, { force: true });
  const ts = runLaunch(ARGS, ctx);
  if (ts.status === "defer") {
    assert.equal(read(), undefined, "a deferred launch writes nothing");
    return { stdout: py.stdout, defer: ts.reason };
  }
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(ts.exitCode, py.status, py.stdout + py.stderr);
  assert.equal(read(), expected);
  return { stdout: py.stdout };
}

const CASES: Record<string, Case> = {
  "spec ladder across providers": {
    ladder: '["codex:gpt-6-2-sol@medium", "claudeAgent:claude-opus-5-5@high"]',
  },
  "spec ladder, same provider rungs": {
    ladder: '["claudeAgent:claude-sonnet-5-5@high", "claudeAgent:claude-opus-5-5@high"]',
  },
  "spec ladder with unoffered and over-cap rungs": {
    ladder: '["antigravity:gemini-4-neon@high", "codex:gpt-6-2-sol@max", "codex:gpt-6-2-sol@high"]',
  },
  "spec ladder with no usable rung": { ladder: '["codex:gpt-6-2-sol@max"]' },
  "spec ladder below the floor": { ladder: '["claudeAgent:claude-sonnet-5-5@low"]' },
  "spec ladder, unrated effort": { ladder: '["codex:gpt-6-2-sol@none"]' },
  "spec max_escalations 0": { caps: "{ max_escalations: 0 }" },
  "spec max_escalations 1": { caps: "{ max_escalations: 1 }" },
  "spec max_escalations 3": { caps: "{ max_escalations: 3 }" },
  "spec auto overrides the configured ladder": {
    ladder: "auto",
    prefs: 'ladder: ["claudeAgent:claude-opus-5-5@high"]',
  },
  "configured ladder": { prefs: 'ladder: ["claudeAgent:claude-opus-5-5@high"]' },
  "configured ladder with invalid rungs": {
    prefs: 'ladder: ["nonsense", 3, "codex/gpt-6-2-sol@high", "codex:gpt-9@high"]',
  },
  "configured tiers": { prefs: 'tiers: { "1": T3 }' },
  "configured tiers, implementer": { role: "implementer", prefs: 'tiers: { "1": T3 }' },
  "configured max_effort": { prefs: "max_effort: medium" },
  "invalid max_effort": { prefs: "max_effort: ultra" },
  "configured defaults": { prefs: "defaults: { codex: high, claudeAgent: high }" },
  "defaults by normalised provider": { prefs: "defaults: { Codex: high, claude-agent: high }" },
  "defaults above max_effort": {
    prefs: "max_effort: medium\n    defaults: { codex: high, claudeAgent: turbo }",
  },
  "configured max_escalations": { prefs: "max_escalations: 0" },
  "float max_escalations": { prefs: "max_escalations: 1.0" },
  "configured unflagged_findings": { prefs: "unflagged_findings: 5" },
  "configured phase_effort": { prefs: "phase_effort: on" },
  "coordination 0": { coordination: 0, prefs: "defaults: { codex: medium }" },
  "coordination 2": { coordination: 2, prefs: "max_escalations: 3" },
};

for (const [label, given] of Object.entries(CASES))
  await test(`launch matches Python: ${label}`, (t) => {
    const result = compare(t, given);
    t.diagnostic(result.defer ?? "native");
    if (label !== "float max_escalations") assert.equal(result.defer, undefined);
  });

const FABLE_OFFERS = `claudeAgent:claude-fable-5-2, ${OFFERS}`;
const GRANTS: Record<string, string> = {
  "met by the task": "{target: claude-fable-5-2, when: {complexity: [trivial, standard]}}",
  "unmet by the task": "{target: claude-fable-5-2, when: {risk: [high]}}",
  "on the orchestrator": '{target: "claudeAgent:*", when: {role: [orchestrator]}}',
  "on a reading nobody took": '{target: "claudeAgent:*", when: {min_headroom: 10}}',
  "that is not bound yet": "{target: claude-fable-5-2, until: next-reset}",
  "past ten notes": Array.from(
    { length: 12 },
    (_, at) => `{target: claude-fable-5-2, when: {min_headroom: ${at + 1}}}`,
  ).join(", "),
};
for (const [label, approvals] of Object.entries(GRANTS))
  for (const given of [
    {},
    { ladder: '["claudeAgent:claude-fable-5-2@high", "codex:gpt-6-2-sol@high"]' },
    { ladder: '["codex:gpt-6-2-sol@max"]' },
    { role: "implementer" },
    { role: "reviewer" },
  ])
    await test(`launch matches Python: a grant ${label}, ${JSON.stringify(given)}`, (t) => {
      // A skipped offer beside a reviewer pick is still left to Python.
      const offers = given.role === "reviewer" ? OFFERS : FABLE_OFFERS;
      const result = compare(t, { ...given, approvals, offers });
      assert.equal(result.defer, undefined);
    });

await test("launch leaves a manual reset pool to Python", (t) => {
  const result = compare(t, { role: "implementer", pool: "manual_reset: true" });
  assert.equal(result.defer, "assets shape");
});

/** `launch` prints no note for an offer only `select` answers, so it leaves it to Python. */
for (const role of ["implementer", "orchestrator"])
  await test(`launch leaves a vendor route without a pool to Python: ${role}`, (t) => {
    const result = compare(t, { role, offers: "mystery:vendor/claude-opus-5-5" });
    assert.equal(result.defer, "model route needs Python");
  });
