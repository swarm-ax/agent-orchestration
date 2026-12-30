// Differential tests for the pure decisions of `orch_gate_target` (X2: T-C, T-P, T-H, T-R, T-F, T-A,
// T-S) against the Python oracle in `target-project-oracle.process.test.ts`: one flip per row and a random corpus.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { Json, JsonObject } from "./entry.ts";
import { canon } from "./policy-oracle.process.test.ts";
import { sha } from "./preflight-oracle.process.test.ts";
import { local, python } from "./target-project-oracle.process.test.ts";
import type {
  AdmitCell,
  FactsCell,
  Op,
  RemoteCell,
  TargetCell,
} from "./target-project-oracle.process.test.ts";

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** `common` `weight` times in `weight + 1`, else one of `rare`. */
const often =
  (weight: number) =>
  <T>(common: T, ...rare: T[]) =>
    fc.oneof({ weight, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: pick(...rare) });
const mostly = often(3);
const seldom = often(9);

const [B, H, T, D] = [sha("b"), sha("a"), sha("c"), sha("d")];
const BAD = "\udcff";
const LONG = `git -C /repo fetch origin ${"x".repeat(320)}`;
const FACTS: FactsCell = {
  remote: "origin",
  branch: "main",
  named: false,
  tip: T,
  base: B,
  contains_base: true,
  contains_head: false,
  base_on_head: true,
  policy: { Mark: "origin" },
  error: "",
  local: T,
  authority: null,
  compatibility_warnings: [],
  skill_hold: null,
  refetch: "",
};
const project = (f: Partial<FactsCell>, head: string | null = H, dir = "/repo"): Op => [
  "project",
  { ...FACTS, ...f },
  head,
  dir,
];
/** Non-ASCII input must still compare case-insensitively. */
const NON_ASCII_SHA = project({ authority: "é".repeat(40) });
const PROJECT_FLIPS: Op[] = [
  project({}),
  project({ branch: null }),
  project({ branch: "" }, H, "/my repo"),
  project({ tip: null }),
  project({ tip: "" }),
  project({ contains_head: true, authority: D }),
  project({ contains_head: true, named: true }),
  project({ contains_head: true }),
  project({ contains_head: true, skill_hold: "update the skill" }),
  project({ refetch: "git -C /repo fetch origin main" }),
  project({ contains_base: false }),
  project({ contains_base: false, base_on_head: false }),
  project({
    contains_base: false,
    error: "repair High risk in repo policy",
    compatibility_warnings: ["w1"],
  }),
  project({ authority: D }),
  project({ authority: T.toUpperCase() }),
  project({ authority: D, local: null }),
  project({ authority: D, local: "" }),
  project({ error: "repair High risk in repo policy" }),
  project({ compatibility_warnings: ["w1", "w2"], skill_hold: "" }),
  NON_ASCII_SHA,
  project({}, null),
];

const CHOICES: Op[] = [
  ["choice", ["origin", "up"], null, ["up"]],
  ["choice", ["origin", "up", "fork"], "fork", ["up", "fork"]],
  ["choice", ["origin", "up", "fork"], "origin", ["up", "fork"]],
  ["choice", ["origin", "up"], "up", []],
  ["choice", ["origin", "up"], "gone", []],
  ["choice", ["up"], null, []],
  ["choice", ["up", "fork"], null, []],
  ["choice", [], null, []],
  ["choice", ["up", "fork"], "", []],
];

const HEADS: Op[] = (["empty", "tree", "blob", "absent", "other", "odd"] as const).map(
  (shape): Op => ["head", "origin", "/my repo", shape === "empty" ? "" : "it's", shape],
);

const facts = (remote: string, f: Partial<FactsCell> = {}): FactsCell => ({
  ...FACTS,
  remote,
  policy: { Mark: remote },
  ...f,
});
const REMOTE: RemoteCell = {
  names: ["origin"],
  preferred: null,
  matches: [],
  facts: { origin: facts("origin") },
  head: H,
  root: "/repo",
  repo: null,
  unresolved: null,
};
const remote = (c: Partial<RemoteCell>): Op => ["remote", { ...REMOTE, ...c }];
const prod = (name: string): JsonObject => ({ "Prod-remote": name });
const NUMBER_PROD_REMOTE = remote({
  facts: { origin: facts("origin", { policy: { "Prod-remote": 3 } }) },
});
const REMOTE_FLIPS: Op[] = [
  remote({}),
  remote({ names: [] }),
  remote({ names: [], repo: "github.com/o/r", root: "/my repo" }),
  remote({ names: [], repo: "" }),
  remote({ names: [], preferred: "up" }),
  remote({ names: ["up", "fork"] }),
  remote({ names: ["up", "fork"], matches: ["up", "fork"] }),
  remote({ names: ["up", BAD] }),
  remote({ names: [BAD], matches: [] }),
  // #1584 F1: a bad name the choice skips and never shows decides nothing, so it never defers.
  remote({ names: ["origin", "up", BAD], facts: {} }),
  remote({ names: ["origin", "up", BAD] }),
  remote({ names: ["up", "fork", BAD], matches: ["up"], facts: { up: facts("up") } }),
  remote({ names: ["origin", "up"], preferred: "gone" }),
  remote({
    names: ["origin", "up"],
    preferred: "gone",
    matches: ["up"],
    facts: { up: facts("up") },
  }),
  remote({ unresolved: ["it", "other"] }),
  remote({ preferred: "gone", unresolved: ["", "empty"] }),
  remote({ facts: {} }),
  remote({ names: ["origin", "up"], facts: { origin: facts("origin", { policy: prod("up") }) } }),
  remote({ facts: { origin: facts("origin", { policy: prod("up") }) } }),
  remote({ facts: { origin: facts("origin", { policy: prod("origin") }) } }),
  remote({ facts: { origin: facts("origin", { policy: prod(""), tip: null }) } }),
  remote({ facts: { origin: facts("origin", { policy: prod("") }) } }),
  remote({ facts: { origin: facts("origin", { policy: { "Prod-remote": null } }) } }),
  remote({
    names: ["origin", "up"],
    facts: {
      origin: facts("origin", { policy: prod("up") }),
      up: facts("up", { policy: prod("up") }),
    },
  }),
  remote({
    names: ["origin", "up"],
    facts: { origin: facts("origin", { policy: prod("up") }), up: facts("up") },
  }),
  remote({
    names: ["origin", "up"],
    facts: {
      origin: facts("origin", {
        policy: prod("up"),
        authority: D,
        error: "repair X in repo policy",
      }),
      up: facts("up", { policy: prod("up"), skill_hold: "update the skill" }),
    },
  }),
  remote({
    names: ["origin", "up"],
    facts: {
      origin: facts("origin", { policy: prod("up"), contains_base: false, skill_hold: "s" }),
      up: facts("up", { policy: prod("up"), tip: null }),
    },
  }),
  remote({
    names: ["origin", "up"],
    preferred: "origin",
    facts: { origin: facts("origin", { policy: prod("up") }) },
  }),
  NUMBER_PROD_REMOTE,
];

const TARGET: TargetCell = {
  remote: "origin",
  head: H,
  base: B,
  branch: "main",
  tip: T,
  fresh: false,
  effective: {},
  error: "",
  warnings: ["w1"],
  reason: "target origin/main is not fetched",
  fix: "git -C /repo fetch origin main",
  setup: "",
  kind: "fetch",
  moved: false,
  adapter: false,
  resolve: "",
  ask: "",
  cap_policy: {},
  skill_hold: null,
  range_error: "",
  timed_out: false,
};
const ANCHOR: TargetCell = { ...TARGET, fresh: true, kind: "", error: "repair X in repo policy" };
const FOLLOWS: Op[] = [
  ["follow", { ...ANCHOR, warnings: ["w0", "repair X in repo policy"] }, TARGET, "up"],
  [
    "follow",
    { ...ANCHOR, moved: true, kind: "moved", skill_hold: "s" },
    { ...TARGET, adapter: true },
    "up",
  ],
  [
    "follow",
    { ...ANCHOR, kind: "stale", error: "" },
    { ...TARGET, error: "e2", skill_hold: "" },
    "up",
  ],
  ["follow", { ...ANCHOR, remote: null, branch: null }, TARGET, "up"],
];

const ARGS = { risk: "low", ref: "PR-1", repo: "/repo", base: B, head: H };
const ADMIT: AdmitCell = {
  a: ARGS,
  replay: { ...ARGS, now: "2026-12-22T00:00:00Z" },
  target: TARGET,
  repo_dir: "/repo",
  git: { "rev-parse --git-dir": [0, ".git\n"] },
};
const admit = (t: Partial<TargetCell>, c: Partial<AdmitCell> = {}): Op => [
  "admit",
  { ...ADMIT, ...c, target: { ...TARGET, ...t } },
];
const REPLAY_RETRY =
  `orch.py land-check --repo /repo --ref PR-1 --risk low --base ${B} --head ${H} ` +
  "--now 2026-12-22T00:00:00Z";
/** An action of exactly `350 + extra` code points, one of them outside the BMP. */
const edge = (extra: number): Op => {
  const fixed = Array.from(`action: hold landing; ; run f && ${REPLAY_RETRY}`).length;
  return admit({
    kind: "unreadable",
    fix: "f",
    reason: "x".repeat(349 - fixed + extra) + "\u{1D11E}",
  });
};
const ADMIT_FLIPS: Op[] = [
  edge(0),
  edge(1),
  admit({ fresh: true }),
  admit({ fresh: true, moved: true }),
  admit({ fresh: true, moved: true }, { a: { ...ARGS, _auto_fetched_commits: [T] } }),
  admit({ fresh: true, moved: true }, { a: { ...ARGS, _auto_fetched_commits: [] } }),
  admit({ fresh: true, moved: true }, { a: { ...ARGS, _queue_base_invariant: T } }),
  admit({ fresh: true, moved: true }, { a: { ...ARGS, _auto_fetched_commits: null } }),
  admit({ kind: "unresolved", fix: "", resolve: "REVIEW_HEAD=$(git rev-parse x)" }),
  admit({ kind: "unresolved", fix: "", ask: "commit that tree", resolve: "R" }),
  admit({ kind: "unresolved", fix: "git -C /repo fetch origin x" }),
  admit({ kind: "unresolved", fix: "", ask: "set REVIEW_HEAD to the reviewed commit SHA" }),
  admit({ kind: "unresolved", fix: LONG }),
  admit({ kind: "unresolved", fix: "", ask: "a", resolve: LONG }),
  admit({ kind: "unresolved", fix: "" }, { repo_dir: `/${"r".repeat(340)}` }),
  admit({ kind: "unreadable", timed_out: true }),
  admit({ kind: "unreadable" }),
  admit({ kind: "unreadable", fix: "" }),
  admit({ kind: "unreadable", fix: LONG }),
  admit({ kind: "stale" }),
  admit({ kind: "stale" }, { a: { ...ARGS, plan: true } }),
  admit({ kind: "stale" }, { a: { ...ARGS, plan: "x" } }),
  admit({ kind: "stale", head: null }),
  admit({ kind: "stale", remote: null }),
  admit({ kind: "no-remote", setup: "" }),
  admit({ kind: "no-remote", setup: "cd /repo && git remote add forge x" }),
  admit({ kind: "no-remote", setup: LONG }),
  admit({ kind: "no-remote" }, { a: { ...ARGS, repo_name: "repo-a" } }),
  admit({ kind: "no-remote" }, { a: { ...ARGS, repo_name: "repo-a" }, git: {} }),
  admit({ kind: "no-remote" }, { a: { ...ARGS, repo_name: "" }, git: {} }),
  admit({ kind: "remote", fix: "" }),
  admit({ kind: "head", fix: "", adapter: true }),
  admit({ kind: "head", adapter: true }),
  admit({ kind: "moved" }),
  admit({ kind: "default", setup: "cd /repo && git fetch origin" }),
  admit({ kind: "default", setup: LONG }),
  admit({ kind: "fetch", setup: "git -C /repo fetch origin main" }),
  admit({ kind: "" }),
];

const factsArb = (name: string) =>
  fc.record({
    remote: fc.constant(name),
    branch: mostly<string | null>("main", null, "", "release/1"),
    named: fc.boolean(),
    tip: mostly<string | null>(T, null, ""),
    base: mostly<string | null>(B, null),
    contains_base: mostly(true, false),
    contains_head: seldom(false, true),
    base_on_head: mostly(true, false),
    policy: mostly<JsonObject>({}, prod("up"), prod("fork"), prod("origin"), { Mark: 1 }),
    error: seldom("", "repair High risk in repo policy"),
    local: mostly<string | null>(T, null, D),
    authority: mostly<string | null>(null, T, D, T.toUpperCase()),
    compatibility_warnings: mostly<readonly string[]>([], ["w1"]),
    skill_hold: seldom<string | null>(null, "", "update the skill"),
    refetch: seldom("", "git -C /repo fetch origin main"),
  });
const NAMES = ["origin", "up", "fork", "a b"];
const remoteArb = fc
  .record({
    names: fc.subarray(NAMES),
    bad: seldom(false, true),
    preferred: mostly<string | null>(null, "up", "gone", "", "origin"),
    matches: mostly<readonly string[]>([], ["up"], ["up", "fork"], ["fork"]),
    origin: fc.option(factsArb("origin"), { nil: undefined }),
    up: fc.option(factsArb("up"), { nil: undefined }),
    fork: fc.option(factsArb("fork"), { nil: undefined }),
    head: mostly<string | null>(H, null),
    root: mostly("/repo", "/my repo"),
    repo: seldom<string | null>(null, "github.com/o/r"),
    unresolved: seldom<RemoteCell["unresolved"]>(
      null,
      ["", "empty"],
      ["t", "tree"],
      ["b", "blob"],
      [D, "absent"],
      ["x", "other"],
    ),
  })
  .map((c): Op => {
    const found = { origin: c.origin, up: c.up, fork: c.fork };
    const known = Object.entries(found).filter(
      (entry): entry is [string, FactsCell] => entry[1] !== undefined,
    );
    const names = c.bad ? [...c.names, BAD] : c.names;
    return ["remote", { ...REMOTE, ...c, names, facts: Object.fromEntries(known) }];
  });
const targetArb = fc.record({
  remote: mostly<string | null>("origin", null),
  head: mostly<string | null>(H, null),
  base: fc.constant(B),
  branch: mostly<string | null>("main", null),
  tip: mostly<string | null>(T, null),
  fresh: fc.boolean(),
  effective: fc.constant({}),
  error: seldom("", "repair X in repo policy"),
  warnings: mostly<readonly string[]>([], ["w1"]),
  reason: mostly("target origin/main is not fetched", "head already in target main of origin"),
  fix: mostly("", "git -C /repo fetch origin main", LONG),
  setup: mostly("", "cd /repo && git fetch origin", LONG),
  kind: pick(
    "",
    "unresolved",
    "unreadable",
    "stale",
    "no-remote",
    "remote",
    "head",
    "moved",
    "default",
    "fetch",
  ),
  moved: fc.boolean(),
  adapter: fc.boolean(),
  resolve: seldom("", "REVIEW_HEAD=$(git rev-parse x)"),
  ask: seldom("", "commit that tree"),
  cap_policy: fc.constant({}),
  skill_hold: seldom<string | null>(null, "s"),
  range_error: fc.constant(""),
  timed_out: seldom(false, true),
});
const admitArb = fc
  .record({
    target: targetArb,
    repoName: seldom<Json>(null, "repo-a", ""),
    plan: seldom<Json>(null, true, "x"),
    fetched: seldom<Json | undefined>(undefined, [T], []),
    invariant: seldom<Json | undefined>(undefined, T),
    receipt: seldom<Json>(null, "r.json"),
    gitDir: mostly(0, 128),
  })
  .map((c): Op => {
    const a: Record<string, Json> = {
      ...ARGS,
      repo_name: c.repoName,
      plan: c.plan,
      receipt: c.receipt,
    };
    if (c.fetched !== undefined) a["_auto_fetched_commits"] = c.fetched;
    if (c.invariant !== undefined) a["_queue_base_invariant"] = c.invariant;
    const git = {
      "rev-parse --git-dir": [c.gitDir, c.gitDir === 0 ? ".git\n" : "fatal\n"],
    } as const;
    return ["admit", { ...ADMIT, a, target: c.target, git }];
  });
const followArb = fc
  .record({ anchor: targetArb, chosen: targetArb, other: pick("up", "fork") })
  .map((c): Op => ["follow", c.anchor, c.chosen, c.other]);

/**
 * TypeScript defers only on input Python cannot read either: a non-UTF-8 remote name that Python
 * chooses or lists (its answer spells the byte `\xff`, as `_shown_remote` does), or a Python error. A bad name that the choice skips must decide as Python does (#1584 F1).
 */
const tolerated = (want: unknown) => {
  const crashed = Array.isArray(want) && want[0] === "crash";
  const shown = JSON.stringify(want).includes(String.raw`\\xff`);
  return crashed || shown;
};

void test("the gate target projections and admission match the Python oracle", () => {
  const ops: Op[] = [
    ...CHOICES,
    ...PROJECT_FLIPS,
    ...HEADS,
    ...REMOTE_FLIPS,
    ...FOLLOWS,
    ...ADMIT_FLIPS,
    ...fc.sample(remoteArb, { numRuns: 1500, seed: 617_70 }),
    ...fc.sample(admitArb, { numRuns: 1500, seed: 617_71 }),
    ...fc.sample(followArb, { numRuns: 300, seed: 617_72 }),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const actual = local(op);
    // A numeric redirect cannot come from the policy parser. Never admit it as a missing remote.
    if (canon(op) === canon(NUMBER_PROD_REMOTE)) {
      assert.ok(Array.isArray(actual));
      assert.equal(actual[0], "ok");
      const projected = actual[1] as TargetCell;
      assert.equal(projected.fresh, false);
      assert.equal(projected.reason, "repair Prod-remote in repo policy");
      continue;
    }
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(tolerated(expected[index]), JSON.stringify(op));
      continue;
    }
    assert.equal(canon(actual), canon(expected[index]), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.08, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const kind of [
    "default",
    "fetch",
    "head",
    "unreadable",
    "stale",
    "moved",
    "no-remote",
    "remote",
    "unresolved",
  ])
    assert.ok(oracle.includes(`"kind":"${kind}"`), kind);
  for (const text of [
    "default branch of origin is unknown",
    "head already in target main of origin",
    "rerun with --adapter github to read the live base branch",
    "cannot read the policy of target origin/main",
    "which is not an ancestor of --head either",
    "local origin/main differs from the target tip dddddddddddd",
    "--head t is a tree, not a commit",
    "git remote add forge https://github.com/o/r.git",
    "set preferences.prod_remote to one of up, fork",
    "preferences.prod_remote gone is absent, skipping it",
    "Prod-remote up is absent, using origin",
    "origin redirects to unconfirmed up; set preferences.prod_remote",
    "(its Prod-remote chose up)",
    "repair X in repo policy at origin/main",
    '"admit",null,null',
    "action: hold landing; wait-checks budget expired",
    "run the setup command above and, only if it succeeds, the retry command above",
    "run the retry command above",
    "cannot verify --base as an ancestor of the fetched tip",
    "pass a git checkout with --repo-dir",
    "add an origin remote for the target repository and fetch its default branch",
    "alternative: rerun with --adapter github",
    "determine the target tip by fetching the default branch",
    "determine the target tip by fetching the target branch",
    "run the setup command above, then the retry command above",
    '--head \\"${REVIEW_HEAD:?set REVIEW_HEAD to the reviewed commit SHA}\\"',
  ])
    assert.ok(oracle.includes(text), text);
});
