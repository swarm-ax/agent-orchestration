// Supervisor parity (#615 S3d): the TS `tick` (S2a, one plans dir) and `supervise` (the fleet
// supervisor over that dir) against live Python `orch.py tick` on every shared fixture, tick by
// tick, each side carrying its own claim state. Per tick they must name the same recipients, the
// same notice kinds per recipient (each Python block's first assignment among the TS crossings),
// make the same quiet or non-quiet decision, and persist the same claim map (`days`). The two
// intended differences, listed in docs/agents/fleet-supervisor.md, are asserted as such:
// - #498: the owner's own finished thread is `self-assigned` here, `finished-unreported` in Python.
// - `waiting-external` (TS-only): fires only when the harness emits `waiting_on: "external"`,
//   which Python snapshots never emit, so shared fixtures remain in exact parity.
// - `supervise` wakes nobody for a plan without an owner (Python's `unassigned` block, S2a's
//   `recipient: null` envelope); the digest lists it as `owner-missing` instead.
// A rerun at the same instant is compared too: under the default caps both route the blocks the
// first run held back.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runFleetTick, type ConversationRow, type PlanInput } from "./entry.ts";
import { FLEET_SIZES, fleetCase } from "./fixtures/fleet.ts";

interface Step {
  now: string;
  threads?: ConversationRow[];
  listing?: { coverage?: string; harness?: string };
}

interface Scenario {
  name: string;
  plans: PlanInput[];
  /** Plan files written as they are, such as one whose Items table does not parse. */
  raw?: Record<string, string>;
  stall: { minutes: number; byWorkType?: Record<string, number> };
  ticks: Step[];
}

/** Recipient (null: no owner) to the `kind plan/item` of each notice. */
type Notices = Map<string | null, Set<string>>;

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const fixtures = join(import.meta.dirname, "fixtures");
const block = pythonRegex(
  String.raw`^ {2}(?:(\S[^:]*?)(?: \(last activity [^)]*\))? for (\S+?)(?: \(\+\d+ assignments\))?: |(\S+?)(?: \(\+\d+ assignments\))? \| not open: )`,
);

/** A plan as Markdown, with its owner, repository, Needs owner and harness cells. */
function markdown(plan: PlanInput): string {
  const rows = plan.items.map((item) => {
    const harnesses = item.thread_harnesses ? JSON.stringify(item.thread_harnesses) : "";
    const needs = item.needs ? "yes" : "no";
    return `| ${item.id} | ${item.id} | ${item.state} | ${needs} | ${item.threads.join(", ")} | ${harnesses} |`;
  });
  return [
    `# ${plan.slug}`,
    "",
    "## Current state",
    "",
    ...(plan.owner === null ? [] : [`- Owner thread: ${plan.owner}`]),
    ...(plan.repo === null || plan.repo === undefined ? [] : [`- Repo: ${plan.repo}`]),
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const thread = (id: string, status: string, outcome: string, at: string) =>
  ({ id, status, last_run_outcome: outcome, last_activity_at: at }) as ConversationRow;

/** The rows the recorded fixtures leave out: no owner, no thread, an unparsed plan. */
const EDGES: Scenario = {
  name: "edges",
  stall: { minutes: 60 },
  plans: [
    {
      slug: "owned",
      owner: "owner-a",
      holds: [],
      items: [
        { id: "I1", state: "in progress", needs: false, threads: ["w-failed"] },
        { id: "I2", state: "in progress", needs: false, threads: ["w-stalled"] },
        { id: "I3", state: "in progress", needs: false, threads: [] },
        { id: "I4", state: "in progress", needs: false, threads: ["w-ok"] },
        { id: "I5", state: "blocked", needs: true, threads: ["w-blocked"] },
      ],
    },
    {
      slug: "ownerless",
      owner: null,
      holds: [],
      items: [{ id: "I1", state: "in progress", needs: false, threads: ["w-orphan"] }],
    },
  ],
  raw: { "broken.md": "# broken\n\n## Current state\n\n| a | b |\n|---|\n| 1 | 2 | 3 |\n" },
  ticks: [
    {
      now: "2026-11-20T21:00:00Z",
      threads: [
        thread("w-failed", "idle", "failed", "2026-11-20T20:55:00Z"),
        thread("w-stalled", "idle", "unknown", "2026-11-20T19:00:00Z"),
        thread("w-ok", "running", "unknown", "2026-11-20T20:59:00Z"),
        thread("w-blocked", "idle", "completed", "2026-11-20T20:00:00Z"),
        thread("w-orphan", "idle", "failed", "2026-11-20T20:55:00Z"),
      ],
    },
    { now: "2026-11-20T21:05:00Z" },
    {
      now: "2026-11-20T21:10:00Z",
      threads: [
        thread("w-failed", "running", "unknown", "2026-11-20T21:09:00Z"),
        thread("w-stalled", "idle", "unknown", "2026-11-20T19:00:00Z"),
        thread("w-ok", "idle", "quota", "2026-11-20T21:08:00Z"),
        thread("w-blocked", "idle", "completed", "2026-11-20T20:00:00Z"),
      ],
    },
    { now: "2026-11-21T00:01:00Z" },
  ],
};

function recorded(): Scenario[] {
  return readdirSync(fixtures)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const data = JSON.parse(readFileSync(join(fixtures, name), "utf8")) as Scenario;
      return { ...data, name };
    });
}

/** The seeded fleets, and the 30-repo one with every tick run twice at the same instant. */
function fleets(): Scenario[] {
  const scenarios = FLEET_SIZES.map((repos): Scenario => {
    const fleet = fleetCase(repos);
    return { name: `fleet-${repos}`, plans: fleet.plans, stall: fleet.stall, ticks: fleet.ticks };
  });
  const thirty = scenarios.find((scenario) => scenario.name === "fleet-30");
  if (thirty === undefined) return scenarios;
  const twice = thirty.ticks.flatMap((step) => [step, { now: step.now }]);
  return [...scenarios, { ...thirty, name: "fleet-30 rerun", ticks: twice }];
}

function pythonNotices(stdout: string): Notices {
  const notices: Notices = new Map();
  let recipient: string | null | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("orchestrator: ")) {
      const name = line.slice("orchestrator: ".length);
      recipient = name === "unassigned" ? null : name;
      notices.set(recipient, notices.get(recipient) ?? new Set());
      continue;
    }
    const match = block.exec(line);
    if (match === null || recipient === undefined) continue;
    const notice = match[3] === undefined ? `${match[1]} ${match[2]}` : `not open ${match[3]}`;
    notices.get(recipient)?.add(notice);
  }
  return notices;
}

/** One plans dir per runner, so the three claim states never meet. */
function dirs(root: string, scenario: Scenario) {
  const tick = {
    sources: "local",
    stall_minutes: scenario.stall.minutes,
    stall_minutes_by_work_type: scenario.stall.byWorkType ?? {},
  };
  return (["python", "tick", "supervise"] as const).map((runner) => {
    const plans = join(root, runner, "plans");
    mkdirSync(plans, { recursive: true });
    for (const plan of scenario.plans)
      writeFileSync(join(plans, `${plan.slug}.md`), markdown(plan));
    for (const [name, text] of Object.entries(scenario.raw ?? {}))
      writeFileSync(join(plans, name), text);
    const fleet =
      runner === "supervise"
        ? `  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n      - ${plans}\n`
        : "";
    const assets = join(root, runner, "assets.yaml");
    writeFileSync(assets, `preferences:\n  tick: ${JSON.stringify(tick)}\n${fleet}`);
    return { runner, root: join(root, runner), plans, assets };
  });
}

type Dir = ReturnType<typeof dirs>[number];

function python(dir: Dir, now: string, snapshot: string): Notices {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir.root,
    XDG_DATA_HOME: join(dir.root, "data"),
    XDG_STATE_HOME: join(dir.root, "state"),
  };
  const args = ["-I", orch, "tick", "--plans-dir", dir.plans, "--snapshot", snapshot];
  args.push("--assets", dir.assets, "--now", now);
  const result = spawnSync("python3", args, { encoding: "utf8", env, cwd: dir.root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return pythonNotices(result.stdout);
}

function typescript(dir: Dir, now: string, snapshot: string): Notices {
  const verb = dir.runner === "supervise" ? "supervise" : "tick";
  const env = { HOME: dir.root };
  const options = { env, home: dir.root, plansDir: dir.plans, snapshot, assets: dir.assets, now };
  const result = runFleetTick(options, verb);
  assert.ok(result.status === "ok" || result.status === "fleet", JSON.stringify(result));
  if (result.status === "fleet") assert.deepEqual(result.errors, []);
  const notices: Notices = new Map();
  for (const envelope of result.envelopes) {
    const kinds = notices.get(envelope.recipient) ?? new Set<string>();
    for (const row of envelope.crossings)
      kinds.add(`${row.classification} ${row.plan}/${row.item}`);
    notices.set(envelope.recipient, kinds);
  }
  return notices;
}

/** Python's view as the TS runner should give it, with the two intended differences applied. */
function expected(seen: Notices, runner: Dir["runner"], selfAssigned: string | null): Notices {
  const result: Notices = new Map();
  for (const [recipient, notices] of seen) {
    if (recipient === null && runner === "supervise") continue;
    const mapped = [...notices].map((notice) =>
      selfAssigned !== null && notice.startsWith(`finished-unreported ${selfAssigned}/`)
        ? notice.replace("finished-unreported", "self-assigned")
        : notice,
    );
    result.set(recipient, new Set(mapped));
  }
  return result;
}

/** The claim map a runner persisted: Python's `.conversations.tick.json`, the engine's own file. */
function persisted(dir: Dir): Record<string, string> {
  const name = dir.runner === "python" ? ".conversations.tick.json" : ".conversations.local.json";
  let text = "{}";
  try {
    text = readFileSync(join(dir.plans, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const days = (JSON.parse(text) as { days?: Record<string, string> }).days ?? {};
  return Object.fromEntries(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Recipients and kinds match, every Python block heads one of the TS crossings. */
function compare(want: Notices, got: Notices, at: string): void {
  const names = (notices: Notices) => [...notices.keys()].map(String).sort();
  assert.deepEqual(names(got), names(want), `${at}: recipients`);
  for (const [recipient, notices] of want) {
    const crossings = got.get(recipient) ?? new Set<string>();
    const kinds = (set: Set<string>) =>
      [...new Set([...set].map((notice) => notice.slice(0, notice.lastIndexOf(" "))))].sort();
    assert.deepEqual(kinds(crossings), kinds(notices), `${at}: kinds for ${recipient}`);
    for (const notice of notices)
      assert.ok(crossings.has(notice), `${at}: ${notice} for ${recipient}`);
  }
}

function replay(scenario: Scenario): number {
  const root = mkdtempSync(join(tmpdir(), "orch-supervisor-parity-"));
  try {
    const runners = dirs(root, scenario);
    const selfAssigned =
      scenario.plans.find((plan) =>
        plan.items.some((item) => item.threads.includes(plan.owner ?? "")),
      )?.slug ?? null;
    let threads: ConversationRow[] = [];
    let loud = 0;
    for (const step of scenario.ticks) {
      threads = step.threads ?? threads;
      const snapshot = join(root, "snapshot.json");
      writeFileSync(snapshot, JSON.stringify({ threads, listing: step.listing ?? {} }));
      const [py, ...ts] = runners;
      if (py === undefined) throw new Error("no python dir");
      const want = python(py, step.now, snapshot);
      loud += want.size > 0 ? 1 : 0;
      for (const dir of ts) {
        const at = `${scenario.name} ${step.now} ${dir.runner}`;
        compare(expected(want, dir.runner, selfAssigned), typescript(dir, step.now, snapshot), at);
        assert.deepEqual(persisted(dir), persisted(py), `${at}: persisted claims`);
      }
    }
    return loud;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("tick and supervise wake the same recipients with the same kinds and claims as Python's tick", () => {
  const loud = new Map<string, number>();
  for (const scenario of [...recorded(), EDGES, ...fleets()])
    loud.set(scenario.name, replay(scenario));
  // Every fixture has quiet and non-quiet ticks between them, so both decisions are compared.
  assert.ok([...loud.values()].some((count) => count > 0));
  assert.ok((loud.get("quiet-hour.json") ?? 0) < 13, JSON.stringify([...loud]));
});
