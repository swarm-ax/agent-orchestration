// Readers for the local tick: Markdown plans and a conversation snapshot become evaluator
// input. Replays the recorded Python fixtures through real plan files.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { evaluate, readPlans, readSnapshot } from "./entry.ts";
import type { ConversationRow, EvaluatorInput, PlanInput } from "./entry.ts";

interface Scenario {
  plans: PlanInput[];
  stall: EvaluatorInput["stall"];
  ticks: {
    now: string;
    threads?: ConversationRow[];
    listing?: EvaluatorInput["listing"];
    mine?: string;
    full?: boolean;
    python: { days: Record<string, string>; alerts: unknown[] };
  }[];
}

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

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

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-supervision-read-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const row = (id: string, extra: object = {}): ConversationRow => ({
  id,
  status: "idle",
  last_run_outcome: "completed",
  last_activity_at: "2026-11-20T20:55:00Z",
  ...extra,
});

void test("Markdown plans replay the recorded Python claims and alerts with zero diff", () => {
  let ticks = 0;
  for (const name of readdirSync(fixtures).filter((entry) => entry.endsWith(".json"))) {
    const scenario = JSON.parse(readFileSync(join(fixtures, name), "utf8")) as Scenario;
    withDir((dir) => {
      for (const plan of scenario.plans) {
        writeFileSync(join(dir, `${plan.slug}.md`), planMarkdown(plan));
      }
      const { plans, notes } = readPlans(dir, 200, dir);
      assert.deepEqual(notes, [], name);
      let threads: ConversationRow[] = [];
      let claimed: Record<string, string> = {};
      for (const step of scenario.ticks) {
        threads = step.threads ?? threads;
        const snapshot = readSnapshot({ threads, listing: step.listing ?? {} }, 200);
        const result = evaluate({
          now: step.now,
          day: step.now.slice(0, 10),
          plans,
          threads: snapshot.threads,
          listing: snapshot.listing,
          claimed,
          mine: step.mine ?? null,
          full: step.full === true,
          stall: scenario.stall,
        });
        claimed = result.days;
        assert.deepEqual(
          { days: result.days, alerts: result.alerts },
          { days: step.python.days, alerts: step.python.alerts },
          `${name} at ${step.now}`,
        );
        ticks += 1;
      }
    });
  }
  assert.ok(ticks >= 40, `replayed ${ticks} ticks`);
});

void test("Owner thread, plan holds and unreadable plans read as Python reads them", () => {
  withDir((dir) => {
    const items = [{ id: "a", state: "in progress", needs: false, threads: ["w-1"] }];
    const paused = `<!-- orch:paused {"item a": "asked", "ref https://u:p@github.com/o/r/pull/7": "x"} -->`;
    writeFileSync(
      join(dir, "one.md"),
      planMarkdown({ slug: "one", owner: "`own-1`", items }, [paused, ""]),
    );
    writeFileSync(
      join(dir, "two.md"),
      planMarkdown({ slug: "two", owner: "<owning-thread-id>", items }),
    );
    writeFileSync(join(dir, "bad.md"), "## Current state\n\n<!-- orch:paused {bad -->\n");
    writeFileSync(join(dir, "notes.log.md"), "## Current state\n");
    const { plans, notes } = readPlans(dir, 200, dir);
    assert.deepEqual(
      plans.map((plan) => [plan.slug, plan.owner, plan.holds, plan.items.map((item) => item.held)]),
      [
        [
          "one",
          "own-1",
          [
            "hold item one/a until the owner resumes it",
            "hold ref one/https://github.com/o/r/pull/7 until the owner resumes it",
          ],
          [true],
        ],
        ["two", null, [], [false]],
      ],
    );
    assert.deepEqual(notes, [
      "unreadable pause state in ~/bad.md; restore file access or repair its pause record",
    ]);
  });
});

void test("snapshot rows are validated, deduplicated and noted like _conversation_snapshot", () => {
  const codex = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const snapshot = readSnapshot(
    {
      threads: [
        row("ok"),
        row("dup"),
        row("dup"),
        row("bad status", {}),
        row("busy", { status: "busy" }),
        row("naive", { last_activity_at: "2026-11-20T20:55:00" }),
        row("NOT-A-UUID", { harness: "codex" }),
        row(codex, { harness: "codex" }),
      ],
      listing: { coverage: "open", harness: "t3" },
    },
    200,
  );
  assert.deepEqual(
    snapshot.threads.map((thread) => thread.id),
    ["ok", codex],
  );
  assert.deepEqual(snapshot.listing, {});
  assert.deepEqual(snapshot.notes, [
    "skipped 4 invalid snapshot row(s); check IDs, status, outcome, and timestamps",
    "ignored rows for 1 duplicate conversation ID(s); keep one observation per ID",
  ]);
  assert.throws(() => readSnapshot({ threads: {} }, 200), TypeError);
});
