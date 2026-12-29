import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runPlansItem } from "./entry.ts";
import {
  build,
  type Case,
  envOf,
  NOW,
  oracleRun,
  plan,
  runCases,
} from "./item-harness.process.test.ts";

// Differential parity for a done transition beside `<plan>.dispatch.json` (see
// item-harness.process.test.ts): Python reads the receipts and retires the item's unsettled ones.
const STATE = "| a | First | pending |  | no |  |  |  |  |";
const DONE = "| a | First | done |  | no |  |  |  |  |";
const REPO = ["Owner thread: t-1", "Repo: o/r"];
const KEY = (n: number): string => `launch-${String(n).repeat(32)}`;
const receipt = (item: string, extra: object = {}): object => ({
  item,
  step: "review",
  state: "pending",
  ...extra,
});
const receipts = (...records: object[]): string =>
  JSON.stringify(Object.fromEntries(records.map((record, n) => [KEY(n), record])), null, 2);
const FRICTION = ["P1", "P2", "P3"].map((severity) =>
  JSON.stringify({ ts: "2026-02-03T01:35:06+00:00", event: "friction", repo: "r", severity }),
);

const close = (name: string, dispatch: string, extra: Partial<Case> = {}): Case => ({
  name: `close beside receipts ${name}`,
  args: ["p.md", "a", "--state", "done", ...NOW],
  files: { "p.md": plan([STATE], REPO), "p.md.dispatch.json": dispatch },
  ...extra,
});
const defers = (name: string, dispatch: string, reason: string, extra: Partial<Case> = {}): Case =>
  close(name, dispatch, { defers: true, reason, ...extra });

const cases: Case[] = [
  close("of another item", receipts(receipt("b"))),
  close("of another item in a --json page", receipts(receipt("b")), {
    args: ["p.md", "a", "--state", "done", "--json", ...NOW],
  }),
  close("with none", "{}\n"),
  close("of the item already retired", receipts(receipt("a", { retired: "item closed" }))),
  close("of another item beside a due retro", receipts(receipt("b")), {
    home: { "assets.yaml": "providers: []\n", "ledger.jsonl": `${FRICTION.join("\n")}\n` },
  }),
  close("of another item for a row already done", receipts(receipt("b")), {
    files: { "p.md": plan([DONE], REPO), "p.md.dispatch.json": receipts(receipt("b")) },
  }),
  close("of the item unsettled", receipts(receipt("b"), receipt("a"))),
  close("of the item for a row already done", receipts(receipt("a")), {
    files: { "p.md": plan([DONE], REPO), "p.md.dispatch.json": receipts(receipt("a")) },
  }),
  defers("that are not an object", "[]\n", "invalid dispatch receipts"),
  defers("that are not JSON", "{", "dispatch receipts need Python"),
  defers("with a milestone", `{"milestone-${"0".repeat(32)}": {}}`, "dispatch receipt needs"),
];

await runCases(cases);

// #3475 PR B (Adenda 3): TS retires thread-bearing receipts for closed items while keeping the
// pending warning/count limited to threadless receipts (frozen Python leaves thread receipts open).
const retireCheck = (
  name: string,
  dispatch: Record<string, object>,
  expected: Record<string, object>,
  warningCount: number,
): void => {
  void test(name, { timeout: 10000 }, () => {
    const c = close(name, JSON.stringify(dispatch, null, 2));
    const [box, refBox] = [build(c), build(c)];
    try {
      const py = oracleRun(c, refBox);
      const ts = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stderr, py.stderr);
      const same = (text: string, b: typeof box): string => text.replaceAll(b.work, "<work>");
      assert.equal(same(ts.stdout, box), same(py.stdout, refBox));
      const note = `note: retired ${warningCount} pending dispatch receipt(s) for the closed item`;
      if (warningCount === 0) {
        assert.ok(!ts.stdout.includes("pending dispatch receipt"), ts.stdout);
      } else {
        assert.ok(ts.stdout.includes(note), ts.stdout);
      }
      const written = JSON.parse(
        readFileSync(join(box.work, "p.md.dispatch.json"), "utf8"),
      ) as unknown;
      assert.deepEqual(written, expected);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
      rmSync(refBox.dir, { recursive: true, force: true });
    }
  });
};

retireCheck(
  "retires thread-bearing receipt without warning",
  {
    [KEY(0)]: receipt("a", { thread: "t-2" }),
    [KEY(1)]: receipt("b"),
  },
  {
    [KEY(0)]: receipt("a", { thread: "t-2", retired: "item closed" }),
    [KEY(1)]: receipt("b"),
  },
  0,
);

retireCheck(
  "retires both thread-bearing and threadless receipts while warning only for threadless",
  {
    [KEY(0)]: receipt("a", { thread: "t-2" }),
    [KEY(1)]: receipt("a"),
    [KEY(2)]: receipt("b", { thread: "t-3" }),
  },
  {
    [KEY(0)]: receipt("a", { thread: "t-2", retired: "item closed" }),
    [KEY(1)]: receipt("a", { retired: "item closed" }),
    [KEY(2)]: receipt("b", { thread: "t-3" }),
  },
  1,
);

retireCheck(
  "keeps existing retired string untouched on thread-bearing and threadless receipts",
  {
    [KEY(0)]: receipt("a", { thread: "t-2", retired: "no child found" }),
    [KEY(1)]: receipt("a", { retired: "no child found" }),
  },
  {
    [KEY(0)]: receipt("a", { thread: "t-2", retired: "no child found" }),
    [KEY(1)]: receipt("a", { retired: "no child found" }),
  },
  0,
);
