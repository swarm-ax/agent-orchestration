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
  fast?: string;
  claude?: string;
  stale?: string;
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
    ...(given.fast === undefined ? [] : [`  approved_fast: [${given.fast}]\n`]),
  ];
  writeFileSync(
    assetsPath,
    `version: 1\nproviders:\n  - id: codex\n    status: ok\n${given.pool === undefined ? "" : `    ${given.pool}\n`}  - id: claudeAgent\n    status: ok\n${given.claude ?? ""}${prefs.length === 0 ? "" : `preferences:\n${prefs.join("")}`}`,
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
  const initial = readFileSync(ctx.assetsPath, "utf8");
  const stale = given.stale ?? "";
  if (stale !== "") writeFileSync(ctx.payload, stale);
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...ARGS], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  const read = () => (existsSync(ctx.payload) ? readFileSync(ctx.payload, "utf8") : undefined);
  const expected = read();
  const refreshed = readFileSync(ctx.assetsPath, "utf8");
  rmSync(ctx.payload, { force: true });
  if (stale !== "") writeFileSync(ctx.payload, stale);
  writeFileSync(ctx.assetsPath, initial);
  const ts = runLaunch(ARGS, ctx);
  if (ts.status === "defer") {
    assert.equal(read() ?? "", stale, "a deferred launch writes nothing");
    assert.equal(readFileSync(ctx.assetsPath, "utf8"), initial);
    return { stdout: py.stdout, defer: ts.reason };
  }
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(ts.exitCode, py.status, py.stdout + py.stderr);
  assert.equal(read(), expected);
  assert.equal(readFileSync(ctx.assetsPath, "utf8"), refreshed, "the probe's approval refresh");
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

const window = (resets: string) =>
  `    windows: [{window: 5h, used_percent: 10, resets_at: "${resets}", observed_at: "2026-11-26T11:59:00+00:00"}]\n`;
const bound = (used: number, resets: string) =>
  `bound: [{scope: "('claudeAgent', None, 18000)", used_percent: ${used}, resets_at: "${resets}"}]`;
const LATER = "2026-11-26T15:00:00+00:00";
/** Every form `until` takes; the probe inside `launch` may rewrite the `refreshed` ones. */
const UNTIL: Record<string, { until: string; refreshed: boolean }> = {
  "a live date": { until: `"${LATER}"`, refreshed: false },
  "a live date in Z": { until: '"2026-11-27T00:00:00Z"', refreshed: false },
  "a live compact date": { until: '"20261127T000000+0000"', refreshed: false },
  "a live date with a space": { until: '"2026-11-27 00:00:00.000001+00:00"', refreshed: false },
  "a live week date": { until: '"2026-W49-1T00:00:00+00:00"', refreshed: false },
  "a date without an offset": { until: '"2026-11-27T00:00:00"', refreshed: false },
  "a day": { until: "2026-11-25", refreshed: false },
  "no time at all": { until: "someday", refreshed: false },
  "a broken reset name": { until: '"reset:-"', refreshed: false },
  "an ended date": { until: '"2026-11-26T11:00:00+00:00"', refreshed: true },
  "the present instant": { until: '"2026-11-26T12:00:00+00:00"', refreshed: true },
  "an unbound reset": { until: "next-reset", refreshed: true },
  "a reset already seen": {
    until: `next-reset, ${bound(90, "2026-11-26T10:00:00+00:00")}`,
    refreshed: true,
  },
  "a reset still ahead": { until: `next-reset, ${bound(10, LATER)}`, refreshed: true },
  "a reset past its backstop": {
    until: `next-reset, ${bound(10, LATER)}, backstop: "2026-11-26T11:00:00Z"`,
    refreshed: true,
  },
  "any reset": { until: "reset", refreshed: true },
  "a named reset": { until: '"reset:5h"', refreshed: true },
  "an unknown reset": { until: '"reset:weekly"', refreshed: true },
};
for (const [label, { until, refreshed }] of Object.entries(UNTIL))
  for (const role of ["implementer", "orchestrator"])
    for (const list of ["approvals", "fast"] as const)
      await test(`launch refreshes approvals like Python: ${list} until ${label}, ${role}`, (t) => {
        const target = list === "fast" ? "claudeAgent" : '"claudeAgent:*"';
        const given = { role, offers: FABLE_OFFERS, claude: window(LATER) };
        const result = compare(t, { ...given, [list]: `{target: ${target}, until: ${until}}` });
        // `launch` leaves every host with an approved fast tier to Python.
        const other = list === "fast" ? "assets shape" : undefined;
        assert.equal(result.defer, refreshed ? "probe runs before launch resolution" : other);
      });

// Python 3.14 reads hour 24 and older versions drop the entry, so no answer fits both.
await test("launch leaves an approval until hour 24 to Python", (t) => {
  const approvals = '{target: "claudeAgent:*", until: "2026-11-27T24:00:00+00:00"}';
  const result = compare(t, { role: "implementer", offers: FABLE_OFFERS, approvals });
  assert.equal(result.defer, "probe runs before launch resolution");
});

const REFUSED: Record<string, Case> = {
  "without an approval": {},
  "with an approval the task meets": { approvals: GRANTS["met by the task"] ?? "" },
  "with an approval the task misses": { approvals: GRANTS["unmet by the task"] ?? "" },
  "with more notes than are shown": { approvals: GRANTS["past ten notes"] ?? "" },
  "with an unknown offer": { offers: "codex:gpt-9" },
  "over a stale payload": { stale: '{"clientRequestId": "launch-old", "modelSelection": {}}\n' },
};
for (const [label, given] of Object.entries(REFUSED))
  await test(`launch matches Python: a refused implementer ${label}`, (t) => {
    const offers = "claudeAgent:claude-fable-5-2";
    const result = compare(t, { role: "implementer", offers, ...given });
    assert.equal(result.defer, undefined);
    assert.ok(result.stdout.startsWith("note: "));
    if (given.stale !== undefined) assert.ok(result.stdout.includes("removed stale payload"));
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
