import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  SLICE_C_COMMANDS,
  dispatchSliceC,
  type RouteContext,
  type SliceCCommand,
  type SliceCResult,
} from "./entry.ts";

// Slice C end to end: every case goes through `dispatchSliceC` with engine `ts` and is replayed at
// the same path next to the real orch.py (`ORCH_BIN`, else the checkout's orch.py). `read-only` and
// `mutating` cases must match exit code, stdout, stderr and the whole file tree (type, mode, bytes)
// byte for byte, with only the random idempotency keys and lease tokens normalized; `mutating`
// cases must also have changed the tree, so a case cannot pass by writing nothing. `defer` cases
// must hand over for the stated reason and leave the sandbox exactly as laid out. The coverage
// table in README.md lists the same rows.
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const rx = (source: TemplateStringsArray): RegExp => pythonRegex(source.raw.join(""));
const KEY = '"idempotency_key":"';
const HEX = rx`^[0-9a-f]{32}\Z`;
const MINTED = rx`^[A-Za-z0-9_-]{32}\Z`;
const TOKEN_LINE = pythonRegex(String.raw`^token: (\S+)$`, "m");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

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
type Outcome = { code: number | null; stdout: string; stderr: string };
type Tree = Record<string, string>;
type Box = { home: string; work: string; env: Record<string, string> };

const make =
  (kind: Spec["kind"]) =>
  (name: string, steps: Step[], extra: Extra = {}): Spec => ({ ...extra, name, kind, steps });
const [ro, mut] = [make("read-only"), make("mutating")];
const dfr = (name: string, why: string, steps: Step[], extra: Extra = {}): Spec => ({
  ...make("defer")(name, steps, extra),
  why,
});

const engine = (runtime: Record<string, unknown>): unknown => ({ preferences: { runtime } });
const HOST = "0123456789abcdef0123456789abcdef\n";
const TELEMETRY_ON = { "assets.yaml": "preferences:\n  ledger:\n    usage_enabled: true\n" };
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
const SELECT = words(
  "--event select --repo r --complexity trivial --risk low --provider openai --model gpt " +
    "--effort low --role reviewer --now 2026-01-01T00:00:00+00:00",
);
const IMPLEMENTER = SELECT.map((arg) => (arg === "reviewer" ? "implementer" : arg));
const COMPLETE = words(
  "--event complete --repo r --complexity hard --risk high --provider claude --model opus " +
    "--effort high --outcome ok --role reviewer --now 2026-01-01T00:05:00+00:00",
);
const POLICY_FRICTION = words(
  "--event friction --ref x --note n --repo r --now 2026-01-01T00:00:00+00:00",
);
const FRICTION = [...POLICY_FRICTION, "--category", "unknown", "--severity", "P2"];
const listing = JSON.stringify({
  threads: [{ threadId: "t-1", status: "running", updatedAt: "2026-12-01T10:00:00Z" }],
  nextCursor: null,
  total: 1,
});
const row = JSON.stringify({ ts: "2025-01-01T00:00:00+00:00", event: "select", repo: "r" }) + "\n";
const TURN = words("--resource ci-runners --now 2026-12-21T10:00:00+01:00");
const HELD = words("--token-file %T");
const LEASE = ["--owner", "me", "--operation", "restart pool"];
const TARGET = "maintainers/sample-skill";
const RETRO = { repo: "demo-app", ts: "2026-12-21T10:00:00+00:00", claim: "c1" };
const BOUND = [
  { event: "retro", phase: "start", ...RETRO },
  { event: "filing", ref: "group", issue: "#12", ...RETRO },
]
  .map((one) => `${JSON.stringify(one)}\n`)
  .join("");
const ROUTE = words(
  `--repo demo-app --claim c1 --upstream https://github.com/team/demo-app/issues/12 ` +
    `--target-repo ${TARGET} --now 2026-12-21T11:00:00+00:00`,
);
const P = { "p.md": plan() };
const L = { "l.json": listing };
const LEDGER = { "ledger.jsonl": row };
const HYBRID = engine({ engine: "hybrid" });

const specs: Spec[] = [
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
  dfr("pause of one item of a missing plan", "flag needs argparse", [
    ["pause", "--plan", "gone.md", "--item", "a", "--reason", "x"],
  ]),
  dfr("item lifecycle mode", "item mode", [["item", "lifecycle", "x"]]),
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
  dfr(
    "plan close with dispatch receipts beside the plan",
    "dispatch receipts or the forge cache present",
    [["plan", "close", "p.md", ...CLOSE]],
    { work: { "p.md": wide(OPEN), "p.md.dispatch.json": "{}\n" } },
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
  dfr(
    "decide --reject on a plan",
    "plan is not a bare name that is absent",
    [["decide", "p.md", "a", "--reject"]],
    { work: { "p.md": wide(OPEN) } },
  ),
  dfr(
    "item on a table without ID column",
    "unsupported Items table",
    [["item", "p.md", "a", "--state", "done"]],
    { work: { "p.md": NO_ID_PLAN } },
  ),
  dfr(
    "decide with nested Owner thread bullet",
    "nested Owner thread bullet",
    [["decide", "p.md", "a", "go"]],
    { work: { "p.md": NESTED_OWNER_PLAN } },
  ),
  dfr(
    "pause of one item",
    "flag needs argparse",
    [["pause", "--plan", "p.md", "--item", "a", "--reason", "x"]],
    { work: P },
  ),
  dfr(
    "pause of a plan with child threads",
    "a pause lists child threads",
    [["pause", "--plan", "p.md", "--reason", "x"]],
    { work: { "p.md": plan("| 1 | thread t-1 |") } },
  ),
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
  // Ledger: log --event select|complete appends a row; the rest decides refusals and empty views.
  mut("log --event select", [["log", ...SELECT]], { host: true }),
  mut(
    "log --event select then complete",
    [
      ["log", ...SELECT],
      ["log", ...COMPLETE],
    ],
    { host: true },
  ),
  mut("log --event select by an implementer outside a checkout", [["log", ...IMPLEMENTER]], {
    host: true,
  }),
  mut("log --event select by an implementer in a checkout", [["log", ...IMPLEMENTER]], {
    host: true,
    work: { "a.txt": "a\n" },
    git: "commit",
    wrote: '"checkout_head":"',
  }),
  ro(
    "log --handback with select",
    [["log", "--event", "select", "--repo", "r", "--role", "reviewer", "--handback"]],
    { host: true },
  ),
  ro("log --event friction without its flags", [["log", "--event", "friction"]]),
  ro("log --event retro without --repo", [["log", "--event", "retro"]]),
  ro("history of an empty ledger", [["history"]]),
  ro("history of an unknown ref", [["history", "--ref", "x"]]),
  ro("history --all", [["history", "--all"]]),
  ro("ledger-check of an empty ledger", [["ledger-check"]]),
  ro("handback --query without a receipt", [["handback", "--ref", "x", "--query", "summary"]]),
  ro("digest of a missing input", [["digest", "--from", "codex", "--input", "none.jsonl"]]),
  ro("digest with the wrong source flags", [["digest", "--from", "t3"]]),
  ro("report without its flags", [["report"]]),
  dfr("report", "a report appends to the ledger", [["report", "--event", "e", "--kind", "ack"]]),
  mut("log --event select with --ref", [["log", ...SELECT, "--ref", "x"]], {
    host: true,
    wrote: '"ref_identity"',
  }),
  mut(
    "log --event select then complete with --ref",
    [
      ["log", ...SELECT, "--ref", "x"],
      ["log", ...COMPLETE, "--ref", "x"],
    ],
    { host: true, wrote: '"event":"complete"' },
  ),
  mut("log --event friction", [["log", ...FRICTION]], { host: true, wrote: '"event":"friction"' }),
  dfr(
    "log --ref with a URL",
    "URL text needs Python",
    [["log", ...SELECT, "--ref", "https://example.com/o/r/pull/1"]],
    { host: true },
  ),
  mut("log --event friction without a category and a severity", [["log", ...POLICY_FRICTION]], {
    host: true,
    wrote: '"severity":"P3"',
  }),
  dfr(
    "log --event friction without --repo",
    "repository name needs the derivation rules",
    [["log", "--event", "friction", "--ref", "x", "--note", "n"]],
    { host: true, oracleWrites: true },
  ),
  dfr("log --event revert", "repository name needs the derivation rules", [
    ["log", "--event", "revert", "--ref", "x"],
  ]),
  mut(
    "log --event revert with --repo",
    [
      [
        "log",
        "--event",
        "revert",
        "--ref",
        "#12",
        "--repo",
        "r",
        ...words("--now 2026-01-01T00:00:00+00:00"),
      ],
    ],
    { host: true, wrote: '"event":"revert"' },
  ),
  dfr("log --event friction with a --ref outside the plain shape", "--ref needs Python", [
    ["log", ...FRICTION.map((arg) => (arg === "x" ? "a#b" : arg))],
  ]),
  dfr(
    "log --event retro",
    "retro without --phase or --claim",
    [["log", "--event", "retro", "--repo", "r"]],
    {
      host: true,
    },
  ),
  dfr("log --handback with real flags", "flag needs argparse", [["log", ...SELECT, "--handback"]], {
    host: true,
  }),
  ro("history with rows", [["history"]], { home: LEDGER }),
  dfr("ledger-check with rows", "plans or ledger present", [["ledger-check"]], { home: LEDGER }),
  dfr(
    "digest of a present input",
    "source present",
    [["digest", "--from", "codex", "--input", "in.jsonl"]],
    { work: { "in.jsonl": "{}\n" } },
  ),
  ro("handback of a report without status", [["handback", "--ref", "x", "--report", "r.md"]], {
    work: { "r.md": "text\n" },
  }),
  dfr(
    "handback of a blocked report",
    "report present",
    [["handback", "--ref", "x", "--report", "r.md"]],
    { work: { "r.md": "STATUS: BLOCKED\n" } },
  ),
  // Board: snapshot --from t3 and a batch tick over a plans folder write; board is a read.
  ro("snapshot --from t3 prints", [["snapshot", "--from", "t3", "l.json"]], { work: L }),
  mut("snapshot --from t3 --out", [["snapshot", "--from", "t3", "l.json", "--out", "s.json"]], {
    work: L,
  }),
  ro("snapshot without a listing", [["snapshot"]]),
  ro("board without a plans folder", [["board"]]),
  ro("tick of a missing snapshot", [["tick", "none.json"]]),
  ro("tick of a listing without a plans folder", [["tick", "--from", "t3", "l.json"]], { work: L }),
  ro("board with a plans folder holding no plan", [["board"]], {
    home: { "plans/notes.txt": "x\n" },
  }),
  ro("board with a plan in the plans folder", [["board"]], { home: { "plans/p.md": plan() } }),
  mut(
    "tick of a listing over a plans folder",
    [["tick", "--from", "t3", "l.json", ...words("--now 2026-03-04T05:06:07Z")]],
    {
      work: L,
      home: { "plans/p.md": plan() },
      wrote: '"observed_at": "2026-03-04T05:06:07+00:00"',
    },
  ),
  mut(
    "tick --mine over a plan with a child plan",
    [["tick", "--from", "t3", "l.json", ...words("--now 2026-03-04T05:06:07Z --mine owner-1")]],
    {
      work: L,
      home: {
        "plans/p.md": plan("Owner thread: owner-1"),
        "plans/c.md": plan("Owner thread: child-1", "Reports to: owner-1"),
      },
      wrote: '"observed_at": "2026-03-04T05:06:07+00:00"',
    },
  ),
  ro("board --all without --models", [["board", "--all"]]),
  ro("board --nudge with --publish", [["board", "--publish", "b.md", "--nudge"]]),
  dfr("board --publish", "board publish writes a file", [["board", "--publish", "b.md"]]),
  dfr("board --json", "flag needs argparse", [["board", "--json"]]),
  ro(
    "snapshot --from codex without session metadata",
    [["snapshot", "--from", "codex", "l.json"]],
    {
      work: { "l.json": "{}\n" },
    },
  ),
  dfr(
    "snapshot --from codex with an explicit dot segment",
    "path form needs Python",
    [["snapshot", "--from", "codex", "./rollout.jsonl", "--out", "s.json"]],
    {
      work: {
        "rollout.jsonl":
          '{"type":"session_meta","payload":{"id":"00000000-0000-4000-8000-000000000001"}}\n',
        "s.json": "unchanged\n",
      },
    },
  ),
  ro("worktrees outside a repository", [["worktrees"]]),
  ro("prod-check outside production", [["prod-check", "--repo-dir", ".", "--target", "dev"]]),
  // Retro: only the empty-sandbox answers; ledgers, plans, reservations and upstream filing defer.
  ro("retro-check without --repo", [["retro-check"]]),
  ro("backlog without --repo", [["backlog"]]),
  ro("backlog of a plan that is absent", [["backlog", "--repo", "r", "--plan", "gone"]]),
  ro("backlog of an empty sandbox", [["backlog", "--repo", "r"]]),
  ro("retro-check of an empty ledger", [["retro-check", "--repo", "r"]]),
  ro("retro-check mode refusal", [["retro-check", "--repo", "r", "--severity", "P1"]]),
  // `retro-check --upstream` is decided in `commands/retro` on a quiet host: the refusals before any
  // write, then the routing from the plain ledger (which takes the retro lock, like the oracle).
  ro("retro-check --upstream without the active claim", [
    ["retro-check", "--repo", "r", "--upstream", "1"],
  ]),
  mut("retro-check --upstream of an unknown retro", [["retro-check", ...ROUTE]], {
    home: { "ledger.jsonl": "" },
  }),
  mut(
    "retro-check --upstream of a live retro holds for owner approval",
    [["retro-check", ...ROUTE]],
    {
      home: { "ledger.jsonl": BOUND },
    },
  ),
  dfr(
    "retro-check --upstream-issue files upstream through gh",
    "filing upstream calls GitHub",
    [["retro-check", ...ROUTE, "--upstream-issue", `https://github.com/${TARGET}/issues/42`]],
    { home: { "ledger.jsonl": BOUND } },
  ),
  dfr(
    "retro-check --upstream beside an assets file",
    "assets present or unreadable",
    [["retro-check", ...ROUTE]],
    { home: { "ledger.jsonl": BOUND, "assets.yaml": "{}\n" } },
  ),
  ro("retro-check of a ledger", [["retro-check", "--repo", "r"]], { home: LEDGER }),
  dfr(
    "retro-check of a ledger with friction",
    "backlog advice needs the ranking",
    [["retro-check", "--repo", "r"]],
    { home: { "ledger.jsonl": '{"event":"friction","repo":"r"}\n' } },
  ),
  dfr("backlog with a ledger", "plans or ledger present", [["backlog", "--repo", "r"]], {
    home: LEDGER,
  }),
  // Ops: operator-turn leases are real writes; usage and check answer only their refusals.
  ro("operator-turn status of a free turn", [["operator-turn", "status", ...TURN]]),
  ro("operator-turn --json", [["operator-turn", "status", ...TURN, "--json"]]),
  mut("operator-turn acquire, verify, renew, status, release", [
    ["operator-turn", "acquire", ...TURN, ...LEASE],
    ["operator-turn", "verify", ...TURN, ...HELD],
    ["operator-turn", "renew", ...TURN, ...HELD, "--ttl-seconds", "600"],
    ["operator-turn", "status", ...TURN],
    ["operator-turn", "release", ...TURN, ...HELD],
  ]),
  mut("operator-turn break", [
    ["operator-turn", "acquire", ...TURN, ...LEASE],
    ["operator-turn", "break", ...TURN, "--reason", "gone"],
  ]),
  dfr("status with an invalid state", "invalid status state choice", [
    ["status", "alpha", "unknown"],
  ]),
  ro("usage with telemetry off", [["usage", "--from", "manual"]]),
  ro("check of an unreadable --available file", [["check", "--available", "@missing.json"]]),
  ro("usage with an assets file that disables telemetry", [["usage", "--from", "manual"]], {
    home: { "assets.yaml": "preferences:\n  ledger:\n    usage_enabled: false\n" },
  }),
  dfr("usage --repo", "flag needs argparse", [["usage", "--from", "manual", "--repo", "r"]]),
  // With telemetry on, a manual capture with a run id and a role is decided in `ops/usage.ts`
  // (its own differential suites); these two have nothing to record, so they stay with Python.
  dfr(
    "usage with telemetry on without a run identity",
    "the run identity needs Python",
    [["usage", "--from", "manual"]],
    { home: TELEMETRY_ON },
  ),
  dfr(
    "usage of another source with telemetry on",
    "only a manual single-run capture",
    [["usage", "--from", "claude"]],
    { home: TELEMETRY_ON },
  ),
  dfr("full check", "catalog and assets checks", [["check"]]),
  // The router: engine hybrid with a node slice, a node route without Node, the default engine.
  mut("engine hybrid with a node slice", [["pause", "--plan", "p.md", "--reason", "r"]], {
    work: P,
    route: { assets: HYBRID, nodeSlices: ["pause"], nativeAvailable: false },
  }),
  dfr(
    "a node route without Node",
    "Node 26 runtime unavailable",
    [["pause", "--plan", "p.md", "--reason", "r"]],
    {
      work: P,
      route: {
        assets: HYBRID,
        nodeSlices: ["pause"],
        nativeAvailable: false,
        nodeAvailable: false,
      },
    },
  ),
  dfr(
    "the default python engine",
    "runtime engine python",
    [["pause", "--plan", "p.md", "--reason", "r"]],
    { work: P, route: { assets: {} } },
  ),
];

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

/** Type, mode and bytes of everything below `dir`, except the checkout's own `.git`. */
function tree(dir: string): Tree {
  const found: Tree = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort())
        if (child !== ".git") visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (name.endsWith(".lock.sqlite")) found[name] = `lock database ${mode}`;
    else found[name] = `file ${mode} ${readFileSync(path).toString("latin1")}`;
  };
  visit(dir, ".");
  return found;
}

function build(spec: Spec, base: string): Box {
  rmSync(base, { recursive: true, force: true });
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  const identity = { ".local/state/agent-orchestration/host-id": HOST };
  lay(home, { ...spec.home, ...(spec.host === true ? identity : {}) });
  lay(work, spec.work ?? {});
  if (spec.cwd !== undefined) mkdirSync(join(work, spec.cwd), { recursive: true });
  const path = process.env.PATH ?? "";
  if (spec.git !== undefined && spec.git !== false) {
    const [fixed, me] = ["2026-01-01T00:00:00+00:00", "t@example.com"];
    const env = { PATH: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const dates = { GIT_AUTHOR_DATE: fixed, GIT_COMMITTER_DATE: fixed };
    const names = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: me, GIT_COMMITTER_NAME: "t" };
    const full = { ...env, ...dates, ...names, GIT_COMMITTER_EMAIL: me };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: work, stdio: "ignore", env: full });
    git("init", "-q", "-b", "main");
    if (spec.git === "commit") {
      git("add", "-A");
      git("commit", "-q", "-m", "one");
    }
  }
  const env = { PATH: path, HOME: home, LANG: "C.UTF-8" };
  return { home, work, env: { ...env, AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml") } };
}

function route(spec: Spec, env: Record<string, string>): RouteContext {
  const assets = engine({ engine: "ts" });
  return { assets, env, nativeAvailable: true, nodeAvailable: true, ...spec.route };
}

function runOracle(command: string, argv: string[], cwd: string, env: Box["env"]): Outcome {
  const done = spawnSync(orch.file, [...orch.lead, command, ...argv], {
    cwd,
    encoding: "utf8",
    input: "",
    timeout: 60_000,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

function runPort(spec: Spec, command: SliceCCommand, argv: string[], box: Box): Outcome {
  const cwd = join(box.work, spec.cwd ?? ".");
  const done: SliceCResult = guardDefer([command, ...argv], () =>
    dispatchSliceC(command, argv, { cwd, route: route(spec, box.env) }),
  );
  return done.status === "handled"
    ? { code: done.exitCode, stdout: done.stdout, stderr: done.stderr }
    : { code: null, stdout: "defer", stderr: done.reason };
}

type Played = { results: Outcome[]; files: Tree; tokens: string[] };

/** Replays one spec at `base`; the lease token of each acquire is kept for the later steps. */
function play(spec: Spec, base: string, port: boolean): Played {
  const box = build(spec, base);
  const secrets = mkdtempSync(join(tmpdir(), "slice-c-token-"));
  const tokens: string[] = [];
  const results: Outcome[] = [];
  try {
    for (const [command, ...rest] of spec.steps) {
      const argv = rest.map((arg) => arg.replaceAll("%T", join(secrets, "token")));
      const cwd = join(box.work, spec.cwd ?? ".");
      const result = port
        ? runPort(spec, command, argv, box)
        : runOracle(command, argv, cwd, box.env);
      const token = TOKEN_LINE.exec(result.stdout)?.[1];
      if (token !== undefined) {
        assert.match(token, MINTED);
        tokens.push(token);
        writeFileSync(join(secrets, "token"), token);
      }
      results.push(result);
    }
    return { results, files: tree(base), tokens };
  } finally {
    rmSync(secrets, { recursive: true, force: true });
  }
}

/** Lease tokens and their digests, and the random idempotency keys, compare as placeholders. */
function scrub(value: string, tokens: string[]): string {
  let text = value;
  for (const token of tokens)
    text = text.replaceAll(sha(token), "<sha>").replaceAll(token, "<token>");
  const [head = "", ...rest] = text.split(KEY);
  const masked = rest.map((part) => {
    assert.match(part.slice(0, 32), HEX);
    return `${KEY}<key>${part.slice(32)}`;
  });
  return head + masked.join("");
}

const scrubbed = (run: Played): { results: Outcome[]; files: Tree } => ({
  results: run.results.map(({ code, stdout, stderr }) => ({
    code,
    stdout: scrub(stdout, run.tokens),
    stderr: scrub(stderr, run.tokens),
  })),
  files: Object.fromEntries(Object.entries(run.files).map(([k, v]) => [k, scrub(v, run.tokens)])),
});

function checkDeferred(spec: Spec, base: string, initial: Tree, ported: Played): void {
  for (const one of ported.results) {
    assert.equal(one.code, null, JSON.stringify(ported.results));
    assert.ok(one.stderr.includes(spec.why ?? "?"), `${spec.why ?? "?"} not in ${one.stderr}`);
  }
  assert.deepEqual(ported.files, initial, "a deferred step must write nothing");
  if (spec.oracleWrites === true)
    assert.notDeepEqual(play(spec, base, false).files, initial, "the oracle records state");
}

function checkTokens(ported: Played): void {
  for (const token of ported.tokens) {
    const printed = ported.results.filter((one) => one.stdout.includes(token)).length;
    assert.equal(printed, 1, "the token is printed once, by acquire");
    assert.ok(!JSON.stringify(ported.results.map((one) => one.stderr)).includes(token));
    assert.ok(!JSON.stringify(ported.files).includes(token), "the token reached a file");
  }
}

void test("every Slice C command has a process case", () => {
  const seen = specs.flatMap((spec) => spec.steps.map(([command]) => command));
  assert.deepEqual([...new Set(seen)].sort(), [...SLICE_C_COMMANDS].sort());
});

for (const spec of specs) {
  await test(`${spec.kind}: ${spec.name}`, () => {
    const base = mkdtempSync(join(tmpdir(), "slice-c-"));
    try {
      build(spec, base);
      const initial = tree(base);
      // The port runs first at `base`: the oracle may write.
      const ported = play(spec, base, true);
      if (spec.kind === "defer") return checkDeferred(spec, base, initial, ported);
      const unhandled = ported.results.filter((one) => one.code === null);
      assert.deepEqual(unhandled, [], "every step is decided in TypeScript");
      assert.deepEqual(scrubbed(ported), scrubbed(play(spec, base, false)));
      if (spec.kind === "mutating") assert.notDeepEqual(ported.files, initial, "no write happened");
      else assert.deepEqual(ported.files, initial, "a read-only case wrote");
      const text = Object.values(ported.files).join("\n");
      assert.ok(spec.wrote === undefined || text.includes(spec.wrote), spec.wrote);
      checkTokens(ported);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await test("a python route (default engine or per-command pin) writes nothing for any command", () => {
  const base = mkdtempSync(join(tmpdir(), "slice-c-"));
  const pins = Object.fromEntries(SLICE_C_COMMANDS.map((name) => [name, "python"]));
  const routes = [
    { assets: {}, reason: "runtime engine python" },
    { assets: engine({ engine: "ts", slice_overrides: pins }), reason: "explicit override" },
  ];
  try {
    const spec = mut("sweep", [], { work: { ...P, ...L }, host: true });
    for (const { assets, reason } of routes) {
      const box = build(spec, base);
      const before = tree(base);
      for (const name of SLICE_C_COMMANDS) {
        const [, ...argv] = specs.flatMap((one) => one.steps).find(([c]) => c === name) ?? [name];
        const ctx = { cwd: box.work, route: route({ ...spec, route: { assets } }, box.env) };
        assert.deepEqual(dispatchSliceC(name, argv, ctx), { status: "defer", reason }, name);
      }
      assert.deepEqual(tree(base), before, "the python bridge route must write nothing");
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
