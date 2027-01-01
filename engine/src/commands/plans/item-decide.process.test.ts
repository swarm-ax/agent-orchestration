import assert from "node:assert/strict";
import fs, {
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
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import {
  PROCESS_HANG_TIMEOUT_MS,
  execFileSync,
  spawnSync,
} from "../../../tooling/process-timeout.fixture.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { runPlansDecide, runPlansItem, type PlansEnv } from "./entry.ts";

// Differential parity for `item` and `decide`: identical sandboxes run the real orch.py and the
// TypeScript handler, comparing exitCode, stdout, stderr and the whole file tree (kind, mode, bytes).
// Every `defers` case asserts status "defer", zero writes and zero FD leaks without calling orch.py.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
const NOW_VALUE = "2026-02-03T04:05:06.123456+02:00";
const NOW = ["--now", NOW_VALUE];
const HEAD9 = "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
const SEP9 = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const HEAD10 = `${HEAD9} Decisions |`;
const SEP10 = `${SEP9} --- |`;

const plan = (
  rows: string[],
  opts: { extra?: string[]; head?: string; sep?: string; tail?: boolean } = {},
): string =>
  [
    "# Plan",
    "",
    "## Current state",
    ...(opts.extra ?? ["Owner thread: t-1"]),
    "",
    opts.head ?? HEAD9,
    opts.sep ?? SEP9,
    ...rows,
    "",
    "## History",
    "- x",
  ]
    .join("\n")
    .concat(opts.tail === false ? "" : "\n");

const openRow = "| a | First | pending | #1 | no | t-2 | old |  |  |";
const askRow = "| b | Second | pending | #2 | yes: pick one |  |  |  |  |";
const needOwnerRow = "| c | Third | needs owner |  | yes: choose |  |  |  |  |";
const doneRow = "| d | Fourth | done | #4 | no |  | ok |  | 2026-01-01T00:00:00+00:00 |";
const base = plan([openRow, askRow, needOwnerRow, doneRow]);
const decEntry = '[{"at": "2026-01-02T03:04:05.000000+00:00", "text": "keep", "source": "t-9"}]';
const base10 = plan(
  [
    `| a | First | pending | #1 | no | t-2 | old |  |  | ${decEntry} |`,
    "| b | Second | pending | #2 | yes: pick one |  |  |  |  |  |",
    "| c | Third | needs owner |  | yes: choose |  |  |  |  |  |",
  ],
  { head: HEAD10, sep: SEP10 },
);
const HOST =
  "preferences:\n  board:\n    state_prefixes: {needs-owner: [te necesita], blocked: [bloqueado, blocked]}\n";
const closedMark = "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->";
const unblockMark = '<!-- orch:unblocked {"b":"2026-01-02T03:04:05+00:00"} -->';

type Cmd = "item" | "decide";
type Case = {
  name: string;
  cmd: Cmd;
  args: string[];
  files?: Record<string, string>;
  home?: Record<string, string>;
  env?: Record<string, string | undefined>;
  setup?: (work: string, home: string) => void;
  defers?: boolean;
};

const item = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `item ${name}`,
  cmd: "item",
  args,
  files: { "p.md": base },
  ...extra,
});
const decide = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `decide ${name}`,
  cmd: "decide",
  args,
  files: { "p.md": base },
  ...extra,
});

const cases: Case[] = [
  // --- item happy paths ---
  item("update state pending", ["p.md", "a", "--state", "pending", ...NOW]),
  item("update state in-progress with thread", ["p.md", "a", "--state", "in progress", ...NOW]),
  item("update state in-progress without thread", ["p.md", "b", "--state", "in progress", ...NOW]),
  item("update state done", ["p.md", "a", "--state", "done", ...NOW]),
  item("update note with pipe and backslash", ["p.md", "a", "--note", "  x | y \\ z  ", ...NOW]),
  item("update plain ref", ["p.md", "a", "--ref", "owner/repo#42", ...NOW]),
  item("clear owner emits unblock marker", ["p.md", "b", "--no-needs-owner", ...NOW]),
  item("= flag syntax", ["p.md", "a", "--note=hi", `--now=${NOW[1]}`]),
  item("match by title", ["p.md", "First", "--note", "renamed", ...NOW]),
  item("no change flags still updates stamp and prints decision", ["p.md", "a", ...NOW], {
    files: { "p.md": base10 },
  }),
  item("no Owner thread prints owner action", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": plan([openRow], { extra: [] }) },
  }),
  item("CRLF plan preserved", ["p.md", "a", "--note", "crlf", ...NOW], {
    files: { "p.md": base.replaceAll("\n", "\r\n") },
  }),
  item("plan without trailing newline", ["p.md", "a", "--note", "eol", ...NOW], {
    files: { "p.md": plan([openRow], { tail: false }) },
  }),
  item("idempotent note update still writes stamp", ["p.md", "a", "--note", "old", ...NOW]),
  // Legacy IDs are derived from the row titles.
  item("no ID column 1-row", ["p.md", "First", "--note", "x", ...NOW], {
    files: {
      "p.md": plan(["| First | pending | #1 | no | old |  |  |"], {
        head: "| Item | State | PR / issue | Needs owner | Note | After | Updated |",
        sep: "| --- | --- | --- | --- | --- | --- | --- |",
      }),
    },
  }),
  item("no ID column 2-row", ["p.md", "First", "--note", "x", ...NOW], {
    files: {
      "p.md": plan(
        ["| First | pending | #1 | no | old |  |  |", "| Second | pending | #2 | no | old |  |  |"],
        {
          head: "| Item | State | PR / issue | Needs owner | Note | After | Updated |",
          sep: "| --- | --- | --- | --- | --- | --- | --- |",
        },
      ),
    },
  }),
  // A blank line does not end the Owner thread field.
  item("nested bullet under Owner thread", ["p.md", "a", "--note", "x", ...NOW], {
    files: {
      "p.md": plan([openRow], { extra: ["- Owner thread: t-1", "  - since monday"] }),
    },
  }),
  item("nested bullet after blank line under Owner thread", ["p.md", "a", "--note", "x", ...NOW], {
    files: {
      "p.md": plan([openRow], { extra: ["- Owner thread: t-1", "", "  - since monday"] }),
    },
  }),
  // F3: bare plan file without .md in cwd uses bare slug in in-progress action
  item(
    "in-progress action for bare plan file without .md",
    ["plan", "b", "--no-needs-owner", "--state", "in progress", ...NOW],
    {
      files: { plan: base },
    },
  ),
  // F4: invalid value is checked before invalid selector
  item("invalid selector and invalid value checks value first", [
    "p.md",
    "a\tb",
    "--note",
    "x\ty",
    ...NOW,
  ]),
  item("blank selector and invalid value checks value first", [
    "p.md",
    "   ",
    "--note",
    "x\ty",
    ...NOW,
  ]),
  // --- item refusals ---
  item("closed plan refused", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": plan([openRow], { extra: ["Owner thread: t-1", closedMark] }) },
  }),
  item("no Current state refused", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": "# Only title\n" },
  }),
  item("duplicate ID refused", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": plan([openRow, openRow]) },
  }),
  item("invalid state prefix refused", ["p.md", "a", "--state", "wontfix", ...NOW]),
  item("non-printable selector refused", ["p.md", "a\tb", "--note", "x", ...NOW]),
  item("non-printable flag value refused", ["p.md", "a", "--note", "a\tb", ...NOW]),
  item("missing plan delegates to refusal", ["absent", "a"]),
  item("missing plan with --now is refused", ["absent.md", "a", ...NOW]),
  // --- decide happy paths ---
  decide("answer owner question adds Decisions column", [
    "p.md",
    "b",
    "use option A",
    "--source",
    "t-9",
    ...NOW,
  ]),
  decide("answer from owner thread", ["p.md", "b", "approved", "--source", "t-1", ...NOW]),
  decide("answer without source", ["p.md", "b", "  go ahead  ", ...NOW]),
  decide("answer beside an unblock marker", ["p.md", "b", "go", ...NOW], {
    files: { "p.md": plan([askRow], { extra: ["Owner thread: t-1", unblockMark] }) },
  }),
  decide("needs-owner transitions to blocked", ["p.md", "c", "ship it", "--source", "t-9", ...NOW]),
  decide(
    "append to existing Decisions column",
    ["p.md", "a", "revise", "--source", "t-9", ...NOW],
    {
      files: { "p.md": base10 },
    },
  ),
  decide("idempotent re-run writes nothing", ["p.md", "a", "keep", "--source", "t-9", ...NOW], {
    files: { "p.md": base10 },
  }),
  decide("message over 350 chars hides line", [
    "p.md",
    "b",
    "x".repeat(360),
    "--source",
    "t-9",
    ...NOW,
  ]),
  decide("no Current state creates lock and exits 1", ["p.md", "a", "go", ...NOW], {
    files: { "p.md": "# Only title\n" },
  }),
  // --- decide refusals ---
  decide("invalid item ID refused", ["p.md", "bad id", "go", ...NOW]),
  decide("blank decision refused", ["p.md", "a", "   ", ...NOW]),
  decide("non-printable decision refused", ["p.md", "a", "a\tb", ...NOW]),
  decide("invalid source thread ID refused", ["p.md", "a", "go", "--source", "a,b", ...NOW]),
  decide("missing plan valid decision defers", ["absent", "a", "go"], { defers: true }),
  decide("missing plan blank decision delegates to refusal", ["absent", "a", ""]),
  decide("missing plan with --now defers", ["absent.md", "a", "go", ...NOW], { defers: true }),
  // --- fail-closed defers (0 writes, 0 FD leaks) ---
  item("URL ref with credentials", [
    "p.md",
    "a",
    "--ref",
    "https://u:p@github.com/o/r/pull/1",
    ...NOW,
  ]),
  item("symlink plan", ["link.md", "a", "--note", "x", ...NOW], {
    setup: (w) => symlinkSync("p.md", join(w, "link.md")),
  }),
  item("FIFO plan defers", ["fifo.md", "a", "--note", "x", ...NOW], {
    defers: true,
    setup: (w) => execFileSync("mkfifo", [join(w, "fifo.md")]),
  }),
  item("/dev/zero defers", ["/dev/zero", "a", "--note", "x", ...NOW], { defers: true }),
  item("ENOTDIR defers", ["p.md/sub", "a", "--note", "x", ...NOW], { defers: true }),
  item("chmod 000 defers", ["p.md", "a", "--note", "x", ...NOW], {
    defers: true,
    setup: (w) => chmodSync(join(w, "p.md"), 0o000),
  }),
  item("TZ mismatch defers when --now omitted", ["p.md", "a", "--note", "x"], {
    defers: true,
    env: { PATH, TZ: "America/New_York" },
  }),
  item("TZ empty string vs undefined defers", ["p.md", "a", "--note", "x"], {
    defers: true,
    env: { PATH, TZ: "" },
  }),
  item("NUL byte in argv defers", ["p.md", "a", "--note", "x\x00y", ...NOW], { defers: true }),
  item("prototype key item is added as a title", ["p.md", "__proto__", "--note", "x", ...NOW]),
  item("prototype key flag defers", ["p.md", "a", "--constructor", "x", ...NOW], { defers: true }),
  item("naive --now defers", ["p.md", "a", "--note", "x", "--now", "2026-02-03T04:05:06"], {
    defers: true,
  }),
  item("Feb 30 --now defers", ["p.md", "a", "--note", "x", "--now", "2026-02-30T04:05:06Z"], {
    defers: true,
  }),
  item(
    "UTC year > 9999 defers",
    ["p.md", "a", "--note", "x", "--now", "9999-12-31T23:59:59-01:00"],
    { defers: true },
  ),
  item("a blocked state outside a checkout", ["p.md", "a", "--state", "blocked", ...NOW]),
  item("a needs-owner state outside a checkout", ["p.md", "a", "--state", "needs owner", ...NOW]),
  item("an unsettled dispatch receipt defers on done", ["p.md", "a", "--state", "done", ...NOW], {
    files: {
      "p.md": base,
      "p.md.dispatch.json": `{"launch-${"0".repeat(32)}": {"item": "a", "step": "s", "state": "p"}}`,
    },
  }),
  item("existing unblock marker takes the ID", ["p.md", "b", "--no-needs-owner", ...NOW], {
    files: { "p.md": plan([askRow], { extra: ["Owner thread: t-1", unblockMark] }) },
  }),
  item("harness env without Owner thread", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": plan([openRow], { extra: [] }) },
    env: { PATH, T3CODE_THREAD_ID: "t-9" },
  }),
  item("--needs-owner outside a checkout", ["p.md", "a", "--needs-owner", "pick", ...NOW]),
  item("--json without a change reads the row", ["p.md", "a", "--json", ...NOW]),
  decide(
    "clears an empty gate index beside the ledger",
    ["p.md", "b", "yes", "--source", "t-9", ...NOW],
    {
      home: { "assets.yaml": HOST, "ledger.jsonl.gates.json": "{}" },
    },
  ),
  decide("host: blocked word after an answer", ["p.md", "c", "yes", "--source", "t-9", ...NOW], {
    home: { "assets.yaml": HOST },
    files: { "p.md": plan([needOwnerRow.replace("needs owner", "te necesita")]) },
  }),
  decide("host: a blocked word beyond ASCII", ["p.md", "c", "yes", "--source", "t-9", ...NOW], {
    home: { "assets.yaml": HOST.replace("[bloqueado,", "[bloqué,") },
    files: { "p.md": plan([needOwnerRow.replace("needs owner", "te necesita")]) },
  }),
  decide("host: answer without a gate index", ["p.md", "b", "yes", "--source", "t-9", ...NOW], {
    home: { "assets.yaml": HOST },
  }),
  item("multiline Owner thread", ["p.md", "a", "--note", "x", ...NOW], {
    files: { "p.md": plan([openRow], { extra: ["Owner thread:", "  - t-1"] }) },
  }),
  decide("--reject with --now matches Python", ["p.md", "b", "--reject", ...NOW]),
  decide("closed plan defers", ["p.md", "b", "go", ...NOW], {
    defers: true,
    files: { "p.md": plan([askRow], { extra: ["Owner thread: t-1", closedMark] }) },
  }),
  decide("missing Owner thread defers", ["p.md", "b", "go", ...NOW], {
    defers: true,
    files: { "p.md": plan([askRow], { extra: [] }) },
  }),
  decide("missing item defers", ["p.md", "zzz", "go", ...NOW], { defers: true }),
  decide("invalid Decisions cell defers", ["p.md", "a", "go", ...NOW], {
    defers: true,
    files: {
      "p.md": plan(["| a | First | pending | #1 | no |  |  |  |  | {bad |"], {
        head: HEAD10,
        sep: SEP10,
      }),
    },
  }),
  decide("reordered Decisions entry defers", ["p.md", "a", "go", ...NOW], {
    defers: true,
    files: {
      "p.md": plan(
        [
          '| a | First | pending | #1 | no |  |  |  |  | [{"text": "k", "at": "x", "source": null}] |',
        ],
        { head: HEAD10, sep: SEP10 },
      ),
    },
  }),
  decide("prototype key decision item defers", ["p.md", "toString", "go", ...NOW], {
    defers: true,
  }),
  decide("NUL byte in decision defers", ["p.md", "b", "go\x00now", ...NOW], { defers: true }),
  decide("TZ mismatch defers when --now omitted", ["p.md", "b", "go"], {
    defers: true,
    env: { PATH, TZ: "Asia/Tokyo" },
  }),
  decide("UTC year > 9999 defers", ["p.md", "b", "go", "--now", "9999-12-31T23:59:59-01:00"], {
    defers: true,
  }),
  decide("duplicate --source uses the last value", [
    "p.md",
    "b",
    "go",
    "--source",
    "t-old",
    "--source",
    "t-1",
    ...NOW,
  ]),
  decide("duplicate --now uses the last value", ["p.md", "b", "go", "--now", "garbage", ...NOW]),
  // --- new flag parity: --full, --plans-dir, flag ordering, --reject flags ---
  decide("message over 350 chars printed with --full", [
    "p.md",
    "b",
    "x".repeat(360),
    "--source",
    "t-9",
    "--full",
    ...NOW,
  ]),
  decide("--full before positionals prints long message", [
    "--full",
    "p.md",
    "b",
    "x".repeat(360),
    "--source",
    "t-9",
    ...NOW,
  ]),
  decide("repeated --full prints long message", [
    "--full",
    "--full",
    "p.md",
    "b",
    "x".repeat(360),
    "--source",
    "t-1",
    ...NOW,
  ]),
  decide("--source before positionals", ["--source", "t-9", "p.md", "b", "go", ...NOW]),
  decide("--plans-dir resolves bare slug", ["slug", "b", "go", "--plans-dir", "alt", ...NOW], {
    files: {},
    setup: (w) => {
      mkdirSync(join(w, "alt"));
      writeFileSync(join(w, "alt", "slug.md"), base);
    },
  }),
  decide(
    "repeated --plans-dir uses last value",
    ["--plans-dir", "first", "--plans-dir", "second", "slug", "b", "go", ...NOW],
    {
      files: {},
      setup: (w) => {
        mkdirSync(join(w, "first"));
        mkdirSync(join(w, "second"));
        writeFileSync(join(w, "second", "slug.md"), base);
      },
    },
  ),
  decide(
    "repeated --plans-dir with blank first value defers",
    ["--plans-dir", "", "--plans-dir", "alt", "slug", "b", "go", ...NOW],
    { defers: true, files: {} },
  ),
  decide("--plans-dir blank value defers", ["slug", "b", "go", "--plans-dir", "   ", ...NOW], {
    defers: true,
    files: {},
  }),
  decide("--plans-dir traversal defers", ["slug", "b", "go", "--plans-dir", "../alt", ...NOW], {
    defers: true,
    files: {},
  }),
  decide("--plans-dir non-ASCII defers", ["slug", "b", "go", "--plans-dir", "pláns", ...NOW], {
    defers: true,
    files: {},
  }),
  decide(
    "repeated --source with leading dash first defers",
    ["p.md", "b", "go", "--source", "-bad", "--source", "t-1", ...NOW],
    { defers: true },
  ),
  decide("--full with value defers", ["p.md", "b", "go", "--full=yes", ...NOW], { defers: true }),
  decide("interleaved --full between positionals defers", ["p.md", "--full", "b", "go", ...NOW], {
    defers: true,
  }),
  decide("--repo defers", ["p.md", "b", "go", "--repo", ".", ...NOW], { defers: true }),
  decide("--repo-dir defers", ["p.md", "b", "go", "--repo-dir", ".", ...NOW], { defers: true }),
  decide(
    "reuses the matching newest answer",
    [
      "p.md",
      "b",
      "go",
      "--reuse",
      "8551e2c9008a5d26727058d8c7516e0d9be16d9cc6f74a69c12ced54b996c81f",
      "--plans-dir",
      "alt",
      ...NOW,
    ],
    {
      files: {
        "p.md": base.replace("#2", "acme/app#2"),
      },
      setup: (w) => {
        mkdirSync(join(w, "alt"));
        writeFileSync(
          join(w, "alt", "answer.md"),
          plan(
            [
              `| b | Second | pending | acme/app#2 | no |  |  |  |  | [{"at": "2026-01-02T03:04:05.000000+00:00", "text": "go", "source": null, "question": "pick one"}] |`,
            ],
            { head: HEAD10, sep: SEP10 },
          ),
        );
      },
    },
  ),
  decide("--reuse rejects a stale suggestion", ["p.md", "b", "go", "--reuse", "k", ...NOW]),
  decide("--reject with --full matches Python", ["--reject", "--full", "slug", "b"], {
    files: {},
    home: { "assets.yaml": "version: 1\n" },
    setup: (_, h) => {
      mkdirSync(join(h, "plans"), { recursive: true });
      writeFileSync(join(h, "plans", "slug.md"), base);
    },
  }),
  decide(
    "--reject with --plans-dir and --now matches Python",
    ["--reject", "--plans-dir", "alt", "--now", NOW_VALUE, "slug", "b"],
    {
      files: {},
      setup: (w) => {
        mkdirSync(join(w, "alt"));
        writeFileSync(join(w, "alt", "slug.md"), base);
      },
    },
  ),
  decide(
    "--reject records matching candidates and preserves an earlier rejection",
    ["--reject", "--plans-dir", "alt", "--assets", "settings.yaml", "slug", "b", ...NOW],
    {
      files: { "settings.yaml": "{}\n" },
      setup: (w) => {
        mkdirSync(join(w, "alt"));
        writeFileSync(
          join(w, "alt", "slug.md"),
          base
            .replaceAll("| Updated |", "| Updated | Rejected decisions |")
            .replace(SEP9, SEP9 + " --- |")
            .split("\n")
            .map((line) =>
              ["a", "b", "c", "d"].some((id) => line.startsWith(`| ${id} |`))
                ? line + ' ["existing"] |'
                : line,
            )
            .join("\n")
            .replace("#2", "acme/app#2"),
        );
        writeFileSync(join(w, "alt", "other.md"), base10.replace("#1", "acme/app#2"));
      },
    },
  ),
  decide(
    "defers before writing when a matched candidate is unmodelled",
    ["p.md", "b", "--reject", "--plans-dir", "alt", ...NOW],
    {
      defers: true,
      files: { "p.md": base.replace("#2", "acme/app#2") },
      setup: (w) => {
        mkdirSync(join(w, "alt"));
        writeFileSync(
          join(w, "alt", "other.md"),
          base10.replace("#1", "acme/app#2").replace(decEntry, "[bad]"),
        );
      },
    },
  ),
  // F2: nested bullet under single-line Owner thread defers (records decision-owner hold in Python)
  decide("nested bullet under Owner thread", ["p.md", "b", "go", ...NOW], {
    defers: true,
    files: {
      "p.md": plan([askRow], { extra: ["- Owner thread: t-1", "  - since monday"] }),
    },
  }),
  decide("nested bullet after blank line under Owner thread", ["p.md", "b", "go", ...NOW], {
    defers: true,
    files: {
      "p.md": plan([askRow], { extra: ["- Owner thread: t-1", "", "  - since monday"] }),
    },
  }),
];

type Box = { dir: string; home: string; work: string };
function build(c: Case): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-id-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [n, b] of Object.entries(c.home ?? {})) writeFileSync(join(home, n), b);
  for (const [n, b] of Object.entries(c.files ?? {})) writeFileSync(join(work, n), b);
  c.setup?.(work, home);
  return { dir, home, work };
}
function release(dir: string): void {
  for (const n of [...readdirSync(dir, { recursive: true }).map(String), ""]) {
    try {
      chmodSync(join(dir, n), 0o755);
    } catch {
      // Links/special files ignore chmod.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, n));
    if (info.isSymbolicLink()) out[n] = `link ${readlinkSync(join(dir, n))}`;
    else if (info.isFile()) {
      const mode = (info.mode & 0o7777).toString(8);
      try {
        out[n] = `file ${mode} ${comparable(n, readFileSync(join(dir, n)).toString("latin1"))}`;
      } catch {
        out[n] = `unreadable ${mode}`;
      }
    } else out[n] = `other ${(info.mode & 0o7777).toString(8)}`;
  }
  return out;
}
const envOf = (box: Box, extra?: Record<string, string | undefined>): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { HOME: box.home, PATH, ...extra },
});
const invoke = (cmd: Cmd, args: string[], env: PlansEnv) =>
  guardDefer([cmd, ...args], () =>
    cmd === "item" ? runPlansItem(args, env) : runPlansDecide(args, env),
  );
const openFds = (): number => readdirSync("/proc/self/fd").length;

for (const c of cases) {
  await test(c.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
    const box = build(c);
    const refBox = c.defers === true ? undefined : build(c);
    try {
      if (c.defers === true) {
        const before = [tree(box.home), tree(box.work)];
        const fds = openFds();
        const res = invoke(c.cmd, c.args, envOf(box, c.env));
        assert.equal(res.status, "defer", JSON.stringify(res));
        assert.deepEqual([tree(box.home), tree(box.work)], before);
        assert.equal(openFds(), fds);
        return;
      }
      assert.ok(refBox !== undefined);
      const py = spawnSync(orch.file, [...orch.lead, c.cmd, ...c.args], {
        cwd: refBox.work,
        encoding: "utf8",
        env: {
          HOME: refBox.home,
          PATH,
          AGENT_ORCHESTRATION_ASSETS: join(refBox.home, "assets.yaml"),
          ...c.env,
          _AO_HANDED_OFF: "1",
        },
      });
      const fds = openFds();
      const ts = invoke(c.cmd, c.args, envOf(box, c.env));
      assert.equal(openFds(), fds);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.deepEqual(tree(box.work), tree(refBox.work));
      assert.deepEqual(tree(box.home), tree(refBox.home));
    } finally {
      release(box.dir);
      if (refBox !== undefined) release(refBox.dir);
    }
  });
}

await test(
  "umask 022, 077 and 000 match orch.py lockfile modes",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    for (const mask of [0o022, 0o077, 0o000]) {
      const old = process.umask(mask);
      const [box, refBox] = [build(item("m", [])), build(item("m", []))];
      try {
        const py = spawnSync(
          orch.file,
          [...orch.lead, "item", "p.md", "a", "--note", "u", ...NOW],
          {
            cwd: refBox.work,
            encoding: "utf8",
            env: {
              HOME: refBox.home,
              PATH,
              AGENT_ORCHESTRATION_ASSETS: join(refBox.home, "assets.yaml"),
              _AO_HANDED_OFF: "1",
            },
          },
        );
        const ts = runPlansItem(["p.md", "a", "--note", "u", ...NOW], envOf(box));
        assert.equal(ts.status, "handled");
        assert.equal(ts.exitCode, py.status);
        assert.deepEqual(tree(box.work), tree(refBox.work));
      } finally {
        process.umask(old);
        release(box.dir);
        release(refBox.dir);
      }
    }
  },
);

await test(
  "item and decide lock without python3 on PATH",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    for (const path of [undefined, "bin", "/nonexistent"]) {
      const box = build(item("path", []));
      try {
        const env = envOf(box, { PATH: path });
        assert.equal(runPlansItem(["p.md", "a", "--note", "x", ...NOW], env).status, "handled");
        const decided = runPlansDecide(["p.md", "b", "yes", "--source", "t-9", ...NOW], env);
        assert.equal(decided.status, "handled", JSON.stringify(decided));
      } finally {
        release(box.dir);
      }
    }
  },
);

await test(
  "post-write failure returns loud handled(1), never defer",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  (t) => {
    for (const [cmd, args] of [
      ["item", ["p.md", "a", "--note", "after", ...NOW]],
      ["decide", ["p.md", "b", "after", "--source", "t-9", ...NOW]],
    ] as const) {
      const box = build({ name: cmd, cmd, args: [...args], files: { "p.md": base } });
      const path = join(box.work, "p.md");
      const sync = fs.fsyncSync;
      let failedAfterReplace = false;
      const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
        if (fs.fstatSync(fd).isDirectory() && readFileSync(path, "utf8") !== base) {
          failedAfterReplace = true;
          throw new Error("injected plan directory sync failure");
        }
        sync(fd);
      });
      syncBuiltinESMExports();
      try {
        const res = invoke(cmd, [...args], envOf(box));
        assert.equal(res.status, "handled", JSON.stringify(res));
        assert.equal(res.exitCode, 1);
        assert.ok(res.stdout.startsWith("error: p.md was updated but"));
        assert.equal(failedAfterReplace, true);
        assert.notEqual(readFileSync(path, "utf8"), base);
      } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
        release(box.dir);
      }
    }
  },
);
