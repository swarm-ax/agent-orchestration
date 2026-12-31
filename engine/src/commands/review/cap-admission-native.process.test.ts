// `review-round --cap` on numbered refs at or past the cap: TS (`AO_ALLOW_PYTHON=0`) against Python,
// byte for byte, plus the histories that must still hold without writing.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { cleanRow } from "../landing/node-compositor-fixture.test.ts";
import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

type Row = Record<string, unknown>;
type Repo = ReturnType<typeof makeRepo>;

const ASSETS = (onCap: string, rounds = 1) =>
  `preferences: {ledger: {repo_aliases: {old: widget}}, review: {max_rounds: ${rounds}, on_cap: ${onCap}}}\n`;
const identity = (ref: string, namespace = "widget") => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: ref,
  external: "unverified",
});
const volatile = pythonRegex('"(cycle|idempotency_key)": *"[^"]*"', "g");
const masked = (ledger: string) => ledger.replaceAll(volatile, '"$1":"*"');

const round = (repo: Repo, over: Row = {}): Row => ({
  ...cleanRow("PR-7", repo.base, repo.head, "one"),
  repo: "widget",
  result: "findings",
  ...over,
});
const capRow = (repo: Repo, decision: string, over: Row = {}): Row => ({
  event: "review-cap",
  repo: "widget",
  ref: "PR-7",
  decision,
  base: repo.base,
  head: repo.head,
  ref_identity: identity("PR-7"),
  ...over,
});

interface Case {
  readonly rows: (repo: Repo) => readonly (Row | string)[];
  readonly ref?: string;
  readonly flags?: readonly string[];
  readonly assets?: string;
  readonly refs?: (repo: Repo) => void;
}

function run(t: TestContext, c: Case) {
  pinUuid(t);
  const repo = makeRepo();
  c.refs?.(repo);
  const seed = c
    .rows(repo)
    .map((r) => (typeof r === "string" ? r : JSON.stringify(r)) + "\n")
    .join("");
  const { assets, tsLedger, env } = makeBox(c.assets ?? ASSETS("final-review"), seed);
  const flags = (c.flags ?? []).map((f) =>
    f === "<BASE>" ? repo.base : f === "<HEAD>" ? repo.head : f,
  );
  const argv = ["--cap", "--ref", c.ref ?? "PR-7", ...flags];
  argv.push("--repo-dir", repo.cwd, "--assets", assets, "--ledger", tsLedger, "--now", NOW);
  const py = runPython(repo.cwd, argv, env);
  const expected = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seed);
  const ts = runReviewRoundCommand(argv, {
    cwd: repo.cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
  });
  return { py, ts, seed, expected, written: readFileSync(tsLedger, "utf8") };
}

const RANGE = ["--base", "<BASE>", "--head", "<HEAD>"];
const CLOSE = "--close-and-redesign";

// A reviewed local plan: an implementation and a clean round on the same base.
const plan = (base: string, head: string): Row[] => {
  const row = { repo: "widget", ref: "plan-x", base, head, ref_identity: localPlan };
  return [
    { ...row, event: "implementation", run_id: "i1" },
    { ...row, event: "review-round", run_id: "p1", result: "clean" },
  ];
};
const localPlan = { version: 1, kind: "local", namespace: "widget", local_id: "plan-x" };

const NATIVE: Readonly<Record<string, Case>> = {
  "a plan on another base": {
    rows: (r) => [...plan("c".repeat(40), "d".repeat(40)), round(r)],
    flags: RANGE,
  },
  "a plan on another base, close": {
    rows: (r) => [...plan("c".repeat(40), "d".repeat(40)), round(r)],
    flags: [CLOSE],
  },
  "query at the cap, legacy round": { rows: (r) => [round(r)], flags: RANGE },
  "query past the cap": {
    rows: (r) => [round(r), round(r, { run_id: "two" }), round(r, { run_id: "three" })],
    flags: RANGE,
  },
  "query at the cap, unverified local identity": {
    rows: (r) => [round(r, { ref_identity: identity("PR-7") })],
    flags: RANGE,
  },
  "query at the cap, aliased identity": {
    rows: (r) => [round(r, { repo: "old", ref_identity: identity("PR-7", "old") })],
    flags: RANGE,
  },
  "close and redesign at the cap": { rows: (r) => [round(r)], flags: [CLOSE] },
  "close and redesign with on_cap ask": {
    rows: (r) => [round(r)],
    flags: [CLOSE],
    assets: ASSETS("ask"),
  },
  "ask decision at the cap": { rows: (r) => [round(r)], assets: ASSETS("ask") },
  "close-and-redesign decision at the cap": {
    rows: (r) => [round(r)],
    assets: ASSETS("close-and-redesign"),
  },
  "existing final-review decision": { rows: (r) => [round(r), capRow(r, "final-review")] },
  "existing final-review decision, close": {
    rows: (r) => [round(r), capRow(r, "final-review")],
    flags: [CLOSE],
  },
  "existing close decision": { rows: (r) => [round(r), capRow(r, "close-and-redesign")] },
  "existing close decision, close again": {
    rows: (r) => [round(r), capRow(r, "close-and-redesign")],
    flags: [CLOSE],
  },
  "existing decision inside the budget": {
    rows: (r) => [round(r), capRow(r, "final-review")],
    assets: ASSETS("final-review", 3),
  },
  "decision row that already carries ref_shadow": {
    rows: (r) => [
      round(r),
      capRow(r, "final-review", {
        ref_shadow: [{ reader: "cap", current: "same", shadow: "distinct" }],
      }),
    ],
    flags: [CLOSE],
  },
};

for (const [name, c] of Object.entries(NATIVE)) {
  void test("native cap parity: " + name, (t) => {
    const { py, ts, expected, written } = run(t, c);
    assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
    assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, "");
    assert.equal(masked(written), masked(expected));
  });
}

const PLAN_HOLDS: Readonly<Record<string, Case>> = {
  "a plan on the supplied base": {
    rows: (r) => [...plan(r.base, r.head), round(r)],
    flags: RANGE,
  },
  "a plan on the checkout's target tip": {
    rows: (r) => [...plan(r.base, r.head), round(r)],
  },
};

function sameHold({ py, ts, seed, expected, written }: ReturnType<typeof run>) {
  assert.ok(py.stdout.includes("local plan plan-x overlaps"), py.stdout);
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.deepEqual([ts.exitCode, ts.stdout, ts.stderr], [py.rc, py.stdout, ""]);
  assert.deepEqual([py.rc, expected, written], [3, seed, seed]);
}

for (const [name, c] of Object.entries(PLAN_HOLDS)) {
  void test("local plan overlap still holds: " + name, (t) => {
    sameHold(run(t, c));
  });
}

// Python reads every `refs/remotes/**/HEAD`, not only symbolic HEADs of configured remotes.
const TARGET_REFS: Readonly<Record<string, NonNullable<Case["refs"]>>> = {
  "a direct origin/HEAD": (r) =>
    void r.git("update-ref", "--no-deref", "refs/remotes/origin/HEAD", r.base),
  "a symbolic HEAD of an unconfigured remote": (r) => {
    r.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    r.git("update-ref", "refs/remotes/ghost/main", r.base);
    r.git("symbolic-ref", "refs/remotes/ghost/HEAD", "refs/remotes/ghost/main");
  },
  "a nested direct HEAD": (r) => {
    r.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    r.git("update-ref", "refs/remotes/ghost/deeper/HEAD", r.base);
  },
};
for (const [name, refs] of Object.entries(TARGET_REFS))
  for (const [op, flags] of Object.entries({ query: [], close: [CLOSE] })) {
    void test(`local plan overlap still holds with ${name}, ${op}`, (t) => {
      const c: Case = { rows: (r) => [...plan(r.base, r.head), round(r)], flags, refs };
      sameHold(run(t, c));
    });
  }

void test("a target tip with a name Python splits differently defers", (t) => {
  const refs = (r: Repo) => void r.git("update-ref", "refs/remotes/gh\u0085ost/HEAD", r.base);
  const { ts, seed, written } = run(t, { rows: (r) => [...plan(r.base, r.head), round(r)], refs });
  assert.deepEqual([ts.status, written], ["defer", seed]);
});

void test("local plan overlap still holds with --self", (t) => {
  const c: Case = { rows: (r) => plan(r.base, r.head), flags: ["--self"] };
  sameHold(run(t, c));
});

// Python may hold or answer these; TS must answer exactly or leave the ledger alone.
const GUARDED: Readonly<Record<string, Case>> = {
  "existing final-review decision, moved range": {
    rows: (r) => [round(r), capRow(r, "final-review", { base: r.head })],
    flags: RANGE,
  },
  "decision row without an identity": {
    rows: (r) => [round(r), capRow(r, "final-review", { ref_identity: undefined })],
    flags: [CLOSE],
  },
  "malformed row after a capped round": { rows: (r) => [round(r), "{bad json"] },
  "round from another project": { rows: (r) => [round(r, { repo: "other" })], flags: [CLOSE] },
  "cap decision from another project": {
    rows: (r) => [round(r), capRow(r, "final-review", { repo: "other" })],
    flags: [CLOSE],
  },
  "round with a foreign identity": {
    rows: (r) => [round(r, { ref_identity: identity("PR-9") })],
    flags: [CLOSE],
  },
  "round with an unverified forge identity": {
    rows: (r) => [round(r, { ref_identity: { version: 1, kind: "pr" } })],
    flags: [CLOSE],
  },
  "short spelling beside the local label": {
    rows: (r) => [round(r), round(r, { ref: "#7", run_id: "two" })],
    flags: [CLOSE],
  },
  "lower-case spelling beside the local label": {
    rows: (r) => [round(r), round(r, { ref: "pr-7", run_id: "two" })],
    flags: [CLOSE],
  },
  "forge spelling beside the local label": {
    rows: (r) => [round(r), round(r, { ref: "github.com/acme/widget#7", run_id: "two" })],
    flags: [CLOSE],
  },
  "local label beside a short request": {
    rows: (r) => [round(r), round(r, { ref: "#7", run_id: "two" })],
    ref: "#7",
    flags: [CLOSE],
  },
};

for (const [name, c] of Object.entries(GUARDED)) {
  void test("guarded cap history: " + name, (t) => {
    const { py, ts, seed, expected, written } = run(t, c);
    if (ts.status !== "handled") {
      assert.equal(ts.status, "defer", JSON.stringify({ py, ts }));
      assert.equal(written, seed);
      return;
    }
    assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
    assert.equal(ts.stdout, py.stdout);
    assert.equal(masked(written), masked(expected));
  });
}
