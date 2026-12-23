import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";

// Differential parity of `board` over plans: the port and `python3 -I orch.py board` read the same
// temporary folder with fixed modification times, and neither may write to it.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const MTIME = new Date("2026-03-04T00:00:00.5Z");
const SOON = ["--now", "2026-03-04T05:06:07Z"];
const LATER = ["--now", "2026-03-09T12:00:00Z"];

const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | After | Updated |\n|---|---|---|---|---|---|---|\n";
const plan = (fields: string, rows: string[], head = HEAD): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${head}${rows.join("\n")}\n`;
const row = (id: string, state: string, ref = "", needs = "no", after = "", updated = "") =>
  `| ${id} | Item ${id} | ${state} | ${ref} | ${needs} | ${after} | ${updated} |`;

const mixed = {
  "alpha.md": plan("Owner thread: `owner-1`", [
    row("a1", "in progress", "#12", "no", "", "2026-03-01T10:00:00+00:00"),
    row("a2", "pending", "acme/widgets#13", "yes: pick a name", "a1"),
    row("a3", "done", "#14"),
    row("a4", "blocked on CI", "", "maybe", "a3, a9"),
    row("a5", "hecho", "", "no", "a5"),
    row("a5", "review", "", "no", "a3,a3"),
    row("a \\| b", "dropped", "x\\\\y"),
  ]),
  "beta.md": plan("Owner thread: owner-2", [
    row("b1", "done", "#90", "no", "", "2026-03-01"),
    row("b2", "Completed: merged", "", "no", "b1", "2026-03-02T00:00:00Z"),
  ]),
  "closed.md": plan("Owner thread: owner-1\n<!-- orch:closed 2026-03-01 -->", [row("c1", "done")]),
  "notes.md": "# brief\n\n| a |\n",
  "bare.md": "## Current state\n\nOwner thread: owner-1\n\nNothing yet.\n",
  "old.log.md": "# log\n",
};
const long = "word ".repeat(30).trim();
const many = Object.fromEntries(
  Array.from({ length: 12 }, (_, at) => [
    `p${String(at).padStart(2, "0")}.md`,
    plan(`Owner thread: owner-${at}`, [row("i1", "pending", "", `yes: ${long}`)]),
  ]),
);
const withoutOwners = (files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, text.replaceAll("Owner thread:", "Was:")]),
  );
const unowned = withoutOwners(mixed);
const unownedMany = withoutOwners(many);
const IDLE = '{"alerts": [], "observed_at": "2026-03-04T00:00:00Z"}';

type Spec = {
  name: string;
  args: string[];
  files?: Record<string, string>;
  defers?: boolean;
};

const snapshot = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      try {
        return name + "\n" + readFileSync(join(dir, name), "utf8");
      } catch {
        return name;
      }
    });

function check(spec: Spec): void {
  const box = mkdtempSync(join(tmpdir(), "board-plans-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(work);
    writeFileSync(join(work, "file"), "x");
    for (const [name, text] of Object.entries(spec.files ?? mixed)) {
      writeFileSync(join(home, "plans", name), text);
      utimesSync(join(home, "plans", name), MTIME, MTIME);
    }
    const env = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8" };
    const assetsPath = join(home, "assets.yaml");
    const args = spec.args.map((arg) => arg.replace("HOME", home));
    const before = snapshot(box);
    const actual = runBoard(args, { cwd: work, assetsPath, home, env });
    if (spec.defers === true) assert.equal(actual.status, "defer", JSON.stringify(actual));
    else {
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = spawnSync("python3", ["-I", orch, "board", ...args], {
        cwd: work,
        encoding: "utf8",
        env: { ...env, AGENT_ORCHESTRATION_ASSETS: assetsPath, PYTHONDONTWRITEBYTECODE: "1" },
      });
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    }
    assert.deepEqual(snapshot(box), before, "board must not write");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

const state = (text: string) => ({ ...mixed, ".conversations.tick.json": text });
/** The differential plans without `Repo:`, which defers until AC-3b. */
const cases: Spec[] = [
  ...[SOON, LATER].flatMap((when) =>
    [[], ["--full"], ["--nudge"]].map((flags) => ({
      name: `mixed ${flags.join(" ")} at ${when[1]}`,
      args: [...flags, ...when],
      // Past a day, an owned plan offers a nudge: only the unowned ones stay native.
      files: when === LATER ? unowned : mixed,
    })),
  ),
  { name: "capped rows", args: SOON, files: many },
  { name: "full rows", args: ["--full", ...SOON], files: many },
  { name: "capped stale plans", args: LATER, files: unownedMany },
  { name: "plans folder by absolute flag", args: ["--plans-dir", "HOME/plans", ...SOON] },
  { name: "--all without --models", args: ["--all", ...SOON] },
  { name: "another folder beside the default", args: ["--plans-dir", "nowhere"], defers: true },
  { name: "plans folder that is a file", args: ["--plans-dir", "file"], defers: true },
  { name: "conversation state without alerts", args: SOON, files: state(IDLE) },
  { name: "conversation alerts", args: SOON, files: state('{"alerts": [1]}'), defers: true },
  { name: "nudge offer", args: LATER, defers: true },
  { name: "JSON", args: ["--json", ...SOON], defers: true },
  { name: "JSON exceptions", args: ["--json", "--exceptions", ...SOON], defers: true },
  { name: "exceptions", args: ["--exceptions", ...SOON], defers: true },
  { name: "owner", args: ["--mine", "owner-1", ...SOON], defers: true },
  { name: "owner as JSON", args: ["--mine", "owner-1", "--json", ...SOON], defers: true },
  { name: "publish", args: ["--publish", "out.json", ...SOON], defers: true },
  { name: "reconcile", args: ["--reconcile", ...SOON], defers: true },
  {
    name: "a plan that names a repository",
    args: SOON,
    files: { "x.md": plan("Repo: acme/widgets", [row("a1", "pending")]) },
    defers: true,
  },
  {
    name: "a ref shared with a pending decision",
    args: SOON,
    files: { ...mixed, "dup.md": plan("", [row("d1", "pending", "#13")]) },
    defers: true,
  },
  {
    name: "legacy table",
    args: SOON,
    files: {
      "x.md": plan("", ["| X | pending | no |"], "| Item | State | Needs owner |\n|---|---|---|\n"),
    },
    defers: true,
  },
];

for (const spec of cases) void test(`board plans: ${spec.name}`, () => check(spec));
