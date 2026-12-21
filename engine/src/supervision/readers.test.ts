// Readers for the local tick: Markdown plans and a conversation snapshot become evaluator
// input. Replays the recorded Python fixtures through real plan files and compares the whole
// rendered tick; plans it cannot read safely or parse are visible and defer to the LLM tick.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { evaluate, parseTickSources, readPlans, readSnapshot, supervise } from "./entry.ts";
import type { ConversationRow, Evaluation, EvaluatorInput, PlanInput } from "./entry.ts";

interface Recorded {
  summary: string;
  blocks: string[];
  action: string;
  days: Record<string, string>;
  alerts: unknown[];
}

interface Scenario {
  plans: PlanInput[];
  stall: EvaluatorInput["stall"];
  ticks: {
    now: string;
    threads?: ConversationRow[];
    listing?: EvaluatorInput["listing"];
    mine?: string;
    full?: boolean;
    python: Recorded;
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

// The rendering replay.test.ts compares with the recorded Python output.
function rendered(evaluation: Evaluation): Recorded {
  const counts = new Map<string, number>();
  for (const row of evaluation.observations)
    counts.set(row.classification, (counts.get(row.classification) ?? 0) + 1);
  const parts = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([kind, n]) => `${n} ${kind}`);
  return {
    summary:
      counts.size === 0
        ? "conversations: no in-progress items"
        : `conversations: ${parts.join(", ")}`,
    blocks: evaluation.selected.map(({ assignments: [first] }) =>
      first?.classification === "not open"
        ? `not open ${first.plan}/${first.item}`
        : `${first?.classification} ${first?.plan}/${first?.item}`,
    ),
    action: evaluation.decisions.join("; ") || "none",
    days: evaluation.days,
    alerts: evaluation.alerts,
  };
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
      const { plans, notes, unparsed } = readPlans(dir, 200, dir);
      assert.deepEqual([notes, unparsed], [[], []], name);
      let threads: ConversationRow[] = [];
      let claimed: Record<string, string> = {};
      let direct: Record<string, string> = {};
      for (const step of scenario.ticks) {
        threads = step.threads ?? threads;
        const snapshot = readSnapshot({ threads, listing: step.listing ?? {} }, 200);
        assert.deepEqual(snapshot.notes, [], `${name} snapshot notes at ${step.now}`);
        const input = {
          now: step.now,
          day: step.now.slice(0, 10),
          threads: snapshot.threads,
          listing: snapshot.listing,
          mine: step.mine ?? null,
          full: step.full === true,
          stall: scenario.stall,
        };
        const result = evaluate({ ...input, plans, claimed });
        const expected = evaluate({ ...input, plans: scenario.plans, claimed: direct });
        claimed = result.days;
        direct = expected.days;
        assert.deepEqual(rendered(result), step.python, `${name} at ${step.now}`);
        assert.deepEqual(result, expected, `${name} full evaluation at ${step.now}`);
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
    const { plans, notes, unparsed } = readPlans(dir, 200, dir);
    assert.deepEqual(unparsed, ["bad"]);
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

const TABLE = ["| ID | Item | State | Needs owner | Threads |", "| --- | --- | --- | --- | --- |"];

function plan(heading: string, rows: readonly string[], extra: readonly string[] = []): string {
  return ["# p", "", heading, "", "- Owner thread: o", "", ...TABLE, ...rows, "", ...extra].join(
    "\n",
  );
}

const DEFER = "the local tick defers to the LLM tick until it is repaired";

void test("a plan whose Items table the local reader cannot parse is a visible note and unparsed", () => {
  withDir((dir) => {
    const row = (id: string) => `| ${id} | ${id} | in progress | no | w-${id} |`;
    writeFileSync(join(dir, "h3.md"), plan("### Current state", [row("a")]));
    writeFileSync(
      join(dir, "pipe.md"),
      plan("## Current state", [row("a").slice(0, -2), row("b")]),
    );
    writeFileSync(
      join(dir, "dup.md"),
      plan("## Current state", [row("a")], ["## Current state", "", "old"]),
    );
    const summary = ["| ID | State |", "| --- | --- |", "| x | done |", ""];
    writeFileSync(
      join(dir, "summary.md"),
      plan("## Current state", [row("a")]).replace(
        "- Owner thread: o\n",
        `- Owner thread: o\n\n${summary.join("\n")}`,
      ),
    );
    writeFileSync(join(dir, "prose.md"), "# prose\n\nNo table here.\n");
    const { plans, notes, unparsed } = readPlans(dir, 200, dir);
    assert.deepEqual(unparsed, ["dup", "h3", "pipe", "summary"]);
    assert.deepEqual(notes, [
      `could not read the Items table in ~/dup.md (multiple Current state sections); ${DEFER}`,
      `could not read the Items table in ~/h3.md (no Items table inside a Current state section); ${DEFER}`,
      `could not read the Items table in ~/pipe.md (1 row with the wrong width or an invalid ID); ${DEFER}`,
      `could not read the Items table in ~/summary.md (multiple Items tables); ${DEFER}`,
    ]);
    assert.deepEqual(
      plans.map((entry) => [entry.slug, entry.items.map((item) => item.id)]),
      [["pipe", ["b"]]],
    );
  });
});

void test("only regular plan files are read: links, FIFOs, devices and oversized files are skipped", () => {
  withDir((root) => {
    const dir = join(root, "plans");
    mkdirSync(dir);
    const outside = join(root, "outside.md");
    writeFileSync(outside, plan("## Current state", ["| a | a | in progress | no | w-1 |"]));
    symlinkSync(outside, join(dir, "escape.md"));
    symlinkSync("/dev/zero", join(dir, "hang.md"));
    assert.equal(spawnSync("mkfifo", [join(dir, "fifo.md")]).status, 0);
    writeFileSync(join(dir, "huge.md"), Buffer.alloc(8 * 1024 * 1024 + 1, "a"));
    const { plans, notes, unparsed } = readPlans(dir, 200, root);
    assert.deepEqual(plans, []);
    assert.deepEqual(unparsed, ["escape", "fifo", "hang", "huge"]);
    const link =
      "not a regular file; keep the plan itself in the plans dir, not a link, FIFO or device";
    assert.deepEqual(notes, [
      `skipped ~/plans/escape.md: ${link}`,
      `skipped ~/plans/fifo.md: ${link}`,
      `skipped ~/plans/hang.md: ${link}`,
      "skipped ~/plans/huge.md: larger than 8388608 bytes; split the plan",
    ]);
  });
});

void test("an unparsed plan makes the tick defer to the LLM even when sources is local only", () => {
  const input = {
    now: "2026-11-20T21:00:00Z",
    day: "2026-11-20",
    plans: [],
    threads: [],
    stall: { minutes: 60 },
  };
  const local = parseTickSources("local");
  assert.equal(supervise(input, local)?.llmFallback, false);
  assert.equal(supervise({ ...input, unparsed: ["h3"] }, local)?.llmFallback, true);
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
