import { emptyThreads, runCases, tick, type Case } from "./harness.process.test.ts";

// A batch tick over a plans folder that holds plans: the conversations in progress are counted,
// the holds and the listing decide the action, and the claim state is rewritten. Each case runs
// the real orch.py on an identical sandbox; a conversation that needs recovery steps defers.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const header = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const rule = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, state: string, needs: string, threads = "", harnesses = ""): string =>
  `| ${id} | ${id} title | ${state} | ${needs} | ${threads} | ${harnesses} |`;
const plan = (owner: string | null, rows: string[], pause = ""): string =>
  [
    "# plan",
    "",
    "## Current state",
    ...(pause === "" ? [] : [pause]),
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`, ""]),
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");
const paused = (key: string): string => `<!-- orch:paused {"${key}": "waiting"} -->`;
const thread = (id: string, status = "running", at: string | null = "2026-03-04T05:00:00Z") => ({
  id,
  status,
  last_run_outcome: "unknown",
  last_activity_at: at,
});
const snapshot = (threads: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ threads, ...extra });
const ticked = (
  plans: Record<string, string>,
  threads: unknown[],
  extra: Partial<Case> = {},
  more: Record<string, unknown> = {},
): Partial<Case> => ({
  files: { "s.json": snapshot(threads, more) },
  home: Object.fromEntries(Object.entries(plans).map(([name, text]) => [`plans/${name}.md`, text])),
  homeDirs: ["plans"],
  mutates: true,
  ...extra,
});
const run = (name: string, extra: Partial<Case>, args: string[] = []): Case =>
  tick(name, ["--snapshot", "s.json", ...NOW, ...args], extra);
const one = (rows: string[], owner: string | null = "owner-1", pause = ""): string =>
  plan(owner, rows, pause);
const active = row("a-1", "in progress", "no", "t-1");
const deferred = (extra: Partial<Case>): Partial<Case> => ({ ...extra, defers: true });

const cases: Case[] = [
  run("a healthy thread", ticked({ p: one([active]) }, [thread("t-1")])),
  run(
    "a slow thread",
    ticked({ p: one([active]) }, [thread("t-1", "running", "2026-03-04T01:00:00Z")]),
  ),
  run(
    "a thread at the stall limit",
    ticked({ p: one([active]) }, [thread("t-1", "running", "2026-03-04T04:06:07Z")]),
  ),
  run(
    "a thread just under the stall limit",
    ticked({ p: one([active]) }, [thread("t-1", "running", "2026-03-04T04:06:08Z")]),
  ),
  run(
    "a waiting thread",
    ticked({ p: one([active]) }, [thread("t-1", "waiting", "2026-03-01T00:00:00Z")]),
  ),
  run("a queued thread", ticked({ p: one([active]) }, [thread("t-1", "queued", null)])),
  run("an idle thread with recent activity", ticked({ p: one([active]) }, [thread("t-1", "idle")])),
  run(
    "an idle thread without activity",
    ticked({ p: one([active]) }, [thread("t-1", "idle", null)]),
  ),
  run("a thread of unknown status", ticked({ p: one([active]) }, [thread("t-1", "unknown")])),
  run("a thread missing from the snapshot", ticked({ p: one([active]) }, [])),
  run(
    "a thread missing from a partial listing",
    ticked(
      { p: one([active]) },
      [],
      {},
      {
        listing: { coverage: "partial", harness: "t3" },
      },
    ),
  ),
  run(
    "a thread present in a partial listing",
    ticked(
      { p: one([active]) },
      [thread("t-1")],
      {},
      {
        listing: { coverage: "partial", harness: "t3" },
      },
    ),
  ),
  run(
    "a thread missing from an open listing without a harness",
    ticked(
      { p: one([active]) },
      [],
      {},
      {
        listing: { coverage: "open" },
      },
    ),
  ),
  run(
    "a thread missing from an open listing of another harness",
    ticked(
      { p: one([row("a-1", "in progress", "no", "t-1", '{"t-1": "codex"}')]) },
      [],
      {},
      {
        listing: { coverage: "open", harness: "t3" },
      },
    ),
  ),
  run(
    "a thread of another harness than the listing",
    ticked(
      { p: one([row("a-1", "in progress", "no", "t-1", '{"t-1": "codex"}')]) },
      [thread("t-1")],
      {},
      {
        listing: { coverage: "partial", harness: "t3" },
      },
    ),
  ),
  run(
    "many missing threads",
    ticked(
      {
        p: one(
          Array.from({ length: 14 }, (_, at) =>
            row(`a-${at}`, "in progress", "no", `thread-${at}`),
          ),
        ),
      },
      [],
    ),
  ),
  run(
    "many missing threads of a partial listing",
    ticked(
      {
        p: one(
          Array.from({ length: 14 }, (_, at) =>
            row(`a-${at}`, "in progress", "no", `thread-${at}`),
          ),
        ),
      },
      [thread("thread-0")],
      {},
      {
        listing: { coverage: "partial" },
      },
    ),
  ),
  run(
    "a long thread id",
    ticked({ p: one([row("a-1", "in progress", "no", "x".repeat(200))]) }, []),
  ),
  run(
    "quoted thread ids",
    ticked({ p: one([row("a-1", "in progress", "no", "it's-1, a.b-2, c:3")]) }, []),
  ),
  run(
    "two threads of one item",
    ticked({ p: one([row("a-1", "in progress", "no", "t-1, t-2")]) }, [
      thread("t-1"),
      thread("t-2", "running", "2026-03-04T01:00:00Z"),
    ]),
  ),
  run(
    "a thread shared by two items",
    ticked(
      { p: one([row("a-1", "in progress", "no", "t-1"), row("a-2", "in progress", "no", "t-1")]) },
      [thread("t-1")],
    ),
  ),
  run(
    "work types",
    ticked({ p: one([active]) }, [
      { ...thread("t-1", "running", "2026-03-04T04:30:00Z"), work_type: "docs" },
    ]),
  ),
  run(
    "a pending background task",
    ticked({ p: one([active]) }, [{ ...thread("t-1", "idle"), pending_background_work: true }]),
  ),
  run(
    "a finished thread with background work",
    ticked({ p: one([active]) }, [
      { ...thread("t-1", "idle"), last_run_outcome: "completed", pending_background_work: true },
    ]),
  ),
  run(
    "a stalled thread with background work",
    deferred(
      ticked({ p: one([active]) }, [
        { ...thread("t-1", "idle", "2026-03-04T01:00:00Z"), pending_background_work: true },
      ]),
    ),
  ),
  run(
    "a wait kind",
    ticked({ p: one([active]) }, [
      { ...thread("t-1", "running", "2026-03-04T01:00:00Z"), wait_kind: "approval" },
    ]),
  ),
  run(
    "items that are done, pending or need the owner",
    ticked(
      {
        p: one([
          row("a-1", "done", "no", "t-1"),
          row("a-2", "pending", "no", "t-2"),
          row("a-3", "in progress", "yes: pick one", "t-3"),
          row("a-4", "in progress", "no", "t-4"),
        ]),
      },
      [thread("t-4")],
    ),
  ),
  run("a plan without a current state", ticked({ p: "# notes\n\nJust text.\n" }, [])),
  run("an empty plan", ticked({ p: "" }, [])),
  run(
    "a plan with an owner placeholder",
    ticked({ p: one([active], "<owning-thread-id>") }, [thread("t-1")]),
  ),
  run("a plan without an owner", ticked({ p: one([active], null) }, [thread("t-1")])),
  run(
    "two plans",
    ticked({ b: one([row("b-1", "in progress", "no", "t-2")], "owner-2"), a: one([active]) }, [
      thread("t-1"),
      thread("t-2"),
    ]),
  ),
  run("a log beside a plan", ticked({ p: one([active]), "p.log": "# log\n" }, [thread("t-1")])),
  run("a plan hold", ticked({ p: one([active], "owner-1", paused("plan")) }, [thread("t-1")])),
  run("a plan hold without items", ticked({ p: one([], "owner-1", paused("plan")) }, [])),
  run(
    "an item hold",
    ticked(
      { p: one([active, row("a-2", "in progress", "no", "t-2")], "owner-1", paused("item a-1")) },
      [thread("t-1"), thread("t-2")],
    ),
  ),
  run("a ref hold", ticked({ p: one([active], "owner-1", paused("ref #12")) }, [thread("t-1")])),
  run(
    "a hold on a ref with a URL with a port and a query",
    ticked({ p: one([active], "owner-1", paused("ref https://example.test:8080/a%20b?q=1#f")) }, [
      thread("t-1"),
    ]),
  ),
  run(
    "a hold on a ref with a URL",
    ticked({ p: one([active], "owner-1", paused("ref https://example.test/x/y/issues/1")) }, [
      thread("t-1"),
    ]),
  ),
  run(
    "holds of two owners",
    ticked(
      {
        b: one([row("b-1", "in progress", "no", "t-2")], "owner-2", paused("plan")),
        a: one([active], "owner-1", paused("item a-1")),
      },
      [thread("t-1"), thread("t-2")],
    ),
  ),
  run("a hold on an ownerless plan", ticked({ p: one([active], null, paused("plan")) }, [])),
  run(
    "holds beside a partial listing",
    ticked(
      { p: one([active], "owner-1", paused("plan")) },
      [],
      {},
      {
        listing: { coverage: "partial" },
      },
    ),
  ),
  run(
    "a plan with CRLF lines",
    ticked({ p: one([active]).replaceAll("\n", "\r\n") }, [thread("t-1")]),
  ),
  run(
    "a plan with a table of another width",
    ticked(
      {
        p: one([active])
          .replace(header, "| ID | Item | State | Needs owner | Threads |")
          .replace(rule, "| --- | --- | --- | --- | --- |")
          .replace(active, "| a-1 | a-1 | in progress | no | t-1 |"),
      },
      [thread("t-1")],
    ),
  ),
  run("a snapshot with notes", ticked({ p: one([active]) }, [thread("t-1"), 5, { id: "a b" }])),

  run(
    "a stalled thread",
    deferred(ticked({ p: one([active]) }, [thread("t-1", "idle", "2026-03-04T01:00:00Z")])),
  ),
  run(
    "a failed thread",
    deferred(
      ticked({ p: one([active]) }, [{ ...thread("t-1", "idle"), last_run_outcome: "failed" }]),
    ),
  ),
  run(
    "a finished thread",
    deferred(
      ticked({ p: one([active]) }, [{ ...thread("t-1", "idle"), last_run_outcome: "completed" }]),
    ),
  ),
  run(
    "an item without a thread",
    deferred(ticked({ p: one([row("a-1", "in progress", "no")]) }, [])),
  ),
  run(
    "a thread that is not open",
    deferred(
      ticked(
        { p: one([row("a-1", "in progress", "no", "t-1", '{"t-1": "t3"}')]) },
        [],
        {},
        {
          listing: { coverage: "open", harness: "t3" },
        },
      ),
    ),
  ),
  run(
    "a plan with an owner under another owner",
    deferred(
      ticked({ p: one([active]) }, [{ ...thread("t-1", "idle"), last_run_outcome: "cancelled" }]),
    ),
  ),
  run("an owner", deferred(ticked({ p: one([active]) }, [thread("t-1")])), ["--mine", "owner-1"]),
  run(
    "a legacy snapshot beside a plan",
    deferred(
      ticked({ p: one([active]) }, [thread("t-1")], {
        home: { "plans/p.md": one([active]), "plans/p.threads.json": "{}" },
      }),
    ),
  ),
  run(
    "a plan with two tables",
    deferred(ticked({ p: one([active]) + "\n" + one([active]) }, [thread("t-1")])),
  ),
  run(
    "a plan that is a folder",
    deferred(ticked({}, [thread("t-1")], { homeDirs: ["plans/p.md"] })),
  ),
  run(
    "a plan that is a link",
    deferred(
      ticked({ target: one([active]) }, [thread("t-1")], {
        homeLinks: { "plans/p.md": "target.md" },
      }),
    ),
  ),
  run(
    "a plan with a non-ASCII line",
    ticked({ p: "\u00ff caf\u00e9\n" + one([active]) }, [thread("t-1")]),
  ),
  run(
    "a plan that is a FIFO",
    deferred(ticked({}, [thread("t-1")], { homeFifos: ["plans/p.md"] })),
  ),
  run(
    "a thread row that is codex",
    deferred(ticked({ p: one([active]) }, [{ ...thread("t-1"), harness: "codex" }])),
  ),
  run(
    "a listing field that is not text",
    deferred(ticked({ p: one([active]) }, [], {}, { listing: { harness: 5 } })),
  ),
  run(
    "an empty folder with an unreadable listing time",
    deferred(ticked({}, [thread("t-1", "idle", "2026-03-04T01:00:00ZZ")])),
  ),
  tick("a plan beside the empty state", ["--snapshot", "s.json", ...NOW], {
    ...ticked({ p: one([active]) }, [thread("t-1")]),
    files: { "s.json": emptyThreads },
  }),
];

await runCases(cases);
