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
  files(): Map<string, string>;
  done(): void;
}

function fleet(count = 2, fleetYaml?: string, sources = "local"): Fleet {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-fleet-"));
  const dirs = Array.from({ length: count }, (_, index) => join(root, `plans-${index}`));
  for (const dir of dirs) mkdirSync(dir);
  const list = dirs.map((dir) => `      - ${dir}`).join("\n");
  const settings =
    fleetYaml ?? `  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n${list}\n`;
  writeFileSync(
    join(root, "assets.yaml"),
    `preferences:\n  tick:\n    sources: ${sources}\n${settings}`,
  );
  const walk = (dir: string, into: Map<string, string>) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, into);
      else into.set(path, `${statSync(path).mtimeMs}:${readFileSync(path, "utf8")}`);
    }
    return into;
  };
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
    files: () => walk(root, new Map()),
    done: () => rmSync(root, { recursive: true }),
  };
}

function fleetOk(result: FleetResult): Extract<FleetResult, { status: "fleet" }> {
  if (result.status !== "fleet") assert.fail(JSON.stringify(result));
  return result;
}

const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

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

void test("a quiet hour: 12 ticks after the first claim write nothing, wake nobody and parse nothing", () => {
  const f = fleet();
  try {
    const [a = ""] = f.dirs;
    writeFileSync(join(a, "alpha.md"), plan("alpha", "owner-a", [["I1", "worker-1"]]));
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(join(a, "alpha.md"), hourAgo, hourAgo);
    f.snapshot(a, [done("worker-1")]);
    assert.equal(fleetOk(runFleetTick(f.options(T0), "tick")).envelopes.length, 1);
    const settledAt = at(1);
    fleetOk(runFleetTick(f.options(settledAt), "tick"));
    const before = f.files();
    for (let tick = 1; tick <= 12; tick += 1) {
      const quiet = fleetOk(runFleetTick(f.options(at(1 + tick * 5)), "tick"));
      assert.deepEqual([quiet.envelopes, quiet.errors, quiet.notes], [[], [], []]);
      assert.equal(quiet.stats.parsed, 0);
    }
    assert.deepEqual(f.files(), before, "no file in the plans dirs or operator-turns changed");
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
      ],
    );
    assert.equal(result.envelopes.length, 1);
    assert.equal(result.stats.dirs, 1);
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
    const both = `  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n      - ${a}\n      - ${alias}\n`;
    writeFileSync(
      join(f.root, "assets.yaml"),
      `preferences:\n  tick:\n    sources: local\n${both}`,
    );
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
    const id = createHash("sha256").update(realpathSync(a)).digest("hex").slice(0, 16);
    const held = acquireTurn({
      dir: join(f.root, "operator-turns"),
      resource: `fleet-supervisor:${id}`,
      owner: "human",
      operation: "repair",
      ttlSeconds: 900,
      fingerprint: null,
      nowMs: Date.parse(T0),
    });
    assert.ok("turn" in held);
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
    const id = createHash("sha256").update(realpathSync(a)).digest("hex").slice(0, 16);
    const stem = createHash("sha256").update(`fleet-supervisor:${id}`).digest("hex").slice(0, 32);
    const lease = join(f.root, "operator-turns", `${stem}.json`);
    let reads = 0;
    // The run itself takes 16 minutes of wall time, past its turn's TTL, though --now is fixed.
    const clock = (): number => (reads++ === 0 ? 0 : 16 * 60_000);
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
    const rows = readFileSync(join(f.root, "operator-turns", `${stem}.audit.jsonl`), "utf8");
    assert.deepEqual(
      rows
        .trimEnd()
        .split("\n")
        .map((row) => (JSON.parse(row) as { event: string }).event),
      ["expired-recovered"],
    );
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
    const bogus = runFleetTick({ ...f.options(T0), env: { AO_FLEET_SUPERVISOR: "bogus" } }, "tick");
    assert.deepEqual(bogus, {
      status: "error",
      action: "set AO_FLEET_SUPERVISOR to on or off",
      exit: 1,
    });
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
