import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { ageText, readBoardPlan } from "./board-plans.ts";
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
  noPython?: boolean;
  mutates?: boolean;
  mtime?: Date;
};

const SQLITE_SUFFIXES = [".sqlite", ".sqlite-journal", ".sqlite-wal", ".sqlite-shm"];
const snapshot = (dir: string, skipLocks = false): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((name) => !skipLocks || !SQLITE_SUFFIXES.some((suffix) => name.endsWith(suffix)))
    .map((name) => {
      try {
        return name + "\n" + readFileSync(join(dir, name), "utf8");
      } catch {
        return name;
      }
    });

function setupBox(spec: Spec) {
  const box = mkdtempSync(join(tmpdir(), "board-plans-"));
  const home = join(box, "home");
  const work = join(box, "work");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work);
  writeFileSync(join(work, "file"), "x");
  for (const [name, text] of Object.entries(spec.files ?? mixed)) {
    writeFileSync(join(home, "plans", name), text);
    const mtime = spec.mtime ?? MTIME;
    utimesSync(join(home, "plans", name), mtime, mtime);
  }
  const env = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8" };
  const assetsPath = join(home, "assets.yaml");
  const args = spec.args.map((arg) => arg.replace("HOME", home));
  return { box, home, work, env, assetsPath, args };
}

function check(spec: Spec): void {
  const tsBox = setupBox(spec);
  let pyBox: ReturnType<typeof setupBox> | undefined;
  try {
    const before = snapshot(tsBox.box);
    const actual = guardDefer(["board", ...tsBox.args], () =>
      runBoard(tsBox.args, {
        cwd: tsBox.work,
        assetsPath: tsBox.assetsPath,
        home: tsBox.home,
        env: tsBox.env,
      }),
    );
    if (spec.defers === true) assert.equal(actual.status, "defer", JSON.stringify(actual));
    else {
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      pyBox = spec.mutates === true ? setupBox(spec) : tsBox;
      const expected = spawnSync("python3", ["-I", orch, "board", ...pyBox.args], {
        cwd: pyBox.work,
        encoding: "utf8",
        env: {
          ...pyBox.env,
          AGENT_ORCHESTRATION_ASSETS: pyBox.assetsPath,
          PYTHONDONTWRITEBYTECODE: "1",
        },
      });
      // Normalize temp box path when TS and Python run in separate boxes.
      const norm = (s: string, boxRoot: string) =>
        pyBox === tsBox ? s : s.replaceAll(boxRoot, "<BOX>");
      assert.equal(norm(actual.stdout, tsBox.box), norm(expected.stdout, pyBox.box));
      assert.equal(norm(actual.stderr, tsBox.box), norm(expected.stderr, pyBox.box));
      assert.equal(actual.exitCode, expected.status);
      if (spec.noPython === true) {
        const wire = new URL("../../slice-router/wire-node.ts", import.meta.url).href;
        const script = `
          import { runNodePorted } from ${JSON.stringify(wire)};
          const { AO_ALLOW_PYTHON, ...env } = process.env;
          process.exitCode = (await runNodePorted(process.argv.slice(1), {
            env, defaultEngine: "ts", allowPython: AO_ALLOW_PYTHON !== "0",
          })) ?? 99;
        `;
        const routed = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", script, "board", ...tsBox.args],
          {
            cwd: tsBox.work,
            encoding: "utf8",
            env: {
              ...tsBox.env,
              PATH: "",
              AGENT_ORCHESTRATION_ASSETS: tsBox.assetsPath,
              AO_ALLOW_PYTHON: "0",
            },
          },
        );
        assert.equal(routed.status, expected.status, routed.stderr);
        assert.equal(routed.stdout, expected.stdout);
        assert.equal(routed.stderr, expected.stderr);
      }
    }
    if (spec.mutates !== true)
      assert.deepEqual(snapshot(tsBox.box), before, "board must not write");
    else if (spec.defers !== true && pyBox !== undefined) {
      const pyRoot = pyBox.box;
      const norm = (s: string, boxRoot: string) => s.replaceAll(boxRoot, "<BOX>");
      assert.deepEqual(
        snapshot(tsBox.box, true).map((entry) => norm(entry, tsBox.box)),
        snapshot(pyRoot, true).map((entry) => norm(entry, pyRoot)),
        "mutated files must match Python",
      );
    }
  } finally {
    rmSync(tsBox.box, { recursive: true, force: true });
    if (pyBox !== undefined && pyBox !== tsBox) rmSync(pyBox.box, { recursive: true, force: true });
  }
}

const pending = (ref: string, other: string) =>
  plan("", [row("a1", "pending", ref, "yes: which?"), row("b1", "pending", other)]);
const dated = (updated: string) => ({
  "x.md": plan("", [row("a1", "done", "", "no", "", updated)]),
});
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
  { name: "conversation alerts", args: SOON, files: state('{"alerts": [1]}') },
  ...["+0000", "-0530", "+01", "-00"].map((offset) => ({
    name: `conversation compact offset ${offset}`,
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: `2026-03-04T00:00:00${offset}`,
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
  })),
  {
    name: "conversation year 0000 with compact offset",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "0000-03-04T00:00:00+0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
  },
  {
    name: "conversation year overflow with 24:00 compact offset",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "9999-12-31T24:00:00+0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
  },
  {
    name: "conversation non-standard Z separator with compact offset",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "2026-03-04Z00:00:00+0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
    defers: true,
  },
  {
    name: "conversation non-breaking space before compact offset",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "2026-03-04T00:00:00\u00a0+0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
    defers: true,
  },
  {
    name: "conversation compact offset with milliseconds",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "2026-03-04T00:00:00.001+0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
  },
  {
    name: "conversation space before compact offset with milliseconds",
    args: ["--json", ...SOON],
    files: state(
      JSON.stringify({
        observed_at: "2026-03-04T00:00:00.001 +0000",
        alerts: [{ plan: "alpha", item: "a1", thread: null, classification: "stalled" }],
      }),
    ),
    defers: true,
  },
  { name: "nudge offer", args: LATER },
  { name: "JSON", args: ["--json", ...SOON] },
  { name: "JSON exceptions", args: ["--json", "--exceptions", ...SOON] },
  { name: "exceptions", args: ["--exceptions", ...SOON], defers: true },
  { name: "owner", args: ["--mine", "owner-1", ...SOON], mutates: true },
  { name: "owner as JSON", args: ["--mine", "owner-1", "--json", ...SOON] },
  { name: "publish", args: ["--publish", "out.json", ...SOON], mutates: true },
  {
    name: "reconcile with mine",
    args: ["--reconcile", "--mine", "owner-1", ...SOON],
    defers: true,
  },
  {
    name: "a plan that names a repository",
    args: SOON,
    files: { "x.md": plan("Repo: acme/widgets", [row("a1", "pending")]) },
  },
  {
    name: "a ref shared with a pending decision",
    args: SOON,
    files: { ...mixed, "dup.md": plan("", [row("d1", "pending", "#13")]) },
  },
  ...["#10-14", "#10 – #14", "#012"].map((ref) => ({
    name: `a pending ref against ${ref}`,
    args: SOON,
    files: { "x.md": pending("acme/widgets#12", "acme/widgets" + ref) },
  })),
  {
    name: "a pending range",
    args: SOON,
    files: { "x.md": pending("#10-14", "#99") },
  },
  {
    name: "conversation state without an offset",
    args: SOON,
    files: state('{"alerts": [], "observed_at": "2026-03-04T00:00:00"}'),
  },
  {
    name: "a close date in year 0",
    args: ["--now", "2026-03-04T12:00:00Z"],
    files: dated("0000-03-01"),
  },
  { name: "a close date that does not exist", args: LATER, files: dated("2026-02-30") },
  { name: "a basic ISO close date", args: SOON, files: dated("20260301T000000") },
  ...[
    "2026-03-01T00:00:00+01:00:00,5",
    "2026-03-01012:00:00",
    "2026-W09-7",
    "2026W097012:00:00",
    "2026W097T000000,0000009+00:00:00.5",
    "2026-W09",
    "2025-W01-1",
    "2026-W54-1",
    "2026-03-01🧪00:00:00-01:00:00.5",
  ].map((updated) => ({
    name: `an ISO close date: ${updated}`,
    args: ["--now", "2026-03-04T12:00:00Z"],
    files: dated(updated),
    noPython: updated === "2026-W09-7",
  })),
  { name: "a close date that is no date", args: LATER, files: dated("yesterday") },
  {
    name: "names in code point order",
    args: SOON,
    files: {
      "\u{1F9EA}-test.md": plan("", [row("a1", "pending")]),
      "\uFF21-plan.md": plan("", [row("b1", "pending")]),
    },
  },
  // Python's `:g` keeps six digits, ties to even, and turns exponential from 1e6.
  ...["2025-01-11T20:00:36Z", "2025-01-11T19:45:00Z", "1900-01-01T00:00:00Z"].map((mtime) => ({
    name: `the age of a plan last written ${mtime}`,
    args: ["--now", "2026-03-04T12:00:00Z"],
    files: { "x.md": plan("", [row("a1", "pending")]) },
    mtime: new Date(mtime),
  })),
  {
    name: "legacy IDs from titles and short codes, including collisions",
    args: SOON,
    noPython: true,
    files: {
      "plain.md": plan(
        "",
        ["| X | pending | no |"],
        "| Item | State | Needs owner |\n|---|---|---|\n",
      ),
      "codes.md": plan(
        "",
        [
          "| short | Work title | pending | no |",
          "| Invalid ID | Same title | pending | no |",
          "| Another invalid ID | Same title | pending | no |",
          "| | | pending | no |",
        ],
        "| Program | Change | Status | Needs owner |\n",
      ),
    },
  },
  {
    name: "column precedence and repeated headers",
    args: SOON,
    noPython: true,
    files: {
      "x.md": plan(
        "",
        [
          "| a | Work A | Detail | pending | done | #1 | #2 | no |",
          "| b | Work B | Detail | in progress | done | #3 | #4 | no |",
        ],
        "| Item ID | Program | What | Status | State | Link | PR | Needs owner |\n",
      ),
    },
  },
  {
    name: "structured board defers if item and title are distinct",
    args: ["--json", ...SOON],
    files: {
      "x.md": plan(
        "",
        ["| a | Work A | Detail | pending | no |"],
        "| ID | Program | What | State | Needs owner |\n",
      ),
    },
    defers: true,
  },
  {
    name: "short and wide rows report the actual width",
    args: SOON,
    files: {
      "x.md": plan("", [
        "| a | Work A | pending | #1 |",
        "| b | Work B | pending | #2 | no | | | unexpected |",
      ]),
    },
  },
  {
    name: "repeated IDs with distinct refs inherit a hold through either row",
    args: SOON,
    noPython: true,
    files: {
      "x.md": plan('<!-- orch:paused {"ref #1":"waiting"} -->', [
        row("a", "pending", "#1"),
        row("a", "pending", "#2"),
        row("b", "pending", "#3"),
      ]),
    },
  },
  {
    name: "blank ref holds inactivity without marking unrelated items paused",
    args: LATER,
    noPython: true,
    files: { "x.md": plan('<!-- orch:paused {"ref ":"waiting"} -->', [row("a", "pending")]) },
  },
  {
    name: "a pause URL with a Unicode authority strips credentials for display and matching",
    args: SOON,
    noPython: true,
    files: {
      "x.md": plan(
        '<!-- orch:paused {"ref https://alice:secret@café.example/work?access_token=secret":"waiting"} -->',
        [row("a", "pending", "https://café.example/work")],
      ),
    },
  },
  {
    name: "harness JSON accepts Python non-finite constants and retains valid tags",
    args: ["--json", ...SOON],
    noPython: true,
    files: {
      "x.md": plan(
        "",
        [
          '| a | Work A | in progress | no | t1, t2, t3, t4 | {"t1":NaN,"t2":"codex","t3":-Infinity,"t4":Infinity} |',
        ],
        "| ID | Item | State | Needs owner | Thread | Thread harnesses |\n",
      ),
    },
  },
  {
    name: "invalid URL authority defers",
    args: SOON,
    files: {
      "x.md": plan('<!-- orch:paused {"ref https://safe.example／bad":"waiting"} -->', [
        row("a", "pending"),
      ]),
    },
    defers: true,
  },
  {
    name: "unprintable pause keys defer",
    args: SOON,
    files: {
      "x.md": plan('<!-- orch:paused {"ref \\u0000":"waiting"} -->', [row("a", "pending")]),
    },
    defers: true,
  },
  {
    name: "malformed pause state defers",
    args: SOON,
    files: { "x.md": plan("<!-- orch:paused {bad} -->", [row("a", "pending")]) },
    defers: true,
  },
];

for (const spec of cases) void test(`board plans: ${spec.name}`, () => check(spec));

/** The plan read once: a rename right after the first close must not lend it a new mtime. */
void test("board plans: content and mtime come from one descriptor", (t) => {
  const box = mkdtempSync(join(tmpdir(), "board-race-"));
  try {
    const path = join(box, "p.md");
    writeFileSync(path, plan("", [row("a1", "pending")]));
    utimesSync(path, MTIME, MTIME);
    writeFileSync(path + ".new", "# replaced\n");
    const close = fs.closeSync;
    let swapped = false;
    t.mock.method(fs, "closeSync", (fd: number) => {
      close(fd);
      if (!swapped) renameSync(path + ".new", path);
      swapped = true;
    });
    syncBuiltinESMExports();
    const read = readBoardPlan(path, "p");
    assert.equal(read.mtime, MTIME.getTime() / 1000);
    assert.equal(read.rows?.length, 1);
    assert.ok(swapped);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board plans: a real plan keeps the health note with AO_BIN_CACHE_DIR", () => {
  const box = mkdtempSync(join(tmpdir(), "board-note-"));
  try {
    const home = join(box, "home");
    mkdirSync(join(home, "plans"), { recursive: true });
    writeFileSync(join(home, "plans", "p.md"), plan("", [row("a1", "pending")]));
    const health = {
      schema: 1,
      status: "installed",
      engine: "native",
      reason: null,
      version: "0.144.0",
      target: "linux-x64-gnu",
      sha256: "a".repeat(64),
      updated_at: "2026-12-22T10:00:00.000Z",
    };
    writeFileSync(join(box, "native.health.json"), JSON.stringify(health));
    const env = { PATH: process.env.PATH, HOME: home, AO_BIN_CACHE_DIR: box };
    const assetsPath = join(home, "assets.yaml");
    const got = runBoard(SOON, { cwd: box, assetsPath, home, env });
    assert.equal(got.status, "handled", JSON.stringify(got));
    assert.ok(got.stderr.startsWith("note: native engine installed:"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board ages round half-even, carry and switch to scientific notation", () => {
  assert.deepEqual(
    [9999.99, 10000.15, 10000.25, 10000.75, 100000.5, 999999.5, 1000005, 1000015].map(ageText),
    ["9999.99", "10000.1", "10000.2", "10000.8", "100000", "1e+06", "1e+06", "1.00002e+06"],
  );
});
