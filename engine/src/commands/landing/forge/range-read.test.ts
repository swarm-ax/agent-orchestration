// F9.1-F9.10 rows for `readLandingRange` (`_read_landing_range`); range-read.process.test.ts compares
// the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { landCheckCommand } from "../command.ts";
import {
  LandingRetry,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyValueError,
  readLandingRange,
  RecoverableError,
} from "./entry.ts";
import type { PyJson, PyObject, RangeReadPorts } from "./entry.ts";

const [A, B] = ["a", "b"].map((char) => char.repeat(40)) as [string, string];
const REF = "github.com/o/r#12";
const ISSUE = "github.com/o/r#5";
const ONCE = {
  operation: "merge",
  ref: REF,
  risk: "high",
  adapter: "github",
  target: REF,
  receipt: null,
  write_receipt: null,
  forge_state: null,
};
const RECEIPT = { ...ONCE, receipt: "receipt.json" };
const RANGE = { repo: "github.com/o/r", target: REF, base: B, base_ref: "main", head: A };

type Options = {
  readonly range?: unknown;
  readonly readError?: Error;
  readonly state?: readonly [PyJson, PyJson, readonly string[]];
  readonly stateError?: Error;
  readonly has?: boolean;
  readonly admission?: (a: Record<string, unknown>, current: PyObject) => void;
  readonly closing?: readonly string[];
};

/** Scripted collaborators and the calls they saw, in order. */
function world(options: Options = {}) {
  const calls: unknown[][] = [];
  const ports: RangeReadPorts = {
    read: (a) => {
      calls.push(["read", a["target"]]);
      if (options.readError !== undefined) throw options.readError;
      return pyJsonLoads(JSON.stringify(options.range ?? RANGE)) as PyObject;
    },
    hasForgeRepo: (root, repo) => {
      calls.push(["has", root, repo]);
      return options.has ?? true;
    },
    oneCallState: () => {
      calls.push(["state"]);
      if (options.stateError !== undefined) throw options.stateError;
      return options.state ?? [A, "main", [ISSUE]];
    },
    adapterAdmission: (a, current) => {
      calls.push(["admission", current.get("head")]);
      options.admission?.(a, current);
    },
    closingIssues: (ref, head, baseRef) => {
      calls.push(["closing", ref, head, baseRef]);
      return options.closing ?? [ISSUE];
    },
  };
  return { ports, calls };
}

const issuesOf = (current: PyObject) => current.get("linked_issues");

void test("F9.1 and F9.2: a one-call target that is not an item, or no forge remote, stops first", () => {
  const bare = world();
  assert.throws(() => readLandingRange(bare.ports, { ...ONCE, target: "PR-12" }, "co", true), {
    message: "pass a canonical --target HOST/REPO-PATH#ITEM",
  });
  assert.deepEqual(bare.calls, []);
  const remote = world({ has: false });
  const choose =
    "choose a checkout remote whose effective fetch URL matches the canonical forge repository";
  assert.throws(() => readLandingRange(remote.ports, { ...ONCE }, "co", true), { message: choose });
  assert.deepEqual(remote.calls, [["has", "co", "github.com/o/r"]]);
});

void test("F9.3 and F9.6: one-call GitHub reads its state first, and the range must agree with it", () => {
  const a: Record<string, unknown> = { ...ONCE, ref: ISSUE };
  const run = world();
  const { item, current } = readLandingRange(run.ports, a, "co", true);
  assert.deepEqual(item, { repo: "github.com/o/r", itemId: "12" });
  assert.deepEqual(issuesOf(current), [ISSUE]);
  assert.deepEqual(a["_linked_issues"], [ISSUE]);
  assert.deepEqual(run.calls, [
    ["has", "co", "github.com/o/r"],
    ["state"],
    ["read", REF],
    ["has", "co", "github.com/o/r"],
  ]);
  for (const state of [
    [B, "main", []],
    [A, "other", []],
  ] as const) {
    const moved = world({ state });
    assert.throws(() => readLandingRange(moved.ports, { ...ONCE }, "co", true), {
      message: "PR head or target changed while reading the live range",
    });
  }
});

void test("F9.7 and F9.8: one-call executable admission, then --ref keys to the PR or a linked issue", () => {
  const a: Record<string, unknown> = { ...ONCE, adapter: "/opt/adapter", ref: ISSUE };
  const run = world({ range: { ...RANGE, linked_issues: [ISSUE] } });
  readLandingRange(run.ports, a, "co", true);
  assert.deepEqual(a["_linked_issues"], [ISSUE]);
  assert.deepEqual(run.calls.at(-1), ["admission", A]);
  const other = world({ range: { ...RANGE, linked_issues: [] } });
  const b = { ...ONCE, adapter: "/opt/adapter", ref: ISSUE };
  assert.throws(() => readLandingRange(other.ports, b, "co", true), {
    message: "use the PR ref or a forge-confirmed linked issue with --ref",
  });
});

void test("F9.4: a one-call GitHub read error keeps its class, its recovery is the retry, and the state is read again", () => {
  const a: Record<string, unknown> = { ...ONCE };
  const error = new LandingRetry("GitHub is busy");
  const run = world({ readError: error });
  assert.throws(
    () => readLandingRange(run.ports, a, "co", true),
    (thrown) => thrown === error,
  );
  assert.equal(a["_landing_recovery"], landCheckCommand(a));
  assert.deepEqual(
    run.calls.map((call) => call[0]),
    ["has", "state", "read", "state"],
  );
  // The second state read's own error wins.
  const second = new PyValueError("the pull request is closed; reopen it before landing");
  let reads = 0;
  const twice = world({ readError: new PyValueError("down") });
  twice.ports = {
    ...twice.ports,
    oneCallState: () => {
      reads += 1;
      if (reads === 2) throw second;
      return [A, "main", []];
    },
  };
  assert.throws(
    () => readLandingRange(twice.ports, { ...ONCE }, "co", true),
    (e) => e === second,
  );
});

void test("F9.4: elsewhere a read error with a retry is a new ValueError naming it, else it passes through", () => {
  const changed = world({ readError: new LandingRetry("PR head changed before the read") });
  const a = { ...RECEIPT };
  assert.throws(
    () => readLandingRange(changed.ports, a, "co", false),
    (thrown) =>
      thrown instanceof PyValueError &&
      !(thrown instanceof LandingRetry) &&
      thrown.message.startsWith("PR head changed before the read; retry with orch.py land-check "),
  );
  const recoverable = new RecoverableError("linked", '"${EDITOR:-vi}" /opt/adapter');
  const b: Record<string, unknown> = { ...ONCE, adapter: "/opt/adapter" };
  const plain = world({ readError: recoverable });
  assert.throws(
    () => readLandingRange(plain.ports, b, "co", true),
    (e) => e === recoverable,
  );
  assert.equal(b["_landing_recovery"], '"${EDITOR:-vi}" /opt/adapter');
  const io = new PyOSError("io");
  const os = world({ readError: io });
  assert.throws(
    () => readLandingRange(os.ports, { ...RECEIPT }, "co", false),
    (e) => e === io,
  );
});

void test("F9.5: a read whose item is not in its repo stops", () => {
  const run = world({ range: { ...RANGE, repo: "github.com/o/other" } });
  assert.throws(() => readLandingRange(run.ports, { ...RECEIPT }, "co", false), {
    message: "use a canonical target HOST/REPO-PATH#ITEM in the forge repository",
  });
});

void test("F9.9 and F9.10: a GitHub receipt read takes the closing issues, and --ref must name the item", () => {
  const run = world({ closing: [ISSUE, "github.com/o/r#7"] });
  const { current } = readLandingRange(run.ports, { ...RECEIPT, ref: "PR-12" }, "co", false);
  assert.deepEqual(issuesOf(current), [ISSUE, "github.com/o/r#7"]);
  assert.deepEqual(run.calls.at(-1), ["closing", REF, A, "main"]);
  const same = "use the same canonical forge item for --ref and --target";
  for (const [ref, adapter] of [
    ["PR-13", "github"],
    ["github.com/o/r#13", "github"],
    ["PR-12", null],
    ["https://github.com/o/r/pull/12", null],
  ] as const) {
    const named = world();
    const a = { ...RECEIPT, ref, adapter, forge_state: adapter === null ? "state.json" : null };
    assert.throws(() => readLandingRange(named.ports, a, "co", false), { message: same }, ref);
  }
  const state = world();
  const canonical = { ...RECEIPT, ref: "github.com/O/R#12", adapter: null, forge_state: "s.json" };
  readLandingRange(state.ports, canonical, "co", false);
  assert.ok(!state.calls.some((call) => call[0] === "closing"));
  // A GitHub adapter with --forge-state reads the file's issues, not the closing references.
  const file = world();
  const written = { ...ONCE, write_receipt: "w.json", forge_state: "s.json" };
  const read = readLandingRange(file.ports, written, "co", false);
  assert.ok(!file.calls.some((call) => call[0] === "closing"));
  assert.equal(issuesOf(read.current), undefined);
  const unicode = world();
  assert.throws(
    () => readLandingRange(unicode.ports, { ...RECEIPT, ref: "caf\u00e9" }, "co", false),
    Defer,
  );
});

void test("F9.6: a one-call GitHub range without head or base_ref fails on head, which Python reads first", () => {
  const { head: _head, base_ref: _baseRef, ...bare } = RANGE;
  const run = world({ range: bare });
  assert.throws(
    () => readLandingRange(run.ports, { ...ONCE }, "co", true),
    (e) => e instanceof PyKeyError && e.message === "'head'",
  );
});

void test("a defer leaves the namespace as it was, and a finished read keeps every write", () => {
  // An executable one-call read with an unrelated Unicode ref.
  const target = "example.test/o/r#12";
  const a: Record<string, unknown> = { ...ONCE, adapter: "/opt/adapter", target, ref: "caf\u00e9" };
  const before = structuredClone(a);
  const range = { ...RANGE, repo: "example.test/o/r", target, linked_issues: [] };
  assert.throws(() => readLandingRange(world({ range }).ports, a, "co", true), PyValueError);
  assert.deepEqual(a, { ...before, _linked_issues: [] });
  // A GitHub read error with a recovery, then a second state read that writes and defers.
  const b: Record<string, unknown> = { ...ONCE, _landing_recovery: "earlier" };
  const snapshot = structuredClone(b);
  const deferring = (fail: boolean) => {
    let reads = 0;
    const run = world({ readError: new RecoverableError("linked", '"${EDITOR:-vi}" adapter') });
    run.ports = {
      ...run.ports,
      oneCallState: (args) => {
        reads += 1;
        args["_confirmed_retry_removed"] = `seen ${reads}`;
        if (reads === 2) throw fail ? new Defer("the port defers") : new PyValueError("closed");
        return [A, "main", [ISSUE]];
      },
    };
    return run.ports;
  };
  assert.throws(() => readLandingRange(deferring(true), b, "co", true), Defer);
  assert.deepEqual(b, snapshot);
  assert.throws(() => readLandingRange(deferring(false), b, "co", true), { message: "closed" });
  assert.equal(b["_confirmed_retry_removed"], "seen 2");
  assert.deepEqual(b["_linked_issues"], [ISSUE]);
  // `_landing_retry` has no retry for a plain ValueError, so Python's None replaces the recovery.
  assert.equal(b["_landing_recovery"], null);
});
