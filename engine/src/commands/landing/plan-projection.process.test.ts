// Each ledger is projected and then decided by a fresh Python land-check. The projected inputs,
// read in Python's order, must name the same answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import {
  fixture,
  type Fixture,
  type Projection,
  type Row,
} from "./plan-projection-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");

/** The answer Python gives on these inputs, in the order it reads them. */
function expected(found: Projection): readonly [number, string] {
  if (found.kind === "refused") return [3, found.action];
  if (found.cap.decision.decision !== undefined) return [3, "review-round --cap"];
  if (found.unbound) return [3, "record range evidence for the latest unbound review"];
  if (found.findings.length > 0)
    return [3, "review findings: " + found.findings.map((row) => String(row.run_id)).join(", ")];
  return found.independent.length === 0
    ? [3, "obtain an independent review"]
    : [0, "pass the receipt"];
}
const ids = (rows: readonly Row[]) => rows.map((row) => row.run_id);
function facts(found: Projection) {
  if (found.kind === "refused") return "refused";
  const { cap, unbound, findings, disqualified, independent } = found;
  const decision = cap.decision.decision ?? null;
  const runs = { findings: ids(findings), disqualified: ids(disqualified) };
  return { decision, unbound, ...runs, independent: ids(independent) };
}
const clear = {
  decision: null,
  unbound: false,
  findings: [] as string[],
  disqualified: [] as string[],
  independent: ["r"],
};

function agrees(fx: Fixture, want: unknown): void {
  const before = fx.files();
  const found = fx.project();
  assert.deepEqual(fx.files(), before, "the projection wrote a file");
  assert.deepEqual(facts(found), want);
  const [code, text] = expected(found);
  const fresh = fx.python();
  assert.equal(fresh.exitCode, code, fresh.stdout + fresh.stderr);
  assert.ok(fresh.stdout.includes(text), `${text}\n--- Python:\n${fresh.stdout}`);
  assert.equal(fresh.stderr, "");
  assert.equal(fresh.published, code === 0);
}

type Arriving = (rows: Fixture["rows"]) => readonly Row[];
const CASES: readonly (readonly [string, Arriving, unknown])[] = [
  ["nothing new", ({ start }) => start, clear],
  [
    "a new cap",
    ({ common, start }) => [...start, { ...common, event: "review-cap", decision: "ask" }],
    { ...clear, decision: "ask" },
  ],
  [
    "a disqualifying author",
    ({ common, start }) => [
      ...start,
      { ...common, event: "complete", role: "implementer", worker_run: "r" },
    ],
    { ...clear, disqualified: ["r"], independent: [] },
  ],
  [
    "an author of one of two reviews",
    ({ common, review, start }) => [
      ...start,
      { ...review, run_id: "s" },
      { ...common, event: "complete", role: "implementer", worker_run: "r" },
    ],
    { ...clear, disqualified: ["r"], independent: ["s"] },
  ],
  [
    "a review by the implementing model",
    ({ implementation, review }) => [
      implementation,
      { ...review, role: "reviewer", model: "gpt-5.4", implementer: "gpt-5.4" },
    ],
    { ...clear, disqualified: ["r"], independent: [] },
  ],
  [
    "open findings",
    ({ review, start }) => [...start, { ...review, run_id: "s", result: "findings" }],
    { ...clear, findings: ["s"] },
  ],
  [
    "a later unbound review",
    ({ review, start }) => [...start, { ...review, run_id: "s", base: null }],
    { ...clear, unbound: true },
  ],
  [
    "earlier unbound reviews",
    ({ implementation, review }) => [
      implementation,
      { ...review, run_id: "t", base: null },
      { ...review, run_id: "s", base: null },
      review,
    ],
    clear,
  ],
  ["the removed plan", () => [], "refused"],
];
for (const label of ["plan-x", "plan_x"])
  for (const [name, arriving, want] of CASES)
    void test(`${label} projects what a fresh Python decides: ${name}`, (t) => {
      const fx = fixture(t, label);
      fx.write(arriving(fx.rows));
      agrees(fx, want);
    });

// A label that is not its own ledger key. The clean review of the PR must not hide local evidence.
const proof = { repo_path: "org/demo", item_id: "7", proof: { fetch: "github.com/org/demo" } };
const ref_identity = { version: 1, kind: "pr", authority: "github.com", ...proof };
for (const label of ["plan/x", "plan x", "a\\b", "plan/", "-plan", "t\u00e2che"])
  void test(`${label} keeps its local rounds beside a clean review of the PR`, (t) => {
    const fx = fixture(t, label);
    const { implementation, review } = fx.rows;
    const forge = { ...review, run_id: "s", ref: "github.com/org/demo#7", ref_identity };
    fx.write([implementation, { ...review, result: "findings" }, forge]);
    agrees(fx, { ...clear, findings: ["r"], independent: ["s"] });
    fx.write([implementation, review]);
    agrees(fx, clear);
  });

const APPEND = `import sys
sys.path.insert(0, sys.argv[1])
import json, orch
base = orch._sibling_module("orch_landing_base")
with base.reviews_lock(orch, sys.argv[2]):
    orch._append_ledger(sys.argv[2], json.loads(sys.argv[3]))
`;
const command = (fx: Fixture, name: string, words: string, at: readonly string[] = []) =>
  [join(SCRIPTS, "orch.py"), name, "--ref", "plan-x"]
    .concat(words.split(" "), at)
    .concat("--ledger", fx.ledger, "--assets", fx.assets);
const FINDINGS =
  "--run-id r2 --result findings --finding-class regression-vs-base --evidence late --repo-name demo";
const COMPLETE =
  "--event complete --role implementer --run-id r --outcome incomplete --effective codex:gpt-5.4@high --repo demo";
const WRITERS: readonly (readonly [string, (fx: Fixture) => readonly string[], unknown])[] = [
  [
    "a blocking review-round",
    (fx) =>
      command(fx, "review-round", FINDINGS, [
        "--repo-dir",
        fx.repo,
        "--base",
        fx.base,
        "--head",
        fx.head,
      ]),
    { ...clear, findings: ["r2"] },
  ],
  [
    "a cap under the reviews lock",
    (fx) => {
      const cap = { event: "review-cap", repo: "demo", ref: "plan-x", decision: "ask" };
      return ["-c", APPEND, SCRIPTS, fx.ledger, JSON.stringify(cap)];
    },
    { ...clear, decision: "ask" },
  ],
  [
    "a completed author run",
    (fx) => command(fx, "log", COMPLETE),
    { ...clear, disqualified: ["r"], independent: [] },
  ],
];
// The false pass of #3550: an approval taken before these writers finished was still published.
for (const [name, argv, want] of WRITERS)
  void test(`a real writer withdraws the earlier approval: ${name}`, (t) => {
    const fx = fixture(t, "plan-x");
    fx.write(fx.rows.start);
    agrees(fx, clear);
    const env = { ...fx.env, AO_ENGINE: "python" };
    const res = spawnSync("python3", argv(fx), { cwd: fx.repo, encoding: "utf8", env });
    assert.ok(res.status === 0 || res.status === 3, res.stdout + res.stderr);
    agrees(fx, want);
  });

void test("evidence outside the model cannot be decided", (t) => {
  const fx = fixture(t, "plan-x");
  const { common, implementation, review, start } = fx.rows;
  const defers = (rows: readonly Row[], at: Parameters<Fixture["project"]>[0] = {}) => {
    fx.write(rows);
    assert.throws(() => fx.project(at), Defer);
  };
  defers([{ ...review, run_id: "s", dirty: true }, ...start]);
  defers([...start, { ...review, run_id: "s", base: null, dirty: true }]);
  defers([...start, { ...review, run_id: " ", base: null }]);
  defers([
    ...start,
    { ...review, run_id: "s", base: null, ref: "plan-y", ref_identity: undefined },
  ]);
  defers([...start, { event: "identity-correction", repo: "demo" }]);
  defers([{ ...common, event: "review-cap", decision: "ask", cap_v1: {} }, implementation, review]);
  defers(start, { required: true });
  defers(start, { signal: "body" });
  defers(start, { trustedNames: new Set(["other"]) });
  defers(start, { trustedNames: new Set(["demo", "other"]) });
  defers(start, { names: new Set<string>() });
});

void test("a label whose stored rows are not proved to be its own cannot be decided", (t) => {
  for (const label of ["./plan/x", "/tmp/plan", "plan@x", "a/pull/7", "item", "x".repeat(64)]) {
    const fx = fixture(t, label);
    fx.write(fx.rows.start);
    assert.throws(() => fx.project(), Defer, label);
  }
  // Labels that share the ledger key `plan-x`.
  const fx = fixture(t, "plan/x");
  const { review, start } = fx.rows;
  const other = { kind: "local", version: 1, namespace: "demo", local_id: "plan x" };
  for (const identity of [other, undefined]) {
    fx.write([...start, { ...review, run_id: "s", result: "findings", ref_identity: identity }]);
    assert.throws(() => fx.project(), Defer);
  }
});

void test("findings on an earlier head follow the later full review", (t) => {
  const fx = fixture(t, "plan-x", true);
  const { common } = fx.rows;
  const review = { ...fx.rows.review, role: "reviewer" };
  const implementation = { ...fx.rows.implementation, head: fx.older };
  const open = { ...review, head: fx.older, run_id: "s", result: "findings" };
  const author = { ...common, event: "complete", role: "implementer", worker_run: "r" };
  fx.write([implementation, open, review]);
  agrees(fx, clear);
  fx.write([implementation, open, review, author]);
  agrees(fx, { ...clear, disqualified: ["r"], independent: [] });
  // A later review of only part of the range is not one of its rounds, yet its finding is open.
  fx.write([implementation, review, { ...open, base: fx.older, head: fx.head }]);
  agrees(fx, { ...clear, findings: ["s"] });
});
