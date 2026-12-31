import { join } from "node:path";

import { holdLockDb } from "../../src/commands/shared/lock-db.ts";
import type { RouteContext, SliceCCommand } from "../../src/slice-router/entry.ts";
export { guardDefer } from "./write-guard.ts";

type Step = readonly [SliceCCommand, ...string[]];
type Spec = {
  name: string;
  kind: "read-only" | "mutating" | "defer";
  steps: Step[];
  /** `defer` cases: what the reason of every deferred step contains. */
  why?: string;
  /** Files below the working directory and below HOME (which also holds assets.yaml). */
  work?: Record<string, string>;
  home?: Record<string, string>;
  /** Working directory below `work`; `git` runs `git init` in `work` first (`commit` adds a commit). */
  cwd?: string;
  git?: boolean | "commit";
  /** Lay the host identity the ledger writer needs. */
  host?: boolean;
  route?: Partial<RouteContext>;
  /** Text the written tree must contain, so a case cannot pass by recording the wrong thing. */
  wrote?: string;
  /** A `defer` case whose oracle really changes the sandbox, so the hand-over is not just caution. */
  oracleWrites?: boolean;
};
type Extra = Partial<Omit<Spec, "name" | "kind" | "steps" | "why">>;
const make =
  (kind: Spec["kind"]) =>
  (name: string, steps: Step[], extra: Extra = {}): Spec => ({ ...extra, name, kind, steps });
const [ro, mut] = [make("read-only"), make("mutating")];
const dfr = (name: string, why: string, steps: Step[], extra: Extra = {}): Spec => ({
  ...make("defer")(name, steps, extra),
  why,
});
const words = (text: string): string[] => text.split(" ");
const plan = (...state: string[]): string =>
  [
    "# Plan\n\n## Current state",
    ...state,
    "\n| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |",
    "| a | First | pending | no |\n\n## History\n\n- started\n",
  ].join("\n");
const HEAD = "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
const SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";
/** A plan with the nine standard Items columns, the only table `plan close` rewrites natively. */
const wide = (...items: string[]): string =>
  [
    "# Plan\n\n## Current state\nOwner thread: t-1\n",
    HEAD,
    SEP,
    ...items,
    "\n## History\n- x\n",
  ].join("\n");
const OPEN = "| a | First | pending | #1 | no |  | wait |  |  |";
const NO_ID_PLAN = [
  "# Plan\n\n## Current state\nOwner thread: t-1\n",
  "| Item | State | Needs owner |",
  "| --- | --- | --- |",
  "| First | pending | no |",
].join("\n");
const NESTED_OWNER_PLAN = [
  "# Plan\n\n## Current state\nOwner thread: t-1\n  - nested\n",
  HEAD,
  SEP,
  OPEN,
].join("\n");
const ITEM_NOW = words("--now 2026-02-03T04:05:06Z");
const SHIPPED = "| b | Second | done | #2 | no |  | ok |  | 2026-01-01T00:00:00+00:00 |";
const CLOSE = words("--note wrap-up --now 2026-02-03T04:05:06+02:00");
const paused = plan('<!-- orch:paused {"plan": "waiting"} -->');
const closed = plan("<!-- orch:closed 2026-01-02T03:04:05+00:00 -->");
const row = JSON.stringify({ ts: "2025-01-01T00:00:00+00:00", event: "select", repo: "r" }) + "\n";
const P = { "p.md": plan() };
const LEDGER = { "ledger.jsonl": row };

export const planCases: Spec[] = [
  // Plans: plan-check is read-only; pause, resume and plan reopen rewrite the plan file.
  ro("plan-check reads a plan", [["plan-check", "p.md"]], { work: P }),
  ro("plan-check --full", [["plan-check", "p.md", "--full"]], { work: P }),
  ro("plan-check of a missing plan", [["plan-check", "gone.md"]]),
  ro("plan-check --max-lines", [["plan-check", "p.md", "--max-lines", "5"]], { work: P }),
  mut("pause", [["pause", "--plan", "p.md", "--reason", "because"]], { work: P }),
  mut("resume", [["resume", "--plan", "p.md"]], { work: { "p.md": paused } }),
  mut(
    "pause then resume",
    [
      ["pause", "--plan", "p.md", "--reason", "r"],
      ["resume", "--plan", "p.md"],
    ],
    { work: P },
  ),
  mut("plan reopen", [["plan", "reopen", "p.md"]], { work: { "p.md": closed } }),
  mut("plan reopen in a git subdirectory", [["plan", "reopen", "p.md"]], {
    work: { "sub/p.md": closed },
    cwd: "sub",
    git: true,
  }),
  ro("pause of a plan that is not there", [["pause", "--plan", "gone.md", "--reason", "x"]]),
  ro("resume of a plan that is not there", [["resume", "--plan", "gone.md"]]),
  ro("plan close of a plan that is not there", [["plan", "close", "gone", "--note", "done"]]),
  ro("plan reopen of a plan that is not there", [["plan", "reopen", "gone"]]),
  ro("item of a plan that is not there", [["item", "gone", "a"]]),
  ro("decide --reject of a plan that is not there", [["decide", "gone", "a", "--reject"]]),
  ro("pause of one item of a missing plan", [
    ["pause", "--plan", "gone.md", "--item", "a", "--reason", "x"],
  ]),
  ro("item lifecycle mode", [["item", "lifecycle", "x"]]),
  dfr("decide that records a decision", "records a gate", [["decide", "gone", "a", "go"]]),
  mut("plan close retires the open rows", [["plan", "close", "p.md", ...CLOSE]], {
    work: { "p.md": wide(OPEN, SHIPPED) },
    wrote: "orch:closed 2026-02-03T02:05:06+00:00",
  }),
  mut(
    "plan close --outcome dropped",
    [["plan", "close", "p.md", ...CLOSE, "--outcome", "dropped"]],
    { work: { "p.md": wide(OPEN, SHIPPED) }, wrote: "dropped" },
  ),
  dfr(
    "plan close of a table without the nine columns",
    "flag needs argparse",
    [["plan", "close", "p.md", ...CLOSE]],
    { work: P },
  ),
  mut(
    "plan close with an unsettled dispatch receipt beside the plan",
    [["plan", "close", "p.md", ...CLOSE]],
    {
      work: {
        "p.md": wide(OPEN),
        "p.md.dispatch.json": JSON.stringify({
          [`launch-${"0".repeat(32)}`]: { item: "a", step: "review", state: "pending" },
        }),
      },
      wrote: "item closed",
    },
  ),
  dfr(
    "plan close with a --now without an offset",
    "--now needs the oracle",
    [["plan", "close", "p.md", "--note", "x", "--now", "2026-02-03T04:05:06"]],
    { work: { "p.md": wide(OPEN) } },
  ),
  mut(
    "item updates a plan row",
    [["item", "p.md", "a", "--state", "in-progress", "--note", "working", ...ITEM_NOW]],
    { work: { "p.md": wide(OPEN) }, wrote: "working" },
  ),
  mut(
    "decide appends and routes message",
    [["decide", "p.md", "a", "ship it", "--source", "t-2", ...ITEM_NOW]],
    { work: { "p.md": wide(OPEN) }, wrote: "ship it" },
  ),
  mut(
    "decide from owner continues",
    [["decide", "p.md", "a", "proceed", "--source", "t-1", ...ITEM_NOW]],
    { work: { "p.md": wide(OPEN) }, wrote: "proceed" },
  ),
  mut("item --new adds a plan row", [["item", "p.md", "Brand new thing", "--new", ...ITEM_NOW]], {
    work: { "p.md": wide(OPEN) },
    wrote: "Brand new thing",
  }),
  // Python refuses a generated ID even with --new, once it holds the plan's lock database.
  mut(
    "item --new with a generated-looking ID",
    [["item", "p.md", "i-0123abcd", "--new", ...ITEM_NOW]],
    { work: { "p.md": wide(OPEN) }, wrote: "lock database" },
  ),
  mut(
    "item --ref with a URL",
    [["item", "p.md", "a", "--ref", "https://u:p@example.com/pr/1", ...ITEM_NOW]],
    { work: { "p.md": wide(OPEN) }, wrote: "| https://example.com/pr/1 |" },
  ),
  mut("decide --reject on a plan", [["decide", "p.md", "a", "--reject"]], {
    work: { "p.md": wide(OPEN) },
    wrote: "lock database",
  }),
  mut("item on a table without ID column", [["item", "p.md", "a", "--state", "done"]], {
    work: { "p.md": NO_ID_PLAN },
    wrote: "lock database",
  }),
  dfr(
    "decide with nested Owner thread bullet",
    "missing owner, closed plan or invalid table records gate hold",
    [["decide", "p.md", "a", "go"]],
    { work: { "p.md": NESTED_OWNER_PLAN }, oracleWrites: true },
  ),
  mut("pause of one item", [["pause", "--plan", "p.md", "--item", "a", "--reason", "x"]], {
    work: P,
  }),
  mut("pause of a plan with child threads", [["pause", "--plan", "p.md", "--reason", "x"]], {
    work: { "p.md": plan("| 1 | thread t-1 |") },
  }),
  dfr(
    "plan reopen under a checkout policy",
    "repository policy present",
    [["plan", "reopen", "p.md"]],
    { work: { "AGENTS.md": "# a\n", "sub/p.md": closed }, cwd: "sub", git: true },
  ),
  dfr(
    "pause beside a ledger",
    "plans or ledger present",
    [["pause", "--plan", "p.md", "--reason", "x"]],
    { work: P, home: LEDGER },
  ),
];

export { type Spec, ro, mut, dfr, words, plan, P, LEDGER };

export function seedUpstreamLock(home: string): void {
  holdLockDb(join(home, "ledger.jsonl.retro.lock.sqlite")).release();
}
