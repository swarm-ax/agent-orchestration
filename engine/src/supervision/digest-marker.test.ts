// The digest read mark `.supervision.digest-read.json`, one test per row of the #1546 case table
// (#615): the mark, the cursor, the snapshot and the read mode against what the digest lists, its
// cursor_reset and notes, and what the mark holds afterwards. The mark never passes an exception
// the digest did not list; a read that cannot see the exceptions, or a drill, writes nothing; an
// unreadable mark always says so; and without a stored cursor the mark is kept as it is.
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDigestCli } from "./entry.ts";

const NOW = "2026-12-21T10:00:00Z";
const E = "0123456789abcdef";
const F = "fedcba9876543210";
const MARK = ".supervision.digest-read.json";
const CURSOR = ".supervision.cursor.json";
const SNAPSHOT = ".conversations.snapshot.json";
const RESET_NOTE = "every exception shows as new";
const PLAN =
  "# p\n\n## Current state\n\n- Owner thread: coord-a\n- Repo: acme/web\n\n### Items\n" +
  "| ID | Item | State | Needs owner | Threads |\n| --- | --- | --- | --- | --- |\n" +
  "| I1 | work | in progress | no | worker-1 |\n";
const FAILED = {
  id: "worker-1",
  status: "idle",
  last_run_outcome: "failed",
  last_activity_at: "2026-12-21T09:55:00Z",
};

const mark = (epoch: string, base: number, seen: number) =>
  JSON.stringify({ v: 1, epoch, base, seen });
const cursorOf = (epoch: string) =>
  JSON.stringify({ v: 1, epoch, cursor: 1, keys: { '["p","I1","worker-1"]': ["failed", 1, NOW] } });
const snapshotOf = (threads: object[], observedAt = NOW) =>
  JSON.stringify({ threads, observed_at: observedAt });

interface Case {
  row: string;
  /** The mark before the read (default `{E, 0, 0}`); null is no file. */
  mark?: string | null;
  /** The mark is a symlink to a file holding `mark`. */
  link?: true;
  /** The cursor file (default epoch E, `failed` numbered 1); null is no file. */
  cursor?: string | null;
  /** The snapshot file (default: worker-1 failed, observed now); null is no file. */
  snapshot?: string | null;
  args?: string[];
  /** Each listed item as `kind:new`, on every run. */
  listed: string[];
  reset: boolean;
  /** Text each run's stderr includes; empty means no mark or cursor note at all. */
  notes: string[];
  /** The mark after the runs: `[epoch, base, seen]`, `kept` (the same bytes), or null (no file). */
  after: [string, number, number] | "kept" | null;
  /** Reads in a row that must answer alike. */
  runs?: number;
  /** After the snapshot and the cursor are restored, whether `failed` is new. */
  restored?: boolean;
}

const CASES: Case[] = [
  {
    row: "M1 absent",
    mark: null,
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: [E, 0, 1],
  },
  {
    row: "M2 same epoch, nothing seen",
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: [E, 0, 1],
  },
  {
    row: "M3 same epoch, seen",
    mark: mark(E, 0, 1),
    listed: ["failed:false"],
    reset: false,
    notes: [],
    after: [E, 1, 1],
  },
  {
    row: "M4 another epoch",
    mark: mark(F, 0, 1),
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M5 null (F4)",
    mark: "null",
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M6 another version",
    mark: JSON.stringify({ v: 2, epoch: E, base: 0, seen: 1 }),
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M7 no version",
    mark: JSON.stringify({ epoch: E, base: 0, seen: 1 }),
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M8 corrupt JSON",
    mark: "{",
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M9 oversized",
    mark: mark(E, 0, 1) + " ".repeat(5000),
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [E, 0, 1],
  },
  {
    row: "M10 symlink",
    mark: mark(E, 0, 1),
    link: true,
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE, "could not write the digest read mark"],
    after: "kept",
  },
  {
    row: "C1 stored cursor",
    mark: mark(E, 0, 1),
    runs: 2,
    listed: ["failed:false"],
    reset: false,
    notes: [],
    after: [E, 1, 1],
  },
  {
    row: "C2 absent cursor (F5)",
    mark: mark(E, 0, 1),
    cursor: null,
    runs: 2,
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: "kept",
    restored: false,
  },
  {
    row: "C2b absent cursor, no mark",
    mark: null,
    cursor: null,
    runs: 2,
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: null,
  },
  {
    row: "C3 corrupt cursor",
    mark: mark(E, 0, 1),
    cursor: "{",
    runs: 2,
    listed: ["failed:true"],
    reset: true,
    notes: ["reset the observer cursor"],
    after: "kept",
    restored: false,
  },
  {
    row: "C4 cursor epoch changed",
    mark: mark(E, 0, 1),
    cursor: cursorOf(F),
    listed: ["failed:true"],
    reset: true,
    notes: [RESET_NOTE],
    after: [F, 0, 1],
  },
  {
    row: "C5 absent cursor, null mark",
    mark: "null",
    cursor: null,
    runs: 2,
    listed: ["failed:true"],
    reset: false,
    notes: [RESET_NOTE],
    after: "kept",
  },
  {
    row: "S1 readable snapshot",
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: [E, 0, 1],
  },
  {
    row: "S2 absent snapshot (F3)",
    snapshot: null,
    listed: [],
    reset: false,
    notes: [],
    after: "kept",
    restored: true,
  },
  {
    row: "S2b absent snapshot, no mark",
    mark: null,
    snapshot: null,
    listed: [],
    reset: false,
    notes: [],
    after: null,
  },
  {
    row: "S3 invalid snapshot",
    snapshot: "{not json",
    listed: ["snapshot-stale:true"],
    reset: false,
    notes: ["could not read the conversation snapshot"],
    after: "kept",
    restored: true,
  },
  {
    row: "S4 stale snapshot",
    snapshot: snapshotOf([FAILED], "2026-12-21T09:00:00Z"),
    listed: ["failed:true", "snapshot-stale:true"],
    reset: false,
    notes: [],
    after: "kept",
    restored: true,
  },
  {
    row: "S5 only row broken (F3)",
    snapshot: snapshotOf([{ ...FAILED, status: "broken" }]),
    listed: [],
    reset: false,
    notes: ["skipped 1 invalid snapshot row"],
    after: "kept",
    restored: true,
  },
  {
    row: "S6 thread changed since the tick",
    snapshot: snapshotOf([{ ...FAILED, last_run_outcome: "cancelled" }]),
    listed: ["cancelled:true"],
    reset: false,
    notes: [],
    after: "kept",
  },
  { row: "R1 plain", listed: ["failed:true"], reset: false, notes: [], after: [E, 0, 1] },
  {
    row: "R2 --after 0",
    args: ["--after", "0"],
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: "kept",
  },
  {
    row: "R3 --repo",
    args: ["--repo", "acme/web"],
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: "kept",
  },
  {
    row: "R4 --full",
    args: ["--full"],
    listed: ["failed:true"],
    reset: false,
    notes: [],
    after: [E, 0, 1],
  },
  {
    row: "R5 --full --after 1",
    args: ["--full", "--after", "1"],
    listed: [],
    reset: false,
    notes: [],
    after: "kept",
  },
];

function fixture(c: Case) {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-mark-"));
  const plans = join(root, "plans");
  mkdirSync(plans);
  const assets = join(root, "assets.yaml");
  writeFileSync(
    assets,
    "preferences:\n  tick:\n    sources: local\n  fleet:\n    supervisor: on\n",
  );
  writeFileSync(join(plans, "p.md"), PLAN);
  const put = (name: string, text: string | null) =>
    text === null
      ? rmSync(join(plans, name), { force: true })
      : writeFileSync(join(plans, name), text);
  put(SNAPSHOT, c.snapshot === undefined ? snapshotOf([FAILED]) : c.snapshot);
  put(CURSOR, c.cursor === undefined ? cursorOf(E) : c.cursor);
  const stored = c.mark === undefined ? mark(E, 0, 0) : c.mark;
  if (c.link === true && stored !== null) {
    writeFileSync(join(root, "target.json"), stored);
    symlinkSync(join(root, "target.json"), join(plans, MARK));
  } else put(MARK, stored);
  function run(args: readonly string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = runDigestCli(
      ["--assets", assets, "--now", NOW, ...args],
      { HOME: root },
      (stream, text) => (stream === "stdout" ? out : err).push(text),
    );
    const doc = JSON.parse(out.join("")) as {
      cursor_reset: boolean;
      items: { kind: string; new: boolean }[];
    };
    return { code, doc, err: err.join("") };
  }
  return { plans, put, run, stored };
}

for (const c of CASES)
  void test(`digest read mark ${c.row}`, () => {
    const home = fixture(c);
    for (let index = 1; index <= (c.runs ?? 1); index++) {
      const read = home.run(c.args ?? []);
      const at = `${c.row}, run ${index}: ${read.err}`;
      assert.equal(read.code, 0, at);
      assert.deepEqual(
        read.doc.items.map((item) => `${item.kind}:${item.new}`).sort(),
        c.listed,
        at,
      );
      assert.equal(read.doc.cursor_reset, c.reset, at);
      for (const note of c.notes) assert.ok(read.err.includes(note), `${at}: no ${note}`);
      if (c.notes.length === 0)
        assert.ok(!read.err.includes(RESET_NOTE) && !read.err.includes("observer cursor"), at);
    }
    const path = join(home.plans, MARK);
    if (c.after === "kept") assert.equal(readFileSync(path, "utf8"), home.stored, c.row);
    else if (c.after === null) assert.ok(!existsSync(path), c.row);
    else {
      const [epoch, base, seen] = c.after;
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { v: 1, epoch, base, seen }, c.row);
    }
    if (c.link === true) assert.ok(lstatSync(path).isSymbolicLink(), `${c.row}: the link stays`);
    if (c.restored === undefined) return;
    home.put(SNAPSHOT, snapshotOf([FAILED]));
    home.put(CURSOR, cursorOf(E));
    const failed = home.run([]).doc.items.find((item) => item.kind === "failed");
    assert.equal(failed?.new, c.restored, `${c.row}: after the restore`);
  });
