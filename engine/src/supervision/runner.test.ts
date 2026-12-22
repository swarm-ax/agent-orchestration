// The local tick runner: Markdown plans and a snapshot file in, claim state and informational
// envelopes out. readers.test.ts replays the recorded Python fixtures through the same readers.
// Also: quiet ticks write nothing, claims merge by the later day, one tick at a time (lock),
// no write through a symlink, delivery that survives a failed append, the outbox rotation and
// its size setting, a torn outbox tail, and an unwritable plans dir.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { runLocalTick } from "./entry.ts";
import type { ConversationRow, PlanInput, TickOptions, TickResult } from "./entry.ts";

function planMarkdown(plan: PlanInput, extra: readonly string[] = []): string {
  const rows = plan.items.map((item) => {
    const harnesses = item.thread_harnesses ? JSON.stringify(item.thread_harnesses) : "";
    const needs = item.needs ? "yes: decide" : "no";
    return `| ${item.id} | ${item.id} | ${item.state} | ${needs} | ${item.threads.join(", ")} | ${harnesses} |`;
  });
  return [
    `# ${plan.slug}`,
    "",
    "## Current state",
    "",
    ...(plan.owner === null ? [] : [`- Owner thread: ${plan.owner}`, ""]),
    ...extra,
    "### Items",
    "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

interface Home {
  root: string;
  plans: string;
  options(now: string, env?: Record<string, string>): TickOptions;
  snapshot(threads: readonly ConversationRow[], listing?: object): void;
  state(): {
    days: Record<string, string>;
    alerts: unknown[];
    fallback?: string;
    pending?: string[];
  };
  outbox(): unknown[];
}

function home(sources = "local", extra = ""): Home {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-run-"));
  const plans = join(root, "plans");
  mkdirSync(plans);
  writeFileSync(
    join(root, "assets.yaml"),
    `preferences:\n  tick:\n    sources: ${sources}\n    stall_minutes: 60\n${extra}`,
  );
  const snapshotPath = join(plans, ".conversations.snapshot.json");
  return {
    root,
    plans,
    options: (now, env = {}) => ({
      assets: join(root, "assets.yaml"),
      now,
      env: { HOME: root, ...env },
      home: root,
    }),
    snapshot: (threads, listing = {}) =>
      writeFileSync(snapshotPath, JSON.stringify({ threads, listing })),
    state: () =>
      JSON.parse(readFileSync(join(plans, ".conversations.local.json"), "utf8")) as ReturnType<
        Home["state"]
      >,
    outbox: () => {
      const path = join(plans, ".supervision.envelopes.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown);
    },
  };
}

function finished(id: string): ConversationRow {
  return {
    id,
    status: "idle",
    last_run_outcome: "completed",
    last_activity_at: "2026-11-20T20:55:00Z",
  };
}

const SELF_PLAN: PlanInput = {
  slug: "sample",
  owner: "owner-a",
  items: [
    { id: "self", state: "in progress", needs: false, threads: ["owner-a"] },
    { id: "child", state: "in progress", needs: false, threads: ["worker-1"] },
  ],
};

function ok(result: TickResult): Extract<TickResult, { status: "ok" }> {
  if (result.status !== "ok") assert.fail(JSON.stringify(result));
  return result;
}

void test("#498 end to end: owner thread == worker thread asks to reconcile; a real child stays finished-unreported", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("owner-a"), finished("worker-1")]);
    const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.equal(result.envelopes.length, 1);
    const [envelope] = result.envelopes;
    assert.deepEqual(
      {
        recipient: envelope?.recipient,
        kind: envelope?.kind,
        source: envelope?.source,
        requiresResponse: envelope?.requiresResponse,
        requestsWork: envelope?.requestsWork,
        crossings: envelope?.crossings.map((row) => [row.item, row.thread, row.classification]),
        action: envelope?.action,
      },
      {
        recipient: "owner-a",
        kind: "status",
        source: "supervision-tick",
        requiresResponse: false,
        requestsWork: false,
        crossings: [
          ["self", "owner-a", "self-assigned"],
          ["child", "worker-1", "finished-unreported"],
        ],
        action:
          "follow the listed recovery steps; reconcile sample/self with its next milestone; no child result to collect",
      },
    );
    assert.deepEqual(h.outbox(), result.envelopes);
    // Quiet tick: the same crossings were claimed today, so nothing is emitted again.
    const again = ok(runLocalTick(h.options("2026-11-20T21:05:00Z")));
    assert.deepEqual(again.envelopes, []);
    assert.equal(h.outbox().length, 1);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("one envelope per owning coordinator, never one to another owner", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "a.md"), planMarkdown(SELF_PLAN));
    const other: PlanInput = {
      slug: "b",
      owner: "owner-b",
      items: [{ id: "x", state: "in progress", needs: false, threads: ["worker-2"] }],
    };
    writeFileSync(join(h.plans, "b.md"), planMarkdown(other));
    h.snapshot([finished("worker-2")]);
    const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.deepEqual(
      result.envelopes.map((row) => [row.recipient, row.crossings.map((c) => c.plan)]),
      [["owner-b", ["b"]]],
    );
    const id = result.envelopes[0]?.id ?? "";
    assert.ok(id.startsWith("supervision:") && id.length === 28, id);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("the kill switch and llm sources read and write nothing", () => {
  for (const [sources, env, status] of [
    ["local", { AO_SUPERVISION: "0" }, "disabled"],
    ["llm", {}, "skipped"],
  ] as const) {
    const h = home(sources);
    try {
      writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
      h.snapshot([finished("worker-1")]);
      const result = runLocalTick(h.options("2026-11-20T21:00:00Z", env));
      assert.equal(result.status, status);
      assert.deepEqual(readdirSync(h.plans).sort(), [".conversations.snapshot.json", "sample.md"]);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  }
});

void test("crossings Python's tick claimed today are not sent again", () => {
  const h = home("auto");
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const key = JSON.stringify(["owner-a", "worker-1"]).replace(",", ", ");
    writeFileSync(
      join(h.plans, ".conversations.tick.json"),
      JSON.stringify({ days: { [key]: "2026-11-20" }, alerts: [] }),
    );
    const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.deepEqual(result.envelopes, []);
    assert.equal(h.state().days[key], "2026-11-20");
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a missing snapshot stays quiet and records the LLM fallback; a broken one fails", () => {
  const h = home("auto");
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    const quiet = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.deepEqual(quiet.envelopes, []);
    assert.equal(h.state().fallback, "llm");
    writeFileSync(join(h.plans, ".conversations.snapshot.json"), "{");
    const broken = runLocalTick(h.options("2026-11-20T21:05:00Z"));
    assert.deepEqual(broken, {
      status: "error",
      action: "provide readable conversation snapshot JSON",
    });
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("plan holds and invalid snapshot rows are notes, not envelopes", () => {
  const h = home();
  try {
    const paused = `<!-- orch:paused {"item child": "owner asked"} -->`;
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN, [paused, ""]));
    writeFileSync(join(h.plans, "broken.md"), "## Current state\n\n<!-- orch:paused {bad -->\n");
    h.snapshot([finished("worker-1"), { ...finished("bad"), status: "busy" } as never]);
    const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.deepEqual(result.envelopes, []);
    assert.deepEqual(result.evaluation.decisions.slice(0, 1), [
      "hold item sample/child until the owner resumes it",
    ]);
    assert.deepEqual(result.notes, [
      "skipped 1 invalid snapshot row(s); check IDs, status, outcome, and timestamps",
      "unreadable pause state in ~/plans/broken.md; restore file access or repair its pause record",
    ]);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

const STATE = ".conversations.local.json";
const OUTBOX = ".supervision.envelopes.jsonl";

function stamp(path: string): [bigint, bigint] {
  const info = statSync(path, { bigint: true });
  return [info.ino, info.mtimeNs];
}

void test("a quiet tick writes nothing: no rename, no new mtime, no new file", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    assert.equal(ok(runLocalTick(h.options("2026-11-20T21:00:00Z"))).envelopes.length, 1);
    const files = readdirSync(h.plans).sort();
    const before = [stamp(join(h.plans, STATE)), stamp(join(h.plans, OUTBOX))];
    assert.deepEqual(ok(runLocalTick(h.options("2026-11-20T21:05:00Z"))).envelopes, []);
    assert.deepEqual([stamp(join(h.plans, STATE)), stamp(join(h.plans, OUTBOX))], before);
    assert.deepEqual(readdirSync(h.plans).sort(), files);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("claims merge by the later day, so a stale local day never resends Python's newer claim", () => {
  const h = home("auto");
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const key = JSON.stringify(["owner-a", "worker-1"]).replace(",", ", ");
    writeFileSync(join(h.plans, STATE), JSON.stringify({ days: { [key]: "2026-11-20" } }));
    writeFileSync(
      join(h.plans, ".conversations.tick.json"),
      JSON.stringify({ days: { [key]: "2026-11-21" }, alerts: [] }),
    );
    assert.deepEqual(ok(runLocalTick(h.options("2026-11-21T10:00:00Z"))).envelopes, []);
    assert.deepEqual(h.outbox(), []);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a tick that finds the lock held by a live tick exits quietly; a stale lock is reclaimed", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const lock = join(h.plans, ".supervision.tick.lock");
    writeFileSync(lock, `${process.pid}\n`);
    assert.deepEqual(runLocalTick(h.options("2026-11-20T21:00:00Z")), {
      status: "skipped",
      notes: [],
    });
    assert.deepEqual(readdirSync(h.plans).sort(), [
      ".conversations.snapshot.json",
      ".supervision.tick.lock",
      "sample.md",
    ]);
    writeFileSync(lock, "2147483646\n");
    assert.equal(ok(runLocalTick(h.options("2026-11-20T21:00:00Z"))).envelopes.length, 1);
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("no write follows a symlink; an undelivered envelope is delivered once after the fix", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const outside = join(h.root, "outside.txt");
    writeFileSync(outside, "keep\n");
    symlinkSync(outside, join(h.plans, OUTBOX));
    const failed = runLocalTick(h.options("2026-11-20T21:00:00Z"));
    assert.equal(failed.status, "error");
    assert.equal(readFileSync(outside, "utf8"), "keep\n");
    assert.equal(readdirSync(h.plans).filter((name) => name.endsWith(".tmp")).length, 0);
    rmSync(join(h.plans, OUTBOX));
    const retried = ok(runLocalTick(h.options("2026-11-20T21:05:00Z")));
    assert.deepEqual(retried.envelopes, []);
    assert.equal(h.outbox().length, 1, "the pending envelope is delivered");
    ok(runLocalTick(h.options("2026-11-20T21:10:00Z")));
    assert.equal(h.outbox().length, 1, "and never twice");
    rmSync(join(h.plans, STATE));
    symlinkSync(outside, join(h.plans, STATE));
    const refused = runLocalTick(h.options("2026-11-21T09:00:00Z"));
    assert.equal(refused.status, "error");
    assert.equal(readFileSync(outside, "utf8"), "keep\n");
    assert.equal(statSync(join(h.plans, STATE), { throwIfNoEntry: false }) !== undefined, true);
    assert.equal(readdirSync(h.plans).filter((name) => name.endsWith(".tmp")).length, 0);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a missing plans dir is a note and writes nothing", () => {
  const h = home();
  try {
    const missing = join(h.root, "nope");
    const result = runLocalTick({ ...h.options("2026-11-20T21:00:00Z"), plansDir: missing });
    assert.deepEqual(result, {
      status: "skipped",
      notes: [`plans dir ${missing} does not exist; create it or pass --plans-dir`],
    });
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("the outbox rotates to .1 at tick.outbox_max_bytes, never over an unread .1", () => {
  const h = home("local", "    outbox_max_bytes: 4096\n");
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const outbox = join(h.plans, OUTBOX);
    const filler = "x".repeat(4095) + "\n";
    writeFileSync(outbox, filler);
    const first = ok(runLocalTick(h.options("2026-11-20T21:00:00Z"))).envelopes;
    assert.equal(readFileSync(`${outbox}.1`, "utf8"), filler);
    assert.deepEqual(h.outbox(), first);
    writeFileSync(outbox, filler, { flag: "a" });
    const kept = readFileSync(outbox, "utf8");
    const second = ok(runLocalTick(h.options("2026-11-21T09:00:00Z"))).envelopes;
    assert.equal(readFileSync(`${outbox}.1`, "utf8"), filler, "an unread .1 is never replaced");
    assert.equal(readFileSync(outbox, "utf8"), kept + JSON.stringify(second[0]) + "\n");
    rmSync(`${outbox}.1`);
    const third = ok(runLocalTick(h.options("2026-11-22T09:00:00Z"))).envelopes;
    assert.equal(readFileSync(`${outbox}.1`, "utf8"), kept + JSON.stringify(second[0]) + "\n");
    assert.deepEqual(h.outbox(), third);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("an invalid tick.outbox_max_bytes is a note and the 1 MiB default", () => {
  for (const value of ["100", "0", "-1", "1.5", "big", "true"]) {
    const h = home("local", `    outbox_max_bytes: ${value}\n`);
    try {
      writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
      h.snapshot([finished("worker-1")]);
      writeFileSync(join(h.plans, OUTBOX), "x".repeat(4095) + "\n");
      const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
      assert.deepEqual(result.notes, [
        "tick.outbox_max_bytes must be an integer of at least 4096; using 1048576",
      ]);
      assert.equal(existsSync(join(h.plans, `${OUTBOX}.1`)), false, value);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  }
});

void test("a delivered envelope is not delivered again once the consumer drains the outbox", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    assert.equal(ok(runLocalTick(h.options("2026-11-20T21:00:00Z"))).envelopes.length, 1);
    assert.deepEqual(h.state().pending, []);
    writeFileSync(join(h.plans, OUTBOX), "");
    const before = stamp(join(h.plans, STATE));
    assert.deepEqual(ok(runLocalTick(h.options("2026-11-20T21:05:00Z"))).envelopes, []);
    assert.equal(readFileSync(join(h.plans, OUTBOX), "utf8"), "");
    assert.deepEqual(stamp(join(h.plans, STATE)), before);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a torn last outbox line is ended before the next envelope is appended", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    writeFileSync(join(h.plans, OUTBOX), '{"kind":"status"}\n{"kind":"sta');
    const [sent] = ok(runLocalTick(h.options("2026-11-20T21:00:00Z"))).envelopes;
    assert.deepEqual(readFileSync(join(h.plans, OUTBOX), "utf8").split("\n"), [
      '{"kind":"status"}',
      '{"kind":"sta',
      JSON.stringify(sent),
      "",
    ]);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a plans dir the tick cannot write, or that is a file, is one error, not a crash", () => {
  const h = home();
  try {
    writeFileSync(join(h.plans, "sample.md"), planMarkdown(SELF_PLAN));
    h.snapshot([finished("worker-1")]);
    const action = (dir: string) => ({
      status: "error",
      action: `make ${dir} a writable directory; the tick keeps its lock and state there`,
    });
    if (process.getuid?.() !== 0) {
      chmodSync(h.plans, 0o500);
      assert.deepEqual(runLocalTick(h.options("2026-11-20T21:00:00Z")), action(h.plans));
      chmodSync(h.plans, 0o700);
    }
    const file = join(h.root, "plans.txt");
    writeFileSync(file, "");
    const options = { ...h.options("2026-11-20T21:00:00Z"), plansDir: file };
    assert.deepEqual(runLocalTick(options), action(file));
  } finally {
    chmodSync(h.plans, 0o700);
    rmSync(h.root, { recursive: true, force: true });
  }
});

void test("a plan the reader cannot parse makes even a local-only tick record the LLM fallback", () => {
  const h = home();
  try {
    writeFileSync(
      join(h.plans, "sample.md"),
      planMarkdown(SELF_PLAN).replace("## Current state", "### Current state"),
    );
    h.snapshot([finished("worker-1")]);
    const result = ok(runLocalTick(h.options("2026-11-20T21:00:00Z")));
    assert.deepEqual(result.envelopes, []);
    assert.equal(h.state().fallback, "llm");
    assert.equal(result.notes.length, 1);
  } finally {
    rmSync(h.root, { recursive: true, force: true });
  }
});
