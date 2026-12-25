import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import {
  runDecide,
  runItem,
  runPause,
  runPlan,
  runPlanCheck,
  runResume,
  type PlanCommandResult,
  type PlansEnv,
} from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TypeScript
// port on the same files. `handled` cases must match stdout, stderr and exit code byte for byte
// and leave the sandbox untouched; `defer` cases must hand over to Python (the port never guesses).
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Command = "plan-check" | "plan" | "item" | "decide" | "pause" | "resume";
type Case = {
  name: string;
  command: Command;
  args: string[];
  /** Files below the working directory (`HOME` is a sibling directory). */
  files?: Record<string, string | Buffer>;
  /** Files below the assets directory (`assets.yaml`, `plans/…`, `ledger.jsonl`). */
  home?: Record<string, string>;
  /** Symbolic links below the assets directory: path -> target. */
  links?: Record<string, string>;
  /** assets.yaml location below the assets directory (default `assets.yaml`). */
  assetsAt?: string;
  /** The port must hand over to Python (otherwise it must match the oracle byte for byte). */
  defers?: boolean;
};

/** Placeholders in `args` that stand for the sandbox's own directories. */
const HOME = "<home>";
const WORK = "<work>";
const plan = (rows: string[], head = "## Current state"): string =>
  [
    "# Plan",
    "",
    head,
    "",
    "| ID | Item | State | Needs owner |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "## History",
    "",
    "- started",
    "",
  ].join("\n");
const good = plan(["| a | First | pending | no |", "| b | Second | blocked | yes: pick one |"]);
const rows = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `| r${at} | Row | pending | no |`);
const bad = (count: number): string =>
  plan(Array.from({ length: count }, (_, at) => `| r${at} | Row ${at} | pending | maybe |`));
const check = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "plan-check " + name,
  command: "plan-check",
  args,
  ...extra,
});
const feff = (name: string, row: string, lead = ""): Case =>
  check(`multi-item with U+FEFF ${name}`, ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": `## Current state\n${lead}| ID | Item | Needs owner |\n|-|-|-|\n${row}\n` },
  });
const sandbox = (
  name: string,
  command: Command,
  args: string[],
  extra: Partial<Case> = {},
): Case => ({
  name: `${command} ${name}`,
  command,
  args,
  ...extra,
});

const cases: Case[] = [
  check("healthy plan", ["p.md"], { files: { "p.md": good } }),
  check("no current state section", ["p.md"], { files: { "p.md": "# Plan\n\ntext\n" } }),
  check("empty file", ["p.md"], { files: { "p.md": "" } }),
  check("blank file", ["p.md"], { files: { "p.md": "\n\n  \n" } }),
  check("no trailing newline", ["p.md"], { files: { "p.md": good.trimEnd() } }),
  check("bad owner cells", ["p.md"], { files: { "p.md": bad(3) } }),
  check("bad owner cells past the cap", ["p.md"], { files: { "p.md": bad(14) } }),
  check("shifted rows", ["p.md"], {
    files: { "p.md": plan(["| a | First | pending |", "| b | Second | pending | no | extra |"]) },
  }),
  check("an empty decision", ["p.md"], {
    files: { "p.md": plan(["| a | One | pending | yes: |"]) },
  }),
  check("warned rows named without an ID column", ["p.md"], {
    files: {
      "p.md": [
        "## Current state",
        "| Work | What | Needs owner |",
        "| --- | --- | --- |",
        "| C1 | ports plan | maybe |",
        "| | | later |",
        `| ${"w".repeat(50)} | \\| piped | row has 2 cells |`,
        "| short |",
        "",
      ].join("\n"),
    },
  }),
  check("warned rows named by item ID", ["p.md"], {
    files: {
      "p.md": `## Current state\n| Item ID | Item | Change | Needs owner |\n|-|-|-|-|\n| x1 | | | maybe |\n| x2 | \u00e9${"\u{1f600}".repeat(45)} | | ? |\n`,
    },
  }),
  check("warned rows in a plan that is also over both bounds", ["p.md", "--max-lines", "2"], {
    files: { "p.md": bad(3) + "history\n".repeat(6000) },
  }),
  check("no rows", ["p.md"], { files: { "p.md": plan([]) } }),
  check("owner cell spellings", ["p.md"], {
    files: {
      "p.md": plan([
        "| a | One | pending | No |",
        "| b | Two | pending | YES:   spaced |",
        "| d | Four | pending | yes : ok |",
        "| e | Five \\| piped | pending | no |",
        "| f | Six | pending | yes: needs a \\| pipe |",
      ]),
    },
  }),
  check("second separator is a row", ["p.md"], {
    files: { "p.md": plan(["| --- | --- | --- | --- |", "| a | One | pending | no |"]) },
  }),
  check("wider rows with escaped pipes", ["p.md"], {
    files: { "p.md": plan(["| a \\| b | One | pending | no |", "| | | | yes: x |"]) },
  }),
  check("owner column is not the last", ["p.md"], {
    files: {
      "p.md": [
        "## Current state",
        "| Needs owner | Work | What | Status |",
        "| --- | --- | --- | --- |",
        "| no | C1 | ports plan | pending |",
        "| yes: pick | C2 | ports item | pending |",
        "",
      ].join("\n"),
    },
  }),
  check("header cells are matched by their words", ["p.md"], {
    files: {
      "p.md": "## Current state\n| Who needs owner? | Needs owner |\n|:-:|--:|\n| no | yes: x |\n",
    },
  }),
  check("table below other text and a second table", ["p.md"], {
    files: {
      "p.md":
        "## Current state\n\ntext\n| A | B |\n|-|-|\n| 1 | 2 |\n\n| Needs owner |\n|---|\n| no |\n\n| Needs owner |\n|---|\n| maybe |\n",
    },
  }),
  check("state heading variants", ["p.md"], {
    files: {
      "p.md": plan(["| a | One | pending | no |"], "### Current State (rewrite in place):"),
    },
  }),
  check("state ends at the next heading of the same level", ["p.md"], {
    files: { "p.md": "## Current state\n\n### Sub\n\nx\n\n## Later\n\ny\nz\n" },
  }),
  check("state heading inside a fence is ignored", ["p.md"], {
    files: { "p.md": "# Plan\n\n```\n## Current state\n| Needs owner |\n```\n\ntext\n" },
  }),
  check("tilde fence and longer closing fence", ["p.md"], {
    files: { "p.md": "# P\n\n~~~~\n## Current state\n~~~~~\n\n## Current state\n\nok\n" },
  }),
  check("fence closing line with text stays open", ["p.md"], {
    files: { "p.md": "# P\n\n```\n``` text\n## Current state\n```\n\nx\n" },
  }),
  check("CRLF line endings", ["p.md"], { files: { "p.md": good.replaceAll("\n", "\r\n") } }),
  check("bare CR and form feed split lines", ["p.md"], {
    files: { "p.md": "## Current state\rline\fmore\x1cmore\n" },
  }),
  check("state section over the line bound", ["p.md"], {
    files: { "p.md": plan(rows(160)) },
  }),
  check("bounds flags", ["p.md", "--max-lines", "3"], { files: { "p.md": good } }),
  check("glued bounds flags", ["--max-kb=0", "p.md"], { files: { "p.md": good } }),
  check("zero line bound on a missing section", ["p.md", "--max-lines", "0"], {
    files: { "p.md": "text\n" },
  }),
  check("file over the size bound names the state", ["p.md"], {
    files: { "p.md": plan(rows(1600)) },
  }),
  check("file over the size bound names another section", ["p.md"], {
    files: { "p.md": plan(["| a | One | pending | no |"]) + "\n" + "history\n".repeat(6000) },
  }),
  check("size bound without any heading", ["p.md"], {
    files: { "p.md": "plain line\n".repeat(5000) },
  }),
  check("long heading is cut with an ellipsis", ["p.md"], {
    files: { "p.md": "# " + "H".repeat(60) + "\n" + "x\n".repeat(25000) },
  }),
  check("a long action line shortens the heading", ["x".repeat(52) + ".md"], {
    files: { ["x".repeat(52) + ".md"]: "# " + "H".repeat(60) + "\n" + "x\n".repeat(25000) },
  }),
  check("a very long action line keeps eight heading characters", ["p.md", "--max-lines", "0"], {
    files: {
      "p.md": "## Current state\n\n# " + "\u00e9".repeat(60) + "\n" + "| x |\n".repeat(9000),
    },
  }),
  check("a 40-character heading is not cut", ["p.md"], {
    files: { "p.md": "# " + "H".repeat(40) + "\n" + "x\n".repeat(25000) },
  }),
  check("an empty heading holds the bulk", ["p.md"], {
    files: { "p.md": "# \n" + "x\n".repeat(25000) },
  }),
  check("log name over 60 characters", ["x".repeat(70) + ".md"], {
    files: { ["x".repeat(70) + ".md"]: "# Plan\n" },
  }),
  check("plan name without the md suffix", ["plan.txt"], { files: { "plan.txt": "# Plan\n" } }),
  check("sub directory plan", ["sub/p.md"], { files: { "sub/p.md": good } }),
  check("dot slash plan", ["./p.md"], { files: { "p.md": good } }),
  check("--full is accepted", ["p.md", "--full"], { files: { "p.md": good } }),
  check("--full before the plan", ["--full", "p.md"], { files: { "p.md": good } }),
  check("--full lists every bad row", ["p.md", "--full"], { files: { "p.md": bad(14) } }),
  check("assets, ledger and policy files do not matter", ["p.md"], {
    files: { "p.md": good, "AGENTS.md": "# rules\n" },
    home: { "assets.yaml": "providers: [broken\n", "ledger.jsonl": "{not json}\n" },
  }),
  check("missing plan", ["nope.md"]),
  check("missing plan below a directory", ["no/such/dir/p.md"]),
  check("missing plan under the home folder", [`${HOME}/plans/p.md`]),
  check("missing plan elsewhere", [`${WORK}/deep/p.md`]),
  check("missing plan with a long path elsewhere", [`${WORK}/${"d".repeat(130)}/p.md`]),
  check("missing plan with a long path under home", [`${HOME}/${"d".repeat(130)}/p.md`]),
  check("missing plan with a 120-character path", [`${HOME}/${"d".repeat(113)}/p.md`]),
  check("plan under the home folder", [`${HOME}/p.md`], { home: { "p.md": good } }),
  check("plan is a directory", ["adir"], { files: { "adir/x": "" }, defers: true }),
  check("dangling symlink", ["link.md"], {
    links: { "../work/link.md": "no-such-target" },
    defers: true,
  }),
  check("not a directory", ["file.md/p.md"], { files: { "file.md": "x" }, defers: true }),
  check("trailing slash", ["p.md/"], { files: { "p.md": good }, defers: true }),
  check("non-ASCII plan text", ["p.md"], {
    files: { "p.md": good + "caf\u00e9 \u2014 \ud83d\ude00\n" },
  }),
  check("non-ASCII headings, sizes and names", ["p.md", "--max-kb", "1"], {
    files: {
      "p.md":
        plan(["| \u00f1 | Pi\u00f1ata | pending | s\u00ed |"]) +
        "# \u00dcber\n" +
        "\u00e9".repeat(3000),
    },
  }),
  check("byte order mark and invalid UTF-8", ["p.md", "--max-kb", "1"], {
    files: {
      "p.md": Buffer.concat([
        Buffer.from("\ufeff# T\n## Current state\n\n# "),
        Buffer.from([0xff, 0xc3, 0x28, 0xe2, 0x82, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80]),
        Buffer.from("\n" + "x\n".repeat(900)),
      ]),
    },
  }),
  check("non-ASCII whitespace", ["p.md"], { files: { "p.md": good + "a\u00a0b\n" }, defers: true }),
  check("unicode line separator", ["p.md"], {
    files: { "p.md": good + "a\u2028b\n" },
    defers: true,
  }),
  check("non-ASCII plan name", ["caf\u00e9.md"], { files: { "caf\u00e9.md": good }, defers: true }),
  check("tilde plan", ["~/p.md"], { defers: true }),
  check("empty plan name", [""], { defers: true }),
  check("double slash plan", ["//tmp/p.md"], { defers: true }),
  check("no arguments", [], { defers: true }),
  check("two plans", ["a.md", "b.md"], { defers: true }),
  check("help", ["--help"], { defers: true }),
  check("unknown flag", ["p.md", "--bogus"], { files: { "p.md": good }, defers: true }),
  check("abbreviated flag", ["p.md", "--max-li", "3"], { files: { "p.md": good }, defers: true }),
  check("multi-item outside the board", ["p.md", "--multi-item"], { files: { "p.md": good } }),
  check("multi-item with a plans dir", ["b/p.md", "--multi-item", "--plans-dir", "b"], {
    files: { "b/p.md": good },
  }),
  check(
    "multi-item beside the assets flag",
    ["c/plans/p.md", "--multi-item", "--assets=c/a.yaml"],
    {
      files: { "c/plans/p.md": good, "c/a.yaml": "providers: [broken\n" },
    },
  ),
  check("multi-item beside the default assets", [`${HOME}/plans/p.md`, "--multi-item"], {
    home: { "plans/p.md": good },
  }),
  check("multi-item of a log file", ["p.log.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.log.md": good },
  }),
  check("multi-item with a missing plans dir", ["p.md", "--multi-item", "--plans-dir", "no"], {
    files: { "p.md": good },
  }),
  check("multi-item without a table", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": "## Current state\n" },
  }),
  check("multi-item with no rows", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": plan([]) },
  }),
  check("multi-item with a duplicate ID", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": plan(["| a | One | pending | no |", "| a | Two | pending | no |"]) },
  }),
  check("multi-item with a bad ID", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": plan(["| a b | One | pending | no |"]) },
  }),
  check("multi-item without an ID column", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": "## Current state\n| Item | Needs owner |\n|-|-|\n| a | no |\n" },
  }),
  check("multi-item with a warned row exits 1", ["p.md", "--multi-item", "--plans-dir", "."], {
    files: { "p.md": bad(2) },
  }),
  check("multi-item of a missing plan", ["no.md", "--multi-item"]),
  feff("after no", "| a | A | no\ufeff |"),
  feff("before the header", "| a | A | no |", "\ufeff"),
  check("plans dir without multi-item", ["p.md", "--plans-dir", "x"], { files: { "p.md": good } }),
  check("assets flag", ["p.md", "--assets", "x"], { files: { "p.md": good } }),
  check("tilde plans dir", ["p.md", "--plans-dir", "~/x"], {
    files: { "p.md": good },
    defers: true,
  }),
  check("blank plans dir", ["p.md", "--plans-dir= "], { files: { "p.md": good }, defers: true }),
  check("parent plans dir", ["p.md", "--plans-dir", "../x"], {
    files: { "p.md": good },
    defers: true,
  }),
  check("multi-item of a parent path", ["b/../p.md", "--multi-item"], {
    files: { "p.md": good, "b/x": "" },
    defers: true,
  }),
  check("negative bound", ["p.md", "--max-lines", "-1"], { files: { "p.md": good }, defers: true }),
  check("text bound", ["p.md", "--max-kb", "abc"], { files: { "p.md": good }, defers: true }),
  check("signed bound", ["p.md", "--max-kb", "+5"], { files: { "p.md": good }, defers: true }),
  check("repeated flag", ["p.md", "--full", "--full"], { files: { "p.md": good }, defers: true }),

  sandbox("close without a note", "plan", ["close", "q"]),
  sandbox("close with a blank note", "plan", ["close", "q", "--note", "  "]),
  sandbox("close with an empty note", "plan", ["close", "q", "--note", ""]),
  sandbox("close with a multi-line note", "plan", ["close", "q", "--note", "a\nb"]),
  sandbox("close with a tab inside", "plan", ["close", "q", "--note", "a\tb"]),
  sandbox("close of a missing plan", "plan", ["close", "q", "--note", "done"]),
  sandbox("close with a padded note", "plan", ["close", "q", "--note", " x "]),
  sandbox("close glued note", "plan", ["close", "q.md", "--note=done"]),
  sandbox("close with an outcome", "plan", ["close", "q", "--note", "x", "--outcome", "dropped"]),
  sandbox("reopen of a missing plan", "plan", ["reopen", "q"]),
  sandbox("reopen with a note", "plan", ["reopen", "q", "--note", "x"]),
  sandbox("reopen with an empty note", "plan", ["reopen", "q", "--note", ""]),
  sandbox("reopen with an outcome", "plan", ["reopen", "q", "--outcome", "done"]),
  sandbox("bad outcome", "plan", ["close", "q", "--note", "x", "--outcome", "gone"], {
    defers: true,
  }),
  sandbox("bad operation", "plan", ["archive", "q"], { defers: true }),
  sandbox("missing plan argument", "plan", ["close"], { defers: true }),
  sandbox("repo flag", "plan", ["close", "q", "--note", "x", "--repo", "."], { defers: true }),
  sandbox("plans dir flag", "plan", ["close", "q", "--note", "x", "--plans-dir", "d"], {
    defers: true,
  }),
  sandbox("non-ASCII note", "plan", ["close", "q", "--note", "caf\u00e9"], { defers: true }),
  sandbox("plan path", "plan", ["close", "dir/q.md", "--note", "x"], { defers: true }),
  sandbox("plan named like a file here", "plan", ["close", "q", "--note", "x"], {
    files: { q: "x" },
    defers: true,
  }),
  sandbox("positional after a flag", "plan", ["close", "--note", "x", "q"], { defers: true }),

  sandbox("one positional", "item", ["q"]),
  sandbox("mode word alone", "item", ["sync"]),
  sandbox("empty item", "item", ["q", ""]),
  sandbox("missing plan", "item", ["q", "a"]),
  sandbox("title with spaces", "item", ["q", "two words"]),
  sandbox("blank title", "item", ["q", " "]),
  sandbox("unprintable title", "item", ["q", "a\tb"]),
  sandbox("mode with an item", "item", ["sync", "a"], { defers: true }),
  sandbox("three positionals", "item", ["q", "a", "b"], { defers: true }),
  sandbox("no arguments", "item", [], { defers: true }),
  sandbox("state flag", "item", ["q", "a", "--state", "pending"], { defers: true }),
  sandbox("json flag", "item", ["q", "a", "--json"], { defers: true }),
  sandbox("non-ASCII title", "item", ["q", "caf\u00e9"], { defers: true }),

  sandbox("bad item id", "decide", ["q", "bad id", "--reject"]),
  sandbox("empty item id", "decide", ["q", "", "--reject"]),
  sandbox("item id with a leading dot", "decide", ["q", ".a", "x"]),
  sandbox("reject with a decision", "decide", ["q", "a", "x", "--reject"]),
  sandbox("reject of a missing plan", "decide", ["q", "a", "--reject"]),
  sandbox("reject of a missing plan file name", "decide", ["q.md", "a", "--reject"]),
  sandbox("missing decision", "decide", ["q", "a"]),
  sandbox("blank decision", "decide", ["q", "a", " "]),
  sandbox("unprintable decision", "decide", ["q", "a", "x\ny"]),
  sandbox("decision records a gate", "decide", ["q", "a", "go on"], { defers: true }),
  sandbox("source flag", "decide", ["q", "a", "x", "--source", "t1"], { defers: true }),
  sandbox("reuse flag", "decide", ["q", "a", "--reuse", "k"], { defers: true }),
  sandbox("flag before the decision", "decide", ["q", "a", "--reject", "x"], { defers: true }),
  sandbox("dashed decision", "decide", ["q", "a", "-x"], { defers: true }),
  sandbox("one positional", "decide", ["q"], { defers: true }),
  sandbox("four positionals", "decide", ["q", "a", "b", "c"], { defers: true }),
  sandbox("non-ASCII decision", "decide", ["q", "a", "caf\u00e9"], { defers: true }),

  sandbox("pause of a missing plan", "pause", ["--plan", "q", "--reason", "r"]),
  sandbox("pause with an item", "pause", ["--plan", "q", "--item", "a", "--reason", "r"]),
  sandbox("pause with a ref", "pause", ["--plan", "q.md", "--ref", "#4", "--reason=r"]),
  sandbox("pause flags in any order", "pause", ["--reason", "r", "--plan=q"]),
  sandbox("pause without a reason", "pause", ["--plan", "q"], { defers: true }),
  sandbox("pause without a plan", "pause", ["--reason", "r"], { defers: true }),
  sandbox(
    "pause with item and ref",
    "pause",
    ["--plan", "q", "--item", "a", "--ref", "b", "--reason", "r"],
    {
      defers: true,
    },
  ),
  sandbox("pause with a positional", "pause", ["--plan", "q", "--reason", "r", "x"], {
    defers: true,
  }),
  sandbox("pause with plans dir", "pause", ["--plan", "q", "--reason", "r", "--plans-dir", "d"], {
    defers: true,
  }),
  sandbox("resume of a missing plan", "resume", ["--plan", "q"]),
  sandbox("resume with an item", "resume", ["--plan", "q", "--item", "a"]),
  sandbox("resume with a reason", "resume", ["--plan", "q", "--reason", "r"], { defers: true }),
  sandbox("resume without a plan", "resume", [], { defers: true }),
  sandbox("pause of a plan path", "pause", ["--plan", "d/q", "--reason", "r"], { defers: true }),
  sandbox("pause of a dotted plan", "pause", ["--plan", ".", "--reason", "r"], { defers: true }),
  sandbox("pause of a plan named like a file", "pause", ["--plan", "q", "--reason", "r"], {
    files: { q: "" },
    defers: true,
  }),
  sandbox("pause of a plan with a quote", "pause", ["--plan", "q'x", "--reason", "r"]),
  sandbox("pause of a plan with a backslash", "pause", ["--plan", "q\\x", "--reason", "r"]),
];

// A sandbox that is not empty is not one fixed outcome: any state the oracle may read defers.
const dangling = (name: string): Record<string, string> => ({ [name]: "no-such-target" });
const unusable: Array<[string, Partial<Case>]> = [
  ["assets file present", { home: { "assets.yaml": "providers: []\n" } }],
  ["plans directory present", { home: { "plans/other.md": "x\n" } }],
  ["ledger present", { home: { "ledger.jsonl": "" } }],
  ["repository policy present", { files: { "AGENTS.md": "# rules\n" } }],
  ["orchestration policy present", { files: { ".agents/orchestration.md": "x\n" } }],
  ["dangling assets.yaml", { links: dangling("assets.yaml") }],
  ["dangling ledger.jsonl", { links: dangling("ledger.jsonl") }],
  ["dangling plans", { links: dangling("plans") }],
  ["assets directory is a file", { home: { blocker: "x\n" }, assetsAt: "blocker/assets.yaml" }],
];
for (const [what, extra] of unusable) {
  const state = { ...extra, defers: true };
  cases.push(
    sandbox(what, "plan", ["close", "q", "--note", "x"], state),
    sandbox(what, "item", ["q", "a"], state),
    sandbox(what, "item", ["q"], state),
    sandbox(what, "decide", ["q", "a", "--reject"], state),
    sandbox(what, "pause", ["--plan", "q", "--reason", "r"], state),
    sandbox(what, "resume", ["--plan", "q"], state),
  );
}

type Snapshot = Record<string, string>;

function snapshot(dir: string): Snapshot {
  const taken: Snapshot = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String)) {
    const info = lstatSync(join(dir, name));
    taken[name] = info.isDirectory()
      ? "dir"
      : info.isSymbolicLink()
        ? "link"
        : readFileSync(join(dir, name), "utf8");
  }
  return taken;
}

function lay(dir: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

const runners: Record<Command, (argv: string[], env: PlansEnv) => PlanCommandResult> = {
  "plan-check": runPlanCheck,
  plan: runPlan,
  item: runItem,
  decide: runDecide,
  pause: runPause,
  resume: runResume,
};

for (const spec of cases) {
  await test(spec.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "plans-parity-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      for (const folder of [home, work]) mkdirSync(folder);
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      for (const [path, target] of Object.entries(spec.links ?? {}))
        symlinkSync(target, join(home, path));
      const args = spec.args.map((arg) => arg.replaceAll(HOME, home).replaceAll(WORK, work));
      const assetsPath = join(home, spec.assetsAt ?? "assets.yaml");
      const env: PlansEnv = { cwd: work, assetsPath, home, repoRoot: work };
      const before = [snapshot(home), snapshot(work)];
      // The port is pure, so it runs first: the oracle may write files in a deferred case.
      const actual = guardDefer([spec.command, ...args], () => runners[spec.command](args, env));
      assert.deepEqual([snapshot(home), snapshot(work)], before, "the port must not write");
      const expected = spawnSync(orch.file, [...orch.lead, spec.command, ...args], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: assetsPath,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          _AO_HANDED_OFF: "1",
        },
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(
        [snapshot(home), snapshot(work)],
        before,
        "the oracle must not write for a handled case",
      );
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// A plan that is not a plain file of sane size must never block or exhaust the caller: the port
// opens it without blocking and defers at once. The oracle is not run (it would block on these).
const openFds = (): number =>
  existsSync("/proc/self/fd") ? readdirSync("/proc/self/fd").length : 0;
const specials: Array<[string, (dir: string) => string]> = [
  ["a FIFO", (dir) => (execFileSync("mkfifo", [join(dir, "fifo")]), "fifo")],
  [
    "a symlink to a FIFO",
    (dir) => {
      execFileSync("mkfifo", [join(dir, "fifo")]);
      symlinkSync(join(dir, "fifo"), join(dir, "link.md"));
      return "link.md";
    },
  ],
  ["/dev/zero", () => "/dev/zero"],
  [
    "a file over the size bound",
    (dir) => (truncateSync(join(dir, "big.md"), 4 * 1024 * 1024 + 1), "big.md"),
  ],
];
for (const [what, make] of specials) {
  await test(`plan-check defers at once for ${what}`, { timeout: 5000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "plans-special-"));
    try {
      writeFileSync(join(dir, "big.md"), "");
      const target = make(dir);
      const env: PlansEnv = {
        cwd: dir,
        assetsPath: join(dir, "assets.yaml"),
        home: dir,
        repoRoot: dir,
      };
      const [fds, started] = [openFds(), Date.now()];
      const actual = runPlanCheck([target], env);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.ok(Date.now() - started < 1000, "must not block");
      assert.equal(openFds(), fds, "must not leak a descriptor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
