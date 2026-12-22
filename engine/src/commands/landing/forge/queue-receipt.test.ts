// F11 by example: the GitHub marker around a queue mutation, the executable attempt file, and the
// inputs the port defers. queue-receipt.process.test.ts checks the same functions against Python.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import {
  attemptPath,
  githubMarkerPath,
  LandingRetry,
  manualQueueCheck,
  nodeStateFiles,
  pyJsonLoads,
  PyKeyError,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
  recoverQueueStatus,
  statusCommand,
} from "./entry.ts";
import type { ForgeCallOptions, PyJson, PyObject, QueuePorts } from "./entry.ts";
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

void test("a target, receipt or repo that is not text defers", () => {
  const { dir, ports } = world(() => new Map([["head", SHA]]));
  try {
    const odd = new Map(current()).set("target", 12);
    writeFileSync(join(dir, "receipt.json"), "{}");
    assert.throws(
      () => queueWithExecutable(ports, args("/x"), odd, new Map(), decision(), null),
      Defer,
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
      Defer,
    );
    assert.throws(
      () =>
        queueWithExecutable(ports, args("/x", { repo: 5 }), current(), new Map(), decision(), null),
      Defer,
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
