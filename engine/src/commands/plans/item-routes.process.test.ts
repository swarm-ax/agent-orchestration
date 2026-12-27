import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkCli, d } from "../ledger/harness.process.test.ts";
import { runPlansItem } from "./entry.ts";
import { type Case, NOW, plan, runCases } from "./item-harness.process.test.ts";

// Differential parity for the `decision route:` scan of an `item` state or owner change: the oracle
// routes only to a row of another plan that shares an exact decision key (the stripped Ref text, or a
// forge issue of the plan's repo), so a shared number alone is no route. A row that may share a key
// still defers, because no route line is printed here.
const HOST = "preferences:\n  board:\n    language: es\n";
const mineIn = (extra: string[]) => (ref: string) =>
  plan([`| a | First | pending | ${ref} | no |  |  |  |  |`], extra);
const edited = mineIn(["Owner thread: t-1", "Repo: o/r"]);
const repo = (value: string): string[] => ["Owner thread: t-2", `Repo: ${value}`];
const waiting = (ref: string, extra = ["Owner thread: t-2"]): string =>
  plan([`| z | Other | pending | ${ref} | yes: pick |  |  |  |  |`], extra);
const beside = (name: string, ref: string, other: string, extra: Partial<Case> = {}): Case => ({
  name,
  args: ["p.md", "a", "--state", "done", ...NOW],
  home: { "assets.yaml": HOST, "plans/other.md": other },
  files: { "p.md": edited(ref) },
  ...extra,
});
const routes = (name: string, ref: string, other: string, extra: Partial<Case> = {}): Case =>
  beside(name, ref, other, { defers: true, reason: "decision route", ...extra });
const board = (line: string, other: string): Partial<Case> => ({
  home: { "assets.yaml": `${HOST}    ${line}\n`, "plans/other.md": other },
});
const CLOSED = "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->";
const historyRepo = plan(["| a | First | pending | #1 | no |  |  |  |  |"]).replace(
  "- x\n",
  "- x\n\nRepo: o/r\n",
);

for (const bits of [0o300, 0o100, 0o000]) {
  await checkCli(
    d(
      `item route scan with plans directory mode ${bits.toString(8)}`,
      [["item", "p.md", "a", "--state", "done", ...NOW]],
      {
        home: { "assets.yaml": HOST, "plans/other.md": waiting("#1") },
        work: { "p.md": edited("https://github.com/o/r/pull/1") },
      },
    ),
    { mode: { dir: "plans", bits } },
  );
}

const cases: Case[] = [
  beside("a forge ref beside a plan without a repo", "#1", waiting("#1")),
  beside("a forge range beside a plan without a repo", "#1", waiting("#1-3")),
  beside("the same number in another repo", "#1", waiting("#1", repo("x/y"))),
  beside("the same number written as text", "#1", waiting("PR-1", repo("o/r"))),
  beside("a range past the forge batch size", "#2", waiting("#1-200", repo("o/r"))),
  beside("a number past ten digits", "#1", waiting("#00000000001", repo("o/r"))),
  beside(
    "a Markdown link label is not a ref",
    "#1",
    waiting("[#1](https://github.com/o/r/pull/2)", repo("o/r")),
  ),
  beside(
    "a range whose first number passes ten digits",
    "#2",
    waiting("#00000000001-2", repo("o/r")),
  ),
  beside(
    "a range whose last number passes ten digits",
    "#2",
    waiting("#1-00000000002", repo("o/r")),
  ),
  beside("a number glued to a word", "#1", waiting("a#1", repo("o/r"))),
  beside("a repo field after the Current state", "#1", waiting("o/r#1"), {
    files: { "p.md": historyRepo },
  }),
  beside("a plan without a repo names no forge issue", "#1", waiting("o/r#1"), {
    files: { "p.md": mineIn(["Owner thread: t-1"])("#1") },
  }),
  ...["o/.", "o/..", "o/r/x"].map((bad) =>
    beside(`a repo field ${bad} names no forge issue`, "#1", waiting("#1", repo(bad)), {
      files: { "p.md": mineIn(["Owner thread: t-1", `Repo: ${bad}`])("#1") },
    }),
  ),
  beside("two plans without a repo share no forge issue", "#1", waiting("#1"), {
    files: { "p.md": mineIn(["Owner thread: t-1"])("#1") },
  }),
  beside("issue zero names nothing", "#0", waiting("#0", repo("o/r"))),
  beside("a number past 2**31 names nothing", "#2147483648", waiting("#2147483648", repo("o/r"))),
  beside("a range as wide as the batch size", "#2", waiting("#1-101", repo("o/r"))),
  beside("an empty ref beside a waiting row without one", "", waiting("", repo("o/r"))),
  beside("a closed plan beside it", "#1", waiting("#1", [...repo("o/r"), CLOSED])),
  beside("a directory named like a plan beside it", "#1", "", {
    home: { "assets.yaml": HOST, "plans/x.md/keep": "" },
  }),
  // No key, no index: the oracle reads no other plan, so one the engine cannot read is no matter.
  beside("a row without a decision key reads no other plan", "#1", waiting("Me\u017fsage"), {
    files: { "p.md": mineIn(["Owner thread: t-1"])("#1") },
  }),
  beside("the edited plan beside the assets shares its own owner", "#1", "", {
    args: ["p", "a", "--state", "done", ...NOW],
    home: {
      "assets.yaml": HOST,
      "plans/p.md": plan(
        [
          "| a | First | pending | #1 | no |  |  |  |  |",
          "| b | Second | pending | #1 | yes: pick |  |  |  |  |",
        ],
        ["Owner thread: t-1", "Repo: o/r"],
      ),
    },
    files: {},
  }),
  beside("another text", "Shared", waiting("Shared2")),
  beside("a text that differs only in case", "Shared", waiting("shared")),
  routes("the same forge issue in the same repo", "#1", waiting("#1", repo("o/r"))),
  routes("a repo field in backticks and capitals", "#1", waiting("#1", repo("`O/R`"))),
  routes("a repo field as a bullet", "#1", waiting("#1", ["Owner thread: t-2", "- Repo: o/r"])),
  routes("a Forge repo field", "#1", waiting("#1", ["Owner thread: t-2", "Forge repo: o/r"])),
  routes("the last repo field counts", "#1", waiting("#1", [...repo("x/y"), "Repo: o/r"])),
  routes(
    "a repo given below its field",
    "#1",
    waiting("#1", ["Owner thread: t-2", "Repository:", "  - o/r"]),
  ),
  routes("an explicit repo on the waiting row", "#1", waiting("o/r#1")),
  routes("a forge URL on the waiting row", "#1", waiting("https://github.com/o/r/issues/1")),
  routes("a Markdown link names the repo", "#1", waiting("[#1](https://github.com/O/R/pull/1)")),
  routes("a range that covers the number", "#2", waiting("#1-3", repo("o/r"))),
  routes("leading zeros", "#1", waiting("#001", repo("o/r"))),
  routes("the same text", "Shared", waiting("Shared")),
  // Python strips Unicode space too; such text is outside what the engine admits from a plan.
  beside("Unicode space around a waiting ref is not admitted", "Shared", waiting("\u00a0Shared"), {
    defers: true,
    reason: "read differently",
  }),
  routes(
    "a row that needs the owner by its state",
    "#1",
    waiting("#1", repo("o/r")).replace("| pending | #1 | yes: pick |", "| needs owner | #1 | no |"),
  ),
  routes(
    "a board default repo gives a bare ref its repo",
    "#1",
    "",
    board("default_repo: O/R", waiting("#1")),
  ),
  beside(
    "a board default repo that names no forge repo",
    "#1",
    "",
    board("default_repo: nope", waiting("#1")),
  ),
  routes(
    "a board batch size beside single numbers",
    "#1",
    "",
    board("forge_batch_size: 1", waiting("#1", repo("o/r"))),
  ),
  routes("a ref given with spaces around it", "x", waiting("Shared", repo("o/r")), {
    args: ["p.md", "a", "--state", "done", "--ref", " Shared ", ...NOW],
  }),
  beside("a board batch size on the edited range", "#1-3", "", {
    ...board("forge_batch_size: 5", waiting("#2", repo("o/r"))),
    defers: true,
    reason: "forge_batch_size",
  }),
  routes("a board default repo gives the edited plan its repo", "#1", "", {
    ...board("default_repo: o/r", waiting("#1", repo("o/r"))),
    files: { "p.md": mineIn(["Owner thread: t-1"])("#1") },
  }),
  beside("a board batch size beside a range is not modelled", "#1", "", {
    ...board("forge_batch_size: 500", waiting("#1-3", repo("o/r"))),
    defers: true,
    reason: "forge_batch_size",
  }),
];

await runCases(cases);

void test("a linked plan whose target name is not UTF-8 defers", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-routes-")));
  try {
    const [home, work] = [join(dir, "home"), join(dir, "work")];
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(work);
    writeFileSync(join(home, "assets.yaml"), HOST);
    writeFileSync(join(work, "p.md"), edited("#1"));
    // Node reads the byte 0xff in the target's name as U+FFFD, the name of a sibling without rows.
    const target = Buffer.concat([
      Buffer.from(join(home, "t")),
      Buffer.from([0xff, 0x2e, 0x6d, 0x64]),
    ]);
    writeFileSync(target, waiting("#1", repo("o/r")));
    writeFileSync(join(home, "t\ufffd.md"), plan([]));
    symlinkSync(target, join(home, "plans", "linked.md"));
    const before = readFileSync(join(work, "p.md"), "utf8");
    const res = runPlansItem(["p.md", "a", "--state", "done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: "/bin" },
    });
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.ok(JSON.stringify(res).includes("plan path"), JSON.stringify(res));
    assert.equal(readFileSync(join(work, "p.md"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
