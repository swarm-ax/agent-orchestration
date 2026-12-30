// Differential tests for the High risk paths (L4.1-L4.4c) and the stale-target check (L10.0-L10.9)
// against the Python oracle in `target-check-oracle.process.test.ts`: one flip per condition and a random corpus.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { Json, JsonObject } from "./entry.ts";
import { canon } from "./policy-oracle.process.test.ts";
import { sha } from "./preflight-oracle.process.test.ts";
import { local, python } from "./target-check-oracle.process.test.ts";
import type { GitAnswer, Op, RiskCell, TargetCell } from "./target-check-oracle.process.test.ts";

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** `common` `weight` times in `weight + 1`, else one of `rare`. */
const often =
  (weight: number) =>
  <T>(common: T, ...rare: T[]) =>
    fc.oneof({ weight, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: pick(...rare) });
const mostly = often(3);
const seldom = often(9);

const [B, H, T, F] = [sha("b"), sha("a"), sha("c"), sha("f")];
const NOW = "2026-12-21T10:00:00Z";
const record = (path: string, mode = "100644") =>
  `:${mode} ${mode} ${sha("1")} ${sha("2")} M\0${path}\0`;
const diff = (...paths: string[]): GitAnswer => [0, paths.map((path) => record(path)).join("")];
const GITLINK: GitAnswer = [0, record("vendor/sub", "160000")];
const resolved = {
  [`rev-parse ${B}^{commit}`]: [0, `${B}\n`],
  [`rev-parse ${H}^{commit}`]: [0, `${H}\n`],
};
const GIT = {
  ...resolved,
  "rev-parse HEAD^{commit}": [0, `${H}\n`],
  diff: diff("src/a.ts"),
} as const;
const ARGS = { risk: "low", ref: "PR-1", repo: "/repo", base: B, head: H };
const glob = (value: string): Json => ({ kind: "glob", value });
const AUTO: Json = { kind: "class", value: "auto-activating" };
const RISK: RiskCell = { a: ARGS, policy: { "High risk": [glob("src/**")] }, git: GIT };

const risk = (c: Partial<RiskCell>): Op => ["risk", { ...RISK, ...c }];
const riskArgs = (a: Record<string, Json>): Op => risk({ a: { ...ARGS, ...a } });
const rules = (...entries: Json[]): Op => risk({ policy: { "High risk": entries } });
const riskGit = (git: Record<string, GitAnswer>): Op => risk({ git: { ...GIT, ...git } });
const auto = (path: string, options?: Json): Op =>
  risk({
    policy: {
      "High risk": [AUTO],
      ...(options === undefined ? {} : { "Review-options": options }),
    },
    git: { ...GIT, diff: diff(path) },
  });

const RISK_FLIPS: Op[] = [
  risk({}),
  riskArgs({ risk: "high" }),
  riskArgs({ risk: "medium" }),
  rules(),
  risk({ policy: {} }),
  rules({ kind: "class", value: "migrations" }),
  riskArgs({ base: null }),
  riskArgs({ base: "" }),
  riskArgs({ base: B.toUpperCase() }),
  riskArgs({ base: "HEAD" }),
  riskArgs({ base: "abc" }),
  riskGit({ [`rev-parse ${B}^{commit}`]: [128, "fatal: bad\n"] }),
  riskGit({ [`rev-parse ${B}^{commit}`]: [0, `${sha("e")}\n`] }),
  riskGit({ [`rev-parse ${B}^{commit}`]: [124, "git timed out"] }),
  riskArgs({ head: null }),
  riskArgs({ head: "" }),
  riskArgs({ head: "zz" }),
  riskGit({ [`rev-parse ${H}^{commit}`]: [128, ""] }),
  riskGit({ diff: "<undecodable>" }),
  risk({
    a: { ...ARGS, current_harness: "codex", receipt: "r.json" },
    git: { ...GIT, diff: "<undecodable>" },
  }),
  riskGit({ diff: [128, "fatal: bad object\n"] }),
  riskGit({ diff: [0, `:100644 100644 x y M\0src/a.ts\0extra\0`] }),
  riskGit({ diff: diff("lib/a.ts") }),
  riskGit({ diff: [0, ""] }),
  risk({
    policy: { "High risk": [{ kind: "source", value: "./a/b.txt" }] },
    git: { ...GIT, diff: diff("a/b.txt") },
  }),
  risk({
    policy: { "High risk": [glob("./docs/*.md")] },
    git: { ...GIT, diff: diff("docs/x.md") },
  }),
  risk({ policy: { "High risk": [glob("vendor/sub/**")] }, git: { ...GIT, diff: GITLINK } }),
  risk({
    policy: { "High risk": [glob("vendor/sub/**")] },
    git: { ...GIT, diff: diff("vendor/sub") },
  }),
  auto(".github/workflows/ci.yml"),
  auto(".github/workflows/ci.yml", { auto_activating_exclude: [".github/**"] }),
  auto(".github/workflows/ci.yml", null),
  auto(".github/workflows/ci.yml", []),
  auto(".github/workflows/ci.yml", {}),
  auto("docs/guide.md"),
  auto(".agents/orchestration.md"),
  auto(".github/workflows/ci.yml", "bad"),
  auto(".github/workflows/ci.yml", { auto_activating_exclude: "bad" }),
  risk({
    policy: { "High risk": [glob("src/**")], "Review-options": { auto_activating_exclude: "bad" } },
  }),
  rules({ kind: "regex", value: "bad" }),
  rules({ kind: "glob", value: "bad", note: 1 }),
  rules({ kind: "glob", value: ["bad"] }),
  auto(".github/workflows/ci.yml", { auto_activating_exclude: null }),
  rules("bad"),
  risk({ policy: { "High risk": "bad" } }),
];

const ANSWERS = {
  [`merge-base --is-ancestor ${T} ${H}`]: [1, ""],
  "remote get-url -- origin": [0, "git@example.com:o/r.git\n"],
} as const;
const TARGET: TargetCell = {
  a: ARGS,
  replay: ARGS,
  root: "/repo",
  tip: T,
  head: H,
  local_remote: "origin",
  queue: false,
  policy: {},
  ref: "PR-1",
  assets: {},
  cap_recovery: null,
  cap_final: null,
  git: ANSWERS,
  merged: { result: false, print: [] },
};
const target = (c: Partial<TargetCell>): Op => ["target", { ...TARGET, ...c }];
const ancestry = (rc: number, c: Partial<TargetCell> = {}): Op =>
  target({ git: { ...ANSWERS, [`merge-base --is-ancestor ${T} ${H}`]: [rc, ""] }, ...c });
const deadline = (value: Json, c: Partial<TargetCell> = {}): Op =>
  target({ a: { ...ARGS, _wait_checks_deadline: value }, ...c });
const CHECK = { "Merged-result check": ["make", "check"] };
const ADVISORY = { preferences: { review: { chain_plan: "advisory" } } };

const TARGET_FLIPS: Op[] = [
  target({}),
  target({ tip: H }),
  ancestry(0),
  ancestry(128),
  ancestry(124),
  ancestry(124, { a: { ...ARGS, _wait_checks_deadline: 1010 } }),
  deadline(990),
  deadline(1000),
  deadline(1010),
  deadline(null),
  deadline(990, { tip: H }),
  deadline("bad"),
  target({ queue: true }),
  target({ queue: true, policy: CHECK }),
  target({ queue: true, policy: CHECK, merged: { result: true, print: ["merged-result: ok"] } }),
  target({ policy: CHECK, merged: { result: true, print: [] } }),
  target({ policy: CHECK, merged: { result: false, print: ["merged-result: conflict"] } }),
  target({ policy: { ...CHECK, "Merged-result env": ["CI", "LANG"] } }),
  target({ policy: { ...CHECK, "Merged-result env": null } }),
  target({ policy: { "Merged-result check": [] } }),
  target({ policy: { "Merged-result check": null } }),
  target({ queue: true, policy: { "Merged-result check": [] } }),
  target({ policy: { "Merged-result check": "bad" } }),
  deadline(1010, { policy: CHECK }),
  target({ cap_final: { base: F, head: sha("d") } }),
  target({ cap_recovery: "run cap-step" }),
  target({ cap_recovery: "" }),
  target({ cap_final: { base: F, head: sha("d") }, cap_recovery: "run cap-step" }),
  target({ assets: ADVISORY }),
  target({ assets: ADVISORY, replay: { ...ARGS, receipt: "r.json", operation: "merge" } }),
  target({ assets: { preferences: { review: { chain_plan: "off" } } } }),
  target({ assets: ADVISORY, cap_recovery: "run cap-step" }),
  target({ a: { ...ARGS, adapter: "github", target: "github.com/o/r#12" } }),
  target({ a: { ...ARGS, receipt: "r.json", operation: "merge" } }),
  target({ a: { ...ARGS, receipt: "" } }),
  target({ a: { ...ARGS, now: NOW, current_harness: "codex", _repo_spelling: "~/repo" } }),
  target({ local_remote: null }),
  target({ local_remote: "" }),
  target({ local_remote: "up stream" }),
  target({ git: { ...ANSWERS, "remote get-url -- origin": [2, "error: No such remote\n"] } }),
  target({ root: "/my repo" }),
  target({ ref: "github.com/o/r#12" }),
];

const PLANS: Op[] = [
  ["plan", ARGS, [], false],
  ["plan", { ...ARGS, receipt: "r.json", operation: "merge" }, [], false],
  ["plan", { ...ARGS, receipt: "" }, [], true],
  ["plan", ARGS, ["run step one", "run step two"], false],
  ["plan", ARGS, ["run step one"], true],
];

const argsArb = fc.record({
  risk: mostly("low", "medium", "high"),
  ref: mostly("PR-1", "github.com/o/r#12"),
  repo: mostly("/repo", "/my repo"),
  base: mostly<Json>(B, null, "", B.toUpperCase(), "HEAD", "abc"),
  head: mostly<Json>(H, null, "", "HEAD", "zz"),
  receipt: seldom<Json>(null, "r.json", ""),
  adapter: seldom<Json>(null, "github"),
  forge_state: seldom<Json>(null, "s.json"),
  operation: seldom<Json>(null, "merge", "queue"),
  write_receipt: seldom<Json>(null, "w.json"),
  now: seldom<Json>(null, NOW),
  current_harness: seldom<Json>(null, "codex"),
  _repo_spelling: seldom<Json>(null, "~/repo"),
});
const revParse = (value: string) =>
  seldom<GitAnswer>(
    [0, `${value}\n`],
    [128, "fatal: bad\n"],
    [0, `${sha("e")}\n`],
    [124, "git timed out"],
  );
const PATHS = [
  "src/a.ts",
  "lib/b.ts",
  "a/b.txt",
  "docs/x.md",
  ".agents/orchestration.md",
  ".github/workflows/ci.yml",
  ".codex/hooks/run.sh",
  ".codex/tests/x.py",
  "package.json",
];
const diffArb = fc.oneof(
  { weight: 6, arbitrary: fc.subarray(PATHS).map((paths) => diff(...paths)) },
  { weight: 1, arbitrary: pick<GitAnswer>(GITLINK, "<undecodable>", [128, "fatal\n"], [0, "x\0"]) },
);
const RULES: Json[] = [
  glob("src/**"),
  glob("./docs/*.md"),
  glob("vendor/sub/**"),
  { kind: "source", value: "./a/b.txt" },
  AUTO,
  { kind: "class", value: "migrations" },
];
const riskArb = fc
  .record({
    a: argsArb,
    rules: fc.subarray(RULES),
    hasRules: mostly(true, false),
    bad: seldom<Json | undefined>(undefined, { kind: "regex", value: "bad" }, "bad"),
    options: mostly<Json | undefined>(
      undefined,
      { auto_activating_exclude: [".github/**", "docs/"] },
      null,
      {},
    ),
    badOptions: seldom<Json | undefined>(undefined, { auto_activating_exclude: "bad" }, "bad"),
    base: revParse(B),
    head: revParse(H),
    current: revParse(H),
    diff: diffArb,
  })
  .map((c): Op => {
    const entries = c.bad === undefined ? c.rules : [...c.rules, c.bad];
    const policy: Record<string, Json> = c.hasRules ? { "High risk": entries } : {};
    const options = c.badOptions ?? c.options;
    if (options !== undefined) policy["Review-options"] = options;
    const git = {
      [`rev-parse ${B}^{commit}`]: c.base,
      [`rev-parse ${H}^{commit}`]: c.head,
      "rev-parse HEAD^{commit}": c.current,
      diff: c.diff,
    };
    return ["risk", { a: c.a, policy, git }];
  });
const targetArb = fc
  .record({
    a: argsArb,
    replay: seldom<Json | undefined>(undefined, { receipt: "r.json" }, { receipt: "", head: null }),
    deadline: seldom<Json | undefined>(undefined, null, 990, 1000, 1010, "bad"),
    same: seldom(false, true),
    rc: mostly(1, 0, 128, 124),
    remote: mostly<GitAnswer>([0, "url\n"], [2, "error\n"]),
    localRemote: mostly<string | null>("origin", null, "", "up stream"),
    queue: fc.boolean(),
    check: mostly<Json | undefined>(undefined, null, [], ["make", "check"], "bad"),
    env: mostly<Json | undefined>(undefined, ["CI"], [], null),
    merged: fc.record({
      result: fc.boolean(),
      print: mostly<string[]>([], ["merged-result: conflict"]),
    }),
    capRecovery: seldom<string | null>(null, "", "run cap-step"),
    capFinal: seldom(null, { base: F, head: sha("d") }),
    chainPlan: seldom<Json | undefined>(undefined, "advisory", "off"),
    root: seldom("/repo", "/my repo"),
  })
  .map((c): Op => {
    const policy: Record<string, Json> = {};
    if (c.check !== undefined) policy["Merged-result check"] = c.check;
    if (c.env !== undefined) policy["Merged-result env"] = c.env;
    const a: Record<string, Json> =
      c.deadline === undefined ? c.a : { ...c.a, _wait_checks_deadline: c.deadline };
    const remote = c.localRemote ?? "origin";
    const cell: TargetCell = {
      ...TARGET,
      a,
      replay: c.replay === undefined ? a : { ...a, ...(c.replay as JsonObject) },
      root: c.root,
      tip: c.same ? H : T,
      local_remote: c.localRemote,
      queue: c.queue,
      policy,
      assets:
        c.chainPlan === undefined ? {} : { preferences: { review: { chain_plan: c.chainPlan } } },
      cap_recovery: c.capRecovery,
      cap_final: c.capFinal,
      git: {
        [`merge-base --is-ancestor ${T} ${H}`]: [c.rc, ""],
        [`remote get-url -- ${remote}`]: c.remote,
      },
      merged: c.merged,
    };
    return ["target", cell];
  });

// Only the injected malformed fixtures have a native error contract instead of Python parity.
// An explicit high risk skips parsing, and only auto-activating rules read the exclusions.
const malformedRules = new Set(
  [
    "bad",
    { kind: "regex", value: "bad" },
    { kind: "glob", value: "bad", note: 1 },
    { kind: "glob", value: ["bad"] },
  ].map((rule) => canon(rule)),
);

function repairField({ a, policy }: RiskCell): string | undefined {
  const entries = policy["High risk"];
  if (a["risk"] === "high") return undefined;
  if (entries === "bad") return "High risk";
  if (!Array.isArray(entries)) return undefined;
  if (entries.some((rule) => malformedRules.has(canon(rule))))
    return "the malformed High risk rule";
  if (!entries.some((rule) => canon(rule) === canon(AUTO))) return undefined;
  const options = policy["Review-options"];
  if (options === "bad") return "Review-options";
  if (options !== null && typeof options === "object" && "auto_activating_exclude" in options) {
    const exclude = options.auto_activating_exclude;
    if (exclude === "bad" || exclude === null) return "auto_activating_exclude";
  }
  return undefined;
}

// Synthetic values outside the parser and clock contracts must hold before execution.
function targetHold(cell: TargetCell): string | undefined {
  if (cell.tip === cell.head) return undefined;
  const budget = cell.a["_wait_checks_deadline"];
  if (budget === "bad") return "checks-pending";
  const rc = cell.git[`merge-base --is-ancestor ${cell.tip} ${cell.head}`]?.[0];
  const expired =
    (typeof budget === "number" && budget <= 1000) ||
    (rc === 124 && budget !== null && budget !== undefined);
  if (expired || rc === 0) return undefined;
  const command = cell.policy["Merged-result check"];
  const malformed =
    command === "bad" ||
    (Array.isArray(command) && command.length > 0 && cell.policy["Merged-result env"] === null);
  return malformed ? "stale-base" : undefined;
}

void test("the High risk paths and the target check match the Python oracle", () => {
  const ops: Op[] = [
    ...RISK_FLIPS,
    ...TARGET_FLIPS,
    ...PLANS,
    ...fc.sample(riskArb, { numRuns: 1500, seed: 617_62 }),
    ...fc.sample(targetArb, { numRuns: 1500, seed: 617_63 }),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const actual = local(op);
    const field = op[0] === "risk" ? repairField(op[1]) : undefined;
    if (field !== undefined) {
      assert.deepEqual(
        actual,
        ["ok", ["error", `repair ${field} in the target policy`, []]],
        JSON.stringify(op),
      );
      continue;
    }
    const why = op[0] === "target" ? targetHold(op[1]) : undefined;
    if (why !== undefined) {
      assert.ok(Array.isArray(actual));
      assert.equal(actual[0], "ok");
      const outcome = actual[1] as unknown[];
      assert.deepEqual(outcome.slice(0, 3), [3, why, [why]]);
      assert.ok(!JSON.stringify(outcome[5]).includes('"merged"'));
      continue;
    }
    if (canon(actual) === '["defer"]') {
      deferred++;
      const want = expected[index];
      assert.ok(Array.isArray(want) && want[0] === "crash", JSON.stringify(op));
      continue;
    }
    assert.equal(canon(actual), canon(expected[index]), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.1, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const marker of [
    '["risk",true,',
    '["risk",false,[]]',
    '["risk",false,[["git"',
    '"stale-base"',
    '"checks-pending"',
    '["merged","/repo"',
    '"advisory: ","run git fetch',
    '["advisory: ",null]',
    '"review plan:"',
  ])
    assert.ok(oracle.includes(marker), marker);
  for (const text of [
    "pass the current --base and --head to classify changed paths",
    "a changed path is not valid UTF-8, so High risk rules cannot classify the diff",
    "restore access to the committed diff and rerun the command",
    "action: hold landing; wait-checks budget expired",
    "git -C /repo rebase --onto",
    "action: hold landing; target moved since the branch base; run cap-step",
    "git -C /repo merge --no-edit --no-ff",
    "git -C '/my repo' push",
    "--write-receipt r.json",
    "run git fetch 'up stream' immediately before land-check",
    "merged-result: conflict",
    "1. run step one",
  ])
    assert.ok(oracle.includes(JSON.stringify(text).slice(1, -1)), text);
});
