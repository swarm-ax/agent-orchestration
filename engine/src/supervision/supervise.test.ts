// The multi-dir fleet supervisor (#615 S3b): every configured plans dir through the plan index,
// one evaluate() per dir under an operator turn, the S2a claim state and outbox, the observer
// cursor, and `tick` delegating to it while preferences.fleet.supervisor is on.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runLocalTick } from "./run.ts";
import { runFleetTick, type FleetOptions, type FleetResult } from "./supervise.ts";
import { acquireTurn } from "./turn.ts";

const T0 = "2026-12-21T10:00:00Z";

function plan(slug: string, owner: string | null, items: [string, string][], repo?: string) {
  return [
    `# ${slug}`,
    "",
    "## Current state",
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`]),
    ...(repo === undefined ? [] : [`- Repo: ${repo}`]),
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    ...items.map(([id, thread]) => `| ${id} | ${id} | in progress | no | ${thread} |`),
    "",
  ].join("\n");
}

const done = (id: string) => ({
  id,
  status: "idle",
  last_run_outcome: "completed",
  last_activity_at: "2026-12-21T09:55:00Z",
});
const failed = (id: string) => ({ ...done(id), last_run_outcome: "failed" });

interface Fleet {
  root: string;
  dirs: string[];
  options(now: string, extra?: Partial<FleetOptions>): FleetOptions;
  snapshot(dir: string, threads: object[]): void;
  /** Supervise `dirs`, in this order. */
  list(dirs: string[]): void;
  done(): void;
}

const listed = (dirs: string[]) =>
  `  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n${dirs.map((dir) => `      - ${dir}\n`).join("")}`;

function fleet(count = 2, fleetYaml?: string, sources = "local"): Fleet {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-fleet-"));
  const dirs = Array.from({ length: count }, (_, index) => join(root, `plans-${index}`));
  for (const dir of dirs) mkdirSync(dir);
  const write = (settings: string) =>
    writeFileSync(
      join(root, "assets.yaml"),
      `preferences:\n  tick:\n    sources: ${sources}\n${settings}`,
    );
  write(fleetYaml ?? listed(dirs));
  return {
    root,
    dirs,
    options: (now, extra = {}) => ({
      assets: join(root, "assets.yaml"),
      now,
      env: { HOME: root },
      home: root,
      ...extra,
    }),
    snapshot: (dir, threads) =>
      writeFileSync(join(dir, ".conversations.snapshot.json"), JSON.stringify({ threads })),
    list: (order) => write(listed(order)),
    done: () => rmSync(root, { recursive: true }),
  };
}

function fleetOk(result: FleetResult): Extract<FleetResult, { status: "fleet" }> {
  if (result.status !== "fleet") assert.fail(JSON.stringify(result));
  return result;
}

const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const resource = (dir: string) => `fleet-supervisor:${sha256(realpathSync(dir)).slice(0, 16)}`;
const turnFile = (f: Fleet, dir: string, suffix: string) =>
  join(f.root, "operator-turns", `${sha256(resource(dir)).slice(0, 32)}${suffix}`);

/** A turn on `dir` held by `human` from T0 until T0 + 15 minutes. */
function hold(f: Fleet, dir: string): void {
  const held = acquireTurn({
    dir: join(f.root, "operator-turns"),
    resource: resource(dir),
    owner: "human",
    operation: "repair",
    ttlSeconds: 900,
    fingerprint: null,
    nowMs: Date.parse(T0),
  });
  assert.ok("turn" in held);
}

const audited = (f: Fleet, dir: string): string[] =>
  readFileSync(turnFile(f, dir, ".audit.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((row) => (JSON.parse(row) as { event: string }).event);

/** Every file in the plans dirs by inode, mtime and content, so a rewrite or a new file shows. */
function supervised(dirs: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const dir of dirs)
    for (const name of readdirSync(dir).sort()) {
      const info = statSync(join(dir, name), { bigint: true });
      const text = readFileSync(join(dir, name), "utf8");
      files.set(join(dir, name), `${info.ino}:${info.mtimeNs}:${text}`);
    }
  return files;
}

void test("two dirs, two owners: each crossing reaches only its plan's owner, as S2a's tick would", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]], "o/alpha"));
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]], "o/beta"));
    f.snapshot(a, [done("worker-1")]);
    f.snapshot(b, [failed("worker-2")]);
    const copy = join(f.root, "copy");
    cpSync(a, copy, { recursive: true });
    const result = fleetOk(runFleetTick(f.options(T0), "tick"));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.envelopes.map((envelope) => [envelope.recipient, envelope.plans]),
      [
        ["owner-a", ["alpha"]],
        ["owner-b", ["beta"]],
      ],
    );
    assert.deepEqual(result.stats, { dirs: 2, plans: 2, read: 2, parsed: 2 });
    const s2a = runLocalTick({ ...f.options(T0), plansDir: copy });
    if (s2a.status !== "ok") assert.fail(JSON.stringify(s2a));
    assert.deepEqual(result.envelopes[0], s2a.envelopes[0], "the same envelope as S2a's tick");
    const state = (dir: string) =>
      JSON.parse(readFileSync(join(dir, ".conversations.local.json"), "utf8")) as object;
    assert.deepEqual(state(a), state(copy), "the same claim state as S2a's tick");
    for (const dir of f.dirs) {
      assert.ok(existsSync(join(dir, ".supervision.index.json")));
      assert.ok(existsSync(join(dir, ".supervision.cursor.json")));
      assert.equal(
        readFileSync(join(dir, ".supervision.envelopes.jsonl"), "utf8").split("\n").length,
        2,
      );
    }
    const turns = readdirSync(join(f.root, "operator-turns")).filter((name) =>
      name.endsWith(".json"),
    );
    assert.deepEqual(turns, [], "every turn is released");
  } finally {
    f.done();
  }
});

void test("a quiet hour: after one settle pass for an edit, 12 ticks rewrite no supervised file", () => {
  const f = fleet();
  try {
    const [a = ""] = f.dirs;
    const alpha = join(a, "alpha.md");
    writeFileSync(alpha, plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    assert.equal(fleetOk(runFleetTick(f.options(T0), "tick")).envelopes.length, 1);
    // An edit that keeps the plan's items, aged 3 s with utimes instead of a sleep: past the
    // index's 2 s racy window, so the next pass need not read the plan again to trust its stamp.
    writeFileSync(alpha, plan("alpha", "owner-a", [["I1", "worker-1"]]) + "\n");
    const aged = new Date(Date.now() - 3000);
    utimesSync(alpha, aged, aged);
    const index = join(a, ".supervision.index.json");
    const stale = statSync(index, { bigint: true }).ino;
    // The settle pass: the index takes the edited plan's new stamp once, by design (the
    // racy-timestamp rewrite); nothing else is written and nobody is woken.
    const settle = fleetOk(runFleetTick(f.options(at(1)), "tick"));
    assert.deepEqual([settle.envelopes, settle.errors, settle.stats.read], [[], [], 1]);
    assert.notEqual(statSync(index, { bigint: true }).ino, stale, "the index settles once");
    const before = supervised(f.dirs);
    assert.deepEqual(
      [...before.keys()].filter((path) => path.startsWith(a + "/")),
      [
        ".conversations.local.json",
        ".conversations.snapshot.json",
        ".supervision.cursor.json",
        ".supervision.envelopes.jsonl",
        ".supervision.index.json",
        "alpha.md",
      ].map((name) => join(a, name)),
    );
    for (let tick = 1; tick <= 12; tick += 1) {
      const quiet = fleetOk(runFleetTick(f.options(at(1 + tick * 5)), "tick"));
      assert.deepEqual([quiet.envelopes, quiet.errors, quiet.notes], [[], [], []]);
      assert.deepEqual([quiet.stats.read, quiet.stats.parsed], [0, 0]);
      // The operator turn's lease and SQLite lock under operator-turns/ change on every tick by
      // design, so only the supervised state is held still: no envelope, outbox, cursor,
      // snapshot, claim state or plan index rewrite, and no new file.
      assert.deepEqual(supervised(f.dirs), before, `quiet tick ${tick}`);
    }
  } finally {
    f.done();
  }
});

void test("an ownerless plan is claimed but wakes nobody; an unparsed plan is a note on every tick", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "orphan.md"), plan("orphan", null, [["I1", "worker-1"]]));
    writeFileSync(join(a, "broken.md"), "## Current state\n\n| a | b |\n| --- |\n| 1 | 2 | 3 |\n");
    f.snapshot(a, [done("worker-1")]);
    for (const now of [T0, at(5)]) {
      const result = fleetOk(runFleetTick(f.options(now), "tick"));
      assert.deepEqual(result.envelopes, [], "no recipient: null envelope");
      assert.equal(result.notes.filter((note) => note.includes("broken.md")).length, 1);
    }
    const cursor = JSON.parse(readFileSync(join(a, ".supervision.cursor.json"), "utf8")) as {
      keys: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(cursor.keys).sort(), [
      '["broken",null,null]',
      '["orphan","I1","worker-1"]',
    ]);
    const state = JSON.parse(readFileSync(join(a, ".conversations.local.json"), "utf8")) as {
      days: Record<string, string>;
      fallback?: string;
    };
    assert.equal(Object.keys(state.days).length, 1, "the claim is kept, as Python keeps it");
    assert.equal(state.fallback, "llm");
  } finally {
    f.done();
  }
});

void test("a missing plans dir is a note; the other dirs still run", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    rmSync(a, { recursive: true });
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(b, [failed("worker-2")]);
    const result = fleetOk(runFleetTick(f.options(T0), "tick"));
    assert.deepEqual(
      result.notes.filter((note) => !note.startsWith("rebuilt the plan index")),
      [
        `plans dir ${a} does not exist; create it or remove it from preferences.fleet.supervisor_plans_dirs`,
        `${b}: delivery-command-missing: 1 envelope(s) wait in .supervision.envelopes.jsonl; set preferences.supervision.delivery_command`,
      ],
    );
    assert.equal(result.envelopes.length, 1);
    assert.equal(result.stats.dirs, 1);
  } finally {
    f.done();
  }
});

void test("a plans dir that fails is one error naming it; the dirs after it still run", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    writeFileSync(join(f.root, "file"), "");
    const under = join(f.root, "file", "plans");
    f.list([under, a, b]);
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    const cursor = join(a, ".supervision.cursor.json");
    symlinkSync(join(f.root, "elsewhere.json"), cursor);
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(b, [failed("worker-2")]);
    const result = fleetOk(runFleetTick(f.options(T0), "tick"));
    assert.deepEqual(result.errors, [
      `${under}: restore access to it and its supervisor files, or remove it from preferences.fleet.supervisor_plans_dirs (ENOTDIR)`,
      `${a}: ${cursor} is not a regular file; remove it`,
    ]);
    assert.deepEqual(
      result.envelopes.map((envelope) => envelope.recipient),
      ["owner-a", "owner-b"],
      "a's claims were recorded before its cursor failed",
    );
    assert.equal(existsSync(join(f.root, "elsewhere.json")), false, "the link is never followed");
    assert.ok(existsSync(join(b, ".supervision.cursor.json")));
  } finally {
    f.done();
  }
});

void test("a linked Python claim state is that dir's error: its claimed notice is not sent again", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    assert.equal(fleetOk(runFleetTick(f.options(T0), "tick")).envelopes.length, 1);
    // Today's claim now lives only in Python's state, a link to a file shared with orch.py tick.
    const shared = join(f.root, "shared.tick.json");
    renameSync(join(a, ".conversations.local.json"), shared);
    symlinkSync(shared, join(a, ".conversations.tick.json"));
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(b, [failed("worker-2")]);
    const result = fleetOk(runFleetTick(f.options(at(5)), "tick"));
    assert.deepEqual(result.errors, [
      `${a}: restore access to valid plan and conversation tick state`,
    ]);
    assert.deepEqual(
      result.envelopes.map((envelope) => envelope.recipient),
      ["owner-b"],
      "a's notice, claimed today, is not sent again",
    );
    assert.equal(existsSync(join(a, ".conversations.local.json")), false, "nothing claimed in a");
  } finally {
    f.done();
  }
});

void test("a dir that fails twice reports its first failure only", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    writeFileSync(join(a, ".conversations.snapshot.json"), "{");
    // The failed turn's release then cannot append its audit row.
    mkdirSync(turnFile(f, a, ".audit.jsonl"), { recursive: true });
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(b, [failed("worker-2")]);
    const result = fleetOk(runFleetTick(f.options(T0), "tick"));
    assert.deepEqual(result.errors, [`${a}: provide readable conversation snapshot JSON`]);
    assert.deepEqual(
      result.envelopes.map((envelope) => envelope.recipient),
      ["owner-b"],
    );
  } finally {
    f.done();
  }
});

void test("the same plans dir through a symlink runs once", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    const alias = join(f.root, "alias");
    symlinkSync(a, alias);
    f.list([a, alias]);
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    const result = fleetOk(runFleetTick(f.options(T0), "tick"));
    assert.equal(result.envelopes.length, 1);
    assert.equal(result.stats.dirs, 1);
  } finally {
    f.done();
  }
});

void test("the clock moving back more than 5 minutes skips the dir and writes nothing", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    fleetOk(runFleetTick(f.options(T0), "tick"));
    writeFileSync(join(a, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(a, [done("worker-1"), failed("worker-2")]);
    const state = readFileSync(join(a, ".conversations.local.json"), "utf8");
    const back = fleetOk(runFleetTick(f.options("2026-12-21T09:54:00Z"), "tick"));
    assert.deepEqual(back.envelopes, []);
    assert.deepEqual(back.notes, [
      "clock moved back from 2026-12-21T10:00:00+00:00; skipping until it catches up",
    ]);
    assert.equal(readFileSync(join(a, ".conversations.local.json"), "utf8"), state);
    const yesterday = fleetOk(runFleetTick(f.options("2026-12-20T23:59:00Z"), "tick"));
    assert.deepEqual(yesterday.envelopes, [], "no re-claim across the day boundary");
    const within = fleetOk(runFleetTick(f.options("2026-12-21T09:56:00Z"), "tick"));
    assert.deepEqual(
      within.envelopes.map((envelope) => envelope.recipient),
      ["owner-b"],
      "up to 5 minutes back is tolerated",
    );
  } finally {
    f.done();
  }
});

void test("a live turn held elsewhere skips the dir with a holder note; an expired one is taken over", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    hold(f, a);
    const skipped = fleetOk(runFleetTick(f.options(at(1)), "tick"));
    assert.deepEqual(skipped.envelopes, []);
    assert.deepEqual(skipped.notes, [
      `skipped; supervisor turn for ${a} held by human until 2026-12-21T10:15:00+00:00`,
    ]);
    assert.equal(existsSync(join(a, ".conversations.local.json")), false);
    const later = fleetOk(runFleetTick(f.options(at(16)), "tick"));
    assert.equal(later.envelopes.length, 1, "the next run after the TTL takes over");
  } finally {
    f.done();
  }
});

void test("a run that outlasts its turn's TTL leaves the lease to the next run, with a note", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    const lease = turnFile(f, a, ".json");
    // Recording the claims takes 16 minutes of wall time, past the turn's TTL; --now is fixed.
    const clock = (): number =>
      existsSync(join(a, ".conversations.local.json")) ? 16 * 60_000 : 0;
    const slow = fleetOk(runFleetTick(f.options(T0, { clock }), "tick"));
    assert.equal(slow.envelopes.length, 1, "the run's work still counts");
    assert.deepEqual(slow.errors, []);
    const expired = slow.notes.filter((note) =>
      note.includes("before it was released; the next run takes it over"),
    );
    assert.equal(expired.length, 1, slow.notes.join("\n"));
    assert.ok(existsSync(lease), "the expired lease stays for the next run");
    const next = fleetOk(runFleetTick(f.options(at(17)), "tick"));
    assert.deepEqual(next.errors, []);
    assert.deepEqual(audited(f, a), ["expired-recovered"]);
  } finally {
    f.done();
  }
});

void test("time spent on the earlier dirs counts when the next dir's turn is taken", () => {
  const f = fleet();
  try {
    const [a = "", b = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    writeFileSync(join(b, "beta.md"), plan("beta", "owner-b", [["I2", "worker-2"]]));
    f.snapshot(b, [failed("worker-2")]);
    hold(f, b);
    // Dir a takes 16 minutes of wall time, so b's turn, held until 10:15, has expired by then.
    const clock = (): number =>
      existsSync(join(a, ".conversations.local.json")) ? 16 * 60_000 : 0;
    const result = fleetOk(runFleetTick(f.options(T0, { clock }), "tick"));
    assert.deepEqual(
      result.envelopes.map((envelope) => envelope.recipient),
      ["owner-a", "owner-b"],
    );
    assert.deepEqual(audited(f, b), ["expired-recovered"]);
  } finally {
    f.done();
  }
});

void test("--rebuild-index parses every plan again", () => {
  const f = fleet(1);
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(a, [done("worker-1")]);
    fleetOk(runFleetTick(f.options(T0), "supervise"));
    fleetOk(runFleetTick(f.options(at(1)), "supervise"));
    const warm = fleetOk(runFleetTick(f.options(at(2)), "supervise"));
    assert.equal(warm.stats.parsed, 0);
    const rebuilt = fleetOk(runFleetTick(f.options(at(3), { rebuildIndex: true }), "supervise"));
    assert.equal(rebuilt.stats.parsed, 1);
  } finally {
    f.done();
  }
});

void test("off by default: tick is S2a's per-dir tick and supervise only notes it", () => {
  const f = fleet(1, "");
  try {
    const plans = join(f.root, "plans");
    mkdirSync(plans);
    writeFileSync(join(plans, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    f.snapshot(plans, [done("worker-1")]);
    const off = runFleetTick(f.options(T0), "supervise");
    assert.deepEqual(off, {
      status: "skipped",
      notes: ["fleet supervisor is off; use orch.py board --json --exceptions or per-plan tick"],
    });
    assert.equal(existsSync(join(plans, ".conversations.local.json")), false);
    const tick = runFleetTick(f.options(T0), "tick");
    assert.equal(tick.status, "ok", "S2a's result");
    assert.equal(existsSync(join(plans, ".supervision.index.json")), false, "no index");
    assert.equal(existsSync(join(f.root, "operator-turns")), false, "no turn");
  } finally {
    f.done();
  }
});

void test("kill switches act before any read; a bad AO_FLEET_SUPERVISOR exits 1 with its repair", () => {
  const f = fleet(1);
  try {
    const missing = { ...f.options(T0), assets: join(f.root, "absent.yaml") };
    assert.deepEqual(runFleetTick({ ...missing, env: { AO_SUPERVISION: "0" } }, "tick"), {
      status: "disabled",
    });
    const off = runFleetTick({ ...missing, env: { AO_FLEET_SUPERVISOR: "off" } }, "supervise");
    assert.equal(off.status, "skipped");
    writeFileSync(join(f.root, "broken.yaml"), new Uint8Array([0xff, 0xfe]));
    const bad = { AO_FLEET_SUPERVISOR: "bogus" };
    for (const assets of [join(f.root, "assets.yaml"), join(f.root, "broken.yaml")])
      for (const verb of ["tick", "supervise"] as const)
        assert.deepEqual(
          runFleetTick({ ...f.options(T0), assets, env: bad }, verb),
          { status: "error", action: "set AO_FLEET_SUPERVISOR to on or off", exit: 1 },
          `${verb} with ${assets}: checked before assets.yaml is read`,
        );
    assert.deepEqual(readdirSync(f.dirs[0] ?? ""), []);
  } finally {
    f.done();
  }
});

void test("tick.sources llm skips the supervisor with S2a's note", () => {
  const f = fleet(1, undefined, "llm");
  try {
    const result = runFleetTick(f.options(T0), "tick");
    assert.deepEqual(result, {
      status: "skipped",
      notes: ["tick.sources is llm; set preferences.tick.sources to local or auto to run it"],
    });
  } finally {
    f.done();
  }
});

void test("--snapshot needs --plans-dir once several plans dirs are supervised", () => {
  const f = fleet();
  try {
    const result = runFleetTick(f.options(T0, { snapshot: join(f.root, "s.json") }), "tick");
    assert.deepEqual(result, {
      status: "error",
      action: "pass --plans-dir with --snapshot; the fleet supervisor watches several plans dirs",
    });
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    writeFileSync(join(f.root, "s.json"), JSON.stringify({ threads: [done("worker-1")] }));
    const one = fleetOk(
      runFleetTick(f.options(T0, { snapshot: join(f.root, "s.json"), plansDir: a }), "tick"),
    );
    assert.equal(one.envelopes.length, 1);
    assert.equal(one.stats.dirs, 1);
  } finally {
    f.done();
  }
});
