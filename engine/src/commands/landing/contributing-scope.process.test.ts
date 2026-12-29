import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const CONFLICT = "reconcile conflicting scope author receipts for the current range";

function chain(t: TestContext) {
  const fx = setup(t);
  const { base, head: h1, git, commit, args } = fx;
  const assets = args[args.indexOf("--assets") + 1] as string;
  writeFileSync(
    assets,
    "preferences:\n  review:\n    cross_family_high_risk: false\n    max_rounds: 12\n" +
      "  ledger:\n    repo_aliases: {former-demo: demo}\n",
  );
  git("checkout", "-q", "--detach", base);
  const discarded = commit("discarded.txt");
  git("checkout", "-q", "--detach", h1);
  git("commit", "--amend", "-qm", "equivalent step one");
  const equivalent = git("rev-parse", "HEAD");
  git("checkout", "-q", "--detach", h1);
  const h2 = commit("second.txt");
  const review = (head: string, run: string, delta?: string) => ({
    ...cleanRow(ref, base, head, run),
    ...(delta === undefined ? {} : { delta_from: delta }),
  });
  /** Two receipts for one range that disagree on the author. */
  const conflict = (head: string, alias = "former-demo") =>
    ["one", "two"].map((provider, i) => ({
      event: "implementation",
      repo: i === 0 ? "demo" : alias,
      ref,
      base,
      head,
      role: "implementer",
      provider,
    }));
  const final = (extra: Record<string, unknown> = {}) => ({
    ...review(h2, "final"),
    role: "reviewer",
    provider: "openai",
    model: "gpt-5",
    effort: "high",
    cap_decision: "land",
    ...extra,
  });
  const r1 = review(h1, "r1");
  const r2 = review(h2, "r2", h1);
  return { ...fx, h1, h2, discarded, equivalent, review, conflict, final, r1, r2 };
}

type Chain = ReturnType<typeof chain>;
type Case = readonly [string, (fx: Chain) => Record<string, unknown>[], number];
const CASES: readonly Case[] = [
  ["an aliased conflict on the delta predecessor", (f) => [...f.conflict(f.h1), f.r1, f.r2], 3],
  [
    "a same-name conflict on the delta predecessor",
    (f) => [...f.conflict(f.h1, "demo"), f.r1, f.r2],
    3,
  ],
  ["a conflict on the landing range", (f) => [...f.conflict(f.h2), f.r1, f.r2], 3],
  [
    "a conflict two delta links back",
    (f) => {
      const h3 = f.commit("third.txt");
      return [...f.conflict(f.h1), f.r1, f.r2, f.review(h3, "r3", f.h2)];
    },
    3,
  ],
  [
    "a conflict on a discarded branch",
    (f) => [...f.conflict(f.discarded), f.r1, f.r2, f.review(f.discarded, "gone")],
    0,
  ],
  [
    "a conflict on a timely equivalent review",
    (f) => [...f.conflict(f.equivalent), f.r1, f.review(f.equivalent, "eq"), f.r2],
    3,
  ],
  [
    "a conflict on a late equivalent review",
    (f) => [...f.conflict(f.equivalent), f.r1, f.r2, f.review(f.equivalent, "eq")],
    0,
  ],
  ["a conflict the final review discards", (f) => [...f.conflict(f.h1), f.r1, f.r2, f.final()], 0],
];

for (const [name, rows, code] of CASES)
  void test(`land-check matches Python with ${name}`, (t) => {
    const fx = chain(t);
    fx.parity(rows(fx), code, fx.base, code === 0 ? "pass the receipt" : CONFLICT);
  });

void test("land-check leaves a conflict it cannot place in the walk to Python", (t) => {
  const fx = chain(t);
  const gone = { ...fx.review(fx.discarded, "gone"), ...findings };
  const { actual, py } = fx.run([...fx.conflict(fx.discarded), fx.r1, fx.r2, gone]);
  if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
});

const PAST_FINAL: readonly [string, (fx: Chain) => Record<string, unknown>[]][] = [
  ["a delta recorded after the final review", (f) => [...f.conflict(f.h1), f.r1, f.final(), f.r2]],
  [
    "a final review that names no reviewer effort",
    (f) => [...f.conflict(f.h1), f.r1, f.r2, f.final({ effort: undefined })],
  ],
];

for (const [name, rows] of PAST_FINAL)
  void test(`land-check does not pass a conflict behind ${name}`, (t) => {
    const fx = chain(t);
    const { actual, py } = fx.run(rows(fx));
    assert.ok(py.exitCode === 3 && py.stdout.includes(CONFLICT), py.stdout);
    if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
  });

void test("another local ref's rounds do not hold a local landing", (t) => {
  const fx = setup(t);
  const { args, base, head } = fx;
  for (const flag of ["--target", "--forge-state", "--write-receipt"])
    args.splice(args.indexOf(flag), 2);
  args[args.indexOf("--ref") + 1] = "EX-security";
  const other = { event: "implementation", repo: "demo", ref: "EX-7", base, head };
  const late = { ...cleanRow("EX-security", base, head, "late"), ...findings };
  const first = cleanRow("EX-security", base, head, "one");
  const { actual, py } = fx.run([other, first, late]);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("review findings: late"), py.stdout);
  assert.deepEqual(actual, { status: "handled", ...py });
});
