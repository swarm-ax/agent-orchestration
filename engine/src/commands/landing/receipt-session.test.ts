import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { AppendFailed } from "../ledger/store.ts";
import { Defer } from "../review/report-text.ts";
import { ReviewsLockTimeoutError } from "../review/reviews-lock.ts";
import * as f from "./forge/entry.ts";
import { receiptSessions, type DirectSession } from "./receipt-session.ts";
import { LandingTimeout } from "./stop.ts";

type Ports = Parameters<typeof receiptSessions>[2];
type Entry = NonNullable<ReturnType<Ports["snap"]["entries"]>>[number];
type Overrides = Partial<Omit<Ports, "snap">> & {
  current?: () => boolean;
  entries?: () => readonly Entry[];
  bindOwnChain?: Ports["snap"]["setOwnChain"];
};

const unused = () => assert.fail("unexpected call");
const noop = () => undefined;

function makePorts(ledger: string, overrides: Overrides = {}): Ports {
  const { current, entries, bindOwnChain, ...rest } = overrides;
  return {
    locks: {
      publish: (_dl, work) => work(),
    },
    stage: (_target, _bytes, commit) => commit(noop),
    realpath: () => ledger,
    inputs: noop,
    checkDeadline: noop,
    deadline: () => undefined,
    realpathOf: (p) => p,
    snap: {
      advanceIfUnaffected: () => current?.() ?? true,
      revision: () => 0,
      entries: () => entries?.() ?? [],
      setOwnChain: bindOwnChain ?? noop,
    },
    ...rest,
  };
}
const directSession = (
  a: Parameters<typeof receiptSessions>[0],
  ledger: string,
  ports: Ports,
): DirectSession | undefined => receiptSessions(a, ledger, ports)[1];

void test("directSession activates only for --write-receipt without --plan-ref", () => {
  const ports = makePorts("/ledger.jsonl");
  assert.equal(directSession({}, "/ledger.jsonl", ports), undefined);
  assert.equal(
    directSession({ write_receipt: "r", plan_ref: "plan-x" }, "/ledger.jsonl", ports),
    undefined,
  );
  assert.ok(directSession({ write_receipt: "r" }, "/ledger.jsonl", ports));
});

void test("directSession reuses passed merged-result checks only with identical inputs and never caches failures", () => {
  const session = directSession(
    { write_receipt: "r" },
    "/ledger.jsonl",
    makePorts("/ledger.jsonl"),
  );
  assert.ok(session);
  let calls = 0;
  let shouldPass = false;
  const make = (out: (l: string) => void) => ({
    run: () => {
      calls++;
      out(`run-${calls}`);
      return shouldPass;
    },
  });
  const base = {
    root: "/repo",
    tip: "a".repeat(40),
    head: "b".repeat(40),
    command: ["sh", "check.sh"],
    env: ["CUSTOM"],
    deadline: null,
  };
  const env1 = { PATH: "/usr/bin", CUSTOM: "v1" };
  const out1: string[] = [];
  // Failed check is never cached.
  assert.equal(session.check(make, (l) => out1.push(l), env1, "/cwd").run(base), false);
  assert.equal(session.check(make, (l) => out1.push(l), env1, "/cwd").run(base), false);
  assert.equal(calls, 2);

  // Passing check is cached for identical inputs and replays output.
  shouldPass = true;
  const out2: string[] = [];
  assert.equal(session.check(make, (l) => out2.push(l), env1, "/cwd").run(base), true);
  assert.equal(calls, 3);
  const out3: string[] = [];
  assert.equal(session.check(make, (l) => out3.push(l), env1, "/cwd").run(base), true);
  assert.equal(calls, 3);
  assert.deepEqual(out3, ["run-3"]);

  // Changing any input (env value, command, head, tip, root, cwd) forces a fresh run.
  assert.equal(
    session.check(make, noop, { PATH: "/usr/bin", CUSTOM: "v2" }, "/cwd").run(base),
    true,
  );
  assert.equal(calls, 4);
  assert.equal(session.check(make, noop, env1, "/other-cwd").run(base), true);
  assert.equal(calls, 5);
  assert.equal(
    session.check(make, noop, env1, "/cwd").run({ ...base, head: "c".repeat(40) }),
    true,
  );
  assert.equal(calls, 6);
  assert.equal(
    session.check(make, noop, env1, "/cwd").run({ ...base, command: ["sh", "other.sh"] }),
    true,
  );
  assert.equal(calls, 7);
});

void test("directSession verifies previous merge-chain append against current ledger entries and key", () => {
  let currentEntries: Entry[] = [];
  let bound: ((row: Readonly<Record<string, unknown>>) => boolean) | undefined;
  const session = directSession(
    { write_receipt: "r" },
    "/ledger.jsonl",
    makePorts("/ledger.jsonl", {
      entries: () => currentEntries,
      bindOwnChain: (match) => void (bound = match),
    }),
  );
  assert.ok(session);
  const writes: { row: Record<string, unknown>; key: string | undefined }[] = [];
  const wrapped = session.append((_path, row, _keys, key) => {
    writes.push({ row, key });
  }, true);
  const row = {
    event: "merge-review-chain",
    repo: "demo",
    ref: "r",
    head: "a".repeat(40),
    merges: ["b".repeat(40)],
  };

  // First append writes and binds ownChain matcher.
  wrapped("/ledger.jsonl", row, Object.keys(row));
  assert.equal(writes.length, 1);
  const firstKey = writes[0]?.key;
  assert.ok(typeof firstKey === "string" && firstKey.length > 0);
  assert.ok(bound !== undefined);
  assert.equal(
    bound({ ...row, idempotency_key: firstKey, host_id: "h", skill_version: "1.0.0" }),
    true,
  );
  assert.equal(
    bound({ ...row, idempotency_key: "other-key", host_id: "h", skill_version: "1.0.0" }),
    false,
  );

  // Even with identical serialized row, missing from currentEntries MUST NOT skip!
  wrapped("/ledger.jsonl", row, Object.keys(row));
  assert.equal(writes.length, 2);
  const secondKey = writes[1]?.key;
  assert.ok(secondKey !== undefined && secondKey !== "" && secondKey !== firstKey);

  // Wrong idempotency_key in currentEntries MUST NOT skip!
  currentEntries = [
    [
      0,
      new Map<string, unknown>([
        ...Object.entries(row),
        ["idempotency_key", "foreign-key"],
      ]) as Entry[1],
    ],
  ];
  wrapped("/ledger.jsonl", row, Object.keys(row));
  assert.equal(writes.length, 3);
  const thirdKey = writes[2]?.key;

  // Present in currentEntries with matching fields AND key skips duplicate write.
  currentEntries = [
    [
      0,
      new Map<string, unknown>([
        ...Object.entries(row),
        ["idempotency_key", thirdKey],
        ["host_id", "h"],
      ]) as Entry[1],
    ],
  ];
  wrapped("/ledger.jsonl", row, Object.keys(row));
  assert.equal(writes.length, 3);

  // Changed row field writes fresh even when previous row is in currentEntries.
  const changed = { ...row, head: "c".repeat(40) };
  wrapped("/ledger.jsonl", changed, Object.keys(changed));
  assert.equal(writes.length, 4);
});

void test("directSession re-prepares in place on unrelated change without redeciding", (t) => {
  const dir = mkdtempSync(`${tmpdir()}/direct-sess-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = `${dir}/ledger.jsonl`;
  writeFileSync(ledger, '{"event":"review-round"}\n');
  let publishCalls = 0;
  const session = directSession(
    { write_receipt: "r" },
    ledger,
    makePorts(ledger, {
      locks: {
        publish: (_dl, work) => {
          publishCalls++;
          // Simulate an unrelated row landing between stage and lock on attempt 1 only.
          if (publishCalls === 1) {
            writeFileSync(ledger, '{"event":"log","repo":"other","ref":"x"}\n', { flag: "a" });
          }
          return work();
        },
      },
      current: () => true,
    }),
  );
  assert.ok(session);
  session.pin(noop);
  let decides = 0;
  let resets = 0;
  const rc = session.settle(
    {
      hold: unused,
      reset: () => {
        resets++;
      },
      onTimeout: undefined,
      retry: () => "orch.py land-check",
    },
    () => {
      decides++;
      session.publish(`${dir}/receipt`, "{}\n", noop);
      return 0;
    },
  );
  assert.equal(rc, 0);
  assert.equal(decides, 1);
  assert.equal(resets, 0);
  assert.equal(publishCalls, 2);
});

void test("directSession holds on Defer after publication starts, but rethrows before publication", () => {
  const session = directSession(
    { write_receipt: "r" },
    "/ledger.jsonl",
    makePorts("/ledger.jsonl"),
  );
  assert.ok(session);
  // Before publication starts, Defer and ReviewsLockTimeoutError propagate untouched.
  assert.throws(
    () =>
      session.settle(
        { hold: unused, reset: unused, onTimeout: undefined, retry: () => "cmd" },
        () => {
          throw new Defer("pre-pub defer");
        },
      ),
    Defer,
  );
  assert.throws(
    () =>
      session.settle(
        { hold: unused, reset: unused, onTimeout: undefined, retry: () => "cmd" },
        () => {
          throw new ReviewsLockTimeoutError("/ledger.jsonl.reviews.lock.sqlite", 50);
        },
      ),
    ReviewsLockTimeoutError,
  );
});

void test("directSession settles lock timeouts, value/OS/append/timeout errors after publication starts", () => {
  const cases: readonly (readonly [string, () => unknown, string, boolean, boolean])[] = [
    [
      "busy lock",
      () => new ReviewsLockTimeoutError("/ledger.jsonl.reviews.lock.sqlite", 50),
      "review-ledger",
      true,
      false,
    ],
    [
      "expired deadline lock",
      () => new ReviewsLockTimeoutError("/ledger.jsonl.reviews.lock.sqlite", 50, true),
      "checks-pending",
      true,
      true,
    ],
    ["py timeout", () => new f.PyTimeoutError("timeout"), "checks-pending", false, true],
    ["landing timeout", () => new LandingTimeout("timeout"), "checks-pending", false, true],
    ["py value error", () => new f.PyValueError("inputs changed"), "receipt-or-forge", false, true],
    [
      "pending checks",
      () => new f.PendingRequiredChecks("checks pending", ["ci"]),
      "checks-pending",
      false,
      true,
    ],
    ["py os error", () => new f.PyOSError("io"), "review-ledger", false, false],
    [
      "unusable lock",
      () => new f.LandingLockUnusable("bad lock"),
      "receipt-unwritable",
      false,
      false,
    ],
    ["append failed", () => new AppendFailed("write failed"), "review-ledger", false, false],
  ];
  for (const [label, makeError, expectedReason, expectTimeout, expectRec] of cases) {
    const session = directSession(
      { write_receipt: "r" },
      "/ledger.jsonl",
      makePorts("/ledger.jsonl", {
        locks: {
          publish: () => {
            throw makeError();
          },
        },
      }),
    );
    assert.ok(session);
    session.pin(noop);
    let timedOut = false;
    const holds: { reason: string; action: string; rec: boolean | undefined }[] = [];
    const rc = session.settle(
      {
        hold: (reason, action, rec) => {
          holds.push({ reason, action, rec });
          return 3;
        },
        reset: noop,
        onTimeout: () => void (timedOut = true),
        retry: () => "orch.py land-check",
      },
      () => {
        session.publish("/receipt", "{}\n", noop);
        return 0;
      },
    );
    assert.equal(rc, 3, label);
    assert.equal(timedOut, expectTimeout, label);
    assert.equal(holds.length, 1, label);
    const first = holds[0];
    assert.ok(first);
    assert.equal(first.reason, expectedReason, label);
    assert.equal(first.rec ?? true, expectRec, label);
  }
});
