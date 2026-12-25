import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Settings } from "../../index-store/locks.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import {
  AssetsContentionError,
  AssetsTargetError,
  assetsLockPath,
  withAssetsLock,
} from "./lock.ts";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "assets-lock-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

await test("withAssetsLock defaults to a 15 s fixed wait with 1-10 ms backoff", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "assets.yaml");
  let observed: Settings | undefined;
  const result = withAssetsLock(target, () => "ok", {
    hold: (path, wait) => {
      observed = wait;
      return holdLockDb(path, wait);
    },
  });
  assert.equal(result, "ok");
  assert.deepEqual(observed, { timeout: 15_000, min: 1_000, max: 10_000 });
});

await test("AssetsContentionError renders single-line action line with shell-safe quoting", () => {
  const quoted = new AssetsContentionError("lock-timeout", "/tmp/assets.yaml", [
    "orch.py",
    "status",
    "--assets",
    "/tmp/my dir/assets.yaml",
  ]);
  assert.equal(
    quoted.actionLine,
    "action: another orch call is changing /tmp/assets.yaml; rerun orch.py status --assets '/tmp/my dir/assets.yaml' when it finishes",
  );

  const emptyArgv = new AssetsContentionError("lock-timeout", "/tmp/a\nb.yaml", []);
  assert.equal(
    emptyArgv.actionLine,
    "action: another orch call is changing /tmp/a b.yaml; rerun orch.py when it finishes",
  );

  const multilineArgv = new AssetsContentionError("concurrent-modification", "/tmp/assets.yaml", [
    "orch.py",
    "status",
    "--note",
    "line1\nline2\r'it'\\x\tend",
  ]);
  assert.equal(multilineArgv.actionLine.includes("\n"), false);
  assert.equal(multilineArgv.actionLine.includes("\r"), false);
  assert.equal(
    multilineArgv.actionLine,
    "action: another orch call is changing /tmp/assets.yaml; rerun orch.py status --note $'line1\\nline2\\r\\'it\\'\\\\x\\tend' when it finishes",
  );
});

await test("assetsLockPath places short locks beside the target and hashes long paths (#1727)", () => {
  const short = "/tmp/ao/assets.yaml";
  assert.equal(assetsLockPath(short), "/tmp/ao/assets.yaml.lock.sqlite");

  const longFile = join("/tmp/ao", `${"a".repeat(242)}.yaml`);
  const hashedByName = assetsLockPath(longFile);
  assert.equal(dirname(hashedByName), "/tmp/ao");
  assert.ok(basename(hashedByName).startsWith("assets."));
  assert.ok(basename(hashedByName).endsWith(".lock.sqlite"));
  assert.ok(Buffer.byteLength(basename(hashedByName)) <= 255 - 8);

  const deepDir = join("/tmp", "d".repeat(120), "e".repeat(120), "f".repeat(120), "g".repeat(120));
  const deepTarget = join(deepDir, "assets.yaml");
  const hashedByPath = assetsLockPath(deepTarget);
  assert.ok(Buffer.byteLength(hashedByPath) <= 504);
  assert.ok(basename(hashedByPath).startsWith("assets."));
  assert.ok(basename(hashedByPath).endsWith(".lock.sqlite"));
  assert.notEqual(assetsLockPath(join(deepDir, "other.yaml")), hashedByPath);
});

await test("withAssetsLock acquires and releases lock cleanly even when work throws", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "assets.yaml");
  const first = withAssetsLock(target, () => "ok");
  assert.equal(first, "ok");

  assert.throws(
    () =>
      withAssetsLock(target, () => {
        throw new Error("boom");
      }),
    (error: unknown) => error instanceof Error && error.message === "boom",
  );
  const after = withAssetsLock(target, () => "recovered");
  assert.equal(after, "recovered");
});

await test("withAssetsLock throws AssetsContentionError with exact action line on timeout", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "assets.yaml");
  const argv = ["orch.py", "exhaust", "--provider", "claude"];
  assert.throws(
    () =>
      withAssetsLock(target, () => "never", {
        argv,
        wait: { timeout: 20, min: 1_000, max: 2_000 },
        hold: () => {
          throw new Error("busy");
        },
        tryHold: () => undefined,
      }),
    (error: unknown) => {
      assert.ok(error instanceof AssetsContentionError);
      assert.equal(error.reason, "lock-timeout");
      assert.equal(error.targetPath, target);
      assert.equal(
        error.actionLine,
        `action: another orch call is changing ${target}; rerun orch.py exhaust --provider claude when it finishes`,
      );
      assert.equal(error.message, error.actionLine);
      return true;
    },
  );
});

await test("withAssetsLock throws AssetsTargetError on unusable lock files", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "assets.yaml");
  const lockPath = assetsLockPath(target);
  const decoy = join(dir, "decoy");
  writeFileSync(decoy, "", { mode: 0o600 });
  symlinkSync(decoy, lockPath);

  assert.throws(
    () =>
      withAssetsLock(target, () => "never", {
        wait: { timeout: 20, min: 1_000, max: 2_000 },
      }),
    (error: unknown) => error instanceof AssetsTargetError,
  );

  const dirTarget = join(dir, "mode-test", "assets.yaml");
  mkdirSync(dirname(dirTarget), { recursive: true });
  const badModeLock = assetsLockPath(dirTarget);
  writeFileSync(badModeLock, "");
  chmodSync(badModeLock, 0o644);
  assert.throws(
    () =>
      withAssetsLock(dirTarget, () => "never", {
        wait: { timeout: 20, min: 1_000, max: 2_000 },
      }),
    (error: unknown) => error instanceof AssetsTargetError,
  );
});
