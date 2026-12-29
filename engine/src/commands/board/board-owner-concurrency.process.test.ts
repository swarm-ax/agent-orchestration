import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import {
  CURRENT_VERSION,
  fp,
  NOW,
  nudges,
  orch,
  OWNED,
  versions,
  writeFile,
} from "./owner-harness.process.test.ts";

const ENTRY_URL = new URL("./entry.ts", import.meta.url).href;
const LOCK_DB_URL = new URL("../shared/lock-db.ts", import.meta.url).href;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type BoardOutcome = { status: string; exitCode?: number; stdout?: string; stderr?: string };

type BoardChild = {
  exited: () => boolean;
  ready: Promise<void>;
  waitForLock: (lockPath: string) => Promise<void>;
  result: Promise<BoardOutcome>;
  kill: () => void;
};

function makeFixture(skillVersion: string, changelog: string, initialVersions?: string) {
  const box = mkdtempSync(join(tmpdir(), "board-owner-race-"));
  const [home, work, skill] = [join(box, "home"), join(box, "work"), join(box, "skill")];
  const pdir = join(home, "plans");
  mkdirSync(pdir, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(join(skill, "references"), { recursive: true });
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), `---\nmetadata:\n  version: "${skillVersion}"\n---\n`);
  writeFileSync(join(skill, "references/changelog.md"), changelog);
  writeFileSync(join(skill, "scripts/orch.py"), "import sys\nsys.exit(97)\n");
  writeFile(join(home, "assets.yaml"), "providers: []\n");
  writeFile(join(pdir, "alpha.md"), OWNED["alpha.md"]);
  if (initialVersions !== undefined)
    writeFileSync(join(pdir, ".skill-versions.json"), initialVersions);
  const env = {
    cwd: work,
    assetsPath: join(home, "assets.yaml"),
    home,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      LANG: "C.UTF-8",
      AO_PYTHON_CLI: join(skill, "scripts/orch.py"),
    },
  };
  return { box, pdir, env };
}

async function holdSqliteLock(lockPath: string) {
  const script = [
    `import { writeFileSync } from "node:fs";`,
    `import { holdLockDb } from ${JSON.stringify(LOCK_DB_URL)};`,
    `const held = holdLockDb(process.argv[1]);`,
    `try {`,
    `  process.stdout.write("locked\\n");`,
    `  let buf = "";`,
    `  process.stdin.setEncoding("utf8");`,
    `  for await (const chunk of process.stdin) buf += chunk;`,
    `  if (buf) {`,
    `    const [path, contents] = JSON.parse(buf);`,
    `    writeFileSync(path, contents, "utf8");`,
    `  }`,
    `} finally { held.release(); }`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exit = new Promise<number | null>((r) => child.once("exit", r));
  await new Promise<void>((resolveReady, rejectReady) => {
    let buf = "";
    child.stdout.on("data", (c: Buffer) => {
      if ((buf += c.toString("utf8")).includes("locked")) resolveReady();
    });
    child.once("error", rejectReady);
    child.once("exit", (code) => {
      if (!buf.includes("locked")) rejectReady(new Error(`holder exited early: ${code}`));
    });
  });
  return {
    async release(update?: readonly [path: string, contents: string]) {
      child.stdin.end(update === undefined ? "" : JSON.stringify(update));
      assert.equal(await exit, 0);
    },
    kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

function spawnBoard(
  args: readonly string[],
  env: ReturnType<typeof makeFixture>["env"],
): BoardChild {
  const runner = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const counts = new Map();
const origLstat = fs.lstatSync;
fs.lstatSync = (target, ...rest) => {
  const key = String(target);
  if (key.endsWith(".lock.sqlite")) {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n === 2) process.stdout.write("LOCK_WAIT:" + key + "\\n");
  }
  return origLstat(target, ...rest);
};
syncBuiltinESMExports();
const { runBoard } = await import(${JSON.stringify(ENTRY_URL)});
process.stdout.write("ready\\n");
const res = runBoard(${JSON.stringify(args)}, ${JSON.stringify(env)});
process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let [out, err, isExited] = ["", "", false];
  const lockWaiters: Array<{ lockPath: string; resolve: () => void; reject: (e: Error) => void }> =
    [];
  const checkWaiters = () => {
    for (let i = lockWaiters.length - 1; i >= 0; i--) {
      const waiter = lockWaiters[i];
      if (waiter !== undefined && out.includes(`LOCK_WAIT:${waiter.lockPath}\n`)) {
        lockWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  let wakeReady: (() => void) | undefined;
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    wakeReady = resolveReady;
    child.once("error", rejectReady);
    child.once("exit", (code) => {
      if (!out.includes("ready\n")) rejectReady(new Error(`child exited early: ${code}: ${err}`));
      for (const waiter of lockWaiters.splice(0))
        waiter.reject(new Error(`child exited before waiting on ${waiter.lockPath}: ${code}`));
    });
  });
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString("utf8");
    if (out.includes("ready\n")) wakeReady?.();
    checkWaiters();
  });
  const result = new Promise<BoardOutcome>((resolveRes, rejectRes) => {
    child.once("error", rejectRes);
    child.once("exit", (code) => {
      isExited = true;
      if (code !== 0) {
        rejectRes(new Error(`child exited ${code}: ${err}`));
        return;
      }
      const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
      if (line === undefined) {
        rejectRes(new Error(`missing RESULT: ${out} ${err}`));
        return;
      }
      resolveRes(JSON.parse(line.slice("RESULT:".length)) as BoardOutcome);
    });
  });
  const waitForLock = (lockPath: string) => {
    if (out.includes(`LOCK_WAIT:${lockPath}\n`)) return Promise.resolve();
    return new Promise<void>((resolveWait, rejectWait) => {
      lockWaiters.push({ lockPath, resolve: resolveWait, reject: rejectWait });
    });
  };
  return {
    exited: () => isExited,
    ready,
    waitForLock,
    result,
    kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

async function waitForTempFiles(
  pdir: string,
  minCount: number,
  children: readonly BoardChild[],
  freeLock?: string,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    for (const c of children) assert.equal(c.exited(), false, "child exited while lock was held");
    const temps = readdirSync(pdir).filter((f) => f.startsWith(".orch-"));
    const lockFree =
      freeLock === undefined ||
      (() => {
        try {
          const handle = tryLockDb(freeLock);
          handle?.release();
          return handle !== undefined;
        } catch {
          return false;
        }
      })();
    if (temps.length >= minCount && lockFree) return;
    await pause(20);
  }
  assert.fail(`timed out waiting for ${minCount} casWrite temp file(s) in ${pdir}`);
}

const PREVIOUS_VERSION = "0.1.0";
const CHANGELOG = `## ${CURRENT_VERSION}\n- Added step X.\n\n## ${PREVIOUS_VERSION}\n- Initial.\n`;
const ACKNOWLEDGED = versions({ "owner-1": CURRENT_VERSION });

void test("F1: two concurrent board --mine processes deliver an owner question exactly once", async () => {
  const { box, pdir, env } = makeFixture(CURRENT_VERSION, CHANGELOG, ACKNOWLEDGED);
  const holder = await holdSqliteLock(join(pdir, ".board-nudges.json.lock.sqlite"));
  const children: BoardChild[] = [];
  try {
    const args = ["--mine", "owner-1", "--now", NOW];
    children.push(spawnBoard(args, env), spawnBoard(args, env));
    await Promise.all(children.map((c) => c.ready));
    await waitForTempFiles(pdir, 2, children, join(pdir, ".skill-versions.json.lock.sqlite"));
    await holder.release();
    const results = await Promise.all(children.map((c) => c.result));
    for (const res of results) {
      assert.equal(res.status, "handled", JSON.stringify(res));
      assert.equal(res.exitCode, 0, res.stderr);
    }
    const delivered = results.filter((r) =>
      (r.stdout ?? "").includes("bring the 1 owner decision"),
    );
    const reported = results.filter((r) =>
      (r.stdout ?? "").includes("ok: 1 unchanged owner decision(s) already reported"),
    );
    assert.equal(delivered.length, 1, `expected 1 delivery, got ${JSON.stringify(results)}`);
    assert.equal(reported.length, 1, `expected 1 already-reported, got ${JSON.stringify(results)}`);
    assert.ok((delivered[0]?.stdout ?? "").includes("needs owner: yes, pick a name"));
    assert.ok((reported[0]?.stdout ?? "").includes("needs owner: yes, already reported"));
    const saved = JSON.parse(readFileSync(join(pdir, ".board-nudges.json"), "utf8")) as {
      owner_questions: Record<string, Record<string, { ts: string }>>;
    };
    assert.equal(saved.owner_questions["owner-1"]?.['["alpha", "a2"]']?.ts, NOW);
  } finally {
    holder.kill();
    for (const c of children) c.kill();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("I1: concurrent board --mine delivers once when an already-reported question becomes due under the lock", async () => {
  const { box, pdir, env } = makeFixture(CURRENT_VERSION, CHANGELOG, ACKNOWLEDGED);
  const path = join(pdir, ".board-nudges.json");
  const initial = nudges({
    "owner-1": { '["alpha", "a2"]': { fingerprint: fp(["pick a name", "pending"]), ts: NOW } },
  });
  writeFileSync(path, initial);
  const holder = await holdSqliteLock(path + ".lock.sqlite");
  const children: BoardChild[] = [];
  try {
    const args = ["--mine", "owner-1", "--now", NOW];
    children.push(spawnBoard(args, env), spawnBoard(args, env));
    await Promise.all(children.map((c) => c.ready));
    // Wait until both children have entered holdLockDb on the nudges lock.
    await Promise.all(children.map((c) => c.waitForLock(path + ".lock.sqlite")));
    await holder.release([path, nudges({})]);

    const results = await Promise.all(children.map((c) => c.result));
    for (const res of results) {
      assert.equal(res.status, "handled", JSON.stringify(res));
      assert.equal(res.exitCode, 0, res.stderr);
    }
    const outs = results.map((r) => r.stdout ?? "");
    assert.equal(outs.filter((s) => s.includes("bring the 1 owner decision")).length, 1);
    assert.equal(outs.filter((s) => s.includes("yes, already reported")).length, 1);
  } finally {
    holder.kill();
    for (const c of children) c.kill();
    await Promise.allSettled(children.map((c) => c.result));
    rmSync(box, { recursive: true, force: true });
  }
});

for (const [label, initial] of [
  ["absent skill-versions", undefined],
  ["unchanged first read", versions({ "owner-1": PREVIOUS_VERSION })],
] as const) {
  void test(`F1: concurrent board --mine never reverts an ack (${label})`, async () => {
    const { box, pdir, env } = makeFixture(CURRENT_VERSION, CHANGELOG, initial);
    const path = join(pdir, ".skill-versions.json");
    const holder = await holdSqliteLock(path + ".lock.sqlite");
    const children: BoardChild[] = [];
    try {
      const reader = spawnBoard(["--mine", "owner-1", "--now", NOW], env);
      children.push(reader);
      await reader.ready;
      if (initial === undefined) await waitForTempFiles(pdir, 1, [reader]);
      else await reader.waitForLock(path + ".lock.sqlite");
      // Commit the ack before releasing the lock the reader is waiting on.
      await holder.release([path, ACKNOWLEDGED]);
      const readRes = await reader.result;
      assert.equal(readRes.status, "handled", JSON.stringify(readRes));
      assert.equal(readRes.exitCode, 0, readRes.stderr);

      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
        "owner-1": CURRENT_VERSION,
      });
      assert.ok(
        !(readRes.stdout ?? "").includes("skill updated"),
        `reader emitted stale skill update note: ${readRes.stdout}`,
      );
    } finally {
      holder.kill();
      for (const c of children) c.kill();
      rmSync(box, { recursive: true, force: true });
    }
  });
}

async function holdPythonSqliteLock(lockPath: string) {
  const py = [
    "import json, pathlib, sys",
    "sys.path.insert(0, sys.argv[1])",
    "import orch_ledger as core",
    "with core._sqlite_lock(sys.argv[2]):",
    "    print('locked', flush=True)",
    "    update = sys.stdin.read()",
    "    if update:",
    "        path, contents = json.loads(update)",
    "        pathlib.Path(path).write_text(contents, encoding='utf-8')",
  ].join("\n");
  const child = spawn("python3", ["-I", "-c", py, dirname(orch), lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  const exit = new Promise<number | null>((r) => child.once("exit", r));
  await new Promise<void>((resolveReady, rejectReady) => {
    let buf = "";
    child.stdout.on("data", (c: Buffer) => {
      if ((buf += c.toString("utf8")).includes("locked")) resolveReady();
    });
    child.once("error", rejectReady);
    child.once("exit", (code) => {
      if (!buf.includes("locked")) rejectReady(new Error(`python holder exited ${code}: ${err}`));
    });
  });
  return {
    async release(update?: readonly [path: string, contents: string]) {
      child.stdin.end(update === undefined ? "" : JSON.stringify(update));
      assert.equal(await exit, 0, err);
    },
    kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

void test("Option A: Python and TS share .lock.sqlite for skill-versions and board-nudges without lost writes", async () => {
  const { box, pdir, env } = makeFixture(
    CURRENT_VERSION,
    CHANGELOG,
    versions({ "owner-0": CURRENT_VERSION }),
  );
  const versionsPath = join(pdir, ".skill-versions.json");
  const nudgesPath = join(pdir, ".board-nudges.json");
  const verHolder = await holdPythonSqliteLock(versionsPath + ".lock.sqlite");
  let nudgeHolder: Awaited<ReturnType<typeof holdPythonSqliteLock>> | undefined;
  const children: BoardChild[] = [];
  try {
    const verWriter = spawnBoard(
      ["--mine", "owner-1", "--ack-version", CURRENT_VERSION, "--now", NOW],
      env,
    );
    children.push(verWriter);
    await verWriter.ready;
    await verWriter.waitForLock(versionsPath + ".lock.sqlite");
    await verHolder.release([
      versionsPath,
      versions({ "owner-0": CURRENT_VERSION, "owner-py": CURRENT_VERSION }),
    ]);
    const verRes = await verWriter.result;
    assert.equal(verRes.status, "handled", JSON.stringify(verRes));
    assert.equal(verRes.exitCode, 0, verRes.stderr);
    assert.deepEqual(JSON.parse(readFileSync(versionsPath, "utf8")), {
      "owner-0": CURRENT_VERSION,
      "owner-1": CURRENT_VERSION,
      "owner-py": CURRENT_VERSION,
    });

    const initialNudges = nudges(
      { "owner-0": { '["beta", "b1"]': { fingerprint: fp(["old", "pending"]), ts: NOW } } },
      { legacy: "2026-03-03" },
    );
    writeFileSync(nudgesPath, initialNudges);
    nudgeHolder = await holdPythonSqliteLock(nudgesPath + ".lock.sqlite");
    const nudgeWriter = spawnBoard(["--mine", "owner-1", "--now", NOW], env);
    children.push(nudgeWriter);
    await nudgeWriter.ready;
    await nudgeWriter.waitForLock(nudgesPath + ".lock.sqlite");
    await nudgeHolder.release([
      nudgesPath,
      nudges(
        {
          "owner-0": { '["beta", "b1"]': { fingerprint: fp(["old", "pending"]), ts: NOW } },
          "owner-py": { '["beta", "b2"]': { fingerprint: fp(["py", "pending"]), ts: NOW } },
        },
        { legacy: "2026-03-03", alpha: "2026-03-04" },
      ),
    ]);
    const nudgeRes = await nudgeWriter.result;
    assert.equal(nudgeRes.status, "handled", JSON.stringify(nudgeRes));
    assert.equal(nudgeRes.exitCode, 0, nudgeRes.stderr);
    const merged = JSON.parse(readFileSync(nudgesPath, "utf8")) as {
      days: Record<string, string>;
      owner_questions: Record<string, Record<string, { ts: string }>>;
    };
    assert.deepEqual(merged.days, { legacy: "2026-03-03", alpha: "2026-03-04" });
    assert.ok(merged.owner_questions["owner-0"]?.['["beta", "b1"]']);
    assert.ok(merged.owner_questions["owner-py"]?.['["beta", "b2"]']);
    assert.equal(merged.owner_questions["owner-1"]?.['["alpha", "a2"]']?.ts, NOW);
  } finally {
    verHolder.kill();
    nudgeHolder?.kill();
    for (const c of children) c.kill();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("Option A: Python board --publish refuses owner .lock.sqlite files and sidecars", () => {
  const { box, pdir, env } = makeFixture(CURRENT_VERSION, CHANGELOG, ACKNOWLEDGED);
  try {
    for (const base of [".board-nudges.json.lock.sqlite", ".skill-versions.json.lock.sqlite"]) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        const target = join(pdir, base + suffix);
        const res = spawnSync("python3", ["-I", orch, "board", "--publish", target, "--now", NOW], {
          cwd: env.cwd,
          encoding: "utf8",
          env: {
            ...env.env,
            AGENT_ORCHESTRATION_ASSETS: env.assetsPath,
            PYTHONDONTWRITEBYTECODE: "1",
            _AO_HANDED_OFF: "1",
          },
        });
        assert.equal(res.status, 1, `expected refusal for ${base + suffix}: ${res.stdout}`);
        assert.ok(
          res.stdout.includes("pass a writable board --publish file"),
          `unexpected output for ${base + suffix}: ${res.stdout}`,
        );
        assert.equal(existsSync(target), false, `${base + suffix} should not be created`);
      }
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("Option A: real orch.py board uses .lock.sqlite (not .lock) at all 3 owner lock sites", () => {
  const runPy = (args: readonly string[], env: ReturnType<typeof makeFixture>["env"]) =>
    spawnSync("python3", ["-I", orch, "board", ...args], {
      cwd: env.cwd,
      encoding: "utf8",
      env: {
        ...env.env,
        AGENT_ORCHESTRATION_ASSETS: env.assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
      },
    });
  // Site 1: _board_nudges(..., claim=True) on a stale plan emitting a nudge.
  const nudgeFix = makeFixture(CURRENT_VERSION, CHANGELOG, ACKNOWLEDGED);
  try {
    const res = runPy(["--nudge", "--now", "2026-04-01T00:00:00+00:00"], nudgeFix.env);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const saved = JSON.parse(readFileSync(join(nudgeFix.pdir, ".board-nudges.json"), "utf8")) as {
      days: Record<string, string>;
    };
    assert.equal(saved.days.alpha, "2026-04-01");
    assert.equal(existsSync(join(nudgeFix.pdir, ".board-nudges.json.lock.sqlite")), true);
    assert.equal(existsSync(join(nudgeFix.pdir, ".board-nudges.json.lock")), false);
  } finally {
    rmSync(nudgeFix.box, { recursive: true, force: true });
  }
  // Sites 2 & 3: _deliver_owner_questions and _skill_version_notes via board --mine.
  const mineFix = makeFixture(CURRENT_VERSION, CHANGELOG, undefined);
  try {
    const res = runPy(["--mine", "owner-1", "--now", NOW], mineFix.env);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(existsSync(join(mineFix.pdir, ".skill-versions.json.lock.sqlite")), true);
    assert.equal(existsSync(join(mineFix.pdir, ".skill-versions.json.lock")), false);
    assert.equal(existsSync(join(mineFix.pdir, ".board-nudges.json.lock.sqlite")), true);
    assert.equal(existsSync(join(mineFix.pdir, ".board-nudges.json.lock")), false);
  } finally {
    rmSync(mineFix.box, { recursive: true, force: true });
  }
});
