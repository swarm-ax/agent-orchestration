// The local tick runner: Markdown plans and a snapshot file in, claim state and informational
// envelopes out. readers.test.ts replays the recorded Python fixtures through the same readers.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  state(): { days: Record<string, string>; alerts: unknown[]; fallback?: string };
  outbox(): unknown[];
}

function home(sources = "local"): Home {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-run-"));
  const plans = join(root, "plans");
  mkdirSync(plans);
  writeFileSync(
    join(root, "assets.yaml"),
    `preferences:\n  tick:\n    sources: ${sources}\n    stall_minutes: 60\n`,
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
