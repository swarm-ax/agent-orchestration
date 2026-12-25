import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { AssetsContentionError, AssetsTargetError, assetsLockPath } from "./lock.ts";
import {
  ASSETS_TEMP_MAX_AGE_MS,
  ASSETS_TEMP_PREFIX,
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
} from "./transaction.ts";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "assets-tx-unit-"));
  t.after(() => {
    resetWrite();
    rmSync(dir, { recursive: true, force: true });
  });
  resetWrite();
  return dir;
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

await test("normal write updates bytes with mode 0600 and triggers markWrite", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "version: 1\nproviders:\n");
  chmodSync(file, 0o644);

  const result = editAssetsTransaction(file, ({ bytes, exists }) => {
    assert.equal(exists, true);
    assert.equal(bytes.toString("utf8"), "version: 1\nproviders:\n");
    return Buffer.from("version: 1\nupdated: 2026-12-25T00:00:00Z\nproviders:\n", "utf8");
  });

  assert.equal(result.wrote, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.targetPath, resolveAssetsTarget(file));
  assert.equal(
    readFileSync(file, "utf8"),
    "version: 1\nupdated: 2026-12-25T00:00:00Z\nproviders:\n",
  );
  assert.equal(modeOf(file), 0o600);
  assert.ok(writeGuard(["status"])?.includes(result.targetPath));
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX)),
    [],
  );
});

await test("no-op skip avoids writing and leaves markWrite unset on undefined or identical bytes", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  const initial = "version: 1\nproviders:\n";
  writeFileSync(file, initial, { mode: 0o600 });
  const before = lstatSync(file, { bigint: true });

  const skippedUndefined = editAssetsTransaction(file, () => undefined);
  assert.equal(skippedUndefined.wrote, false);
  assert.equal(writeGuard(["status"]), undefined);
  assert.equal(lstatSync(file, { bigint: true }).ino, before.ino);

  const skippedSame = editAssetsTransaction(file, ({ bytes }) => Buffer.from(bytes));
  assert.equal(skippedSame.wrote, false);
  assert.equal(writeGuard(["status"]), undefined);
  assert.equal(lstatSync(file, { bigint: true }).ino, before.ino);
});

await test("creates missing file and parent dirs when create is true, rejects when false", (t) => {
  const dir = sandbox(t);
  const missing = join(dir, "nested", "sub", "assets.yaml");

  assert.throws(
    () => editAssetsTransaction(missing, () => Buffer.from("version: 1\n")),
    (error: unknown) => error instanceof AssetsTargetError,
  );
  assert.equal(existsSync(missing), false);
  assert.equal(writeGuard(["status"]), undefined);

  const created = editAssetsTransaction(
    missing,
    ({ bytes, exists }) => {
      assert.equal(exists, false);
      assert.equal(bytes.length, 0);
      return Buffer.from("version: 1\nproviders:\n", "utf8");
    },
    { create: true },
  );
  assert.equal(created.wrote, true);
  assert.equal(readFileSync(missing, "utf8"), "version: 1\nproviders:\n");
  assert.equal(modeOf(missing), 0o600);

  const emptyCreate = join(dir, "empty.yaml");
  const createdEmpty = editAssetsTransaction(emptyCreate, () => Buffer.alloc(0), { create: true });
  assert.equal(createdEmpty.wrote, true);
  assert.equal(readFileSync(emptyCreate).length, 0);
  assert.equal(modeOf(emptyCreate), 0o600);
});

await test("writes through symlinked assets.yaml and preserves the symlink", (t) => {
  const dir = sandbox(t);
  const realDir = join(dir, "dotfiles");
  const linkDir = join(dir, "config");
  mkdirSync(realDir);
  mkdirSync(linkDir);
  const realFile = join(realDir, "assets.yaml");
  const linkFile = join(linkDir, "assets.yaml");
  writeFileSync(realFile, "version: 1\n", { mode: 0o600 });
  symlinkSync(realFile, linkFile);

  const result = editAssetsTransaction(linkFile, () => Buffer.from("version: 2\n", "utf8"));
  assert.equal(result.wrote, true);
  assert.equal(result.targetPath, resolveAssetsTarget(realFile));
  assert.equal(result.lockPath, assetsLockPath(resolveAssetsTarget(realFile)));
  assert.equal(lstatSync(linkFile).isSymbolicLink(), true);
  assert.equal(readFileSync(realFile, "utf8"), "version: 2\n");
  assert.equal(readFileSync(linkFile, "utf8"), "version: 2\n");

  const danglingTarget = join(realDir, "new-dir", "linked-assets.yaml");
  const danglingLink = join(linkDir, "dangling.yaml");
  symlinkSync(danglingTarget, danglingLink);
  const created = editAssetsTransaction(danglingLink, () => Buffer.from("version: 3\n", "utf8"), {
    create: true,
  });
  assert.equal(created.wrote, true);
  assert.equal(lstatSync(danglingLink).isSymbolicLink(), true);
  assert.equal(readFileSync(danglingTarget, "utf8"), "version: 3\n");
});

await test("rejects directories, symlinked directories, symlink loops, and invalid paths", (t) => {
  const dir = sandbox(t);
  const folder = join(dir, "folder");
  mkdirSync(folder);
  const linkToFolder = join(dir, "link-folder");
  symlinkSync(folder, linkToFolder);
  const loopA = join(dir, "loop-a");
  const loopB = join(dir, "loop-b");
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  for (const bad of [folder, linkToFolder, loopA, "", `${join(dir, "assets.yaml")}/`]) {
    assert.throws(
      () => editAssetsTransaction(bad, () => Buffer.from("x"), { create: true }),
      (error: unknown) => error instanceof AssetsTargetError,
      `expected AssetsTargetError for ${bad}`,
    );
  }
  assert.equal(existsSync(assetsLockPath(resolveAssetsTarget(folder))), false);
});

await test("retries up to 3 times on outside writer changes and fails with exact action line", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "v0\n", { mode: 0o600 });

  const seen: string[] = [];
  const retried = editAssetsTransaction(
    file,
    ({ bytes }) => {
      const text = bytes.toString("utf8");
      seen.push(text);
      return Buffer.from(`${text}engine\n`, "utf8");
    },
    {
      hooks: {
        afterStage: ({ attempt }) => {
          if (attempt <= 2) writeFileSync(file, `outside-${attempt}\n`, { mode: 0o600 });
        },
      },
    },
  );
  assert.equal(retried.wrote, true);
  assert.equal(retried.attempts, 3);
  assert.deepEqual(seen, ["v0\n", "outside-1\n", "outside-2\n"]);
  assert.equal(readFileSync(file, "utf8"), "outside-2\nengine\n");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX)),
    [],
  );

  resetWrite();
  const argv = ["orch.py", "status", "claude", "ok"];
  assert.throws(
    () =>
      editAssetsTransaction(file, ({ bytes }) => Buffer.from(`${bytes.toString("utf8")}x\n`), {
        argv,
        hooks: {
          afterStage: ({ attempt }) => {
            writeFileSync(file, `racing-${attempt}\n`, { mode: 0o600 });
          },
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof AssetsContentionError);
      assert.equal(error.reason, "concurrent-modification");
      assert.equal(
        error.actionLine,
        `action: another orch call is changing ${resolveAssetsTarget(file)}; rerun orch.py status claude ok when it finishes`,
      );
      return true;
    },
  );
  assert.equal(readFileSync(file, "utf8"), "racing-3\n");
  assert.equal(writeGuard(["status"]), undefined);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX)),
    [],
  );
});

await test("detects outside creation when expecting a missing file", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  const states: boolean[] = [];

  const result = editAssetsTransaction(
    file,
    ({ bytes, exists }) => {
      states.push(exists);
      return Buffer.from(`${bytes.toString("utf8")}appended\n`, "utf8");
    },
    {
      create: true,
      hooks: {
        afterStage: ({ attempt }) => {
          if (attempt === 1) writeFileSync(file, "created-outside\n", { mode: 0o600 });
        },
      },
    },
  );
  assert.deepEqual(states, [false, true]);
  assert.equal(result.attempts, 2);
  assert.equal(readFileSync(file, "utf8"), "created-outside\nappended\n");
});

await test("sweeps leftover .orch-* temp files older than 1h and keeps newer ones", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "version: 1\n", { mode: 0o600 });

  const nowMs = 1_700_000_000_000;
  const stale = join(dir, `${ASSETS_TEMP_PREFIX}stale111`);
  const fresh = join(dir, `${ASSETS_TEMP_PREFIX}fresh222`);
  const other = join(dir, "keep-me.yaml");
  const tempDir = join(dir, `${ASSETS_TEMP_PREFIX}folder`);
  writeFileSync(stale, "old", { mode: 0o600 });
  writeFileSync(fresh, "new", { mode: 0o600 });
  writeFileSync(other, "other", { mode: 0o600 });
  mkdirSync(tempDir);

  const staleSec = (nowMs - ASSETS_TEMP_MAX_AGE_MS - 60_000) / 1000;
  const freshSec = (nowMs - ASSETS_TEMP_MAX_AGE_MS + 60_000) / 1000;
  utimesSync(stale, staleSec, staleSec);
  utimesSync(fresh, freshSec, freshSec);
  utimesSync(other, staleSec, staleSec);
  utimesSync(tempDir, staleSec, staleSec);

  editAssetsTransaction(file, () => undefined, { nowMs: () => nowMs });

  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(other), true);
  assert.equal(existsSync(tempDir), true);
});

await test("fsyncs staged file and parent directory only when durability is true", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "v0\n", { mode: 0o600 });
  const defaults = nodeAssetsFileOps();
  const durabilityFlags: boolean[] = [];
  let dirFsyncs = 0;

  const ops = {
    writeStaged: (
      targetDir: string,
      bytes: Buffer,
      durability: boolean,
      randomSuffix: () => string,
    ): string => {
      durabilityFlags.push(durability);
      return defaults.writeStaged(targetDir, bytes, durability, randomSuffix);
    },
    fsyncDir: (targetDir: string): void => {
      dirFsyncs += 1;
      defaults.fsyncDir(targetDir);
    },
  };

  editAssetsTransaction(file, () => Buffer.from("v1\n"), { ops });
  assert.deepEqual(durabilityFlags, [false]);
  assert.equal(dirFsyncs, 0);

  editAssetsTransaction(file, () => Buffer.from("v2\n"), { durability: true, ops });
  assert.deepEqual(durabilityFlags, [false, true]);
  assert.equal(dirFsyncs, 1);
});

await test("cleans up staged temp file if an error occurs before rename", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "v0\n", { mode: 0o600 });

  assert.throws(
    () =>
      editAssetsTransaction(file, () => Buffer.from("v1\n"), {
        hooks: {
          afterCheck: () => {
            throw new Error("injected failure before rename");
          },
        },
      }),
    (error: unknown) =>
      error instanceof Error && error.message === "injected failure before rename",
  );
  assert.equal(readFileSync(file, "utf8"), "v0\n");
  assert.equal(writeGuard(["status"]), undefined);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX)),
    [],
  );
});
