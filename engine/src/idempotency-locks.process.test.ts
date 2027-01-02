import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { sweptRecently } from "./idempotency-admission.ts";
import { isDurableFailure } from "./idempotency-receipt.ts";
import { fileFlock } from "./idempotency-store.ts";

// What another process does between the engine's last look at the store and the lock it then takes.
const home = fs.mkdtempSync(join(tmpdir(), "locks-"));
after(() => fs.rmSync(home, { recursive: true, force: true }));
// SHA-256 of the fixture key "k".
const own = "8254c329a92850f6d539dd376f4816ee2764517da5e0235514af433164480d7a";
const other = "ab".repeat(32);
const receipt = '{"fingerprint": "f", "result": {"status": 0, "stdout": "stored", "stderr": ""}}';

/** Takes `file` from now on, in a process that ends with this one. */
function hold(file: string): void {
  const fd = fs.openSync(file, "a", 0o600);
  const stdio = ["ignore", "ignore", "ignore", fd] as const;
  assert.equal(
    childProcess.spawnSync("/usr/bin/flock", ["-xn", "3"], { stdio: [...stdio] }).status,
    0,
  );
}

/**
 * One keyed call on a store with an expired result. Each step runs just before the engine takes its
 * next lock. A wait for a lock lasts 0.1 s in place of 20.
 */
function call(
  name: string,
  steps: (root: string) => readonly (() => void)[],
  options: Parameters<typeof fileFlock>[5] = {},
) {
  const root = join(home, name);
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(join(root, other + ".json"), receipt);
  fs.utimesSync(join(root, other + ".json"), 1, 1);
  const pending = [...steps(root)];
  const real = childProcess.spawnSync;
  let runs = 0;
  childProcess.spawnSync = ((file: string, args: string[], spawned: object) => {
    pending.shift()?.();
    const brief = args.map((arg) => (arg === "20" ? "0.1" : arg));
    return real(file, brief, spawned);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    const reservation = { fingerprint: "f", ledger: join(home, "ledger.jsonl") };
    const outcome = fileFlock(
      root,
      "k",
      7,
      reservation,
      () => {
        runs += 1;
        return { result: { status: 0, stdout: "ran", stderr: "" }, streams: [], files: [] };
      },
      options,
    );
    assert.equal(pending.length, 0);
    const answer = outcome && ("result" in outcome ? outcome.result.stdout : outcome.message);
    assert.equal(isDurableFailure(outcome), options.durable !== undefined);
    return { answer, runs, kept: fs.existsSync(join(root, other + ".json")) };
  } finally {
    childProcess.spawnSync = real;
    syncBuiltinESMExports();
  }
}
const nothing = () => undefined;
const ran = { answer: "ran", runs: 1 };
const busy = "wait for the process that holds this idempotency key and retry the same command";

void test("the sweep of another process is not repeated", () => {
  const before = new Date(Date.now() - 1000);
  const seen = call("swept", (root) => [
    () => {
      fs.writeFileSync(join(root, ".sweep"), "");
      fs.utimesSync(join(root, ".sweep"), before, before);
    },
  ]);
  assert.deepEqual(seen, { ...ran, kept: true });
});

void test("a sweep of another process is not repeated while the handler is asked", () => {
  const stamp = join(home, "asked", ".sweep");
  const admit = () => {
    fs.writeFileSync(stamp, "");
    return true;
  };
  assert.deepEqual(
    call("asked", () => [], { admit }),
    { ...ran, kept: true },
  );
});

void test("an expired result that is stored again before its lock is taken stays", () => {
  const seen = call("renewed", (root) => [
    nothing,
    () => fs.writeFileSync(join(root, other + ".json"), receipt),
  ]);
  assert.deepEqual(seen, { ...ran, kept: true });
});

void test("an expired result whose lock is held stays", () => {
  const seen = call("held", (root) => [nothing, () => hold(join(root, "lock-aba"))]);
  assert.deepEqual(seen, { ...ran, kept: true });
});

void test("a key that stays held asks to wait and runs nothing", () => {
  const seen = call("busy", (root) => [
    nothing,
    nothing,
    () => hold(join(root, "lock-" + own.slice(0, 3))),
  ]);
  assert.deepEqual(seen, { answer: busy, runs: 0, kept: false });
});

void test("a store whose sweep stays held asks to wait and runs nothing", () => {
  const seen = call("busy-sweep", (root) => [() => hold(join(root, ".sweep.lock"))]);
  assert.deepEqual(seen, { answer: busy, runs: 0, kept: true });
});

void test("a lock file replaced while the call waits for it is taken again", () => {
  const seen = call("replaced", (root) => {
    const lock = join(root, "lock-" + own.slice(0, 3));
    return [
      nothing,
      nothing,
      () => {
        fs.rmSync(lock);
        fs.writeFileSync(lock, "");
      },
      () => fs.writeFileSync(join(root, own + ".json"), receipt),
    ];
  });
  assert.deepEqual(seen, { answer: "stored", runs: 0, kept: false });
});

// A gate checks a stored result before the store is cleaned.
const check = {
  revalidate: (result: { status: number; stdout: string; stderr: string }) => result,
};
const lockOf = (root: string) => join(root, "lock-" + own.slice(0, 3));
function stored(root: string): void {
  fs.writeFileSync(join(root, own + ".json"), receipt);
  fs.writeFileSync(lockOf(root), "");
}
const closed =
  "restore access to the idempotency receipts directory and check the mutation state before retrying";

void test("a checked result that disappears before its lock is taken runs in a clean store", () => {
  const steps = (root: string) => {
    stored(root);
    return [() => fs.rmSync(join(root, own + ".json"))];
  };
  assert.deepEqual(call("gone", steps, check), { ...ran, kept: false });
});

void test("a reserved key is read after the cleaning, when its command may have finished", () => {
  const steps = (root: string) => {
    stored(root);
    fs.writeFileSync(join(root, own + ".json"), '{"fingerprint": "f"}');
    return [nothing, nothing, () => fs.writeFileSync(join(root, own + ".json"), receipt)];
  };
  assert.deepEqual(call("reserved", steps, check), { answer: "stored", runs: 0, kept: false });
});

void test("a checked result whose lock closes before the cleaning is left to Python", () => {
  const steps = (root: string) => {
    stored(root);
    const close = () => {
      fs.rmSync(lockOf(root));
      fs.mkdirSync(lockOf(root));
    };
    return [close];
  };
  const seen = call("closed-lock", steps, check);
  assert.deepEqual(seen, { answer: undefined, runs: 0, kept: true });
  assert.equal(fs.existsSync(join(home, "closed-lock", ".sweep")), false);
});

void test("a checked result is refused when its store cannot be cleaned", () => {
  const steps = (root: string) => {
    stored(root);
    return [() => fs.chmodSync(join(root, other + ".json"), 0)];
  };
  const seen = call("unclean", steps, check);
  assert.deepEqual(seen, { answer: closed, runs: 0, kept: true });
});

void test("a stored result that cannot be synced keeps its own refusal", () => {
  const steps = (root: string) => {
    stored(root);
    return [];
  };
  const seen = call("unsynced", steps, { durable: { cwd: home, env: {} } });
  assert.equal(seen.runs, 0);
  assert.notEqual(seen.answer, closed);
});

void test("a mark written within the same millisecond is recent", () => {
  const mark = join(home, "mark");
  fs.writeFileSync(mark, "");
  fs.utimesSync(mark, 1000.0005, 1000.0005);
  assert.deepEqual([sweptRecently(mark, 1000000), sweptRecently(mark, 999999)], [true, false]);
});
