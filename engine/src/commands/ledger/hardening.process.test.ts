import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import type { CommandResult } from "../shared/result.ts";
import { guardedMutation as runLedgerMutation } from "./harness.process.test.ts";

// Review r1 of #1501: the open must never follow a link, a failure after the first byte must never
// be a `defer` (the row may exist and a retry would duplicate it), the directory entry of a new
// ledger is synced under the lock, and an unusable lock database must not cost or repeat a row.
const ARGV = (
  "--event select --repo r --complexity standard --risk low --provider p --model m " +
  "--effort low --role reviewer --now 2026-01-01T00:00:00+00:00"
).split(" ");
const root0 = typeof process.getuid === "function" && process.getuid() === 0;
const ROW = pythonRegex(String.raw`^\{"ts":"2026-01-01T00:00:00\+00:00","event":"select".*\}\Z`);

type Sandbox = { dir: string; ledger: string; lock: string };

function sandbox(): Sandbox {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ledger-hardening-"));
  return {
    dir,
    ledger: join(dir, "ledger.jsonl"),
    lock: join(dir, "ledger.jsonl.write.lock.sqlite"),
  };
}

function run(box: Sandbox, over: Record<string, string> = {}): CommandResult {
  const env = {
    PATH: process.env.PATH,
    HOME: box.dir,
    AGENT_ORCHESTRATION_ASSETS: join(box.dir, "assets.yaml"),
    AO_HOST_ID: "h",
    ...over,
  };
  const before = readdirSync("/proc/self/fd").length;
  const result = runLedgerMutation("log", ARGV, {
    cwd: box.dir,
    assetsPath: join(box.dir, "assets.yaml"),
    env,
    skillVersion: "1.0.0",
  });
  assert.equal(readdirSync("/proc/self/fd").length, before, "no descriptor may leak");
  return result;
}

const rows = (box: Sandbox): string[] =>
  readFileSync(box.ledger, "utf8")
    .split("\n")
    .filter((line) => line !== "");

type Call = (...args: unknown[]) => unknown;

/** Runs `body` with `fs[name]` wrapped; the ESM named imports of store.ts see the wrapper. */
function wrapped<T>(
  name: "openSync" | "fsyncSync" | "writeSync",
  wrap: (original: Call, ...args: unknown[]) => unknown,
  body: () => T,
): T {
  const host = fs as unknown as Record<string, Call>;
  const original = host[name] as Call;
  mock.method(host, name, (...args: unknown[]) => wrap(original, ...args));
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const target = (fd: unknown): string => {
  try {
    return readlinkSync(`/proc/self/fd/${String(fd)}`);
  } catch {
    return "";
  }
};
const openLinks = (): string[] => readdirSync("/proc/self/fd").map((fd) => target(fd));
const reasonOf = (result: CommandResult): string =>
  result.status === "defer" ? result.reason : "";

function loud(result: CommandResult): { exitCode: number; stderr: string } {
  if (result.status !== "handled") throw new Error(`expected handled: ${JSON.stringify(result)}`);
  return result;
}
const eio = (): Error => Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });

for (const swapped of ["ledger", "lock"] as const)
  for (const kind of ["regular", "dangling", "fifo"] as const)
    await test(`F1: the ${swapped} swapped for a ${kind} link after the preflight is not followed`, () => {
      const box = sandbox();
      try {
        const victim = join(box.dir, "victim");
        if (kind === "regular") writeFileSync(victim, "keep\n");
        if (kind === "fifo") execFileSync("mkfifo", [victim]);
        // a reader keeps the pipe buffer alive, so bytes written into it stay observable
        const reader =
          kind === "fifo" ? openSync(victim, constants.O_RDONLY | constants.O_NONBLOCK) : -1;
        const path = swapped === "ledger" ? box.ledger : box.lock;
        wrapped(
          "openSync",
          (original, file, ...rest) => {
            if (file === path) symlinkSync(victim, path);
            return original(file, ...rest);
          },
          () => assert.equal(run(box).status, "defer"),
        );
        if (kind === "regular") assert.equal(readFileSync(victim, "utf8"), "keep\n");
        if (kind === "dangling") assert.ok(!readdirSync(box.dir).includes("victim"));
        if (reader >= 0) {
          const seen = readSync(reader, Buffer.alloc(16), 0, 16, null);
          closeSync(reader);
          assert.equal(seen, 0, "nothing was written into the pipe");
        }
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    });

await test("F1: a plain ledger and lock are still opened once and written", () => {
  const box = sandbox();
  try {
    writeFileSync(box.ledger, "");
    const opened: string[] = [];
    wrapped(
      "openSync",
      (original, file, ...rest) => {
        if (file === box.ledger || file === box.lock) opened.push(String(file));
        return original(file, ...rest);
      },
      () => assert.equal(run(box).status, "handled"),
    );
    assert.equal(rows(box).length, 1);
    assert.deepEqual(opened, [box.lock, box.ledger], "each path is opened exactly once");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F2: an fsync failure after the write is loud and the row is not retried", () => {
  const box = sandbox();
  try {
    const result = loud(
      wrapped(
        "fsyncSync",
        (original, fd) => {
          if (target(fd) === box.ledger) throw eio();
          return original(fd);
        },
        () => run(box),
      ),
    );
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, pythonRegex(String.raw`^error: syncing the row failed: EIO`, "m"));
    assert.match(result.stderr, pythonRegex(String.raw`^action: inspect `, "m"));
    assert.equal(rows(box).length, 1, "the row is on disk exactly once");
    assert.equal(run(box).status, "handled");
    assert.equal(rows(box).length, 2);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F2: a write that fails half way is loud, and the next writer repairs the newline", () => {
  const box = sandbox();
  try {
    let calls = 0;
    const result = loud(
      wrapped(
        "writeSync",
        (original, fd, buffer, at) => {
          if (target(fd) !== box.ledger) return original(fd, buffer, at);
          if (++calls === 1) return original(fd, buffer, at, 9);
          throw eio();
        },
        () => run(box),
      ),
    );
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, pythonRegex(String.raw`^error: writing the row failed`));
    assert.equal(readFileSync(box.ledger, "utf8").length, 9);
    assert.equal(run(box).status, "handled");
    const [torn, whole, extra] = readFileSync(box.ledger, "utf8").split("\n");
    assert.equal(torn?.length, 9);
    assert.match(whole ?? "", ROW);
    assert.equal(extra, "");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F2: a directory the writer cannot read defers before anything is created", () => {
  if (root0) return; // permission bits do not bind root
  const box = sandbox();
  try {
    chmodSync(box.dir, 0o311);
    const result = run(box);
    chmodSync(box.dir, 0o755);
    assert.equal(result.status, "defer");
    assert.deepEqual(readdirSync(box.dir), [], "no ledger and no lock file");
  } finally {
    chmodSync(box.dir, 0o755);
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F2: a failed directory sync on an existing empty ledger defers and a rerun adds one row", () => {
  const box = sandbox();
  try {
    writeFileSync(box.ledger, "");
    const result = wrapped(
      "fsyncSync",
      (original, fd) => {
        if (target(fd) === box.dir) throw eio();
        return original(fd);
      },
      () => run(box),
    );
    assert.equal(result.status, "defer");
    assert.equal(readFileSync(box.ledger, "utf8"), "", "nothing was written");
    assert.equal(run(box).status, "handled");
    assert.equal(rows(box).length, 1);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a non-ENOENT open failure defers without marking or creating a ledger", () => {
  const box = sandbox();
  try {
    const flags: unknown[] = [];
    const result = wrapped(
      "openSync",
      (original, file, mode, ...rest) => {
        if (file !== box.ledger) return original(file, mode, ...rest);
        flags.push(mode);
        throw eio();
      },
      () => run(box),
    );
    assert.equal(result.status, "defer");
    assert.equal(flags.length, 1);
    assert.equal(Number(flags[0]) & constants.O_CREAT, 0);
    assert.ok(!fs.existsSync(box.ledger));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

/** What was synced, in order, and whether the lock file was open at that moment. */
function syncTrace(box: Sandbox, runs: number): string[] {
  const events: string[] = [];
  wrapped(
    "fsyncSync",
    (original, fd) => {
      const name = target(fd) === box.dir ? "dir" : target(fd) === box.ledger ? "row" : "other";
      events.push(`${name}:${openLinks().includes(box.lock) ? "locked" : "unlocked"}`);
      return original(fd);
    },
    () => {
      for (let index = 0; index < runs; index++) assert.equal(run(box).status, "handled");
    },
  );
  return events;
}

await test("F3: a new ledger syncs its directory while the lock is held, the row after", () => {
  const box = sandbox();
  try {
    assert.deepEqual(syncTrace(box, 1), ["dir:locked", "row:unlocked"]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F3: once a row exists only the row is synced, outside the lock", () => {
  const box = sandbox();
  try {
    assert.deepEqual(syncTrace(box, 3), [
      "dir:locked",
      "row:unlocked",
      "row:unlocked",
      "row:unlocked",
    ]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F3: an empty ledger left by another writer still gets its directory synced", () => {
  const box = sandbox();
  try {
    writeFileSync(box.ledger, "");
    assert.deepEqual(syncTrace(box, 1), ["dir:locked", "row:unlocked"]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F4: the lock needs no program from PATH", () => {
  for (const path of ["/nonexistent", "", "relative/bin"]) {
    const box = sandbox();
    try {
      assert.equal(run(box, { PATH: path }).status, "handled", path);
      assert.equal(rows(box).length, 1);
      assert.equal(lstatSync(box.lock).mode & 0o777, 0o600);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }
});

await test("F4: a lock database the owner cannot trust defers without a row or a ledger", () => {
  const unsafe: Record<string, (lock: string) => void> = {
    "mode 0400": (lock) => writeFileSync(lock, "", { mode: 0o400 }),
    "mode 0644": (lock) => {
      writeFileSync(lock, "");
      chmodSync(lock, 0o644);
    },
    garbage: (lock) => writeFileSync(lock, "x".repeat(4096), { mode: 0o600 }),
    folder: (lock) => mkdirSync(lock),
    "journal link": (lock) => symlinkSync("gone", `${lock}-journal`),
  };
  for (const [name, prepare] of Object.entries(unsafe)) {
    const box = sandbox();
    try {
      prepare(box.lock);
      const before = readdirSync(box.dir);
      assert.equal(run(box).status, "defer", name);
      assert.deepEqual(
        readdirSync(box.dir).filter((file) => file !== "ledger.jsonl.write.lock.sqlite"),
        before.filter((file) => file !== "ledger.jsonl.write.lock.sqlite"),
        name,
      );
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }
});

await test("F2: a stamp without --now needs the caller's TZ to match this process's", () => {
  const saved = process.env.TZ;
  const argv = ARGV.slice(0, -2);
  const call = (box: Sandbox, zone: string | undefined): CommandResult =>
    runLedgerMutation("log", argv, {
      cwd: box.dir,
      assetsPath: join(box.dir, "assets.yaml"),
      env: {
        PATH: process.env.PATH,
        HOME: box.dir,
        AGENT_ORCHESTRATION_ASSETS: join(box.dir, "assets.yaml"),
        AO_HOST_ID: "h",
        TZ: zone,
      },
      skillVersion: "1.0.0",
    });
  const cases: [string | undefined, (string | undefined)[], string | undefined][] = [
    // [process TZ, caller TZs that defer, caller TZ that matches]
    [undefined, ["", "Asia/Kolkata"], undefined],
    ["", [undefined, "Asia/Kolkata"], ""],
    ["UTC", [undefined, "", "Asia/Kolkata"], "UTC"],
  ];
  try {
    for (const [own, differing, same] of cases) {
      if (own === undefined) delete process.env.TZ;
      else process.env.TZ = own;
      for (const zone of differing) {
        const box = sandbox();
        try {
          const result = call(box, zone);
          assert.equal(result.status, "defer", `${String(own)} vs ${String(zone)}`);
          assert.equal(reasonOf(result), "TZ differs from process TZ");
          assert.deepEqual(readdirSync(box.dir), [], "no ledger and no lock file");
        } finally {
          rmSync(box.dir, { recursive: true, force: true });
        }
      }
      const box = sandbox();
      try {
        assert.equal(call(box, same).status, "handled", `${String(own)} matches itself`);
        // an explicit --now never depends on the host zone
        const other = runLedgerMutation("log", ARGV, {
          cwd: box.dir,
          assetsPath: join(box.dir, "assets.yaml"),
          env: {
            PATH: process.env.PATH,
            HOME: box.dir,
            AGENT_ORCHESTRATION_ASSETS: join(box.dir, "assets.yaml"),
            AO_HOST_ID: "h",
            TZ: "Asia/Kolkata",
          },
          skillVersion: "1.0.0",
        });
        assert.equal(other.status, "handled");
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
