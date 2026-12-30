// F12 rows for `receiptQueueStatus` (`queue_status`, `land-check --status`) and the D5 closing a
// merged receipt records; queue-status.process.test.ts compares the rest with Python.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { Defer } from "../../review/report-text.ts";
import type { MergedClosing } from "../ports.ts";
import {
  INSPECT,
  LandingInvariant,
  nodeStateFiles,
  pyJsonLoads,
  receiptQueueStatus,
  statusCommand,
  type AdvicePlan,
  type PyJson,
  type PyObject,
  type StatusPorts,
} from "./entry.ts";
import { attemptPath } from "./markers.ts";

const [A, B, C, D] = ["a", "b", "c", "d"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const REF = "github.com/o/r#12";
const RECEIPT = {
  version: 1,
  decision: "land",
  queue: true,
  risk: "high",
  target: REF,
  repo: "github.com/o/r",
  ref: REF,
  base_ref: "main",
  head: A,
  base_tip: C,
  base: B,
  linked_issues: ["github.com/o/r#5", 7],
};
const ARGS = {
  ref: REF,
  risk: "high",
  adapter: "github",
  target: REF,
  receipt: "receipt.json",
  status: true,
  operation: null,
};
const ROUND = { event: "review-round", repo: "o/r", ref: "PR-12", head: A };

type Options = {
  readonly receipt?: unknown;
  readonly answer?: unknown;
  readonly rows?: readonly Readonly<Record<string, unknown>>[] | (() => never);
  readonly has?: boolean;
  readonly plan?: () => AdvicePlan;
  readonly advice?: StatusPorts["landingAdvice"];
  readonly note?: string;
};

/** A checkout directory with the receipt, the scripted collaborators and what they saw. */
function world(t: TestContext, options: Options = {}) {
  const dir = mkdtempSync(join(resolve(tmpdir()), "queue-status-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "co"));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify(options.receipt ?? RECEIPT));
  const lines: string[] = [];
  const closings: MergedClosing[] = [];
  const forged: PyJson[] = [];
  const rows = options.rows ?? [ROUND];
  const ports: StatusPorts = {
    files: nodeStateFiles(dir),
    locks: {
      lock: () => assert.fail("--status takes no lock"),
      tryLock: () => assert.fail("--status takes no lock"),
    },
    context: { env: { HOME: dir }, cwd: dir },
    out: (line) => lines.push(line),
    forge: (_args, current) => {
      forged.push(current);
      return pyJsonLoads(JSON.stringify(options.answer ?? { status: "pending" }));
    },
    repoDir: () => join(dir, "co"),
    hasForgeRepo: () => options.has ?? true,
    advicePlan: options.plan ?? (() => ({ repoDir: "repo" })),
    landingAdvice: options.advice ?? (() => ""),
    closing: {
      reviewRows: typeof rows === "function" ? rows : () => rows,
      recorder: {
        record: (closing) => {
          closings.push(closing);
          return options.note;
        },
      },
    },
  };
  return { dir, ports, lines, closings, forged };
}

const NOTE = (cause: string) =>
  `note: PR lineage not recorded (${cause}); the merge stands; a follow-up PR starts without this lineage`;

void test("F12.1: a --status without its receipt, adapter or item asks for the whole command", (t) => {
  for (const args of [
    { ...ARGS, receipt: null },
    { ...ARGS, adapter: null },
    { ...ARGS, ref: "PR-12" },
    { ...ARGS, target: "github.com/o/r#13" },
    { ...ARGS, operation: "merge" },
    { ...ARGS, plan: true },
    { ...ARGS, clear_followup: "PR-1" },
  ]) {
    const { ports, lines } = world(t);
    assert.equal(receiptQueueStatus(ports, args), 3);
    const alone =
      "use --status --adapter ADAPTER --target ITEM --ref ITEM --risk LEVEL --receipt FILE alone";
    assert.deepEqual(lines, [`action: hold landing; ${alone}; retry with ${statusCommand(args)}`]);
  }
});

void test("F12.5 and D5: a merged receipt closes the newest accepted round at its head", (t) => {
  const rows = [
    { ...ROUND, repo: "o/r" },
    { ...ROUND, ref: "PR-13", repo: "other" },
    { ...ROUND, head: B, repo: "old-head" },
    { ...ROUND, event: "land-check", repo: "not-a-round" },
    { ...ROUND, ref: "caf\u00e9", repo: "unicode" },
    { ...ROUND, ref: "https://github.com/o/r/pull/12", repo: "acme/r" },
    { ...ROUND, ref: "", repo: "empty-ref" },
  ];
  const run = world(t, { answer: { status: "merged", sha: D }, rows, advice: () => "; retire it" });
  assert.equal(receiptQueueStatus(run.ports, ARGS), 0);
  assert.deepEqual(run.closings, [
    {
      repo: "acme/r",
      prRef: "https://github.com/o/r/pull/12",
      base: B,
      head: A,
      linkedIssues: ["github.com/o/r#5"],
    },
  ]);
  assert.deepEqual(run.lines, [
    `action: merged at ${D}; git -C ${shellQuote(join(run.dir, "co"))} fetch --all; retire it`,
  ]);
});

void test("D5: every way the closing is not recorded is a fixed note before the action", (t) => {
  const merged = { status: "merged", sha: D };
  const rows: [Options, string][] = [
    [{ rows: [{ ...ROUND, head: B }] }, "no accepted review round at the merged head"],
    [{ rows: [{ ...ROUND, ref: "PR-13" }] }, "no accepted review round at the merged head"],
    // A ref only Python's Unicode case folding keys is not accepted.
    [{ rows: [{ ...ROUND, ref: "caf\u00e9" }] }, "no accepted review round at the merged head"],
    [{ rows: () => assert.fail("/secret/ledger.jsonl") }, "the review ledger cannot be read"],
    [{ receipt: { ...RECEIPT, base: "short" } }, "the receipt names no reviewed range"],
    [{ receipt: { ...RECEIPT, base: undefined } }, "the receipt names no reviewed range"],
    [{ note: NOTE("the state store failed") }, "the state store failed"],
  ];
  for (const [options, cause] of rows) {
    const run = world(t, { ...options, answer: merged });
    assert.equal(receiptQueueStatus(run.ports, ARGS), 0);
    assert.equal(run.lines.length, 2, cause);
    assert.equal(run.lines[0], NOTE(cause));
    assert.ok(run.lines[1]?.startsWith(`action: merged at ${D}; git -C `) === true, cause);
  }
});

void test("D5, #1646 F1 and B5f: the worktree advice defers before the status call", (t) => {
  const run = world(t, {
    answer: { status: "merged", sha: D, checks_error: "oops" },
    plan: () => {
      throw new Defer("retire: auto removes worktrees after the merge");
    },
  });
  assert.throws(() => receiptQueueStatus(run.ports, ARGS), Defer);
  assert.deepEqual([run.forged, run.closings, run.lines], [[], [], []]);
  // A merged status gives the advice the plan read before the call.
  const plan = { text: "; advice" };
  const merged = world(t, {
    answer: { status: "merged", sha: D },
    plan: () => plan,
    advice: (_a, _head, read) => (read === plan ? "; advice" : "; another plan"),
  });
  assert.equal(receiptQueueStatus(merged.ports, ARGS), 0);
  assert.equal(merged.lines.at(-1)?.endsWith("fetch --all; advice"), true, merged.lines.join("\n"));
});

void test("F12.5: a merge without a full object name is no merge, and nothing is closed", (t) => {
  for (const answer of [{ status: "merged" }, { status: "merged", sha: "D".repeat(40) }]) {
    const run = world(t, { answer });
    assert.equal(receiptQueueStatus(run.ports, ARGS), 3);
    assert.deepEqual(run.closings, []);
    const unread = "make the adapter return pending, merged with sha, or removed with reason";
    assert.ok(
      run.lines.at(-1)?.startsWith(`action: hold landing; ${unread}; retry with `) === true,
    );
  }
});

void test("F12.2: an executable adapter inside the checkout is refused, and a later hold names its real path", (t) => {
  const inside = world(t);
  assert.equal(receiptQueueStatus(inside.ports, { ...ARGS, adapter: "co/adapter" }), 3);
  const refused = "run a trusted executable adapter outside the candidate checkout";
  assert.ok(inside.lines[0]?.startsWith(`action: hold landing; ${refused}; retry with `) === true);
  const outside = world(t, { has: false });
  const args = { ...ARGS, adapter: "./adapter" };
  assert.equal(receiptQueueStatus(outside.ports, args), 3);
  const real = { ...args, adapter: join(realpathSync(outside.dir), "adapter") };
  assert.deepEqual(outside.lines, [
    "action: hold landing; choose a checkout remote whose effective fetch URL matches the canonical " +
      `forge repository; retry with ${statusCommand(real)}`,
  ]);
});

void test("F12.6: GitHub's pending checks join a list's items, a str's characters or a dict's keys", (t) => {
  const pending = (value: unknown) => ({ status: "not admitted", pending_checks: value });
  for (const [value, shown] of [
    [["ci", "lint"], "ci, lint"],
    ["ab", "a, b"],
    [{ x: 1, y: 2 }, "x, y"],
  ] as const) {
    const run = world(t, { answer: pending(value) });
    assert.equal(receiptQueueStatus(run.ports, ARGS), 0);
    const reason = `action: not admitted; required checks pending on ${A} (${shown}); run `;
    assert.ok(run.lines[0]?.startsWith(reason) === true, run.lines[0]);
  }
  // The checks note precedes the error, as it does in Python.
  const run = world(t, { answer: { ...pending([1]), checks_error: "HTTP 403" } });
  assert.throws(() => receiptQueueStatus(run.ports, ARGS), LandingInvariant);
  assert.deepEqual(run.lines, ["note: GitHub checks unreadable: HTTP 403"]);
});

void test("F12.3 and F12.7: GitHub's empty checks error or guidance is none, as Python's truthiness", (t) => {
  const status = statusCommand(ARGS);
  const pending = world(t, { answer: { status: "pending", checks_error: "" } });
  assert.equal(receiptQueueStatus(pending.ports, ARGS), 0);
  assert.deepEqual(pending.lines, [`action: pending; recheck with ${status}`]);
  const answer = { status: "not admitted", checks_error: "HTTP 403", checks_guidance: "" };
  const unread = world(t, { answer });
  assert.equal(receiptQueueStatus(unread.ports, ARGS), 0);
  assert.deepEqual(unread.lines, [
    "note: GitHub checks unreadable: HTTP 403",
    "action: not admitted; the adapter reports no queue entry; grant the token read access to check runs and commit statuses, then recheck with " +
      status,
  ]);
});

void test("F12.2: GitHub ignores an executable adapter's attempt file beside the receipt", (t) => {
  const run = world(t);
  const state = pyJsonLoads(JSON.stringify({ ...RECEIPT, base: C })) as PyObject;
  writeFileSync(
    attemptPath(nodeStateFiles(run.dir), "receipt.json", state, { HOME: run.dir }),
    "{}",
  );
  assert.equal(receiptQueueStatus(run.ports, ARGS), 0);
  assert.deepEqual(run.lines, [`action: pending; recheck with ${statusCommand(ARGS)}`]);
});

void test("CRA 1: the lineage closes before the advice, and a failing advice keeps the merge", (t) => {
  for (const failure of [new Error("git failed"), new Defer("no advice")]) {
    const order: number[] = [];
    const run: ReturnType<typeof world> = world(t, {
      answer: { status: "merged", sha: D },
      advice: () => {
        order.push(run.closings.length);
        throw failure;
      },
    });
    assert.equal(receiptQueueStatus(run.ports, ARGS), 0);
    assert.deepEqual(order, [1]);
    assert.equal(run.lines.at(-1)?.endsWith(`fetch --all${INSPECT}`), true, run.lines.join("\n"));
  }
});
