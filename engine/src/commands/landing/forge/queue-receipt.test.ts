// F11 by example: the GitHub marker around a queue mutation, the executable attempt file, and the
// inputs the port defers. queue-receipt.process.test.ts checks the same functions against Python.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import {
  LandingInvariant,
  attemptPath,
  effectGuard,
  githubMarkerPath,
  IDENTITY_CHANGED,
  LandingRetry,
  manualQueueCheck,
  nodeStateFiles,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
  recoverQueueStatus,
  statusCommand,
  verifyLiveRange,
  type ForgeCallOptions,
  type PyJson,
  type PyObject,
  type QueuePorts,
} from "./entry.ts";
import { release } from "./markers-harness.process.test.ts";

type Forge = (operation: string, current: PyObject | null, options: ForgeCallOptions) => PyJson;

function world(forge: Forge): { dir: string; ports: QueuePorts; lines: string[] } {
  const dir = mkdtempSync(join(resolve(tmpdir()), "ao-queue-unit-"));
  const lines: string[] = [];
  const ports: QueuePorts = {
    files: nodeStateFiles(dir),
    locks: { lock: (_path, work) => work(), tryLock: () => assert.fail("blocking lock only") },
    context: { env: { HOME: dir }, cwd: dir },
    out: (line) => lines.push(line),
    forge: (operation, current, options = {}) => forge(operation, current, options),
    repoDir: (directory) => `default:${directory}`,
    isBaseInvariant: () => [true, ""],
    verifyLiveRange: (_repo, _current, live) => {
      assert.ok(live instanceof Map);
      return live;
    },
    validateEffect: () => undefined,
  };
  return { dir, ports, lines };
}

const SHA = "a".repeat(40);
const current = (): PyObject =>
  new Map<string, PyJson>([
    ["target", "github.com/o/r#12"],
    ["base_ref", "main"],
    ["head", SHA],
    ["base", "c".repeat(40)],
  ]);
const args = (adapter: string, extra: Record<string, unknown> = {}): LandArgs => ({
  ref: "github.com/o/r#12",
  risk: "low",
  adapter,
  target: "github.com/o/r#12",
  receipt: "receipt.json",
  ledger: "led/ledger.jsonl",
  ...extra,
});
const decision = (): PyObject => new Map<string, PyJson>([["decision", "land"]]);

void test("a GitHub queue marks the attempt pending for the mutation and clears it once saved", () => {
  let marker = "";
  const a = args("github");
  const { dir, ports } = world((operation, _current, options) => {
    assert.equal(operation, "queue");
    options.beforeMutate?.();
    marker = readFileSync(githubMarkerPath(ports.files, a, current(), ports.context), "utf8");
    return "2026-12-22T00:00:00Z";
  });
  try {
    assert.equal(queueWithGithub(ports, a, current(), current(), decision(), null, null), "queued");
    assert.ok(marker.includes('"state": "pending"'), marker);
    assert.equal(existsSync(githubMarkerPath(ports.files, a, current(), ports.context)), false);
    assert.equal(
      readFileSync(join(dir, "receipt.json"), "utf8"),
      '{"decision": "queued", "enqueued_at": "2026-12-22T00:00:00Z"}\n',
    );
  } finally {
    release(dir);
  }
});

void test("a lost GitHub queue response keeps the marker and names both checks", () => {
  const { dir, ports } = world((_operation, _current, options) => {
    options.beforeMutate?.();
    throw new QueueOutcomeUnknown("lost");
  });
  const a = args("github");
  try {
    const route = manualQueueCheck(a, { head: SHA, base_ref: "main" });
    assert.throws(
      () => queueWithGithub(ports, a, current(), current(), decision(), null, null),
      (error: Error) =>
        error instanceof PyValueError &&
        !(error instanceof QueueOutcomeUnknown) &&
        error.message ===
          `lost; queue outcome unknown; run ${statusCommand(a)}; if unavailable, ${route}`,
    );
    assert.ok(existsSync(githubMarkerPath(ports.files, a, current(), ports.context)));
  } finally {
    release(dir);
  }
});

void test("an executable confirmation needs an unresolved attempt", () => {
  const { dir, ports } = world(() => assert.fail("no forge call"));
  const a = args("/opt/adapter", { queue_confirmation: "pending" });
  try {
    writeFileSync(join(dir, "receipt.json"), "{}");
    assert.throws(
      () => queueWithExecutable(ports, a, current(), new Map(), decision(), null),
      (error: Error) =>
        error instanceof LandingRetry &&
        error.message === "no unresolved queue attempt for this receipt and head",
    );
  } finally {
    release(dir);
  }
});

void test("a recorded executable attempt the adapter reports pending is saved and removed", () => {
  const { dir, ports } = world((operation) => {
    assert.equal(operation, "status");
    return new Map([["status", "pending"]]);
  });
  const a = args("/opt/adapter");
  try {
    writeFileSync(join(dir, "receipt.json"), "{}");
    const attempt = attemptPath(ports.files, "receipt.json", current(), ports.context.env);
    writeFileSync(attempt, "queue\n");
    assert.equal(
      queueWithExecutable(ports, a, current(), new Map(), decision(), null),
      "queued; run the status command above",
    );
    assert.equal(existsSync(attempt), false);
    assert.deepEqual(
      pyJsonLoads(readFileSync(join(dir, "receipt.json"), "utf8")),
      new Map([["decision", "queued"]]),
    );
  } finally {
    release(dir);
  }
});

void test("the reviewed base check reads the range's base when the adapter asks", () => {
  const { dir, ports } = world((_operation, _current, options) => {
    options.verifyBase?.("c".repeat(40), "blob");
    return null;
  });
  try {
    const bare = new Map(current());
    bare.delete("base");
    // Python's `old_tip=current["base"]` raises inside verify_base, out of the forge call.
    assert.throws(
      () =>
        queueWithGithub(ports, args("github"), bare, bare, decision(), null, null, {
          reviewedBase: "c".repeat(40),
          repoDir: "/repo",
        }),
      (error: Error) => error instanceof PyKeyError && error.message === "'base'",
    );
  } finally {
    release(dir);
  }
});

void test("a confirmation stands in for a status the adapter cannot report", () => {
  const { dir, ports } = world(() => {
    throw new PyValueError("down");
  });
  try {
    assert.deepEqual(recoverQueueStatus(ports, args("/opt/adapter"), current(), "not-admitted"), [
      "not admitted",
      true,
    ]);
    assert.deepEqual(recoverQueueStatus(ports, args("/opt/adapter"), current(), "a-b-c"), [
      "a b c",
      true,
    ]);
  } finally {
    release(dir);
  }
});

void test("a target, receipt or repo that is not text fails before mutation", () => {
  const { dir, ports } = world(() => new Map([["head", SHA]]));
  try {
    const odd = new Map(current()).set("target", 12);
    writeFileSync(join(dir, "receipt.json"), "{}");
    assert.throws(
      () => queueWithExecutable(ports, args("/x"), odd, new Map(), decision(), null),
      LandingInvariant,
    );
    assert.throws(
      () =>
        queueWithExecutable(
          ports,
          args("/x", { receipt: null }),
          current(),
          new Map(),
          decision(),
          null,
        ),
      LandingInvariant,
    );
    assert.throws(
      () =>
        queueWithExecutable(ports, args("/x", { repo: 5 }), current(), new Map(), decision(), null),
      LandingInvariant,
    );
  } finally {
    release(dir);
  }
});

void test("exists answers as os.path.exists: links followed, errors false", () => {
  const dir = mkdtempSync(join(resolve(tmpdir()), "ao-queue-exists-"));
  try {
    const files = nodeStateFiles(dir);
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "f"), "");
    symlinkSync("nowhere", join(dir, "broken"));
    symlinkSync("f", join(dir, "link"));
    assert.deepEqual(
      ["f", "d", "link", "broken", "missing", "", "f/x", `${dir}/f`].map((path) =>
        files.exists(path),
      ),
      [true, true, true, false, false, false, false, true],
    );
  } finally {
    release(dir);
  }
});

/** `ports` with each file call, forge call and lock edge recorded in `events`, in order. */
function traced(ports: QueuePorts, events: string[]): QueuePorts {
  const { files } = ports;
  const note = <T>(name: string, value: () => T): T => {
    events.push(name);
    return value();
  };
  return {
    ...ports,
    files: {
      ...files,
      readJson: (path) => note("read", () => files.readJson(path)),
      atomicText: (path, text) => note("write", () => files.atomicText(path, text)),
      unlink: (path) => note("unlink", () => files.unlink(path)),
      exists: (path) => note("exists", () => files.exists(path)),
    },
    locks: {
      lock: (path, work) => {
        events.push(`lock ${path.slice(path.lastIndexOf("/") + 1)}`);
        try {
          return work();
        } finally {
          events.push("unlock");
        }
      },
      tryLock: () => assert.fail("blocking lock only"),
    },
    forge: (operation, range, options) =>
      note(`forge ${operation}`, () => ports.forge(operation, range, options)),
  };
}

void test("every executable queue step runs inside the attempt lock, a failed one too", () => {
  const cases: [string, Forge, string[]][] = [
    [
      "queued",
      (operation) => (operation === "read" ? current() : null),
      ["read", "exists", "forge read", "write", "forge queue", "write", "unlink"],
    ],
    [
      "retried",
      (operation) => {
        if (operation === "read") return current();
        throw new LandingRetry("moved");
      },
      ["read", "exists", "forge read", "write", "forge queue", "unlink"],
    ],
    ["changed", () => assert.fail("no forge call"), ["read"]],
  ];
  for (const [name, forge, steps] of cases) {
    const events: string[] = [];
    const { dir, ports: plain } = world(forge);
    const ports = traced(plain, events);
    try {
      writeFileSync(join(dir, "receipt.json"), name === "changed" ? '{"moved": 1}' : "{}");
      const attempt = attemptPath(ports.files, "receipt.json", current(), ports.context.env);
      const run = () =>
        queueWithExecutable(ports, args("/opt/adapter"), current(), new Map(), decision(), null);
      if (name === "queued") assert.ok(run().startsWith("queued"));
      else assert.throws(run, LandingRetry);
      const lock = `lock land-queue.${createHash("sha256").update(attempt).digest("hex")}.lock.sqlite`;
      assert.deepEqual(events, [lock, ...steps, "unlock"], name);
    } finally {
      release(dir);
    }
  }
});

void test("a receipt Python cannot decode defers, and a missing one names the path", () => {
  const { dir, ports } = world(() => assert.fail("no forge call"));
  const run = () =>
    queueWithExecutable(ports, args("/opt/adapter"), current(), new Map(), decision(), null);
  try {
    for (const bytes of [Buffer.from("{"), Buffer.from([0xff]), Buffer.from("[1,]")]) {
      writeFileSync(join(dir, "receipt.json"), bytes);
      assert.throws(run, Defer);
    }
    rmSync(join(dir, "receipt.json"));
    assert.throws(
      run,
      (error: Error) =>
        error instanceof PyOSError &&
        error.message ===
          `[Errno 2] No such file or directory: '${realpathSync(dir)}/receipt.json'`,
    );
  } finally {
    release(dir);
  }
});

void test("a removed attempt goes only once the live read and its checks end as Python's (B6l)", () => {
  const removed = new Map<string, PyJson>([
    ["status", "removed"],
    ["reason", "gone"],
  ]);
  const live = (name: string, status: string) =>
    new Map([
      ...current(),
      [
        "checks",
        [
          new Map<string, PyJson>([
            ["name", name],
            ["status", status],
            ["required", true],
          ]),
        ],
      ],
    ]);
  const cases: [string, PyObject | Error, string | null, string[]][] = [
    // A name Python's Unicode version decides defers before the attempt goes (#1737 R1).
    ["defer", live("\u{1fae8} flaky e2e", "pending"), null, ["forge read"]],
    ["cyrillic", live("Сборка", "pending"), "PendingRequiredChecks", ["forge read", "unlink"]],
    [
      "passed",
      live("Compilación", "success"),
      "queued",
      ["forge read", "unlink", "write", "forge queue", "write", "unlink"],
    ],
    ["held", live("ci", "pending"), "PendingRequiredChecks", ["forge read", "unlink"]],
    ["failed", new PyValueError("forge read failed"), "PyValueError", ["forge read", "unlink"]],
  ];
  for (const [label, read, outcome, steps] of cases) {
    const events: string[] = [];
    const {
      dir,
      ports: plain,
      lines,
    } = world((operation) => {
      if (operation === "status") return removed;
      if (operation === "queue") return null;
      if (read instanceof Error) throw read;
      return read;
    });
    const ports = traced(plain, events);
    try {
      writeFileSync(join(dir, "receipt.json"), "{}");
      const attempt = attemptPath(ports.files, "receipt.json", current(), ports.context.env);
      writeFileSync(attempt, "queue\n");
      const run = () =>
        queueWithExecutable(ports, args("/opt/adapter"), current(), new Map(), decision(), null);
      if (outcome === "queued") assert.ok(run().startsWith("queued"), label);
      else if (outcome === null) assert.throws(run, Defer, label);
      else assert.throws(run, (error: Error) => error.constructor.name === outcome, label);
      const after = events.slice(events.indexOf("forge status") + 1, -1);
      assert.deepEqual(after, steps, label);
      if (outcome === null) {
        assert.equal(readFileSync(attempt, "utf8"), "queue\n");
        assert.equal(readFileSync(join(dir, "receipt.json"), "utf8"), "{}");
        assert.deepEqual(lines, []);
      } else if (outcome !== "queued") assert.equal(existsSync(attempt), false, label);
    } finally {
      release(dir);
    }
  }
});

void test("a removed attempt Python cannot unlink ends as Python's, a Defer before it too (B6l)", () => {
  const removed = new Map<string, PyJson>([
    ["status", "removed"],
    ["reason", "gone"],
  ]);
  for (const name of ["ci", "\u{1fae8} flaky e2e"]) {
    const { dir, ports } = world((operation) =>
      operation === "status"
        ? removed
        : new Map([
            ...current(),
            [
              "checks",
              [
                new Map<string, PyJson>([
                  ["name", name],
                  ["status", "success"],
                  ["required", true],
                ]),
              ],
            ],
          ]),
    );
    try {
      writeFileSync(join(dir, "receipt.json"), "{}");
      const attempt = attemptPath(ports.files, "receipt.json", current(), ports.context.env);
      // Python's os.unlink raises IsADirectoryError before it reads the live range.
      mkdirSync(attempt);
      const run = () =>
        queueWithExecutable(ports, args("/opt/adapter"), current(), new Map(), decision(), null);
      if (name === "ci")
        assert.throws(
          run,
          (error: Error) =>
            error instanceof PyOSError &&
            error.message === `[Errno 21] Is a directory: '${attempt}'`,
        );
      else assert.throws(run, Defer);
      // Either way the attempt and the receipt stay as Python leaves them.
      assert.ok(existsSync(attempt));
      assert.equal(readFileSync(join(dir, "receipt.json"), "utf8"), "{}");
    } finally {
      release(dir);
    }
  }
});

void test("B7: an executable queue never reaches the adapter's queue from a live range that drifted", () => {
  // The assets land-check decided from, unchanged before the effect (effect-guard.test.ts).
  const SAME = { decided: "", read: () => "" };
  const moved = "b".repeat(40);
  const live = (fields: Record<string, PyJson> = {}): PyObject =>
    new Map([...current(), ...Object.entries(fields)]);
  const queue = (a: LandArgs, read: PyObject | Error, reviewed = current()) => {
    const calls: string[] = [];
    const { dir, ports } = world((operation) => {
      calls.push(operation);
      if (operation !== "read") return null;
      if (read instanceof Error) throw read;
      return read;
    });
    // `verify_live_range(..., use_queue=True, retry_exc=LandingRetry)` with no git to call.
    const git = { exec: () => assert.fail("no git"), env: {}, clock: () => 0, gitDeadline: null };
    const guarded: QueuePorts = {
      ...ports,
      verifyLiveRange: (repo, approved, range, check) =>
        verifyLiveRange(git, repo, approved, range, {
          ...check,
          useQueue: true,
          retry: LandingRetry,
        }),
      validateEffect: (range) => {
        calls.push("guard");
        effectGuard(a, SAME)(range);
      },
    };
    try {
      writeFileSync(join(dir, "receipt.json"), "{}");
      let got: unknown;
      try {
        got = queueWithExecutable(guarded, a, reviewed, new Map(), decision(), null);
      } catch (error) {
        got = error;
      }
      return { got, calls };
    } finally {
      release(dir);
    }
  };
  const rows: [string, LandArgs, PyObject | Error][] = [
    ["moved head", args("/opt/adapter"), live({ head: moved })],
    ["closed", args("/opt/adapter"), new PyValueError("the pull request is closed")],
    ["draft", args("/opt/adapter"), live({ draft: true })],
    ["linked issue changed", args("/opt/adapter"), live({ linked_issues: ["github.com/o/r#3"] })],
    ["failed read", args("/opt/adapter"), new LandingRetry("forge adapter read failed")],
    ["unreadable", args("/opt/adapter"), new PyOSError("forge adapter unreachable")],
    ["--head drift", args("/opt/adapter", { head: SHA.toUpperCase() }), live()],
  ];
  for (const [name, a, read] of rows) {
    const { got, calls } = queue(a, read);
    assert.ok(got instanceof Error, name);
    assert.deepEqual(
      calls.filter((call) => call !== "guard"),
      ["read"],
      name,
    );
    if (name === "--head drift") assert.equal(got.message, IDENTITY_CHANGED);
  }
  // The same range, and a reordered set of the same linked issues, reach the adapter's queue.
  const issues = { linked_issues: ["github.com/o/r#2", "github.com/o/r#1"] };
  const reordered = live({ linked_issues: ["github.com/o/r#1", "github.com/o/r#2"] });
  for (const [read, reviewed] of [
    [live(), current()],
    [reordered, live(issues)],
  ] as const) {
    const { calls } = queue(args("/opt/adapter", { head: SHA }), read, reviewed);
    // The guard runs after the live read, and the adapter's queue follows it with nothing between.
    assert.deepEqual(calls.slice(0, 3), ["read", "guard", "queue"]);
  }
});
