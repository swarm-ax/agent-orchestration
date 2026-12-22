// `supervise digest` (#615 S3c): kill switches before any read, the per-plan route when the fleet
// supervisor is off, rows from plans, snapshot, claims and cursor, the read mark that never skips
// an omitted new exception, and the cursor, unparsed and reset signals shown on every read.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDigestCli } from "./entry.ts";

const NOW = "2026-12-21T10:00:00Z";
const MARK = ".supervision.digest-read.json";

interface Item {
  rank: number;
  kind: string;
  new: boolean;
  thread: string | null;
  plan: string | null;
  since: string | null;
  dir?: string;
  action: string;
}
interface Doc {
  cursor: number;
  cursor_reset: boolean;
  cursor_truncated: boolean;
  items: Item[];
  omitted: { count: number; new: number };
  totals: { new: number };
}

function plan(slug: string, owner: string | null, threads: string[], repo = "acme/web"): string {
  return [
    `# ${slug}`,
    "",
    "## Current state",
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`]),
    `- Repo: ${repo}`,
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- |",
    ...threads.map((thread, index) => `| I${index + 1} | work | in progress | no | ${thread} | |`),
    "",
  ].join("\n");
}

const failed = (id: string) => ({
  id,
  status: "idle",
  last_run_outcome: "failed",
  last_activity_at: "2026-12-21T09:55:00Z",
});

function fleet(fleetYaml = "    supervisor: on\n") {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-digest-"));
  const plans = join(root, "plans");
  mkdirSync(plans);
  const assets = join(root, "assets.yaml");
  writeFileSync(assets, `preferences:\n  tick:\n    sources: local\n  fleet:\n${fleetYaml}`);
  const snapshot = (threads: object[], extra: object = { observed_at: NOW }) =>
    writeFileSync(
      join(plans, ".conversations.snapshot.json"),
      JSON.stringify({ threads, ...extra }),
    );
  function run(args: string[] = [], env: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = runDigestCli(
      ["--assets", assets, "--now", NOW, ...args],
      { HOME: root, ...env },
      (stream, text) => (stream === "stdout" ? out : err).push(text),
    );
    const doc = (out.length === 0 ? { items: [] } : JSON.parse(out.join(""))) as Doc;
    return { code, doc, err: err.join(""), out: out.join("") };
  }
  return { root, plans, assets, snapshot, run };
}

function itemOf(doc: Doc, index: number): Item {
  const item = doc.items[index];
  assert.ok(item !== undefined, `item ${index}`);
  return item;
}

const markOf = (dir: string) =>
  JSON.parse(readFileSync(join(dir, MARK), "utf8")) as { base: number; seen: number };

function cursor(dir: string, keys: Record<string, [string, number, string]>, extra: object = {}) {
  const n = Math.max(0, ...Object.values(keys).map((entry) => entry[1]));
  const data = { v: 1, epoch: "0123456789abcdef", cursor: n, ...extra, keys };
  writeFileSync(join(dir, ".supervision.cursor.json"), JSON.stringify(data) + "\n");
}

void test("kill switches answer before any file is read; a bad AO_FLEET_SUPERVISOR exits 1", () => {
  const missing = ["--assets", "/nonexistent/assets.yaml"];
  const write = (sink: string[]) => (_: string, text: string) => void sink.push(text);
  const off: string[] = [];
  assert.equal(runDigestCli(missing, { AO_SUPERVISION: "0" }, write(off)), 0);
  assert.deepEqual(off, ["note: supervision is off (AO_SUPERVISION=0)\n"]);
  const forced: string[] = [];
  assert.equal(runDigestCli(missing, { AO_FLEET_SUPERVISOR: "off" }, write(forced)), 0);
  assert.ok(
    forced
      .join("")
      .startsWith("note: fleet supervisor is off (AO_FLEET_SUPERVISOR=off); use orch.py board"),
  );
  const broken = ["--assets", mkdtempSync(join(tmpdir(), "orch-supervision-digest-"))];
  for (const argv of [missing, broken]) {
    const bogus: string[] = [];
    assert.equal(runDigestCli(argv, { AO_FLEET_SUPERVISOR: "bogus" }, write(bogus)), 1);
    assert.deepEqual(bogus, [
      "error: 1 problem(s); action: set AO_FLEET_SUPERVISOR to on or off\n",
    ]);
  }
});

void test("usage errors exit 2; an unreadable assets file is one error line with exit 0", () => {
  const sink: string[] = [];
  const write = (_: string, text: string) => void sink.push(text);
  for (const argv of [["--after", "x"], ["--after", "-1"], ["--repo"], ["--bogus", "1"]])
    assert.equal(runDigestCli(argv, {}, write), 2, argv.join(" "));
  const env = { HOME: "/nonexistent" };
  const lines: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "orch-supervision-digest-"));
  assert.equal(
    runDigestCli(["--assets", dir], env, (_, text) => void lines.push(text)),
    0,
  );
  assert.equal(lines.length, 1);
  assert.ok((lines[0] ?? "").startsWith("error: 1 problem(s); action: "));
});

void test("a flag that takes a value, then another flag or nothing, is one usage line, exit 2", () => {
  const home = fleet();
  for (const flag of ["--repo", "--after", "--assets", "--now"])
    for (const argv of [
      [flag, "--full"],
      [flag, "--repo", "acme/web"],
      ["--full", flag],
    ]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = runDigestCli(
        ["--assets", home.assets, ...argv],
        { HOME: home.root },
        (stream, text) => (stream === "stdout" ? out : err).push(text),
      );
      assert.equal(code, 2, argv.join(" "));
      assert.deepEqual(out, [], argv.join(" "));
      assert.equal(err.length, 1, argv.join(" "));
      assert.ok((err[0] ?? "").startsWith("usage: supervise digest "), err[0]);
    }
  assert.ok(!existsSync(join(home.plans, MARK)));
});

void test("fleet.supervisor off (the default) names the per-plan route and writes nothing", () => {
  const home = fleet("    supervisor: off\n");
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  const result = home.run();
  assert.equal(result.code, 0);
  assert.equal(result.out, "");
  assert.ok(
    result.err.includes(
      "fleet supervisor is off; use orch.py board --json --exceptions or the per-plan tick",
    ),
  );
  assert.ok(!existsSync(join(home.plans, MARK)));
  assert.ok(!existsSync(join(home.plans, ".supervision.index.json")));
});

void test("a failed thread is one new, deferred item; the read mark makes the next read old", () => {
  const home = fleet();
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  home.snapshot([failed("worker-1")]);
  const cold = home.run();
  assert.equal(cold.code, 0);
  assert.equal(cold.doc.items.length, 1);
  assert.deepEqual(
    { ...itemOf(cold.doc, 0), action: undefined },
    {
      rank: 1,
      kind: "failed",
      new: true,
      deferred: true,
      repo: "acme/web",
      plan: "p",
      item: "I1",
      thread: "worker-1",
      owner: "coord-a",
      since: null,
      action: undefined,
    },
  );
  assert.ok(
    !existsSync(join(home.plans, ".supervision.index.json")),
    "the digest never writes the index",
  );
  assert.ok(!existsSync(join(home.plans, MARK)), "no mark before the tick numbers anything");

  cursor(home.plans, { '["p","I1","worker-1"]': ["failed", 1, "2026-12-21T09:56:00Z"] });
  const first = home.run();
  assert.equal(first.doc.cursor, 1);
  assert.equal(itemOf(first.doc, 0).new, true);
  assert.equal(itemOf(first.doc, 0).since, "2026-12-21T09:56:00Z");
  assert.deepEqual(JSON.parse(readFileSync(join(home.plans, MARK), "utf8")), {
    v: 1,
    epoch: "0123456789abcdef",
    base: 0,
    seen: 1,
  });
  const again = home.run();
  assert.equal(itemOf(again.doc, 0).new, false);
  assert.equal(again.doc.totals.new, 0);
  assert.equal(again.out.length, first.out.length + 1);
});

void test("omitted new exceptions keep the mark below them, so the next read still shows them new", () => {
  const home = fleet("    supervisor: on\n    exception_digest_top_k: 1\n");
  writeFileSync(
    join(home.plans, "p.md"),
    plan("p", "coord-a", ["worker-1", "worker-2", "worker-3"]),
  );
  home.snapshot(["worker-1", "worker-2", "worker-3"].map(failed));
  cursor(home.plans, {
    '["p","I1","worker-1"]': ["failed", 1, "2026-12-21T09:56:00Z"],
    '["p","I2","worker-2"]': ["failed", 2, "2026-12-21T09:57:00Z"],
    '["p","I3","worker-3"]': ["failed", 3, "2026-12-21T09:58:00Z"],
  });
  const first = home.run();
  assert.equal(first.doc.items.length, 1);
  assert.equal(first.doc.omitted.new, 2);
  assert.equal(markOf(home.plans).seen, 1);
  const paged = home.run(["--full", "--after", "1"]);
  assert.deepEqual(
    paged.doc.items.map((item) => item.new),
    [true, true],
  );
  assert.equal(markOf(home.plans).seen, 1, "paging leaves the mark");
  const second = home.run();
  assert.equal(itemOf(second.doc, 0).thread, "worker-2");
  assert.equal(itemOf(second.doc, 0).new, true);
});

void test("an omitted exception that shares a listed one's cursor number holds the mark (case B1)", () => {
  const home = fleet("    supervisor: on\n    exception_digest_top_k: 1\n");
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1", "worker-2"]));
  home.snapshot(["worker-1", "worker-2"].map(failed));
  const keys = {
    '["p","I1","worker-1"]': ["failed", 1, "2026-12-21T09:56:00Z"],
    '["p","I2","worker-2"]': ["failed", 1, "2026-12-21T09:56:00Z"],
  } satisfies Record<string, [string, number, string]>;
  cursor(home.plans, keys, { cursor: 2 });
  const first = home.run();
  assert.equal(first.doc.items.length, 1);
  assert.equal(first.doc.omitted.new, 1);
  assert.equal(markOf(home.plans).seen, 0, "the omitted exception holds the mark below it");
  const paged = home.run(["--full", "--after", "1"]);
  assert.deepEqual(
    paged.doc.items.map((item) => item.new),
    [true],
  );
});

void test("a snapshot whose every row is rejected leaves the mark, beside a listed unparsed plan (case B2)", () => {
  const home = fleet();
  writeFileSync(join(home.root, "bad.md"), plan("bad", "coord-a", ["worker-2"]));
  symlinkSync(join(home.root, "bad.md"), join(home.plans, "bad.md"));
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  home.snapshot([{ ...failed("worker-1"), status: "broken" }]);
  cursor(home.plans, { '["bad",null,null]': ["unparsed", 1, NOW] });
  const read = home.run();
  assert.deepEqual(
    read.doc.items.map((item) => [item.kind, item.plan, item.new]),
    [["unparsed", "bad", true]],
  );
  assert.ok(read.err.includes("skipped 1 invalid snapshot row(s)"), read.err);
  assert.ok(
    !existsSync(join(home.plans, MARK)),
    "a snapshot with no usable row never moves the mark",
  );
  // B2b: a cursor entry the digest no longer lists (the plan parses now) holds the mark below it.
  const fixed = fleet();
  writeFileSync(join(fixed.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  fixed.snapshot([failed("worker-1")]);
  cursor(fixed.plans, { '["p",null,null]': ["unparsed", 1, NOW] });
  assert.equal(itemOf(fixed.run().doc, 0).kind, "failed");
  assert.equal(markOf(fixed.plans).seen, 0);
});

void test("unparsed plans, a full cursor and a restarted cursor show on every read", () => {
  const home = fleet();
  writeFileSync(
    join(home.plans, "bad.md"),
    "# bad\n\n## Current state\n\n| a | b |\n|---|\n| 1 | 2 | 3 |\n",
  );
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  home.snapshot([]);
  cursor(home.plans, { '["p","I1","worker-1"]': ["failed", 4, NOW] }, { truncated: true });
  writeFileSync(
    join(home.plans, MARK),
    JSON.stringify({ v: 1, epoch: "ffffffffffffffff", base: 3, seen: 3 }),
  );
  for (const read of [home.run(), home.run()]) {
    assert.equal(itemOf(read.doc, 0).kind, "unparsed");
    assert.equal(itemOf(read.doc, 0).plan, "bad");
    assert.equal(read.doc.cursor_truncated, true);
    assert.ok(read.err.includes("could not read the Items table"));
    assert.ok(read.err.includes("is full; exceptions without a number show as new"));
  }
  const reset = fleet();
  writeFileSync(join(reset.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  reset.snapshot([failed("worker-1")]);
  cursor(reset.plans, { '["p","I1","worker-1"]': ["failed", 2, NOW] });
  writeFileSync(
    join(reset.plans, MARK),
    JSON.stringify({ v: 1, epoch: "ffffffffffffffff", base: 5, seen: 5 }),
  );
  const read = reset.run();
  assert.equal(read.doc.cursor_reset, true);
  assert.equal(itemOf(read.doc, 0).new, true);
  assert.ok(read.err.includes("from another cursor; every exception shows as new"));
  assert.equal(reset.run().doc.cursor_reset, false);
});

void test("a missing plans dir, an ownerless plan and an unreadable or linked snapshot are rows", () => {
  const home = fleet();
  writeFileSync(
    home.assets,
    `preferences:\n  tick:\n    sources: local\n  fleet:\n    supervisor: on\n    supervisor_plans_dirs: [${home.plans}, ${join(home.root, "gone")}]\n`,
  );
  writeFileSync(join(home.plans, "p.md"), plan("p", null, ["worker-1"]));
  home.snapshot([failed("worker-1")], { observed_at: "2026-12-21T09:00:00Z" });
  const read = home.run();
  assert.deepEqual(
    read.doc.items.map((item) => item.kind),
    ["owner-missing", "snapshot-stale", "repo-unavailable"],
  );
  assert.equal(itemOf(read.doc, 2).dir, "~/gone");
  assert.ok(read.err.includes("plans dir ~/gone is missing or unreadable"));

  const linked = fleet();
  const target = join(linked.root, "elsewhere.json");
  writeFileSync(target, JSON.stringify({ threads: [] }));
  symlinkSync(target, join(linked.plans, ".conversations.snapshot.json"));
  const [row] = linked.run().doc.items;
  assert.ok(row !== undefined);
  assert.equal(row.kind, "snapshot-stale");
  assert.equal(row.action, "provide readable conversation snapshot JSON");
});

const EPOCH = "0123456789abcdef";

void test("--repo and any --after, 0 included, filter or page numbered items and leave the mark", () => {
  const home = fleet();
  writeFileSync(
    join(home.plans, "a.md"),
    plan("a", "coord-a", ["worker-1", "worker-3"], "acme/api"),
  );
  writeFileSync(join(home.plans, "b.md"), plan("b", "coord-b", ["worker-2"], "acme/web"));
  home.snapshot(["worker-1", "worker-2", "worker-3"].map(failed));
  const keys: Record<string, [string, number, string]> = {
    '["a","I1","worker-1"]': ["failed", 1, NOW],
    '["b","I1","worker-2"]': ["failed", 2, NOW],
  };
  cursor(home.plans, keys);
  const drills = [
    ["--repo", "Acme/API"],
    ["--after", "0"],
    ["--full", "--after", "0"],
  ];
  for (const args of drills) {
    const read = home.run(args);
    assert.ok(read.doc.items.length > 0, args.join(" "));
    assert.ok(!existsSync(join(home.plans, MARK)), `${args.join(" ")} leaves the mark alone`);
  }
  assert.deepEqual(
    home.run(["--repo", "Acme/API"]).doc.items.map((item) => item.thread),
    ["worker-1", "worker-3"],
  );
  const plain = home.run();
  assert.deepEqual(
    plain.doc.items.map((item) => [item.thread, item.new]),
    [
      ["worker-1", true],
      ["worker-2", true],
      ["worker-3", true],
    ],
  );
  const stored = readFileSync(join(home.plans, MARK), "utf8");
  cursor(home.plans, { ...keys, '["a","I2","worker-3"]': ["failed", 3, NOW] });
  for (const args of drills) {
    home.run(args);
    assert.equal(readFileSync(join(home.plans, MARK), "utf8"), stored, args.join(" "));
  }
  const next = home.run();
  assert.deepEqual(
    next.doc.items.filter((item) => item.new).map((item) => item.thread),
    ["worker-3"],
  );
  assert.equal(home.run().out, home.run().out);
});

void test("an unreadable or stale snapshot keeps the read mark, so its exceptions stay new", () => {
  const home = fleet();
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  cursor(home.plans, { '["p","I1","worker-1"]': ["failed", 1, NOW] });
  writeFileSync(join(home.plans, ".conversations.snapshot.json"), "{not json");
  assert.equal(itemOf(home.run().doc, 0).kind, "snapshot-stale");
  assert.ok(!existsSync(join(home.plans, MARK)), "an unreadable snapshot never moves the mark");
  home.snapshot([failed("worker-1")], { observed_at: "2026-12-21T09:00:00Z" });
  const stale = home.run();
  assert.ok(stale.doc.items.some((item) => item.kind === "snapshot-stale"));
  assert.ok(!existsSync(join(home.plans, MARK)), "a stale snapshot never moves the mark");
  home.snapshot([failed("worker-1")]);
  const seen = home.run();
  assert.deepEqual(
    seen.doc.items.map((item) => [item.kind, item.new]),
    [["failed", true]],
  );
});

void test("a mark of another version, or none, is unreadable: a note, and every exception is new", () => {
  for (const stored of [
    { v: 2, epoch: EPOCH, base: 1, seen: 1 },
    { epoch: EPOCH, base: 1, seen: 1 },
  ]) {
    const home = fleet();
    writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
    home.snapshot([failed("worker-1")]);
    cursor(home.plans, { '["p","I1","worker-1"]': ["failed", 1, NOW] });
    writeFileSync(join(home.plans, MARK), JSON.stringify(stored));
    const read = home.run();
    assert.equal(itemOf(read.doc, 0).new, true, JSON.stringify(stored));
    assert.equal(read.doc.cursor_reset, true);
    assert.ok(read.err.includes("every exception shows as new"), read.err);
  }
});

void test("a mark from another epoch is a reset with its note even while the cursor is empty", () => {
  const home = fleet();
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  home.snapshot([]);
  cursor(home.plans, {});
  writeFileSync(
    join(home.plans, MARK),
    JSON.stringify({ v: 1, epoch: "ffffffffffffffff", base: 0, seen: 0 }),
  );
  const read = home.run();
  assert.equal(read.doc.cursor_reset, true);
  assert.ok(read.err.includes("from another cursor; every exception shows as new"), read.err);
  assert.equal(markOf(home.plans).seen, 0);
  assert.equal(home.run().doc.cursor_reset, false, "the mark moves to the new epoch");
});

void test("a digest that cannot be written is one error line, exit 0, and leaves the mark", () => {
  const home = fleet();
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", ["worker-1"]));
  home.snapshot([failed("worker-1")]);
  cursor(home.plans, { '["p","I1","worker-1"]': ["failed", 1, NOW] });
  const err: string[] = [];
  const code = runDigestCli(
    ["--assets", home.assets, "--now", NOW],
    { HOME: home.root },
    (stream, text) => {
      if (stream === "stdout") throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      err.push(text);
    },
  );
  assert.equal(code, 0);
  assert.ok(!existsSync(join(home.plans, MARK)), "an undelivered digest never moves the mark");
  const errors = err.filter((line) => line.startsWith("error: "));
  assert.equal(errors.length, 1);
  assert.ok((errors[0] ?? "").includes("EPIPE"), errors[0]);
});

void test("a 90-character --repo pages to the end through the continuation the digest prints", () => {
  const home = fleet("    supervisor: on\n    exception_digest_max_tokens: 500\n");
  const long = `${"o".repeat(39)}/${"r".repeat(50)}`;
  const workers = Array.from({ length: 8 }, (_, index) => `worker-${index + 1}`);
  writeFileSync(join(home.plans, "p.md"), plan("p", "coord-a", workers, long));
  writeFileSync(join(home.plans, "q.md"), plan("q", "coord-b", ["worker-9"], "acme/web"));
  home.snapshot([...workers, "worker-9"].map(failed));
  const threads: string[] = [];
  let args = ["--repo", long.toUpperCase()];
  let pages = 0;
  for (let page = 0; page < 10; page++) {
    pages += 1;
    const { code, doc } = home.run(args);
    assert.equal(code, 0);
    assert.ok(doc.items.length > 0, `page ${page} made no progress`);
    threads.push(...doc.items.map((item) => item.thread ?? ""));
    const words = String((doc as unknown as { action: string }).action).split(" ");
    const at = words.indexOf("--after");
    if (at < 0) break;
    assert.equal(
      words[words.indexOf("--repo") + 1],
      long,
      "the continuation repeats the full name",
    );
    args = ["--full", "--after", words[at + 1] ?? "", "--repo", long];
  }
  assert.ok(pages > 1, "the 500-token budget splits the repository into pages");
  assert.deepEqual(threads.toSorted(), workers.toSorted());
});
