import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { tryLock } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

const engineRoot = resolve(import.meta.dirname, "../..");
const runTestsPath = resolve(engineRoot, "tooling/run-tests.ts");
const runToolPath = resolve(engineRoot, "tooling/run-tool.ts");
const fastGatesPath = resolve(engineRoot, "tooling/fast-gates.ts");
const nativeBuildPath = resolve(engineRoot, "tooling/native-build.ts");
const localPriorityPath = resolve(engineRoot, "tooling/local-priority.ts");
const userFolder = `ao-scratch-${String(process.getuid?.())}`;
const limit = { timeout: 60_000 };

const quietCgroup = `
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...rest);
};
if (process.env.FAKE_NICE_FILE) {
  let current = 0;
  os.getPriority = () => current;
  os.setPriority = (_pid, value) => {
    current = value;
    fs.writeFileSync(process.env.FAKE_NICE_FILE, String(value));
  };
}
syncBuiltinESMExports();`;
const quietArgs = ["--import", `data:text/javascript,${encodeURIComponent(quietCgroup)}`];

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(scratchRoot(), "ao-p6a-"));
  const slotDir = join(root, "slots");
  const scratchDir = join(root, "scratch");
  mkdirSync(slotDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_VERIFY_SLOTS: "1",
    AO_TEST_TMPDIR: scratchDir,
    TMPDIR: scratchDir,
  };
  for (const name of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_NATIVE_BUILD_SLOT_HELD",
    "AO_REPLAY_SLOT_HELD",
    "AO_SCRATCH_MANAGED_DIR",
    "NODE_TEST_CONTEXT",
  ])
    Reflect.deleteProperty(env, name);
  return { root, slotDir, scratchDir, env };
}

function isLocked(slotDir: string, name: string): boolean {
  const db = tryLock(join(slotDir, `${name}.lock.sqlite`));
  if (db === undefined) return true;
  db.close();
  return false;
}

async function ended(child: ChildProcess): Promise<number | null> {
  if (child.exitCode === null && child.signalCode === null)
    await new Promise<void>((done) => void child.once("exit", () => done()));
  return child.exitCode;
}

async function nextLine(iter: AsyncIterator<string>, label = "child stdout"): Promise<string> {
  const item = await iter.next();
  assert.ok(item.done !== true, `${label} closed early`);
  return item.value;
}

async function waitUntilGone(path: string): Promise<void> {
  while (existsSync(path)) await new Promise<void>((done) => void setTimeout(done, 10));
}

void test(
  "run-tool holds a verify slot locally, lowers priority, respects nested/CI/opt-out, and releases on SIGKILL",
  limit,
  async (t) => {
    const { root, slotDir, env } = sandbox(t);
    const niceFile = join(root, "tool-nice.txt");
    const probe = `
      import { getPriority } from "node:os";
      console.log(JSON.stringify({
        pid: process.pid,
        nice: getPriority(),
        held: process.env.AO_VERIFY_SLOT_HELD ?? "",
        vars: [process.env.TMPDIR, process.env.TMP, process.env.TEMP, process.env.AO_TEST_TMPDIR],
      }));
      process.stdin.resume();`;
    const child = spawn(
      process.execPath,
      [...quietArgs, runToolPath, "--", process.execPath, "--input-type=module", "-e", probe],
      {
        env: {
          ...env,
          TMP: join(root, "stale-tmp"),
          TEMP: join(root, "stale-temp"),
          FAKE_NICE_FILE: niceFile,
        },
        detached: true,
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    let probePid: number | undefined;
    t.after(() => {
      if (probePid !== undefined) signalGroup(probePid, "SIGKILL");
      child.kill("SIGKILL");
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const info = JSON.parse(await nextLine(lines, "run-tool")) as {
      pid: number;
      nice: number;
      held: string;
      vars: string[];
    };
    probePid = info.pid;
    assert.equal(readFileSync(niceFile, "utf8"), "10");
    assert.equal(info.held, "1");
    assert.deepEqual(info.vars, [env.TMPDIR, env.TMPDIR, env.TMPDIR, env.TMPDIR]);
    assert.equal(isLocked(slotDir, "slot-0"), true);

    const nested = spawnSync(
      process.execPath,
      [...quietArgs, runToolPath, process.execPath, "-e", "process.exit(5)"],
      { env: { ...env, AO_VERIFY_SLOT_HELD: "1" }, encoding: "utf8" },
    );
    assert.equal(nested.status, 5, nested.stderr);

    for (const extra of [{ CI: "true" }, { AO_VERIFY_SLOT: "0" }] as const) {
      const bypassNice = join(root, `bypass-${"CI" in extra ? "ci" : "optout"}.txt`);
      const bypass = spawnSync(
        process.execPath,
        [
          ...quietArgs,
          runToolPath,
          process.execPath,
          "-e",
          "console.log(process.env.AO_VERIFY_SLOT_HELD ?? 'none')",
        ],
        { env: { ...env, ...extra, FAKE_NICE_FILE: bypassNice }, encoding: "utf8" },
      );
      assert.equal(bypass.status, 0, bypass.stderr);
      assert.equal(bypass.stdout.trim(), "none");
      assert.equal(existsSync(bypassNice), !("CI" in extra));
    }

    assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
    await ended(child);
    signalGroup(info.pid, "SIGKILL");
    assert.equal(isLocked(slotDir, "slot-0"), false);
  },
);

void test(
  "run-tests supports positional files and --pattern with preserved exit codes",
  limit,
  (t) => {
    const { root, env } = sandbox(t);
    const dir = join(root, "suite");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const log = join(root, "ran.log");
    writeFileSync(
      join(dir, "alpha.test.ts"),
      `import { appendFileSync } from "node:fs";
       import { test } from "node:test";
       test("keep-one", () => appendFileSync(${JSON.stringify(log)}, "alpha:keep-one\\n"));
       test("skip-two", () => appendFileSync(${JSON.stringify(log)}, "alpha:skip-two\\n"));\n`,
    );
    writeFileSync(
      join(dir, "failing.test.ts"),
      `import assert from "node:assert/strict";
       import { test } from "node:test";
       test("always-fails", () => assert.fail("boom"));\n`,
    );

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [...quietArgs, runTestsPath, ...args], {
        cwd: dir,
        env,
        encoding: "utf8",
      });

    writeFileSync(log, "");
    const pos = run("alpha.test.ts");
    assert.equal(pos.status, 0, pos.stderr + pos.stdout);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "alpha:keep-one",
      "alpha:skip-two",
    ]);

    writeFileSync(log, "");
    const pat = run("--", "alpha.test.ts", "--pattern", "keep-one");
    assert.equal(pat.status, 0, pat.stderr + pat.stdout);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["alpha:keep-one"]);

    const fail = run("--", "failing.test.ts");
    assert.equal(fail.status, 1, fail.stderr + fail.stdout);

    assert.notEqual(run("alpha.test.ts", "--group", "unit").status, 0);
    assert.notEqual(run("does-not-exist.test.ts").status, 0);
    assert.notEqual(run("alpha.test.ts", "--pattern", "[").status, 0);
    assert.notEqual(run("alpha.test.ts", "--lint").status, 0);
    assert.notEqual(run("alpha.test.ts", "--fail-fast").status, 0);

    const noMatch = run("--", "failing.test.ts", "--pattern", "zzz-nothing");
    assert.equal(noMatch.status, 1, noMatch.stderr + noMatch.stdout);
    assert.match(noMatch.stderr, /No tests matched --pattern "zzz-nothing"/u);

    writeFileSync(join(dir, "plain.ts"), "export const x = 1;\n");
    const nonTest = run("--", "plain.ts");
    assert.notEqual(nonTest.status, 0, nonTest.stderr + nonTest.stdout);
    assert.match(nonTest.stderr, /must end with \.test\.ts/u);

    const bin = join(root, "lint-bin");
    mkdirSync(bin);
    const fakeLint = join(bin, "oxlint");
    writeFileSync(
      fakeLint,
      `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s\\n' "\${AO_VERIFY_SLOT_HELD:-none}" "$TMPDIR" "$TMP" "$TEMP" "$AO_TEST_TMPDIR" "$*"
`,
    );
    chmodSync(fakeLint, 0o755);
    const lintEnv = {
      ...env,
      TMP: join(root, "stale-tmp"),
      TEMP: join(root, "stale-temp"),
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    const localLint = spawnSync(process.execPath, [...quietArgs, runTestsPath, "--lint"], {
      cwd: dir,
      env: lintEnv,
      encoding: "utf8",
    });
    assert.equal(localLint.status, 0, localLint.stderr);
    const expectedTmp = env.TMPDIR ?? "";
    assert.equal(
      localLint.stdout.trim(),
      `1|${expectedTmp}|${expectedTmp}|${expectedTmp}|${expectedTmp}|--deny-warnings --threads=2 .`,
    );
    const ciLint = spawnSync(process.execPath, [...quietArgs, runTestsPath, "--lint"], {
      cwd: dir,
      env: { ...lintEnv, CI: "true" },
      encoding: "utf8",
    });
    assert.equal(ciLint.status, 0, ciLint.stderr);
    assert.equal(
      ciLint.stdout.trim(),
      `none|${expectedTmp}|${expectedTmp}|${expectedTmp}|${expectedTmp}|--deny-warnings .`,
    );
  },
);

void test(
  "run-tests holds a verify slot, exports managed TMPDIR, and cleans scratch on exit and SIGKILL",
  limit,
  async (t) => {
    const { root, slotDir, scratchDir, env } = sandbox(t);
    const dir = join(root, "suite");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const infoFile = join(root, "child-info.json");
    writeFileSync(
      join(dir, "inspect.test.ts"),
      `import { writeFileSync } from "node:fs";
       import { test } from "node:test";
       test("inspect", () => {
         writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify({
           tmpdir: process.env.TMPDIR,
           tmp: process.env.TMP,
           temp: process.env.TEMP,
           aoTmp: process.env.AO_TEST_TMPDIR,
           managed: process.env.AO_SCRATCH_MANAGED_DIR,
           held: process.env.AO_VERIFY_SLOT_HELD ?? "",
         }));
       });\n`,
    );

    const normal = spawnSync(process.execPath, [...quietArgs, runTestsPath, "inspect.test.ts"], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    assert.equal(normal.status, 0, normal.stderr + normal.stdout);
    const info = JSON.parse(readFileSync(infoFile, "utf8")) as Record<string, string>;
    assert.equal(dirname(info["tmpdir"] ?? ""), join(scratchDir, userFolder));
    assert.match(basename(info["tmpdir"] ?? ""), /^ao-engine-/u);
    assert.equal(info["tmp"], info["tmpdir"]);
    assert.equal(info["temp"], info["tmpdir"]);
    assert.equal(info["aoTmp"], info["tmpdir"]);
    assert.equal(info["managed"], info["tmpdir"]);
    assert.equal(info["held"], "1");
    assert.equal(existsSync(info["tmpdir"] ?? ""), false);
    assert.equal(isLocked(slotDir, "slot-0"), false);

    const blocker = tryLock(join(slotDir, "slot-0.lock.sqlite"));
    assert.ok(blocker !== undefined);
    t.after(() => {
      if (blocker.isOpen) blocker.close();
    });
    const ciRun = spawnSync(process.execPath, [...quietArgs, runTestsPath, "inspect.test.ts"], {
      cwd: dir,
      env: { ...env, CI: "true" },
      encoding: "utf8",
    });
    assert.equal(ciRun.status, 0, ciRun.stderr + ciRun.stdout);
    const ciInfo = JSON.parse(readFileSync(infoFile, "utf8")) as Record<string, string>;
    assert.equal(ciInfo["held"], "");
    blocker.close();

    writeFileSync(
      join(dir, "hang.test.ts"),
      `import { test } from "node:test";
       test("hang", async () => {
         console.log("READY:" + process.env.TMPDIR);
         await new Promise(() => undefined);
       });\n`,
    );
    const child = spawn(process.execPath, [...quietArgs, runTestsPath, "hang.test.ts"], {
      cwd: dir,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => signalGroup(Number(child.pid), "SIGKILL"));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let scratchPath = "";
    for (;;) {
      const line = await nextLine(lines, "run-tests hang");
      const marker = /READY:(\S+)/u.exec(line);
      if (marker?.[1] !== undefined) {
        scratchPath = marker[1];
        break;
      }
    }
    assert.equal(dirname(scratchPath), join(scratchDir, userFolder));
    assert.equal(existsSync(scratchPath), true);
    assert.equal(isLocked(slotDir, "slot-0"), true);
    assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
    await ended(child);
    await waitUntilGone(scratchPath);
    assert.equal(isLocked(slotDir, "slot-0"), false);
  },
);

void test(
  "native-build holds native-build slot, enforces replay-before-native-build order, supports --check, and cleans on SIGKILL",
  limit,
  async (t) => {
    const { root, slotDir, scratchDir, env } = sandbox(t);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const callsLog = join(root, "scriptc-calls.log");
    const scriptc = join(bin, "scriptc");
    writeFileSync(
      scriptc,
      `#!/bin/sh
set -eu
printf '%s %s %s\\n' "$1" "$2" "\${AO_NATIVE_BUILD_SLOT_HELD:-none}" >> '${callsLog}'
if [ "\${FAKE_SCRIPTC_HOLD:-0}" = "1" ]; then
  printf 'SCRIPTC_READY:%s %s %s %s %s\\n' "$TMPDIR" "$TMP" "$TEMP" "\${AO_TEST_TMPDIR:-none}" "\${AO_SCRATCH_MANAGED_DIR:-none}" > "$FAKE_SCRIPTC_FIFO"
  exec sleep 60
fi
if [ "\${FAKE_SCRIPTC_TRY_REPLAY:-0}" = "1" ]; then
  ${JSON.stringify(process.execPath)} --input-type=module -e '
    import { acquireVerifySlot } from ${JSON.stringify(localPriorityPath)};
    acquireVerifySlot("replay").release();
  '
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
    );
    chmodSync(scriptc, 0o755);
    const buildEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };

    const buildNice = join(root, "build-nice.txt");
    const check = spawnSync(process.execPath, [...quietArgs, nativeBuildPath, "--check"], {
      cwd: engineRoot,
      env: { ...buildEnv, FAKE_NICE_FILE: buildNice },
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stderr + check.stdout);
    assert.equal(readFileSync(buildNice, "utf8"), "10");
    assert.deepEqual(readFileSync(callsLog, "utf8").trim().split("\n"), [
      "coverage src/native.ts 1",
      "coverage tooling/projection-parity.ts 1",
      "coverage src/index-store/entry.ts 1",
    ]);
    assert.equal(isLocked(slotDir, "native-build"), false);

    const underReplay = spawnSync(process.execPath, [...quietArgs, nativeBuildPath, "--check"], {
      cwd: engineRoot,
      env: { ...buildEnv, AO_REPLAY_SLOT_HELD: "1" },
      encoding: "utf8",
    });
    assert.equal(underReplay.status, 0, underReplay.stderr);

    const reverseOrder = spawnSync(process.execPath, [...quietArgs, nativeBuildPath, "--check"], {
      cwd: engineRoot,
      env: { ...buildEnv, FAKE_SCRIPTC_TRY_REPLAY: "1" },
      encoding: "utf8",
    });
    assert.equal(reverseOrder.status, 1);
    assert.match(
      reverseOrder.stderr,
      /take the replay slot before the native-build slot, not while holding it/u,
    );

    const fifo = join(root, "ready.fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const reader = spawn("cat", [fifo], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => reader.kill("SIGKILL"));
    const hold = spawn(process.execPath, [...quietArgs, nativeBuildPath, "--check"], {
      cwd: engineRoot,
      env: { ...buildEnv, FAKE_SCRIPTC_HOLD: "1", FAKE_SCRIPTC_FIFO: fifo },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => signalGroup(Number(hold.pid), "SIGKILL"));
    const errLines = createInterface({ input: reader.stdout })[Symbol.asyncIterator]();
    let scratchPath = "";
    let envParts: string[] = [];
    for (;;) {
      const line = await nextLine(errLines, "native-build stderr");
      const match = /SCRIPTC_READY:(.+)$/u.exec(line);
      if (match?.[1] !== undefined) {
        envParts = match[1].trim().split(" ");
        scratchPath = envParts[0] ?? "";
        break;
      }
    }
    assert.equal(dirname(scratchPath), join(scratchDir, userFolder));
    assert.deepEqual(envParts, [scratchPath, scratchPath, scratchPath, scratchPath, scratchPath]);
    assert.match(basename(scratchPath), /^ao-scriptc-/u);
    assert.equal(isLocked(slotDir, "native-build"), true);

    for (const extra of [{ AO_NATIVE_BUILD_SLOT_HELD: "1" }, { CI: "true" }] as const) {
      const res = spawnSync(process.execPath, [...quietArgs, nativeBuildPath, "--check"], {
        cwd: engineRoot,
        env: { ...buildEnv, ...extra },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
    }

    assert.equal(signalGroup(Number(hold.pid), "SIGKILL"), true);
    await ended(hold);
    await waitUntilGone(scratchPath);
    assert.equal(isLocked(slotDir, "native-build"), false);
    assert.deepEqual(
      readdirSync(join(scratchDir, userFolder)).filter((n) => !n.startsWith(".prune.")),
      [],
    );
  },
);

void test(
  "fast-gates reports slot and 80% memory waits directly on stderr without silent hang",
  limit,
  async (t) => {
    const { slotDir, env } = sandbox(t);
    const holder = tryLock(join(slotDir, "slot-0.lock.sqlite"));
    assert.ok(holder !== undefined);
    t.after(() => {
      if (holder.isOpen) holder.close();
    });
    const busy = spawn(process.execPath, [...quietArgs, fastGatesPath], {
      cwd: engineRoot,
      env,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => signalGroup(Number(busy.pid), "SIGKILL"));
    const busyLines = createInterface({ input: busy.stderr })[Symbol.asyncIterator]();
    const busyNotice = await nextLine(busyLines, "fast-gates busy stderr");
    assert.match(
      busyNotice,
      /\[verify-slot\] waiting for a free verification slot \(1 of 1 busy\)/u,
    );
    signalGroup(Number(busy.pid), "SIGKILL");
    await ended(busy);
    holder.close();

    const memPreload = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const read = fs.readFileSync;
      const start = performance.now();
      performance.now = () => start + (Date.now() - ${Date.now()}) * 100;
      fs.readFileSync = (path, ...rest) => {
        const s = String(path);
        if (s === "/proc/self/cgroup") return "0::/fake-mem\\n";
        if (s === "/sys/fs/cgroup/fake-mem/memory.max") return "1000\\n";
        if (s === "/sys/fs/cgroup/fake-mem/memory.current") return "850\\n";
        if (s === "/sys/fs/cgroup/fake-mem/memory.stat") return "inactive_file 0\\n";
        if (s === "/sys/fs/cgroup/fake-mem/memory.pressure") return "full avg10=0.00 total=0\\n";
        return read(path, ...rest);
      };
      syncBuiltinESMExports();`;
    const mem = spawn(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(memPreload)}`, fastGatesPath],
      { cwd: engineRoot, env, detached: true, stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(() => signalGroup(Number(mem.pid), "SIGKILL"));
    const memLines = createInterface({ input: mem.stderr })[Symbol.asyncIterator]();
    const memNotice = await nextLine(memLines, "fast-gates memory stderr");
    assert.match(
      memNotice,
      /\[verify-slot\] waiting for memory \(cgroup at 85% of its limit, full avg10=0\)/u,
    );
    signalGroup(Number(mem.pid), "SIGKILL");
    await ended(mem);
  },
);
