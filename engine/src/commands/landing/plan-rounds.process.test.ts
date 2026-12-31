// Review rounds recorded under the bound plan, compared with the Python CLI.
//
// | Route                                           | Answer                              |
// |-------------------------------------------------|-------------------------------------|
// | exact transfer, every plan round is plain       | native                              |
// | exact transfer, any other plan round            | handed to Python, nothing written   |
// | locked reread of the same ledger                | the same check                      |
// | discovery, corrected retry, cap and other-repo  | native: only the scope index counts |
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import {
  comparable,
  fixture,
  plan,
  target,
} from "../../../tooling/process-fixtures/plan-ref.fixture.ts";
import type { Entry } from "../review/ledger-read.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, git, makeAdapter } from "./node-compositor-fixture.test.ts";
import { planBinding } from "./plan-ref.ts";

type Row = Record<string, unknown>;
type Shas = { readonly base: string; readonly h1: string; readonly h2: string };
type Fx = ReturnType<typeof fixture>;

const ref_identity = { version: 1, kind: "local", namespace: "demo", local_id: plan };
const round = (base: string, head: string, run: string, extra: Row = {}): Row => ({
  ...cleanRow(plan, base, head, run),
  ref_identity,
  ...extra,
});
const implementation = (base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref: plan,
  base,
  head,
  ts: "2026-12-25T09:00:00Z",
  model: "gpt-5.4",
  role: "implementer",
  ref_identity,
});
const without = (row: Row, key: string): Row =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
const findings: Row = { result: "findings", findings: 1 };
const upper = (sha: string) => sha.toUpperCase();
const padded = (sha: string) => `${sha} `;

// The plan is implemented and reviewed at h1. Grown plans repeat both at h2.
const exact = ({ base, h1 }: Shas, ...later: Row[]) => [
  implementation(base, h1),
  round(base, h1, "r1"),
  ...later,
];
const grown = ({ base, h1, h2 }: Shas, early: Row, ...between: Row[]) => [
  implementation(base, h1),
  round(base, h1, "r1", early),
  ...between,
  implementation(base, h2),
  round(base, h2, "r2"),
];

function setup(t: TestContext, atH2: boolean) {
  const fx = fixture(t);
  const { base, head: h1 } = fx;
  const argv = fx.args(plan, fx.live);
  git(fx.repo, ["commit", "--allow-empty", "-m", "grow"]);
  const h2 = git(fx.repo, ["rev-parse", "HEAD"]);
  if (atH2) {
    argv[argv.indexOf("--head") + 1] = h2;
    const live = { repo: "github.com/org/demo", target, base, head: h2, base_ref: "main" };
    makeAdapter(
      argv[argv.indexOf("--adapter") + 1] ?? "",
      `print('{"status":"not admitted"}' if req["operation"]=="status" else ${JSON.stringify(JSON.stringify(live))})`,
    );
  } else git(fx.repo, ["reset", "--hard", h1]);
  return { fx, argv, shas: { base, h1, h2 } };
}

function record(fx: Fx, rows: readonly Row[]): void {
  fx.reset("missing");
  for (const row of rows) appendRow(fx.ledger, row);
}

/** Runs both engines on reset copies of one ledger and requires the same result and files. */
function compare(fx: Fx, argv: readonly string[], rows: readonly Row[], handedOff: boolean) {
  record(fx, rows);
  const before = fx.files();
  const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
  if (handedOff) {
    assert.equal(direct.status, "defer", JSON.stringify(direct));
    assert.deepEqual(fx.files(), before);
  }
  record(fx, rows);
  const ts = fx.run("ts", argv);
  const files = fx.files();
  assert.ok(!ts.stderr.includes("TypeScript engine failed"), ts.stderr);
  assert.equal(existsSync(fx.seen), handedOff);
  if (handedOff) {
    const ledger = readFileSync(fx.seen, "utf8").trimEnd().split("\n");
    assert.deepEqual(ledger, rows.map((row) => `./ledger.jsonl:${JSON.stringify(row)}`).sort());
  }
  record(fx, rows);
  const python = fx.run("python", argv);
  assert.deepEqual(ts, python);
  if (!handedOff) assert.deepEqual(direct, { status: "handled", ...python });
  assert.deepEqual(comparable(files), comparable(fx.files()));
  return python;
}

const unbound = "record range evidence for the latest unbound review";
for (const [name, atH2, rows, code, message] of [
  // F1: a later round without a base.
  [
    "a later findings round without a base",
    false,
    (s) => exact(s, without(round(s.base, s.h1, "z", findings), "base")),
    3,
    unbound,
  ],
  [
    "a later clean round without a base",
    false,
    (s) => exact(s, without(round(s.base, s.h1, "z"), "base")),
    3,
    unbound,
  ],
  [
    "a later round with a null base",
    false,
    (s) => exact(s, round(s.base, s.h1, "z", { base: null })),
    3,
    unbound,
  ],
  [
    "an earlier round without a base",
    false,
    (s) => [without(round(s.base, s.h1, "z", findings), "base"), ...exact(s)],
    0,
    "pass the receipt",
  ],
  // F2: a dirty round recorded before the selected implementation.
  [
    "a dirty clean round of an earlier head",
    true,
    (s) => grown(s, { dirty: true }),
    0,
    "pass the receipt",
  ],
  [
    "a dirty findings round of an earlier head",
    true,
    (s) => grown(s, { dirty: true, ...findings }),
    0,
    "pass the receipt",
  ],
  [
    "a dirty findings round of the head before its implementation",
    true,
    (s) => grown(s, {}, round(s.base, s.h2, "d", { dirty: true, ...findings })),
    3,
    "review findings",
  ],
  // F3: pending verification asks for the author already recorded under the plan.
  [
    "an earlier round with pending verification",
    true,
    (s) => grown(s, { unexecuted: ["x"] }),
    3,
    "orch.py select --role reviewer",
  ],
  // F4: rounds that openFindings refuses after the lock is taken.
  [
    "uppercase SHAs",
    false,
    (s) => [implementation(upper(s.base), s.h1), round(upper(s.base), s.h1, "r1")],
    3,
    "hold landing",
  ],
  [
    "padded SHAs",
    false,
    (s) => [implementation(padded(s.base), s.h1), round(padded(s.base), s.h1, "r1")],
    3,
    "hold landing",
  ],
  [
    "an abbreviated SHA",
    false,
    (s) => exact(s, round(s.base.slice(0, 12), s.h1, "z")),
    0,
    "pass the receipt",
  ],
  ["an empty base", false, (s) => exact(s, round("", s.h1, "z")), 3, "hold landing"],
  [
    "a round without a head",
    false,
    (s) => exact(s, without(round(s.base, s.h1, "z"), "head")),
    0,
    "pass the receipt",
  ],
  [
    "an earlier round without a dirty field",
    true,
    (s) => {
      const [first, early, ...rest] = grown(s, {});
      return [first ?? {}, without(early ?? {}, "dirty"), ...rest];
    },
    0,
    "pass the receipt",
  ],
] as const satisfies readonly (readonly [string, boolean, (s: Shas) => Row[], number, string])[]) {
  void test(`plan rounds go to Python before any write: ${name}`, (t) => {
    const { fx, argv, shas } = setup(t, atH2);
    const python = compare(fx, argv, rows(shas), true);
    assert.equal(python.exitCode, code, python.stdout + python.stderr);
    assert.ok(python.stdout.includes(message), python.stdout);
    assert.equal(fx.receiptText() !== null, code === 0);
  });
}

// Negative control: plain rounds over a growing plan stay native.
void test("plain, findings and resolving delta rounds stay native", (t) => {
  const { fx, argv, shas } = setup(t, true);
  const { h1, h2 } = shas;
  const python = compare(fx, argv, grown(shas, {}), false);
  assert.equal(python.exitCode, 0, python.stdout + python.stderr);
  compare(fx, argv, grown(shas, findings), false);
  const fix = round(h1, h2, "r3", { delta_from: h1, resolves: ["r1"] });
  compare(fx, argv, [...grown(shas, findings), fix], false);
});

// The other answers for a plan read only the scope index, as Python does.
for (const route of ["corrected retry", "discovery", "advanced head", "other project"] as const) {
  void test(`a round the transfer hands off does not change the ${route} answer`, (t) => {
    const { fx, argv, shas } = setup(t, route === "advanced head");
    if (route === "corrected retry") argv[argv.length - 1] = "--plan-ref=plan-y";
    if (route === "other project") argv.push("--repo-name", "other");
    const { base, h1 } = shas;
    for (const extra of [
      without(round(base, h1, "z", findings), "base"),
      round(base.slice(0, 12), h1, "z"),
    ]) {
      const again = route === "discovery" ? [implementation(base, h1), round(base, h1, "r9")] : [];
      const python = compare(fx, argv, [...exact(shas), extra, ...again], false);
      assert.equal(python.exitCode, 3, python.stdout + python.stderr);
      assert.equal(fx.receiptText(), null);
    }
  });
}

// The first binding and the locked reread both call planBinding.
void test("planBinding hands off every plan round that the landing rows would refuse", (t) => {
  const { fx, shas } = setup(t, false);
  const { base, h1 } = shas;
  const none = new Map<string, string>();
  const policy = { repo: "demo", ref: target, aliases: none, legacyItem: null, signal: "none" };
  const bind = (rows: readonly Row[]) => {
    writeFileSync(fx.ledger, "");
    const entries = rows.map((row, i): Entry => [i, entry(row)]);
    const ctx = { git: refuse, repoDir: "", ledgerPath: "", catalogPath: "" };
    const a = { plan_ref: plan, base, head: h1, target, ref: target };
    return planBinding(a, { ...policy, required: false }, entries, ctx);
  };
  fx.reset("missing");
  assert.deepEqual(bind(exact(shas)), { label: plan });
  const early = (extra: Row) => [round(base, h1, "z", extra), ...exact(shas)];
  for (const extra of [
    { scope: "range-diff" },
    { old_base: h1 },
    { old_head: base },
    { candidate_sha256: "a".repeat(64) },
    { candidate_manifest_sha256: "a".repeat(64) },
    { unexecuted: [] },
    { adjudication_ids: [] },
    { base: upper(base) },
    { head: padded(h1) },
    { dirty: true },
    { dirty: null },
    { delta_from: "abc" },
    { resolves: [""] },
    { run_id: null },
  ])
    assert.throws(
      () => bind(early(extra)),
      { message: "plan transfer review round" },
      JSON.stringify(extra),
    );
  for (const sha of [upper(base), padded(base)])
    assert.throws(() => bind([implementation(sha, h1), round(base, h1, "r1")]), {
      message: "plan transfer author evidence",
    });
  // Negative control: a dirty round of another plan keeps the plain transfer native.
  const other = {
    ...round(base, h1, "z", { dirty: true }),
    ref: "plan-z",
    ref_identity: undefined,
  };
  assert.deepEqual(bind([other, ...exact(shas)]), { label: plan });
});

function refuse(): never {
  throw new Error("unexpected git read");
}

type Value = Exclude<ReturnType<Entry[1]["get"]>, undefined>;
function entry(row: Row): Entry[1] {
  const pairs = Object.entries(row).filter(([, value]) => value !== undefined);
  return new Map(
    pairs.map(([key, value]): [string, Value] => [
      key,
      key === "ref_identity" ? new Map(Object.entries(ref_identity)) : (value as Value),
    ]),
  );
}
