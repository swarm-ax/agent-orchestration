import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runPlansItem } from "./entry.ts";
import { type Case, HEAD, NOW, plan, row, runCases, SEP } from "./item-harness.process.test.ts";

// Differential parity for `item ready [--json]`, `item --after` and `item --new` (see item-harness.process.test.ts).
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

const SPANISH = [
  "preferences:",
  "  board:",
  "    state_prefixes:",
  "      pending: [Pendiente, pending]",
  "      done: [hecho, done]",
  "      in-progress: [en curso, in progress]",
  "",
].join("\n");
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

const receipts = (extra: object): string =>
  JSON.stringify({
    [`launch-${"0".repeat(32)}`]: { item: "a", step: "review", state: "pending", ...extra },
  });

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
  ready("identical invalid bracketed ref URL prints placeholder", [], {
    files: {
      "p.md": plan(
        [row("a", "A", "pending").replace(" | #1 | ", " | https://row-user@[bad]/x | ")],
        ['<!-- orch:paused {"ref https://row-user@[bad]/x":"wait"} -->'],
      ),
    },
  }),
  ready("distinct invalid bracketed ref URLs stay unheld", [], {
    files: {
      "p.md": plan(
        [row("a", "A", "pending").replace(" | #1 | ", " | https://row-user@[bad]/x | ")],
        ['<!-- orch:paused {"ref https://pause-user@[bad]/x":"wait"} -->'],
      ),
    },
  }),
  ready("secret-looking titles are redacted", [], {
    files: {
      "p.md": plan([
        row("a", "rotate the api token"),
        row("b", "token: abc123 now"),
        row("c", "Note: x"),
        row("d", "login --password hunter2 -p other"),
        row("e", "curl https://user:pw@host/x with Bearer abc.def"),
        row("f", "use ghp_abcdefgh12345678 and sk-12345678abcd"),
        row("g", "blob AAAAAAAAAABBBBBBBBBBCCCCCCCCCCDDDDDDDDDDEEEE"),
        row("h", "password hunter2 and Authorization: Basic abc"),
      ]),
    },
  }),
  ready("secret-looking titles in JSON", ["--json"], {
    files: { "p.md": plan([row("a", "rotate the api token"), row("b", "password x1 ok")]) },
  }),
  ready("non-ASCII titles", ["--json"], { files: { "p.md": plan([row("a", "caf\u00e9")]) } }),
  ready("an accented title in a plan", [], {
    files: { "p.md": plan([row("a", "Se\u00f1al \u2014 \u201cuno\u201d")]) },
  }),
  ready("a combining mark in a plan defers", [], {
    files: { "p.md": plan([row("a", "cafe\u0301")]) },
    defers: true,
  }),
  ready("empty receipts", [], { files: { "p.md": chain, "p.md.dispatch.json": "{}" } }),
  ready("an open request reserves its item", [], {
    files: { "p.md": chain, "p.md.dispatch.json": receipts({}) },
  }),
  ready("a settled request reserves nothing", [], {
    files: { "p.md": chain, "p.md.dispatch.json": receipts({ thread: "t-2" }) },
  }),
  ready("an open request under --json", ["--json"], {
    files: { "p.md": chain, "p.md.dispatch.json": receipts({}) },
  }),
  ready("a retired list in a receipt defers", [], {
    files: { "p.md": chain, "p.md.dispatch.json": receipts({ retired: ["item closed"] }) },
    defers: true,
  }),
  ready("invalid UTF-8 in a receipt defers", [], {
    files: {
      "p.md": chain,
      "p.md.dispatch.json": Buffer.from(receipts({ extra: "\u00ff" }), "latin1"),
    },
    defers: true,
  }),
  ready("a state Python's Unicode table lacks defers", [], {
    files: { "p.md": plan([row("a", "A", "pending\ua7ce")]) },
    defers: true,
  }),
  ready("another Python output encoding defers", [], {
    home: { "assets.yaml": "providers: []\n" },
    env: { PYTHONIOENCODING: "utf-16" },
    defers: true,
  }),
  ready("an unknown PYTHONUTF8 defers", [], { env: { PYTHONUTF8: "2" }, defers: true }),
  ready("a UTF-8 PYTHONIOENCODING", [], { env: { PYTHONIOENCODING: "UTF-8:replace" } }),
  ready("a milestone receipt defers", [], {
    files: { "p.md": chain, "p.md.dispatch.json": `{"milestone-${"0".repeat(32)}": {}}` },
    defers: true,
  }),
  ready("a plan pause holds every row", [], {
    files: {
      "p.md": plan([row("a", "A")], ["Owner thread: t-1", '<!-- orch:paused {"plan": "r"} -->']),
    },
  }),
  ready("an item pause holds its row", [], {
    files: {
      "p.md": plan(
        [row("a", "A"), row("b", "B")],
        ["Owner thread: t-1", '<!-- orch:paused {"item a": "r", "item z": "s"} -->'],
      ),
    },
  }),
  ready("a ref pause matches natively", [], {
    files: {
      "p.md": plan([row("a", "A")], ["Owner thread: t-1", '<!-- orch:paused {"ref #1": "r"} -->']),
    },
  }),
  ready("an ipv6 zone-id ref pause matches across different userinfo", [], {
    files: {
      "p.md": plan(
        [
          row("a", "A", "pending").replace(
            " | #1 | ",
            " | https://row-user@[fe80::1%25veth_0]/x | ",
          ),
        ],
        [
          "Owner thread: t-1",
          '<!-- orch:paused {"ref https://pause-user@[fe80::1%25veth_0]/x": "r"} -->',
        ],
      ),
    },
  }),
  ready("harness overlays defer", [], {
    home: { "assets.yaml": "harnesses:\n  h: {}\n" },
    defers: true,
  }),
  ready("host: assets without prefixes", [], { home: { "assets.yaml": "providers: []\n" } }),
  ready("host: custom words rank rows the defaults would not, in text", [], {
    home: { "assets.yaml": SPANISH },
    files: { "p.md": plan([row("a", "A", "hecho"), row("b", "B", "pendiente", "no", "a")]) },
  }),
  ready("host: custom prefixes in json", ["--json"], { home: { "assets.yaml": SPANISH } }),
  ready("host: invalid prefixes fall back to the defaults in json", ["--json"], {
    home: {
      "assets.yaml":
        "preferences:\n  board:\n    state_prefixes:\n      pending: [mine]\n      nope: [x]\n",
    },
  }),
  ready("host: custom words rank rows the defaults would not", ["--json"], {
    home: { "assets.yaml": SPANISH },
    files: { "p.md": plan([row("a", "A", "hecho"), row("b", "B", "pendiente", "no", "a")]) },
  }),
  ready("no ID column", [], {
    files: {
      "p.md": plan(
        ["| A | pending | no |"],
        ["Owner thread: t-1"],
        "| Item | State | Needs owner |",
        "| --- | --- | --- |",
      ),
    },
  }),
  ready("invalid pause json", ["--json"], {
    files: {
      "p.md": plan([row("a", "A")], ["Owner thread: t-1", '<!-- orch:paused {"x": "hold"} -->']),
    },
  }),
  ready("legacy empty first cell json", ["--json"], {
    files: {
      "p.md": plan(
        ["|  | pending | no |"],
        ["Owner thread: t-1"],
        "| First | State | Needs owner |",
        "| --- | --- | --- |",
      ),
    },
  }),
  {
    name: "item legacy empty first cell json",
    args: ["p.md", "i-e3b0c442", "--json"],
    files: {
      "p.md": plan(
        ["|  | pending | no |"],
        ["Owner thread: t-1"],
        "| First | State | Needs owner |",
        "| --- | --- | --- |",
      ),
    },
  },
  ready("--full defers", ["--full"], { defers: true }),
  ready("--skip defers", ["--skip", "a"], { defers: true }),
  ready("repeated --json is idempotent", ["--json", "--json"]),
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
  added("a blocked state outside a checkout", [
    "Fresh work",
    "--new",
    "--state",
    "blocked",
    ...NOW,
  ]),
  added("generated-looking title is refused", ["i-0123abcd", "--new", ...NOW]),
  added("missing --new still adds a title", ["Brand new thing", ...NOW]),
];

await runCases(cases);

await test("item ready on thousands of independent rows stays linear", { timeout: 20000 }, () => {
  // timeout-contract: assert the ready scan completes within this scaling bound
  const dir = mkdtempSync(join(tmpdir(), "item-ready-big-"));
  try {
    writeFileSync(
      join(dir, "p.md"),
      plan(Array.from({ length: 10000 }, (_, i) => row(`r${i}`, `Task ${i}`))),
    );
    const env = {
      cwd: dir,
      assetsPath: join(dir, "assets.yaml"),
      home: dir,
      repoRoot: dir,
      env: {},
    };
    const started = process.cpuUsage();
    const res = runPlansItem(["ready", "p.md"], env);
    const used = process.cpuUsage(started);
    assert.equal(res.status, "handled");
    assert.ok((used.user + used.system) / 1e6 < 3, `${used.user + used.system} us`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("item ready on 2400 rows with 1 item pause stays linear", { timeout: 10000 }, () => {
  // timeout-contract: assert the ready scan completes within this scaling bound
  const dir = mkdtempSync(join(tmpdir(), "item-ready-paused-big-"));
  try {
    writeFileSync(
      join(dir, "p.md"),
      plan(
        Array.from({ length: 2400 }, (_, i) => row(`r${i}`, `Task ${i}`)),
        ["Owner thread: t-1", '<!-- orch:paused {"item r0": "waiting"} -->'],
      ),
    );
    const env = {
      cwd: dir,
      assetsPath: join(dir, "assets.yaml"),
      home: dir,
      repoRoot: dir,
      env: {},
    };
    const started = process.cpuUsage();
    const res = runPlansItem(["ready", "p.md"], env);
    const used = process.cpuUsage(started);
    assert.equal(res.status, "handled");
    assert.ok((used.user + used.system) / 1e6 < 1, `${used.user + used.system} us`);
    assert.ok(res.stdout.includes("hold item p/r0 until the owner resumes it"));
    assert.ok(!res.stdout.includes("ready: r0 "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
