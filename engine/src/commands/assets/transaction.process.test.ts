import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AssetsContentionError, AssetsTargetError, withAssetsLock } from "./lock.ts";
import {
  ASSETS_TEMP_MAX_AGE_MS,
  ASSETS_TEMP_PREFIX,
  editAssetsTransaction,
  resolveAssetsTarget,
} from "./transaction.ts";

const txModule = new URL("./transaction.ts", import.meta.url).href;
const lockModule = new URL("./lock.ts", import.meta.url).href;

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "assets-tx-proc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const childEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: home,
  AO_REQUIRE_ENGINE_SANDBOX: "1",
});

const exited = (
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
  new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

const waitForLine = (child: ChildProcess, expected: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      if (buffer.includes(expected)) {
        child.stdout?.off("data", onData);
        resolve();
      }
    };
    child.stdout?.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      reject(
        new Error(
          `child exited before ${expected} (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
    });
  });

await test("rejects FIFO targets directly and through symlinks", (t) => {
  const dir = sandbox(t);
  const fifo = join(dir, "assets.fifo");
  assert.equal(spawnSync("mkfifo", ["-m", "600", fifo]).status, 0);
  const linkToFifo = join(dir, "assets.yaml");
  symlinkSync(fifo, linkToFifo);

  for (const target of [fifo, linkToFifo]) {
    assert.throws(
      () => editAssetsTransaction(target, () => Buffer.from("version: 1\n")),
      (error: unknown) => error instanceof AssetsTargetError,
    );
  }
});

await test("serializes concurrent writers across real processes with zero lost updates", async (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "0\n", { mode: 0o600 });

  const worker = `import { editAssetsTransaction } from ${JSON.stringify(txModule)};
const [file, rounds] = process.argv.slice(1);
for (let i = 0; i < Number(rounds); i++) {
  editAssetsTransaction(file, ({ bytes }) => {
    const n = Number(bytes.toString("utf8").trim());
    return Buffer.from(String(n + 1) + "\\n", "utf8");
  });
}`;

  const workers = Array.from({ length: 4 }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", worker, file, "15"], {
      env: childEnv(dir),
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );

  const results = await Promise.all(workers.map(exited));
  for (const outcome of results) assert.equal(outcome.code, 0);
  assert.equal(readFileSync(file, "utf8"), "60\n");
});

await test("times out cleanly across real processes with exact action line and no partial output", async (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, "original\n", { mode: 0o600 });

  const holderCode = `import { readSync } from "node:fs";
import { withAssetsLock } from ${JSON.stringify(lockModule)};
withAssetsLock(process.argv[1], () => {
  process.stdout.write("HELD\\n");
  const buf = Buffer.alloc(1);
  while (readSync(0, buf, 0, 1, null) > 0) {}
});`;

  const holder = spawn(
    process.execPath,
    ["--input-type=module", "-e", holderCode, resolveAssetsTarget(file)],
    {
      env: childEnv(dir),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => {
    holder.stdin.end();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
  });

  await waitForLine(holder, "HELD\n");

  const argv = ["orch.py", "status", "--assets", file];
  const contender = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { AssetsContentionError } from ${JSON.stringify(lockModule)};
import { editAssetsTransaction } from ${JSON.stringify(txModule)};
const [file, ...argv] = process.argv.slice(1);
try {
  editAssetsTransaction(file, () => Buffer.from("changed\\n"), {
    argv,
    wait: { timeout: 100, min: 1_000, max: 5_000 },
  });
  process.stdout.write("UNEXPECTED_SUCCESS\\n");
} catch (error) {
  if (error instanceof AssetsContentionError) {
    process.stdout.write(error.actionLine + "\\n");
    process.exitCode = 1;
  } else {
    throw error;
  }
}`,
      file,
      ...argv,
    ],
    { env: childEnv(dir), encoding: "utf8" },
  );

  holder.stdin.end();
  const holderExit = await exited(holder);
  assert.equal(holderExit.code, 0);

  assert.equal(contender.status, 1, contender.stderr);
  assert.equal(contender.stderr, "");
  assert.equal(
    contender.stdout,
    `action: another orch call is changing ${resolveAssetsTarget(file)}; rerun orch.py status --assets ${file} when it finishes\n`,
  );
  assert.equal(readFileSync(file, "utf8"), "original\n");
});

await test("supports long --assets paths (#1727) with real SQLite lock K", (t) => {
  const dir = sandbox(t);
  const deep = join(
    dir,
    "a".repeat(120),
    "b".repeat(120),
    "c".repeat(120),
    "d".repeat(120),
    "e".repeat(60),
  );
  mkdirSync(deep, { recursive: true });
  const deepFile = join(deep, "assets.yaml");
  assert.ok(Buffer.byteLength(deepFile) > 504);

  const created = editAssetsTransaction(
    deepFile,
    () => Buffer.from("version: 1\nproviders:\n", "utf8"),
    { create: true },
  );
  assert.equal(created.wrote, true);
  assert.ok(Buffer.byteLength(created.lockPath) <= 504);
  assert.equal(existsSync(created.lockPath), true);
  assert.equal(readFileSync(deepFile, "utf8"), "version: 1\nproviders:\n");

  const longNameFile = join(dir, `${"z".repeat(240)}.yaml`);
  const written = editAssetsTransaction(longNameFile, () => Buffer.from("version: 2\n", "utf8"), {
    create: true,
  });
  assert.equal(written.wrote, true);
  assert.equal(readFileSync(longNameFile, "utf8"), "version: 2\n");
});

for (const failpoint of ["beforeStage", "afterStage", "afterCheck", "afterRename"] as const) {
  await test(`survives SIGKILL at ${failpoint} with atomic bytes, freed lock within 1s, and temp sweep`, async (t) => {
    const dir = sandbox(t);
    const file = join(dir, "assets.yaml");
    const oldBytes = "version: 1\nstate: old\n";
    const newBytes = "version: 1\nstate: new\n";
    writeFileSync(file, oldBytes, { mode: 0o600 });

    const killer = `import { editAssetsTransaction } from ${JSON.stringify(txModule)};
const [file, failpoint, payload] = process.argv.slice(1);
editAssetsTransaction(file, () => Buffer.from(payload, "utf8"), {
  hooks: {
    [failpoint]: () => {
      process.kill(process.pid, "SIGKILL");
    },
  },
});`;

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", killer, file, failpoint, newBytes],
      { env: childEnv(dir), stdio: ["ignore", "pipe", "pipe"] },
    );
    const outcome = await exited(child);
    assert.equal(outcome.signal, "SIGKILL");

    const observed = readFileSync(file, "utf8");
    if (failpoint === "afterRename") {
      assert.equal(observed, newBytes);
    } else {
      assert.equal(observed, oldBytes);
    }

    const tempsAfterKill = readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX));
    if (failpoint === "afterStage" || failpoint === "afterCheck") {
      assert.equal(tempsAfterKill.length, 1);
    } else {
      assert.equal(tempsAfterKill.length, 0);
    }

    const lockFree = withAssetsLock(resolveAssetsTarget(file), () => "acquired", {
      wait: { timeout: 1_000, min: 1_000, max: 5_000 },
    });
    assert.equal(lockFree, "acquired");

    const futureNow = Date.now() + ASSETS_TEMP_MAX_AGE_MS + 60_000;
    const followUp = editAssetsTransaction(file, () => Buffer.from("version: 1\nstate: next\n"), {
      wait: { timeout: 1_000, min: 1_000, max: 5_000 },
      nowMs: () => futureNow,
    });
    assert.equal(followUp.wrote, true);
    assert.equal(readFileSync(file, "utf8"), "version: 1\nstate: next\n");
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith(ASSETS_TEMP_PREFIX)),
      [],
    );
  });
}

await test("AssetsContentionError is exported cleanly from lock module", () => {
  const err = new AssetsContentionError("lock-timeout", "/tmp/a.yaml", ["orch.py", "probe"]);
  assert.equal(
    err.actionLine,
    "action: another orch call is changing /tmp/a.yaml; rerun orch.py probe when it finishes",
  );
});
