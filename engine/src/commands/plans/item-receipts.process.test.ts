import { type Case, NOW, plan, runCases } from "./item-harness.process.test.ts";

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
  close("of the item a thread settled", receipts(receipt("a", { thread: "t-2" }), receipt("b"))),
  close("of the item already retired", receipts(receipt("a", { retired: "item closed" }))),
  close("of another item beside a due retro", receipts(receipt("b")), {
    home: { "assets.yaml": "providers: []\n", "ledger.jsonl": `${FRICTION.join("\n")}\n` },
  }),
  close("of another item for a row already done", receipts(receipt("b")), {
    files: { "p.md": plan([DONE], REPO), "p.md.dispatch.json": receipts(receipt("b")) },
  }),
  defers("of the item unsettled", receipts(receipt("b"), receipt("a")), "retires its dispatch"),
  defers("of the item for a row already done", receipts(receipt("a")), "retires its dispatch", {
    files: { "p.md": plan([DONE], REPO), "p.md.dispatch.json": receipts(receipt("a")) },
  }),
  defers("that are not an object", "[]\n", "invalid dispatch receipts"),
  defers("that are not JSON", "{", "dispatch receipts need Python"),
  defers("with a milestone", `{"milestone-${"0".repeat(32)}": {}}`, "dispatch receipt needs"),
];

await runCases(cases);
