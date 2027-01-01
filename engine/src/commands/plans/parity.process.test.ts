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

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparable, putFile } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { runPlansPause, runPlansReopen, runPlansResume, type PlansEnv } from "./entry.ts";

// Differential parity for the mutating plan commands: every case lays the same files into two
// sandboxes, runs the real orch.py in one and the TypeScript port in the other, and compares exit
// code, stdout, stderr and the whole file tree (content and mode). A `defers` case must hand over
// to Python, write nothing and leak no descriptor; the oracle is not run for it.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Command = "pause" | "resume" | "plan";
type Case = {
  name: string;
  command: Command;
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string | Buffer>;
  /** Files below the assets directory (`HOME`). */
  home?: Record<string, string>;
  /** Symbolic links below the working directory: path -> target. */
  links?: Record<string, string>;
  /** Extra preparation of the working directory (FIFOs, modes, large files). */
  setup?: (work: string) => void;
  defers?: boolean;
  preflightRefusal?: boolean;
};

const WORK = "<work>";
const state = (extra: string[] = [], head = "## Current state"): string =>
  [
    "# Plan",
    "",
    head,
    ...extra,
    "",
    "| ID | Item | State | Needs owner |",
    "| --- | --- | --- | --- |",
    "| a | First | pending | no |",
    "",
    "## History",
    "",
    "- started",
    "",
  ].join("\n");
const mark = (records: string): string => `<!-- orch:paused ${records} -->`;
const closed = "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->";
const plain = state();
const paused = state([mark('{"plan": "waiting"}')]);

const pause = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `pause ${name}`,
  command: "pause",
  args,
  files: { "p.md": plain },
  ...extra,
});
const resume = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `resume ${name}`,
  command: "resume",
  args,
  files: { "p.md": paused },
  ...extra,
});
const reopen = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `plan reopen ${name}`,
  command: "plan",
  args: ["reopen", ...args],
  files: { "p.md": plain },
  ...extra,
});
const P = ["--plan", "p.md"];
const withReason = (...reason: string[]): string[] => [...P, ...reason];

const cases: Case[] = [
  pause(
    "finds a slug via a custom plans directory",
    ["--plan", "slug", "--plans-dir", "d", "--assets", "settings.yaml", "--reason", "wait"],
    {
      files: { "d/slug.md": plain, "settings.yaml": "{}\n" },
    },
  ),
  pause(
    "reports a missing slug under the requested directory",
    ["--plan", "absent", "--plans-dir", "d", "--assets", "settings.yaml", "--reason", "wait"],
    { files: {} },
  ),
  resume("includes explicit paths in an unmatched scope retry", [
    ...P,
    "--ref",
    "other",
    "--plans-dir",
    "d",
    "--assets",
    "settings.yaml",
  ]),
  resume("prints long scope retries with --full", [...P, "--ref", "other", "--full"], {
    files: {
      "p.md": state([
        mark(
          JSON.stringify(
            Object.fromEntries(
              Array.from({ length: 12 }, (_, i) => [`ref scope-${i}-long-label`, "waiting"]),
            ),
          ),
        ),
      ]),
    },
  }),
  pause("lists more than ten children with --full", [...P, "--reason", "wait", "--full"], {
    files: {
      "p.md": plain
        .replaceAll("| Needs owner |", "| Needs owner | Threads |")
        .replace("| --- | --- | --- | --- |", "| --- | --- | --- | --- | --- |")
        .replace(
          "| pending | no |",
          `| pending | no | ${Array.from({ length: 12 }, (_, i) => `child-${i}`).join(", ")} |`,
        ),
    },
  }),
  reopen(
    "finds a slug via a custom plans directory",
    ["p", "--plans-dir", "d", "--assets", "settings.yaml"],
    {
      files: { "d/p.md": state([closed]), "settings.yaml": "{}\n" },
    },
  ),

  pause("uses the last repeated plan flag", [...P, "--plan", "q", "--reason", "r"]),
  pause("a plan", withReason("--reason", "because")),
  pause("flags in any order with =", ["--reason=because", "--plan=p.md"]),
  pause("a plan named without .md", ["--plan", "p", "--reason", "x"], { files: { p: plain } }),
  pause("a plan in a directory", ["--plan", "d/p.md", "--reason", "x"], {
    files: { "d/p.md": plain },
  }),
  pause("an absolute plan path", ["--plan", `${WORK}/p.md`, "--reason", "x"]),
  pause("the same reason twice", withReason("--reason", "waiting"), { files: { "p.md": paused } }),
  pause("a new reason", withReason("--reason", "later"), { files: { "p.md": paused } }),
  pause("a padded reason", withReason("--reason", "  spaced out  ")),
  pause("quotes, backslash and dashes", withReason("--reason", 'say "hi" \\ a--b---c')),
  pause("a tab in the reason", withReason("--reason", "a\tb")),
  pause("a control character in the reason", withReason("--reason", "a\x01b")),
  pause("a DEL in the reason", withReason("--reason", "a\x7fb")),
  pause("a blank reason", withReason("--reason", "   ")),
  pause("an empty reason", withReason("--reason=")),
  pause("beside an item pause", withReason("--reason", "all"), {
    files: { "p.md": state([mark('{"item a": "one"}')]) },
  }),
  pause("beside a ref pause", withReason("--reason", "all"), {
    files: { "p.md": state([mark('{"ref #4": "one", "item a": "two"}')]) },
  }),
  pause("with an escaped dash record", withReason("--reason", "r"), {
    files: { "p.md": state([mark('{"item a": "x\\u002d\\u002dy \\u00e9 \\ud83d\\ude00"}')]) },
  }),
  pause("a CRLF plan", withReason("--reason", "r"), {
    files: { "p.md": plain.replaceAll("\n", "\r\n") },
  }),
  pause("a CR plan", withReason("--reason", "r"), {
    files: { "p.md": plain.replaceAll("\n", "\r") },
  }),
  pause("a CRLF plan with a record", withReason("--reason", "r"), {
    files: { "p.md": paused.replaceAll("\n", "\r\n") },
  }),
  pause("a heading on the last line", withReason("--reason", "r"), {
    files: { "p.md": "# Plan\n## Current state" },
  }),
  pause("a record on the last line", withReason("--reason", "r2"), {
    files: { "p.md": `# Plan\n## Current state\n${mark('{"plan": "r"}')}` },
  }),
  pause("a record with trailing spaces", withReason("--reason", "r"), {
    files: { "p.md": state([mark('{"plan": "old"}') + "  \t"]) },
  }),
  pause("a record inside a code fence", withReason("--reason", "r"), {
    files: { "p.md": state(["```", mark('{"plan": "fenced"}'), "```"]) },
  }),
  pause("a record in another section", withReason("--reason", "r"), {
    files: { "p.md": plain + mark('{"plan": "later"}') + "\n" },
  }),
  pause("a heading with a suffix", withReason("--reason", "r"), {
    files: { "p.md": state([], "### Current State (rewrite in place):") },
  }),
  pause("a plan without Current state", withReason("--reason", "r"), {
    files: { "p.md": "# Plan\n\ntext\n" },
  }),
  pause("an empty plan", withReason("--reason", "r"), { files: { "p.md": "" } }),
  pause("a missing plan", ["--plan", "q", "--reason", "r"], { files: {} }),
  pause("a missing plan path", ["--plan", "q.md", "--reason", "r"], { files: {} }),
  pause("a read-only plan keeps its mode", withReason("--reason", "r"), {
    setup: (work) => chmodSync(join(work, "p.md"), 0o640),
  }),
  pause("an existing lock file", withReason("--reason", "r"), {
    files: { "p.md.items.lock.sqlite": "" },
  }),

  resume("a plan", P),
  resume("an item", [...P, "--item", "a"], {
    files: { "p.md": state([mark('{"item a": "waiting"}')]) },
  }),
  resume("an item under a plan hold", [...P, "--item=a"], {
    files: { "p.md": state([mark('{"item a": "waiting", "plan": "all"}')]) },
  }),
  resume("an item without an exact hold", [...P, "--item", "a"]),
  resume("an item with another item hold", [...P, "--item", "a"], {
    files: { "p.md": state([mark('{"item a": "waiting", "item b": "other"}')]) },
  }),
  resume("with = form", ["--plan=p.md"]),
  resume("a plan that is not paused", P, { files: { "p.md": plain } }),
  resume("leaving an item pause", P, {
    files: { "p.md": state([mark('{"item a": "one", "plan": "all", "item b c": "two"}')]) },
  }),
  resume("with an escaped record", P, {
    files: { "p.md": state([mark('{"plan": "a\\u002d\\u002db", "item x": "\\u00e9"}')]) },
  }),
  resume("the last record on the last line", P, {
    files: { "p.md": `# Plan\n## Current state\n${mark('{"plan": "r"}')}` },
  }),
  resume("a CRLF plan", P, { files: { "p.md": paused.replaceAll("\n", "\r\n") } }),
  resume("beside a thread snapshot", P, { files: { "p.threads.json": "{}", "p.md": paused } }),
  resume("a plan with a Threads column", P, {
    files: { "p.md": paused.replace("| Needs owner |", "| Needs owner | Threads |") },
  }),
  resume("a plan without Current state", P, { files: { "p.md": "# Plan\n" } }),
  resume("a missing plan", ["--plan", "q"], { files: {} }),

  reopen("a closed plan", ["p.md"], { files: { "p.md": state([closed, "- Closure note: done"]) } }),
  reopen("a plan that is open", ["p.md"]),
  reopen("two closure markers", ["p.md"], { files: { "p.md": state([closed, closed]) } }),
  reopen("a CRLF plan", ["p.md"], { files: { "p.md": state([closed]).replaceAll("\n", "\r\n") } }),
  reopen("a marker with trailing text", ["p.md"], { files: { "p.md": state([closed + " "]) } }),
  reopen("a marker in a code fence", ["p.md"], {
    files: { "p.md": state(["```", closed, "```"]) },
  }),
  reopen("a marker in another section", ["p.md"], { files: { "p.md": plain + closed + "\n" } }),
  reopen("a plan without Current state", ["p.md"], { files: { "p.md": "# Plan\n" } }),
  reopen("a missing plan", ["q"], { files: {} }),
  reopen("a missing plan path", ["q.md"], { files: {} }),
  reopen("with a note", ["p.md", "--note", "x"], { preflightRefusal: true }),
  {
    ...reopen("close", ["p.md"]),
    name: "plan close defers",
    args: ["close", "p.md", "--note", "x"],
    defers: true,
  },
];

// Everything the oracle reads or does that the port does not decide hands over to Python.
const unusable: Array<[string, Partial<Case>]> = [
  ["plans directory present", { home: { "plans/other.md": "x\n" } }],
  ["ledger present", { home: { "ledger.jsonl": "" } }],
  ["ledger segment present", { home: { "ledger.1.jsonl": "" } }],
  [
    "dangling assets.yaml",
    { setup: (work) => symlinkSync("x", join(dirname(work), "home/assets.yaml")) },
  ],
];
for (const [what, extra] of unusable) {
  cases.push(
    pause(what, withReason("--reason", "r"), { ...extra, defers: true }),
    resume(what, P, { ...extra, defers: true }),
    reopen(what, ["p.md"], { ...extra, defers: true }),
  );
}
cases.push(
  reopen("repository policy", ["p.md"], {
    files: { "p.md": plain, "AGENTS.md": "# rules\n" },
    defers: true,
  }),
  reopen("orchestration policy", ["p.md"], {
    files: { "p.md": plain, ".agents/orchestration.md": "x\n" },
    defers: true,
  }),
  pause("a thread snapshot", withReason("--reason", "r"), {
    files: { "p.md": plain, "p.threads.json": "{}" },
    defers: true,
  }),
  pause("an empty Threads column", withReason("--reason", "r"), {
    files: { "p.md": plain.replace("| Needs owner |", "| Needs owner | Threads |") },
  }),
  pause("a non-ASCII plan", withReason("--reason", "r"), {
    files: { "p.md": plain + "caf\u00e9 \u2014 se\u00f1al \u2192 \u2705\n" },
  }),
  pause("a plan outside the admitted text", withReason("--reason", "r"), {
    files: { "p.md": plain + "cafe\u0301\n" },
    defers: true,
  }),
  pause("a non-UTF-8 plan", withReason("--reason", "r"), {
    files: { "p.md": Buffer.from([...Buffer.from(plain), 0xff, 0x0a]) },
    defers: true,
  }),
  pause("a non-ASCII reason", withReason("--reason", "caf\u00e9")),
  pause("a NUL in the reason", withReason("--reason", "a\0b"), { defers: true }),
  pause("a NUL in the plan", ["--plan", "p\0.md", "--reason", "r"], { defers: true }),
);
for (const [what, record] of [
  ["two records", `${mark('{"plan": "a"}')}\n${mark('{"plan": "b"}')}`],
  ["bad JSON", mark("{nope")],
  ["a list", mark("[]")],
  ["a bad key", mark('{"other": "x"}')],
  ["a non-string reason", mark('{"plan": 1}')],
  ["a record without its end", "<!-- orch:paused {}"],
] as const)
  cases.push(
    pause(`invalid record: ${what}`, withReason("--reason", "r"), {
      files: { "p.md": state([record]) },
      preflightRefusal: true,
    }),
    resume(`invalid record: ${what}`, P, {
      files: { "p.md": state([record]) },
      preflightRefusal: true,
    }),
  );
cases.push(
  resume("another scope is paused", P, {
    files: { "p.md": state([mark('{"item a": "x"}')]) },
  }),
  resume("leaving a ref pause", P, {
    files: { "p.md": state([mark('{"plan": "x", "ref #4": "y"}')]) },
  }),
);
cases.push(
  pause("repeated --reason uses last value", [...P, "--reason", "r", "--reason", "s"]),
  pause("repeated --reason non-ASCII then ASCII", [...P, "--reason", "caf\u00e9", "--reason", "s"]),
  pause("repeated --plan uses last value", ["--plan", "missing.md", ...P, "--reason", "r"]),
  resume("repeated --plan uses last value", ["--plan", "missing.md", ...P]),
  resume("repeated --item uses last value", [...P, "--item", "b", "--item", "a"], {
    files: { "p.md": state([mark('{"item a": "waiting"}')]) },
  }),
);
cases.push(
  pause("compact item", [...P, "--reason", "r", "--item", "a"]),
  pause("missing reason", P),
  pause("missing plan", ["--reason", "r"]),
  pause("missing both", []),
  resume("missing plan", []),
  pause("conflict before required", ["--item=a", "--ref=b"]),
  resume("reverse conflict", [...P, "--ref=b", "--item=a"]),
);
for (const args of [
  [...P, "--reason", "r", "--available", "x"],
  [...P, "--reason", "r", "--harness", "codex"],
  ["--pla", "p.md", "--reason", "r"],
  [...P, "--reason", "r", "extra"],
  [...P, "--reason", "-r"],
  ["--plan"],
  ["--help"],
])
  cases.push(pause(`flags ${JSON.stringify(args)}`, args, { defers: true }));
for (const args of [[...P, "--reason", "r"]])
  cases.push(resume(`flags ${JSON.stringify(args)}`, args, { defers: true }));
for (const args of [
  ["reopen"],
  ["reopen", "p.md", "x"],
  ["reopen", "-x"],
  ["reopen", "~/p.md"],
  ["close", "p.md", "--note", "done"],
  [],
])
  cases.push({ ...reopen("args", []), name: `plan ${JSON.stringify(args)}`, args, defers: true });

const special: Array<[string, Partial<Case>, string]> = [
  [
    "a symlink to a missing file",
    { files: {}, setup: (work) => symlinkSync("gone.md", join(work, "p.md")) },
    "p.md",
  ],
  ["a directory", { files: {}, setup: (work) => mkdirSync(join(work, "p.md")) }, "p.md"],
  ["a FIFO", { files: {}, setup: (work) => execFileSync("mkfifo", [join(work, "p.md")]) }, "p.md"],
  ["a plan below a file (ENOTDIR)", {}, "p.md/x"],
  [
    "a lock that is a directory",
    { setup: (work) => mkdirSync(join(work, "p.md.items.lock.sqlite")) },
    "p.md",
  ],
  [
    "a lock that is a FIFO",
    { setup: (work) => execFileSync("mkfifo", [join(work, "p.md.items.lock.sqlite")]) },
    "p.md",
  ],
  [
    "a lock that is a symlink",
    {
      files: { "p.md": plain, "outside.txt": "keep\n" },
      setup: (work) => symlinkSync("outside.txt", join(work, "p.md.items.lock.sqlite")),
    },
    "p.md",
  ],
  [
    "a lock that is a symlink to a missing file",
    { setup: (work) => symlinkSync("gone.lock", join(work, "p.md.items.lock.sqlite")) },
    "p.md",
  ],
  [
    "a plan that is a symlink to a FIFO",
    {
      files: {},
      setup: (work) => {
        execFileSync("mkfifo", [join(work, "queue")]);
        symlinkSync("queue", join(work, "p.md"));
      },
    },
    "p.md",
  ],
  ["an unreadable plan", { setup: (work) => chmodSync(join(work, "p.md"), 0o000) }, "p.md"],
  [
    "a file over the size bound",
    {
      files: { "p.md": "" },
      setup: (work) => truncateSync(join(work, "p.md"), 4 * 1024 * 1024 + 1),
    },
    "p.md",
  ],
];
for (const [what, extra, target] of special)
  cases.push(
    pause(what, ["--plan", target, "--reason", "r"], { ...extra, defers: true }),
    resume(what, ["--plan", target], { ...extra, defers: true }),
    reopen(what, [target], { ...extra, defers: true }),
  );
// Only a pause reads the thread snapshot: a link or a directory in its place defers without writing.
const snapshots: Array<[string, Partial<Case>]> = [
  [
    "a dangling thread snapshot",
    { setup: (work) => symlinkSync("gone", join(work, "p.threads.json")) },
  ],
  ["a thread snapshot directory", { setup: (work) => mkdirSync(join(work, "p.threads.json")) }],
];
for (const [what, extra] of snapshots)
  cases.push(pause(what, withReason("--reason", "r"), { ...extra, defers: true }));
// Keys named like Object.prototype members are plain keys, never members of the records.
const protos =
  '{"item __proto__": "a", "item constructor": "b", "ref toString": "c", "item hasOwnProperty": "d"}';
cases.push(
  pause("beside prototype-named records", withReason("--reason", "r"), {
    files: { "p.md": state([mark(protos)]) },
  }),
  resume("leaving prototype-named items", P, {
    files: { "p.md": state([mark(protos.replace("{", '{"plan": "x", '))]) },
  }),
  resume("leaving only prototype-named items", P, {
    files: {
      "p.md": state([mark('{"plan": "x", "item __proto__": "a", "item constructor": "b"}')]),
    },
  }),
  pause("a __proto__ key", withReason("--reason", "r"), {
    files: { "p.md": state([mark('{"__proto__": "a"}')]) },
    preflightRefusal: true,
  }),
  pause("an item named constructor", withReason("--reason", "r"), {
    files: { "p.md": plain.replace("| a |", "| constructor |") },
  }),
);
// The plan could be edited but the directory cannot take the staged copy: nothing may be written.
const readOnly = (text: string): Partial<Case> => ({
  files: { "p.md": text, "p.md.items.lock.sqlite": "" },
  setup: (work) => chmodSync(work, 0o555),
  defers: true,
});
cases.push(
  pause("a read-only directory", withReason("--reason", "r"), readOnly(plain)),
  resume("a read-only directory", P, readOnly(paused)),
  reopen("a read-only directory", ["p.md"], readOnly(state([closed]))),
);
// A link in the directory part resolves like Python's realpath: the plan is the real file.
const linked: Partial<Case> = { setup: (work) => symlinkSync(".", join(work, "d")) };
cases.push(
  pause("a symlinked directory", ["--plan", "d/p.md", "--reason", "r"], linked),
  resume("a symlinked directory", ["--plan", "d/p.md"], { ...linked, files: { "p.md": paused } }),
  reopen("a symlinked directory", ["d/p.md"], { ...linked, files: { "p.md": state([closed]) } }),
);
// A hidden segment is a plain name to `realpath`; `.` and `..` are not.
const hidden = (text: string, name = ".d/p.md"): Partial<Case> => ({ files: { [name]: text } });
cases.push(
  pause("a plan in a hidden directory", ["--plan", ".d/p.md", "--reason", "r"], hidden(plain)),
  resume("a plan in a hidden directory", ["--plan", ".d/p.md"], hidden(paused)),
  reopen("a plan in a hidden directory", [".d/p.md"], hidden(state([closed]))),
  pause("a hidden plan file", ["--plan", ".p.md", "--reason", "r"], hidden(plain, ".p.md")),
  pause("a parent segment", ["--plan", "d/../p.md", "--reason", "r"], { defers: true }),
);
cases.push(
  pause("/dev/zero", ["--plan", "/dev/zero", "--reason", "r"], { files: {}, defers: true }),
  resume("/dev/zero", ["--plan", "/dev/zero"], { files: {}, defers: true }),
  reopen("/dev/zero", ["/dev/zero"], { files: {}, defers: true }),
);

type Tree = Record<string, string>;

function content(path: string): string {
  try {
    return comparable(path, readFileSync(path).toString("latin1"));
  } catch {
    return "<unreadable>";
  }
}

function descendants(dir: string, parent = ""): string[] {
  return readdirSync(join(dir, parent)).flatMap((name) => {
    const path = join(parent, name);
    return lstatSync(join(dir, path)).isDirectory() ? [path, ...descendants(dir, path)] : [path];
  });
}

/** Every entry below `dir`: kind, mode and content (or link target), so any stray write shows. */
function tree(dir: string): Tree {
  const taken: Tree = {};
  for (const name of descendants(dir).sort()) {
    const info = lstatSync(join(dir, name));
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) taken[name] = `link ${readlinkSync(join(dir, name))}`;
    else if (info.isDirectory()) taken[name] = `dir ${mode}`;
    else if (info.isFile()) taken[name] = `file ${mode} ${content(join(dir, name))}`;
    else taken[name] = "special";
  }
  return taken;
}

function build(spec: Case): { dir: string; home: string; work: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-mut-")));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  for (const [base, files] of [
    [home, spec.home ?? {}],
    [work, spec.files ?? {}],
  ] as const)
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      putFile(join(base, name), body);
    }
  for (const [path, target] of Object.entries(spec.links ?? {}))
    symlinkSync(target, join(work, path));
  spec.setup?.(work);
  return { dir, home, work };
}

function release(dir: string): void {
  for (const name of [...descendants(dir), ""]) {
    try {
      chmodSync(join(dir, name), 0o755);
    } catch {
      // Not every entry can change mode (links, special files); removal below decides.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

const runners = { pause: runPlansPause, resume: runPlansResume, plan: runPlansReopen };
const openFds = (): number => readdirSync("/proc/self/fd").length;

for (const spec of cases) {
  await test(spec.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
    const mine = build(spec);
    const theirs = build(spec);
    try {
      const swap = (text: string, from: string): string => text.replaceAll(from, "<sandbox>");
      const args = (box: { work: string }): string[] =>
        spec.args.map((arg) => arg.replaceAll(WORK, box.work));
      const env: PlansEnv = {
        cwd: mine.work,
        assetsPath: join(mine.home, "assets.yaml"),
        home: mine.home,
        repoRoot: mine.work,
        env: { PATH: process.env.PATH },
      };
      const before = [tree(mine.home), tree(mine.work)];
      const fds = openFds();
      const portArgs = args(mine);
      const actual = guardDefer([spec.command, ...portArgs], () =>
        runners[spec.command](portArgs, env),
      );
      assert.equal(openFds(), fds, "must not leak a descriptor");
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.deepEqual([tree(mine.home), tree(mine.work)], before, "a deferral must not write");
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = spawnSync(orch.file, [...orch.lead, spec.command, ...args(theirs)], {
        cwd: theirs.work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: theirs.home,
          AGENT_ORCHESTRATION_ASSETS: join(theirs.home, "assets.yaml"),
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          _AO_HANDED_OFF: "1",
        },
      });
      assert.equal(swap(actual.stdout, mine.dir), swap(expected.stdout, theirs.dir));
      assert.equal(swap(actual.stderr, mine.dir), swap(expected.stderr, theirs.dir));
      assert.equal(actual.exitCode, expected.status);
      assert.deepEqual(tree(mine.home), tree(theirs.home));
      if (spec.preflightRefusal === true) {
        assert.deepEqual([tree(mine.home), tree(mine.work)], before);
      } else {
        assert.deepEqual(tree(mine.work), tree(theirs.work));
      }
    } finally {
      release(mine.dir);
      release(theirs.dir);
    }
  });
}

// /dev/zero and a FIFO must never block the caller.
await test("the port never blocks on a FIFO or /dev/zero", { timeout: 5000 }, () => {
  // timeout-contract: assert the port does not block on stream inputs
  const box = build({
    name: "fifo",
    command: "pause",
    args: [],
    files: {},
    setup: (work) => execFileSync("mkfifo", [join(work, "p.md")]),
  });
  try {
    const env: PlansEnv = {
      cwd: box.work,
      assetsPath: join(box.home, "assets.yaml"),
      home: box.home,
      repoRoot: box.work,
      env: { PATH: process.env.PATH },
    };
    for (const plan of ["p.md", "/dev/zero"])
      assert.equal(runPlansPause(["--plan", plan, "--reason", "r"], env).status, "defer");
  } finally {
    release(box.dir);
  }
});

// The lock is SQLite in this process: no helper runs, whatever PATH the caller has.
await test(
  "pause, resume and plan reopen lock without python3",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const { dir, home, work } = build({ ...pause("path", []), files: { "p.md": plain } });
    try {
      const assetsPath = join(home, "assets.yaml");
      for (const PATH of [undefined, "", "/nonexistent"]) {
        const env = { cwd: work, assetsPath, home, repoRoot: work, env: { PATH } };
        const fds = openFds();
        const held = runPlansPause(["--plan", "p.md", "--reason", "r"], env);
        const resumed = runPlansResume(["--plan", "p.md"], env);
        const reopened = runPlansReopen(["reopen", "p.md"], env);
        for (const result of [held, resumed, reopened])
          assert.equal(result.status, "handled", `${String(PATH)}: ${JSON.stringify(result)}`);
        assert.equal(openFds(), fds);
      }
    } finally {
      release(dir);
    }
  },
);
