import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { comparable } from "../shared/lock-files.process.test.ts";
import { runPlansItem, type PlansEnv } from "./entry.ts";

// Differential parity for `item ready [--json]`, `item --after` and `item --new`: identical sandboxes run the
// real orch.py and the TypeScript handler, comparing exit code, stdout, stderr and the file tree.
// A `defers` case asserts status "defer" and no writes without calling orch.py.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
const NOW = ["--now", "2026-02-03T04:05:06.123456+02:00"];
const HEAD = "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
const SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";

const row = (id: string, title: string, state = "pending", owner = "no", after = ""): string =>
  `| ${id} | ${title} | ${state} | #1 | ${owner} |  |  | ${after} |  |`;
const plan = (rows: string[], extra = ["Owner thread: t-1"], head = HEAD, sep = SEP): string =>
  [
    "# Plan",
    "",
    "## Current state",
    ...extra,
    "",
    head,
    sep,
    ...rows,
    "",
    "## History",
    "- x",
    "",
  ].join("\n");

const chain = plan([
  row("a", "First"),
  row("b", "Second", "pending", "no", "a"),
  row("c", "Third", "pending", "no", "b"),
  row("d", "Fourth", "done"),
  row("e", "Fifth", "pending", "no", "d"),
  row("f", "Sixth", "pending", "yes: pick"),
  row("g", "Seventh", "blocked"),
  row("h", "Eighth", "running"),
  row("i", "Ninth", "weird"),
]);

type Case = {
  name: string;
  args: string[];
  files?: Record<string, string>;
  home?: Record<string, string>;
  defers?: boolean;
  /** `[name, target]`: a symbolic link made beside the plan. */
  link?: [string, string];
  /** A directory made beside the plan. */
  dir?: string;
};
const ready = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `ready ${name}`,
  args: ["ready", "p.md", ...args],
  files: { "p.md": chain },
  ...extra,
});
const after = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `after ${name}`,
  args: ["p.md", ...args],
  files: { "p.md": chain },
  ...extra,
});
const added = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `new ${name}`,
  args: ["p.md", ...args],
  files: { "p.md": chain },
  ...extra,
});
const row3 = (id: string, title: string, what: string): string =>
  `| ${id} | ${title} | ${what} | pending | #1 | no |  |  |  |  |`;
const many = plan(Array.from({ length: 13 }, (_, i) => row(`x${i}`, `Task ${i}`)));
const dups = plan([row("a", "One"), row("a", "Two"), row("b", "Three", "pending", "no", "a")]);

const cases: Case[] = [
  ready("text", []),
  ready("json", ["--json"]),
  ready("json on an empty table", ["--json"], { files: { "p.md": plan([]) } }),
  ready("empty table", [], { files: { "p.md": plan([]) } }),
  ready("no Items table", [], {
    files: { "p.md": "# Plan\n\n## Current state\nOwner thread: t-1\n" },
  }),
  ready("no Current state", [], { files: { "p.md": "# Plan\n" } }),
  ready("closed plan", [], {
    files: {
      "p.md": plan(
        [row("a", "A")],
        ["Owner thread: t-1", "<!-- orch:closed 2026-01-01T00:00:00+00:00 -->"],
      ),
    },
  }),
  ready("closed plan json", ["--json"], {
    files: {
      "p.md": plan(
        [row("a", "A")],
        ["Owner thread: t-1", "<!-- orch:closed 2026-01-01T00:00:00+00:00 -->"],
      ),
    },
  }),
  ready("no Current state json", ["--json"], { files: { "p.md": "# Plan\n" } }),
  ready("more than ten", [], { files: { "p.md": many } }),
  ready("more than ten json", ["--json"], { files: { "p.md": many } }),
  ready("duplicate IDs", [], { files: { "p.md": dups } }),
  ready("duplicate IDs json", ["--json"], { files: { "p.md": dups } }),
  ready("cycle", ["--json"], {
    files: {
      "p.md": plan([row("a", "A", "pending", "no", "b"), row("b", "B", "pending", "no", "a")]),
    },
  }),
  ready("self dependency", [], { files: { "p.md": plan([row("a", "A", "pending", "no", "a")]) } }),
  ready("missing dependency", [], {
    files: { "p.md": plan([row("a", "A", "pending", "no", "zz")]) },
  }),
  ready("duplicate dependency", [], {
    files: { "p.md": plan([row("a", "A"), row("b", "B", "pending", "no", "a, a")]) },
  }),
  ready("invalid owner cell", [], { files: { "p.md": plan([row("a", "A", "pending", "maybe")]) } }),
  ready("done chain frees successors", ["--json"], {
    files: {
      "p.md": plan([
        row("a", "A", "done"),
        row("b", "B", "done", "no", "a"),
        row("c", "C", "pending", "no", "b"),
      ]),
    },
  }),
  ready("diamond heights", ["--json"], {
    files: {
      "p.md": plan([
        row("a", "A"),
        row("b", "B", "pending", "no", "a"),
        row("c", "C", "pending", "no", "a"),
        row("d", "D", "pending", "no", "b, c"),
        row("z", "Z"),
      ]),
    },
  }),
  ready("longest chain wins when a later path is longer", ["--json"], {
    files: {
      "p.md": plan([
        row("n", "N"),
        row("p", "P", "pending", "no", "n"),
        row("q", "Q", "pending", "no", "n"),
        row("r", "R", "pending", "no", "q"),
      ]),
    },
  }),
  ready("long title is cut", [], {
    files: { "p.md": plan([row("a", `${"word ".repeat(40)}end`)]) },
  }),
  ready("escaped pipe in title", ["--json"], { files: { "p.md": plan([row("a", "A \\| B")]) } }),
  ready("closed state words", [], {
    files: { "p.md": plan([row("a", "A", "Done"), row("b", "B", "pending", "no", "a")]) },
  }),
  ready("plan missing", [], { files: {}, defers: true }),
  ready("secret-looking title defers", [], {
    files: { "p.md": plan([row("a", "rotate the api token")]) },
    defers: true,
  }),
  ready("colon in title defers", [], {
    files: { "p.md": plan([row("a", "Note: x")]) },
    defers: true,
  }),
  ready("non-ASCII plan defers", [], {
    files: { "p.md": plan([row("a", "caf\u00e9")]) },
    defers: true,
  }),
  ready("receipts defer", [], {
    files: { "p.md": chain, "p.md.dispatch.json": "{}" },
    defers: true,
  }),
  ready("pause record defers", [], {
    files: {
      "p.md": plan([row("a", "A")], ["Owner thread: t-1", '<!-- orch:paused {"plan": "r"} -->']),
    },
    defers: true,
  }),
  ready("assets present defers", [], { home: { "assets.yaml": "providers: {}\n" }, defers: true }),
  ready("no ID column defers", [], {
    files: {
      "p.md": plan(
        ["| A | pending | no |"],
        ["Owner thread: t-1"],
        "| Item | State | Needs owner |",
        "| --- | --- | --- |",
      ),
    },
    defers: true,
  }),
  ready("--full defers", ["--full"], { defers: true }),
  ready("--skip defers", ["--skip", "a"], { defers: true }),
  ready("repeated --json defers", ["--json", "--json"], { defers: true }),
  after("sets prerequisites", ["a", "--after", "d", ...NOW]),
  after("sets two prerequisites with spaces", ["e", "--after", " a , d ", ...NOW]),
  after("clears prerequisites", ["b", "--after", "", ...NOW]),
  after("with state", ["a", "--after", "d", "--state", "done", ...NOW]),
  after("unknown ID", ["a", "--after", "zz", ...NOW]),
  after("duplicate IDs", ["a", "--after", "d,d", ...NOW]),
  after("empty element", ["a", "--after", "d,,b", ...NOW]),
  after("invalid ID", ["a", "--after", "d e", ...NOW]),
  after("self", ["a", "--after", "a", ...NOW]),
  after("cycle", ["a", "--after", "c", ...NOW]),
  after("ambiguous prerequisite", ["b", "--after", "a", ...NOW], { files: { "p.md": dups } }),
  after("in progress with a link named like the plan", ["a", "--state", "running", ...NOW], {
    link: ["p", "p.md"],
  }),
  after("--after on an in progress item beside a plan link", ["h", "--after", "a", ...NOW], {
    link: ["p", "p.md"],
  }),
  after("in progress with a directory named like the plan", ["a", "--state", "running", ...NOW], {
    dir: "p",
  }),
  after(
    "in progress with a dangling link named like the plan",
    ["a", "--state", "running", ...NOW],
    {
      link: ["p", "gone.md"],
      defers: true,
    },
  ),
  after("control character", ["a", "--after", "d\u0001", ...NOW]),
  added("multi-word title", ["Brand new thing", "--new", ...NOW]),
  added("single-token title", ["Solo", "--new", ...NOW]),
  added("ID-shaped title", ["zzz", "--new", ...NOW]),
  added("with state, note and after", [
    "Fresh work",
    "--new",
    "--state",
    "running",
    "--note",
    "n",
    "--after",
    "a",
    ...NOW,
  ]),
  added("in progress state", ["Fresh work", "--new", "--state", "in progress", ...NOW]),
  added("existing ID is only updated", ["a", "--new", "--note", "kept", ...NOW]),
  added("existing title is only updated", ["First", "--new", "--note", "kept", ...NOW]),
  added("title already taken as an ID gets a suffix", ["Taken", "--new", ...NOW], {
    files: { "p.md": plan([row("i-c76e6790", "Other")]) },
  }),
  added("with a What column", ["Wide one", "--new", ...NOW], {
    files: {
      "p.md": plan(
        [row3("a", "First", "Does a thing")],
        ["Owner thread: t-1"],
        HEAD.replace("Item |", "Item | What |"),
        SEP.replace("--- |", "--- | --- |"),
      ),
    },
  }),
  added("--after the ID the new row will get", ["Title", "--new", "--after", "i-7e8cd205", ...NOW]),
  added(
    "--after a row that already waits for the new ID",
    ["Title", "--new", "--after", "a", ...NOW],
    {
      files: { "p.md": plan([row("a", "A", "pending", "no", "i-7e8cd205")]) },
    },
  ),
  added("--after an unrelated row", ["Title", "--new", "--after", "a", ...NOW], {
    files: { "p.md": plan([row("a", "A", "pending", "no", "")]) },
  }),
  added("bad state is refused", ["Fresh work", "--new", "--state", "nonsense", ...NOW]),
  added("bad after is refused", ["Fresh work", "--new", "--after", "nope", ...NOW]),
  added("blocked state defers", ["Fresh work", "--new", "--state", "blocked", ...NOW], {
    defers: true,
  }),
  added("generated-looking title defers", ["i-0123abcd", "--new", ...NOW], { defers: true }),
  added("missing --new defers", ["Brand new thing", ...NOW], { defers: true }),
];

type Box = { dir: string; home: string; work: string };
function build(c: Case): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-ready-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [name, body] of Object.entries(c.home ?? {})) writeFileSync(join(home, name), body);
  for (const [name, body] of Object.entries(c.files ?? {})) writeFileSync(join(work, name), body);
  if (c.link !== undefined) symlinkSync(c.link[1], join(work, c.link[0]));
  if (c.dir !== undefined) mkdirSync(join(work, c.dir));
  return { dir, home, work };
}
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, name));
    if (info.isFile())
      out[name] =
        `${(info.mode & 0o7777).toString(8)} ${comparable(name, readFileSync(join(dir, name)).toString("latin1"))}`;
  }
  return out;
}
const envOf = (box: Box): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH },
});

for (const c of cases) {
  await test(c.name, { timeout: 10000 }, () => {
    const [box, refBox] = [build(c), build(c)];
    try {
      if (c.defers === true) {
        const before = [tree(box.home), tree(box.work)];
        const res = runPlansItem(c.args, envOf(box));
        assert.equal(res.status, "defer", JSON.stringify(res));
        assert.deepEqual([tree(box.home), tree(box.work)], before);
        return;
      }
      const py = spawnSync(orch.file, [...orch.lead, "item", ...c.args], {
        cwd: refBox.work,
        encoding: "utf8",
        env: {
          HOME: refBox.home,
          PATH,
          AGENT_ORCHESTRATION_ASSETS: join(refBox.home, "assets.yaml"),
        },
      });
      const ts = runPlansItem(c.args, envOf(box));
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      // The JSON page names the plan's real path, which differs between the two sandboxes.
      const same = (text: string, b: Box): string => text.replaceAll(b.work, "<work>");
      assert.equal(same(ts.stdout, box), same(py.stdout, refBox));
      assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stderr, py.stderr);
      assert.deepEqual(tree(box.work), tree(refBox.work));
      assert.deepEqual(tree(box.home), tree(refBox.home));
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
      rmSync(refBox.dir, { recursive: true, force: true });
    }
  });
}
