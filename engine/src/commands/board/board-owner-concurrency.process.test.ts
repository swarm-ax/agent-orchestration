import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOW, OWNED, versions, writeFile } from "./owner-harness.process.test.ts";

const ENTRY_URL = new URL("./entry.ts", import.meta.url).href;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type BoardOutcome = { status: string; exitCode?: number; stdout?: string; stderr?: string };

type BoardChild = {
  child: ChildProcess;
  exited: () => boolean;
  ready: Promise<void>;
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

async function holdFlock(lockPath: string) {
  const py =
    "import fcntl,sys\nwith open(sys.argv[1],'a+b') as fh:\n fcntl.flock(fh.fileno(),fcntl.LOCK_EX)\n print('locked',flush=True)\n sys.stdin.read()\n";
  const child = spawn("python3", ["-c", py, lockPath], { stdio: ["pipe", "pipe", "pipe"] });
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
    async release() {
      child.stdin.end();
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
  const runner = `import { runBoard } from ${JSON.stringify(ENTRY_URL)};
process.stdout.write("ready\\n");
const res = runBoard(${JSON.stringify(args)}, ${JSON.stringify(env)});
process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let [out, err, isExited] = ["", "", false];
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  let wakeReady: (() => void) | undefined;
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    wakeReady = resolveReady;
    child.once("error", rejectReady);
    child.once("exit", (code) => {
      if (!out.includes("ready\n")) rejectReady(new Error(`child exited early: ${code}: ${err}`));
    });
  });
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString("utf8");
    if (out.includes("ready\n")) wakeReady?.();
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
  return {
    child,
    exited: () => isExited,
    ready,
    result,
    kill() {
      if (child.exitCode === null) {
        try {
          child.kill("SIGCONT");
        } catch {
          /* ignore */
        }
        child.kill("SIGKILL");
      }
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
      spawnSync("flock", ["-x", "-n", freeLock, "/bin/true"], { stdio: "pipe" }).status === 0;
    if (temps.length >= minCount && lockFree) return;
    await pause(20);
  }
  assert.fail(`timed out waiting for ${minCount} casWrite temp file(s) in ${pdir}`);
}

const CHANGELOG = "## 0.146.1\n- Added step X.\n\n## 0.146.0\n- Initial.\n";

void test("F1: two concurrent board --mine processes deliver an owner question exactly once", async () => {
  const { box, pdir, env } = makeFixture("0.146.1", CHANGELOG, versions({ "owner-1": "0.146.1" }));
  const holder = await holdFlock(join(pdir, ".board-nudges.json.lock"));
  const children: BoardChild[] = [];
  try {
    const args = ["--mine", "owner-1", "--now", NOW];
    children.push(spawnBoard(args, env), spawnBoard(args, env));
    await Promise.all(children.map((c) => c.ready));
    await waitForTempFiles(pdir, 2, children, join(pdir, ".skill-versions.json.lock"));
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

for (const [label, initial] of [
  ["absent skill-versions", undefined],
  ["unchanged first read at 0.146.0", versions({ "owner-1": "0.146.0" })],
] as const) {
  void test(`F1: concurrent board --mine never reverts 0.146.1 ack (${label})`, async () => {
    const { box, pdir, env } = makeFixture("0.146.1", CHANGELOG, initial);
    const holder = await holdFlock(join(pdir, ".skill-versions.json.lock"));
    const children: BoardChild[] = [];
    try {
      const reader = spawnBoard(["--mine", "owner-1", "--now", NOW], env);
      children.push(reader);
      await reader.ready;
      await waitForTempFiles(pdir, 1, [reader]);
      // Freeze reader after its pre-lock read so acker deterministically commits 0.146.1 first.
      reader.child.kill("SIGSTOP");
      await holder.release();

      const acker = spawnBoard(
        ["--mine", "owner-1", "--ack-version", "0.146.1", "--now", NOW],
        env,
      );
      children.push(acker);
      const ackRes = await acker.result;
      assert.equal(ackRes.status, "handled", JSON.stringify(ackRes));
      assert.equal(ackRes.exitCode, 0, ackRes.stderr);

      reader.child.kill("SIGCONT");
      const readRes = await reader.result;
      assert.equal(readRes.status, "handled", JSON.stringify(readRes));
      assert.equal(readRes.exitCode, 0, readRes.stderr);

      // Ack must never revert from 0.146.1 back to 0.146.0, and reader must not emit stale update notes.
      assert.deepEqual(JSON.parse(readFileSync(join(pdir, ".skill-versions.json"), "utf8")), {
        "owner-1": "0.146.1",
      });
      assert.ok(
        !(readRes.stdout ?? "").includes("skill updated"),
        `reader emitted stale skill update note: ${readRes.stdout}`,
      );
      // Exactly one of the two concurrent runs delivers the pending owner question.
      const outs = [ackRes.stdout ?? "", readRes.stdout ?? ""];
      assert.equal(outs.filter((s) => s.includes("bring the 1 owner decision")).length, 1);
      assert.equal(outs.filter((s) => s.includes("yes, already reported")).length, 1);
    } finally {
      holder.kill();
      for (const c of children) c.kill();
      rmSync(box, { recursive: true, force: true });
    }
  });
}
