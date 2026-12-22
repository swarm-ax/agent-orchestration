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

void test("--repo filters the items; the digest is the same bytes for the same files", () => {
  const home = fleet();
  writeFileSync(join(home.plans, "a.md"), plan("a", "coord-a", ["worker-1"], "acme/api"));
  writeFileSync(join(home.plans, "b.md"), plan("b", "coord-b", ["worker-2"], "acme/web"));
  home.snapshot(["worker-1", "worker-2"].map(failed));
  const api = home.run(["--repo", "Acme/API"]);
  assert.deepEqual(
    api.doc.items.map((item) => item.plan),
    ["a"],
  );
  assert.equal(home.run().out, home.run().out);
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
