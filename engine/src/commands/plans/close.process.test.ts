import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { comparable, putFile } from "../shared/lock-files.process.test.ts";
import { runPlansReopen, type PlansEnv } from "./entry.ts";

// Differential parity for `plan close`: each case lays the same files into two sandboxes, runs the
// real orch.py in one and the TypeScript port in the other, and compares exit code, stdout,
// stderr and the whole file tree (kind, mode, bytes). A `defers` case must hand over to Python,
// write nothing and leak no descriptor; the oracle is not run for it.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
const NOW = ["--now", "2026-02-03T04:05:06+02:00"];

type Case = {
  name: string;
  args: string[];
  files?: Record<string, string | Buffer>;
  home?: Record<string, string>;
  setup?: (work: string, home: string) => void;
  path?: string;
  defers?: boolean;
};
const HEAD = "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
const SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const table = (rows: string[], head = HEAD, sep = SEP): string[] => [head, sep, ...rows];
const plan = (rows: string[], extra: string[] = ["Owner thread: t-1"], tail = true): string =>
  ["# Plan", "", "## Current state", ...extra, "", ...table(rows), "", "## History", "- x"]
    .join("\n")
    .concat(tail ? "\n" : "");
const done = "| a | First | done | #1 | no |  | ok |  | 2026-01-01T00:00:00+00:00 |";
const open = "| b | Second | pending | #2 | no | t-2 | wait \\| there |  |  |";
const asks = "| c | Third | pending |  | yes: pick one |  |  |  |  |";
const stuck = "| d | Fourth | blocked |  | no |  |  |  |  |";
const base = plan([done, open, asks, stuck]);
const close = (name: string, extra: string[] = [], c: Partial<Case> = {}): Case => ({
  name: `close ${name}`,
  args: ["close", "p.md", "--note", "wrap up", ...NOW, ...extra],
  files: { "p.md": base },
  ...c,
});
const withPlan = (text: string, c: Partial<Case> = {}): Partial<Case> => ({
  files: { "p.md": text },
  ...c,
});
const shut = "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->";
const crlf = (text: string): string => text.replaceAll("\n", "\r\n");

const cases: Case[] = [
  close("open rows"),
  close("dropped", ["--outcome", "dropped"]),
  close("done outcome", ["--outcome=done"]),
  close("= form flags", [], { args: ["close", "p.md", "--note=wrap up", `--now=${NOW[1]}`] }),
  close("flags before the plan", [], {
    args: ["close", "--note", "x", "p.md", ...NOW],
    defers: true,
  }),
  close("a plan named without .md", [], {
    args: ["close", "p", "--note", "x", ...NOW],
    files: { p: base },
  }),
  close("a plan in a directory", [], {
    args: ["close", "d/p.md", "--note", "x", ...NOW],
    files: { "d/p.md": base },
  }),
  close("an absolute plan path", [], { args: ["close", "<work>/p.md", "--note", "x", ...NOW] }),
  close("a padded note", [], { args: ["close", "p.md", "--note", "  spaced  ", ...NOW] }),
  close("a note with pipes and backslashes", [], {
    args: ["close", "p.md", "--note", "a | b \\ c", ...NOW],
  }),
  close("every row already done", [], withPlan(plan([done]))),
  close(
    "a done row with an owner question",
    [],
    withPlan(plan(["| a | A | done | | yes: x | | | | |"])),
  ),
  close("a capitalised owner", [], withPlan(plan(["| a | A | done | | No | | | | |"]))),
  close("an unknown state", [], withPlan(plan(["| a | A | wontfix | | no | | | | |"]))),
  close(
    "a padded mixed-case state",
    [],
    withPlan(plan(["| a | A |  In   Progress | | no | | | | |"])),
  ),
  close(
    "a state prefix with a word edge",
    [],
    withPlan(plan(["| a | A | done: merged | | no | | | | |"])),
  ),
  close(
    "a state prefix without a word edge",
    [],
    withPlan(plan(["| a | A | donex | | no | | | | |"])),
  ),
  close("a dropped state", [], withPlan(plan(["| a | A | Dropped | | no | | | | |"]))),
  close("a needs-owner state", [], withPlan(plan(["| a | A | needs owner | | no | | | | |"]))),
  close(
    "many open rows",
    [],
    withPlan(plan("abcdefg".split("").map((id) => `| ${id} | I | pending | | no | | | | |`))),
  ),
  close(
    "exactly three open rows",
    [],
    withPlan(plan("abc".split("").map((id) => `| ${id} | I | pending | | no | | | | |`))),
  ),
  close("a quoted item id", [], withPlan(plan(["| it's.1 | A | pending | | no | | | | |"]))),
  close("an id that needs JSON escapes", [], {
    ...withPlan(plan(['| a"b | A | blocked | | no | | | | |'])),
    defers: true,
  }),
  close(
    "duplicate blocked ids",
    [],
    withPlan(plan(["| a | A | blocked | | no | | | | |", "| a | B | blocked | | no | | | | |"])),
  ),
  close("a CRLF plan", [], withPlan(crlf(base))),
  close("a CR plan", [], withPlan(base.replaceAll("\n", "\r"))),
  close(
    "a header-only table on the last line",
    [],
    withPlan(["# P", "## Current state", HEAD].join("\n")),
  ),
  close(
    "a header and separator only",
    [],
    withPlan(["# P", "## Current state", HEAD, SEP].join("\n")),
  ),
  close("a note with quotes and shell characters", [], {
    args: ["close", "p.md", "--note", "say \"hi\" 'x' $HOME `id` ; & <>", ...NOW],
  }),
  close("a NUL inside the plan", [], withPlan(base.replace("- x", "- x\0y"))),
  close(
    "an item with an empty id",
    [],
    withPlan(plan(["|  | Nameless | pending | | no | | | | |"])),
  ),
  close("a plan without a final newline", [], withPlan(plan([done, open], undefined, false))),
  close(
    "the table on the last line",
    [],
    withPlan(["# P", "## Current state", ...table([open])].join("\n")),
  ),
  close("a plan with a mixed line ending", [], withPlan(base.replace("# Plan\n", "# Plan\r\n"))),
  close(
    "a closed plan",
    [],
    withPlan(plan([done, open, asks, stuck], [shut, "- Closure note: z", "Owner thread: t-1"])),
  ),
  close(
    "a closed plan with an unblocked row",
    [],
    withPlan(plan([stuck], [shut, "Owner thread: t-1"])),
  ),
  close("a marker inside a code fence", [], withPlan(plan([open], ["```", shut, "```"]))),
  close("a marker in another section", [], withPlan(base + shut + "\n")),
  close(
    "an unrelated unblock marker",
    [],
    withPlan(plan([done], ['<!-- orch:unblocked {"z":"2026-01-01T00:00:00+00:00"} -->'])),
  ),
  close("an unblock marker while unblocking", [], {
    ...withPlan(plan([stuck], ['<!-- orch:unblocked {"z":"2026"} -->'])),
    defers: true,
  }),
  close(
    "an unblock marker below the table",
    [],
    withPlan(plan([stuck]) + '<!-- orch:unblocked {"z":"2026"} -->\n'),
  ),
  close("a plan without an owner thread", [], withPlan(plan([done, open], []))),
  close("without a Needs owner table", [], withPlan("# P\n\n## Current state\n\ntext\n")),
  close("without Current state", [], withPlan("# P\n")),
  close("an empty plan", [], withPlan("")),
  close("a table with a short row", [], withPlan(plan([done, "| b | Short |"]))),
  close("a table with a long row", [], withPlan(plan([done, open + " extra |"]))),
  close(
    "a table without a separator",
    [],
    withPlan(["# P", "## Current state", HEAD, done, open, ""].join("\n")),
  ),
  close(
    "a short separator",
    [],
    withPlan(["# P", "## Current state", HEAD, "| --- | --- |", done, ""].join("\n")),
  ),
  close(
    "an aligned separator",
    [],
    withPlan(["# P", "## Current state", HEAD, SEP.replaceAll("---", ":-:"), open, ""].join("\n")),
  ),
  close(
    "a table inside a fence",
    [],
    withPlan(["# P", "## Current state", "```", ...table([open]), "```", ""].join("\n")),
  ),
  close(
    "two tables",
    [],
    withPlan(base.replace("## History", `${HEAD}\n${SEP}\n${open}\n## History`)),
  ),
  close(
    "another column order",
    [],
    withPlan(
      [
        "# P",
        "## Current state",
        "| Needs owner | Updated at | Status | Notes | Depends on | ID | Item | Link |",
        "| - | - | - | - | - | - | - | - |",
        "| no | | wip | n | | a | A | #1 |",
        "",
      ].join("\n"),
    ),
  ),
  close(
    "an extra column",
    [],
    withPlan(
      [
        "# P",
        "## Current state",
        HEAD.replace("Note", "Note | Extra"),
        SEP.replace("---", "--- | ---"),
        "| a | A | pending | | no | | | z | | |",
        "",
      ].join("\n"),
    ),
  ),
  close("a table with no ID column", [], {
    ...withPlan(
      [
        "# P",
        "## Current state",
        "| Item | State | PR / issue | Needs owner |",
        "| - | - | - | - |",
        "| A | pending | | no |",
        "",
      ].join("\n"),
    ),
    defers: true,
  }),
  close("a table without an Updated column", [], {
    ...withPlan(
      [
        "# P",
        "## Current state",
        HEAD.replace(" | Updated", ""),
        SEP.replace(" --- |", ""),
        "| a | A | pending | | no | | | |",
        "",
      ].join("\n"),
    ),
    defers: true,
  }),
  close("an invalid owner cell", [], withPlan(plan(["| a | A | pending | | maybe | | | | |"]))),
  close(
    "an escaped pipe in the note",
    [],
    withPlan(plan(["| a | A | pending | | no | | x \\| y \\\\ | | |"])),
  ),
  close("an empty note cell", [], withPlan(plan(["| a | A | pending | | no | | | | |"]))),
  close(
    "a heading with a suffix",
    [],
    withPlan(base.replace("## Current state", "### Current State (rewrite in place):")),
  ),
  close("a read-only plan keeps its mode", [], {
    setup: (work) => chmodSync(join(work, "p.md"), 0o640),
  }),
  close("an existing lock file", [], { files: { "p.md": base, "p.md.items.lock.sqlite": "" } }),
  close("a missing plan", [], { args: ["close", "q", "--note", "x"], files: {} }),
  close("a missing plan path", [], { args: ["close", "q.md", "--note", "x"], files: {} }),
  close("an empty note", [], { args: ["close", "p.md", "--note=", ...NOW] }),
  close("a blank note", [], { args: ["close", "p.md", "--note", "   ", ...NOW] }),
  close("a tab in the note", [], { args: ["close", "p.md", "--note", "a\tb", ...NOW] }),
  close("a newline in the note", [], { args: ["close", "p.md", "--note", "a\nb", ...NOW] }),
  close("no note", [], { args: ["close", "p.md", ...NOW] }),
  close("no note and a missing plan", [], { args: ["close", "q", ...NOW], files: {} }),
  close("no clock override", [], { args: ["close", "p.md", "--note", "x"] }),
  ...[
    "2026-02-03T04:05:06Z",
    "2026-02-03T04:05:06-05:30",
    "2024-02-29T23:59:59+00:00",
    "2026-12-31T23:30:00-01:00",
  ].map((stamp) =>
    close(`--now ${stamp}`, [], { args: ["close", "p.md", "--note", "x", "--now", stamp] }),
  ),
];
// Times the port does not read: the oracle takes its clock or the local zone for them.
for (const stamp of [
  "2026-02-03",
  "2026-02-03T04:05:06",
  "2026-02-03 04:05:06+00:00",
  "2026-02-03T04:05:06.5Z",
  "2026-13-03T04:05:06Z",
  "2026-02-30T04:05:06Z",
  "2026-02-03T24:00:00Z",
  "2026-02-03T04:05:60Z",
  "2026-02-03T04:05:06+24:00",
  "0999-02-03T04:05:06Z",
  "garbage",
  "20260203T040506Z",
])
  cases.push(
    close(`--now ${stamp} defers`, [], {
      args: ["close", "p.md", "--note", "x", "--now", stamp],
      defers: true,
    }),
  );
// Flags and spellings the port leaves to argparse.
for (const extra of [
  ["--repo", "."],
  ["--plans-dir", "d"],
  ["--assets", "x"],
  ["--full"],
  ["extra"],
  ["--outcome", "bogus"],
  ["--note", "y"],
  ["--outcome", "done", "--outcome", "done"],
  ["--no"],
  ["--help"],
  ["--note", "-x"],
  ["--now"],
])
  cases.push(close(`flags ${JSON.stringify(extra)}`, extra, { defers: true }));
for (const args of [
  ["close"],
  ["close", "-p"],
  ["close", "~/p.md", "--note", "x"],
  ["close", "p\0.md", "--note", "x"],
  ["close", "p.md", "--note", "caf\u00e9"],
  ["close", "p.md", "--note", "a\0b"],
  ["close", "../p.md", "--note", "x"],
  ["close", "d//p.md", "--note", "x"],
])
  cases.push(close(`args ${JSON.stringify(args)}`, [], { args, defers: true }));
// State the oracle also reads or runs: the port hands over before it creates anything.
const unusable: Array<[string, Partial<Case>]> = [
  ["an assets file", { home: { "assets.yaml": "providers: []\n" } }],
  ["a plans directory", { home: { "plans/other.md": "x\n" } }],
  ["a ledger", { home: { "ledger.jsonl": "" } }],
  ["a forge cache", { home: { ".forge-states.json": "{}" } }],
  ["a dispatch receipt file", { files: { "p.md": base, "p.md.dispatch.json": "{}" } }],
  ["a repository policy", { files: { "p.md": base, "AGENTS.md": "# rules\n" } }],
  ["an orchestration policy", { files: { "p.md": base, ".agents/orchestration.md": "x\n" } }],
  ["a dangling assets.yaml", { setup: (_, home) => symlinkSync("x", join(home, "assets.yaml")) }],
  [
    "a dangling forge cache",
    { setup: (_, home) => symlinkSync("x", join(home, ".forge-states.json")) },
  ],
  ["a plan outside the admitted text", { files: { "p.md": base + "cafe\u0301\n" } }],
  ["a non-UTF-8 plan", { files: { "p.md": Buffer.from([...Buffer.from(base), 0xff, 0x0a]) } }],
  [
    "a lock without read access",
    {
      files: { "p.md": base, "p.md.items.lock.sqlite": "" },
      setup: (work) => chmodSync(join(work, "p.md.items.lock.sqlite"), 0o200),
    },
  ],
  [
    "a read-only directory",
    {
      files: { "p.md": base, "p.md.items.lock.sqlite": "" },
      setup: (work) => chmodSync(work, 0o555),
    },
  ],
];
for (const [what, extra] of unusable) cases.push(close(what, [], { ...extra, defers: true }));
// A stub named swarmready on any PATH entry would receive the closed plan: the port never decides that.
const special: Array<[string, Partial<Case>, string]> = [
  [
    "a broken symlink",
    { files: {}, setup: (work) => symlinkSync("gone", join(work, "p.md")) },
    "p.md",
  ],
  ["a directory", { files: {}, setup: (work) => mkdirSync(join(work, "p.md")) }, "p.md"],
  ["a FIFO", { files: {}, setup: (work) => execFileSync("mkfifo", [join(work, "p.md")]) }, "p.md"],
  ["ENOTDIR", {}, "p.md/x"],
  [
    "a lock directory",
    { setup: (work) => mkdirSync(join(work, "p.md.items.lock.sqlite")) },
    "p.md",
  ],
  [
    "a lock FIFO",
    { setup: (work) => execFileSync("mkfifo", [join(work, "p.md.items.lock.sqlite")]) },
    "p.md",
  ],
  [
    "a lock symlink",
    { setup: (work) => symlinkSync("o.txt", join(work, "p.md.items.lock.sqlite")) },
    "p.md",
  ],
  [
    "a plan FIFO behind a link",
    {
      files: {},
      setup: (work) => (
        execFileSync("mkfifo", [join(work, "q")]),
        symlinkSync("q", join(work, "p.md"))
      ),
    },
    "p.md",
  ],
  ["chmod 000", { setup: (work) => chmodSync(join(work, "p.md"), 0o000) }, "p.md"],
  [
    "a file over the size bound",
    {
      files: { "p.md": "" },
      setup: (work) => truncateSync(join(work, "p.md"), 4 * 1024 * 1024 + 1),
    },
    "p.md",
  ],
  ["/dev/zero", { files: {} }, "/dev/zero"],
];
for (const [what, extra, target] of special)
  cases.push(
    close(what, [], { ...extra, args: ["close", target, "--note", "x", ...NOW], defers: true }),
  );
cases.push(
  close("a symlinked plan", [], {
    files: { "t.md": base },
    setup: (work) => symlinkSync("t.md", join(work, "p.md")),
  }),
  close("a symlinked directory", [], {
    args: ["close", "d/p.md", "--note", "x", ...NOW],
    setup: (work) => symlinkSync(".", join(work, "d")),
  }),
  // A hidden segment is a plain name to `realpath`; `.` and `..` are not.
  close("a plan in a hidden directory", [], {
    args: ["close", ".d/p.md", "--note", "x", ...NOW],
    files: { ".d/p.md": base },
  }),
  close("a hidden plan file", [], {
    args: ["close", ".p.md", "--note", "x", ...NOW],
    files: { ".p.md": base },
  }),
  close("a directory of two dots and a name", [], {
    args: ["close", "..d/p.md", "--note", "x", ...NOW],
    files: { "..d/p.md": base },
  }),
  close("a parent segment", [], {
    args: ["close", "d/../p.md", "--note", "x", ...NOW],
    files: { "p.md": base, "d/x": "" },
    defers: true,
  }),
  close("a current-directory segment", [], {
    args: ["close", "./p.md", "--note", "x", ...NOW],
    defers: true,
  }),
);

type Tree = Record<string, string>;
const content = (path: string): string => {
  try {
    return comparable(path, readFileSync(path).toString("latin1"));
  } catch {
    return "<unreadable>";
  }
};
/** Every entry below `dir`: kind, mode and content (or link target), so any stray write shows. */
function tree(dir: string): Tree {
  const taken: Tree = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, name));
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) taken[name] = `link ${readlinkSync(join(dir, name))}`;
    else if (info.isDirectory()) taken[name] = `dir ${mode}`;
    else if (info.isFile()) taken[name] = `file ${mode} ${content(join(dir, name))}`;
    else taken[name] = "special";
  }
  return taken;
}
function build(spec: Pick<Case, "files" | "home" | "setup">): {
  dir: string;
  home: string;
  work: string;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-close-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [parent, files] of [
    [home, spec.home ?? {}],
    [work, spec.files ?? {}],
  ] as const)
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(parent, name)), { recursive: true });
      putFile(join(parent, name), body);
    }
  spec.setup?.(work, home);
  return { dir, home, work };
}
function release(dir: string): void {
  for (const name of [...readdirSync(dir, { recursive: true }).map(String), ""]) {
    try {
      chmodSync(join(dir, name), 0o755);
    } catch {
      // Links and special files cannot change mode; removal below decides.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}
const envOf = (box: { work: string; home: string }, path: string | undefined = PATH): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH: path },
});
const openFds = (): number => readdirSync("/proc/self/fd").length;
const SECOND = pythonRegex(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00`);
const stamps = (text: string): string => text.split(SECOND).join("<stamp>");
const SPAWN = { encoding: "utf8", timeout: 20000 } as const;

type Variant = { umask?: number; tz?: string };
function runOracle(box: { work: string; home: string }, args: string[], variant: Variant = {}) {
  const env = {
    PATH,
    HOME: box.home,
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    ...(variant.tz === undefined ? {} : { TZ: variant.tz }),
  };
  const mask = (variant.umask ?? 0o022).toString(8);
  const lead = ["-c", `umask ${mask}; exec "$@"`, "sh", orch.file, ...orch.lead, "plan"];
  return spawnSync("sh", [...lead, ...args], { ...SPAWN, cwd: box.work, env });
}
/** Runs the case on both sides; the variant sets the oracle's umask and zone (the port reads neither). */
function compare(spec: Case, variant: Variant = {}): void {
  const [mine, theirs] = [build(spec), build(spec)];
  const before = process.umask(variant.umask ?? 0o022);
  try {
    const sub = (box: { work: string }): string[] =>
      spec.args.map((arg) => arg.replaceAll("<work>", box.work));
    const [fds, snapshot] = [openFds(), [tree(mine.home), tree(mine.work)]];
    const actual = runPlansReopen(sub(mine), envOf(mine));
    assert.equal(openFds(), fds, "must not leak a descriptor");
    if (spec.defers === true) {
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual([tree(mine.home), tree(mine.work)], snapshot, "a deferral must not write");
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    const expected = runOracle(theirs, sub(theirs), variant);
    // Without --now both read their own clock: only the seconds they stamp may differ.
    const clock = !spec.args.some((arg) => arg.startsWith("--now"));
    const same = (text: string, box: { dir: string }): string => {
      const shown = text.replaceAll(box.dir, "<sandbox>");
      return clock ? stamps(shown) : shown;
    };
    assert.equal(same(actual.stdout, mine), same(expected.stdout, theirs));
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    const [left, right] = [tree(mine.work), tree(theirs.work)];
    const norm = (found: Tree): Tree =>
      Object.fromEntries(Object.entries(found).map(([key, text]) => [key, same(text, mine)]));
    assert.deepEqual(norm(left), norm(right));
    assert.deepEqual(tree(mine.home), tree(theirs.home));
  } finally {
    process.umask(before);
    release(mine.dir);
    release(theirs.dir);
  }
}

for (const spec of cases) await test(spec.name, { timeout: 20000 }, () => compare(spec));

// A new file takes its mode from the process umask in both implementations: the lock file here.
for (const umask of [0o000, 0o027, 0o077])
  await test(`umask ${umask.toString(8).padStart(3, "0")}`, { timeout: 20000 }, () =>
    compare(close("a plan", []), { umask }),
  );
// The stamp is UTC whatever the zone: the oracle under other zones writes the same bytes.
for (const tz of ["Asia/Kolkata", "America/Los_Angeles", "UTC"])
  for (const args of [
    ["close", "p.md", "--note", "x"],
    ["close", "p.md", "--note", "x", ...NOW],
  ])
    await test(`TZ ${tz} ${args.length > 4 ? "with" : "without"} --now`, { timeout: 20000 }, () =>
      compare(close("tz", [], { args }), { tz }),
    );
