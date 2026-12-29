import test from "node:test";

import { check, PLANS, type Spec } from "./host-harness.process.test.ts";

// The ranking lines and filing proposal of `board` over ledger friction, against Python's.
const friction = (signature: string, ref: string, extra: object = {}) =>
  JSON.stringify({
    event: "friction",
    ts: "2026-03-04T01:00:00+00:00",
    repo: "widgets",
    signature,
    ref,
    ...extra,
  }) + "\n";
const unlinked = ["r1", "r2", "r3"].map((ref) => friction("gate:slow:check", ref)).join("");
const home = { "ledger.jsonl": unlinked };
const PROPOSAL = "file an issue for gate:slow:check";

const answers: Spec[] = [
  {
    name: "configured state prefixes",
    assets: "preferences: {board: {state_prefixes: {done: [shipped]}}}\n",
    plans: PLANS,
    home,
    python: PROPOSAL,
  },
  { name: "a proposal after the other actions", plans: PLANS, home, python: PROPOSAL },
  { name: "a proposal, full", plans: PLANS, home, args: ["--full"], python: PROPOSAL },
  { name: "a proposal as JSON", plans: PLANS, home, args: ["--json"], python: PROPOSAL },
  { name: "a proposal without a plans folder", home, python: PROPOSAL },
  { name: "a proposal as JSON without a plans folder", home, args: ["--json"], python: PROPOSAL },
  { name: "a proposal over an empty plans folder", plans: { "a.log.md": "x\n" }, home },
  {
    name: "a proposal that does not fit the action line",
    plans: PLANS,
    home: {
      "ledger.jsonl": ["r1", "r2", "r3"]
        .map((ref) => friction(`gate:${"slow".repeat(28)}:check`, ref))
        .join(""),
    },
    python: "file an issue for ",
  },
];

// Python reads `st_mtime` as a float and rounds it to the microsecond before it truncates.
const stamps: Spec[] = [
  "2026-03-04 00:00:00.999999800 UTC",
  "2026-03-04 00:00:00.999999400 UTC",
  "2026-03-03 23:59:59.999999900 UTC",
].flatMap((touched) =>
  [["--json"], ["--full"]].map((args) => ({
    name: `a plan written ${touched}, ${args.join()}`,
    plans: PLANS,
    home,
    args,
    touched,
  })),
);

// Before the epoch the whole second is below the instant and the nanoseconds are added to it.
const early: Spec[] = [
  "1969-12-31 23:59:59.999999500 UTC",
  "1969-12-31 23:59:58.000000500 UTC",
  "1969-12-31 23:59:58.999998500 UTC",
].flatMap((touched) =>
  [["--json"], ["--full"]].map((args) => ({
    name: `a plan written ${touched}, ${args.join()}`,
    plans: PLANS,
    args,
    touched,
    now: "1970-01-01T01:00:00+00:00",
  })),
);

const defers: Spec[] = [
  {
    name: "a repository Priority override",
    plans: PLANS,
    home: {
      ...home,
      "../work/.agents/orchestration.md": "# Policy\n\n- Priority: {enabled: true}\n",
    },
    defers: "repository policy overrides Priority options",
  },
];

void test("board ranks ledger friction as Python does", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board dates a plan as Python does", async (t) => {
  for (const spec of [...stamps, ...early]) await t.test(spec.name, () => check(spec));
});

void test("board defers a ranking it does not model", async (t) => {
  for (const spec of defers) await t.test(spec.name, () => check(spec));
});
