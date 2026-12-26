import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { LEDGER_LOCK } from "../ledger/store.ts";
import { holdLockDb } from "../shared/lock-db.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const entryUrl = new URL("./entry.ts", import.meta.url).href;
const wroteUrl = new URL("../../slice-router/wrote.ts", import.meta.url).href;
const supEntry = join(root, "engine/src/supervision/entry.ts");
const NOW = "2026-03-04T05:06:07Z";
const USAGE_ON = "preferences:\n  ledger:\n    usage_enabled: true\n";
const HOST_ID = "00000000000000000000000000000001";
const RESTORE_LINE =
  "error: 1 problem(s); action: restore access to valid plan and conversation tick state\n";

type Box = {
  root: string;
  home: string;
  cwd: string;
  ao: string;
  plans: string;
  assets: string;
  ledger: string;
  stateFile: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
};

type ProcResult = { code: number | null; stdout: string; stderr: string };
type NativeProcResult = {
  status: "handled" | "defer";
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  reason?: string;
  guard?: string;
};

const planMd = (owner: string, id: string, thread: string): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    `- Owner thread: ${owner}`,
    "",
    "### Items",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    `| ${id} | ${id} title | in progress | | no | ${thread} | |`,
    "",
  ].join("\n");

const stalled = (id: string) => ({
  id,
  status: "idle",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T01:00:00Z",
});

const healthy = (id: string) => ({
  id,
  status: "running",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T05:00:00Z",
});

function makeBox(opts: {
  plans: Record<string, string>;
  threads: unknown[];
  stateText?: string;
}): Box {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tick-conc-"));
  const home = join(dir, "home");
  const cwd = join(dir, "cwd");
  const ao = join(home, ".config/agent-orchestration");
  const plans = join(ao, "plans");
  const stateDir = join(home, ".local/state/agent-orchestration");
  mkdirSync(plans, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const assets = join(ao, "assets.yaml");
  const ledger = join(ao, "ledger.jsonl");
  const stateFile = join(plans, ".conversations.tick.json");
  writeFileSync(assets, USAGE_ON);
  writeFileSync(join(stateDir, "host-id"), `${HOST_ID}\n`);
  for (const [name, text] of Object.entries(opts.plans)) writeFileSync(join(plans, name), text);
  const snap = JSON.stringify({ threads: opts.threads });
  writeFileSync(join(cwd, "s.json"), snap);
  writeFileSync(join(plans, ".conversations.snapshot.json"), snap);
  if (opts.stateText !== undefined) writeFileSync(stateFile, opts.stateText);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
  return {
    root: dir,
    home,
    cwd,
    ao,
    plans,
    assets,
    ledger,
    stateFile,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function pyEnv(box: Box): NodeJS.ProcessEnv {
  return { ...box.env, _AO_HANDED_OFF: "1" };
}

const nativeDriver = [
  `import { runTick } from ${JSON.stringify(entryUrl)};`,
  `import { resetWrite, writeGuard } from ${JSON.stringify(wroteUrl)};`,
  "const [assetsPath, home, ...argv] = process.argv.slice(1);",
  "process.stderr.write('READY\\n');",
  "resetWrite();",
  "const res = runTick(argv, { cwd: process.cwd(), assetsPath, home, env: process.env });",
  "const guard = writeGuard(['tick', ...argv]);",
  "process.stdout.write(JSON.stringify({ ...res, guard }));",
].join("\n");

function spawnNative(
  box: Box,
  argv: readonly string[],
  onReady?: () => void,
): Promise<NativeProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", nativeDriver, box.assets, box.home, ...argv],
      { cwd: box.cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let signaled = false;
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (!signaled && stderr.includes("READY\n")) {
        signaled = true;
        onReady?.();
      }
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`native child exited ${code}: stderr=${stderr} stdout=${stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as NativeProcResult);
      } catch (error) {
        reject(new Error(`bad native json: ${String(error)} stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

function runChild(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function readLedgerRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readDays(path: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { days: Record<string, string> };
  return parsed.days;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(path: string, needle: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, "utf8").includes(needle)) return true;
    await delay(20);
  }
  return false;
}

await test("1. TS and Python interop with --mine A vs --mine B and --mine A vs --mine A", async () => {
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({
      plans: {
        "pa.md": planMd("owner-a", "a-1", "t-a"),
        "pb.md": planMd("owner-b", "b-1", "t-b"),
      },
      threads: [stalled("t-a"), stalled("t-b")],
    });
    try {
      const [tsRes, pyRes] = await Promise.all([
        spawnNative(box, ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW]),
        runChild(
          "python3",
          [orch, "tick", "--snapshot", "s.json", "--mine", "owner-b", "--now", NOW],
          box.cwd,
          pyEnv(box),
        ),
      ]);
      assert.equal(tsRes.status, "handled", JSON.stringify(tsRes));
      assert.equal(tsRes.exitCode, 0, tsRes.stderr);
      assert.equal(pyRes.code, 0, pyRes.stderr);
      assert.equal((tsRes.stdout ?? "").includes("orchestrator: owner-a"), true);
      assert.equal(pyRes.stdout.includes("orchestrator: owner-b"), true);
      const days = readDays(box.stateFile);
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04", `trial ${trial}: lost owner-a`);
      assert.equal(days['["owner-b", "t-b"]'], "2026-03-04", `trial ${trial}: lost owner-b`);
      assert.equal(readLedgerRows(box.ledger).length, 2, `trial ${trial}: expected 2 ledger rows`);
    } finally {
      box.cleanup();
    }
  }

  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({
      plans: { "pa.md": planMd("owner-a", "a-1", "t-a") },
      threads: [stalled("t-a")],
    });
    try {
      const argv = ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW];
      const [tsRes, pyRes] = await Promise.all([
        spawnNative(box, argv),
        runChild("python3", [orch, "tick", ...argv], box.cwd, pyEnv(box)),
      ]);
      assert.equal(tsRes.status, "handled", JSON.stringify(tsRes));
      assert.equal(tsRes.exitCode, 0, tsRes.stderr);
      assert.equal(pyRes.code, 0, pyRes.stderr);
      const claimants = [tsRes.stdout ?? "", pyRes.stdout].filter((s) =>
        s.includes("orchestrator: owner-a"),
      );
      assert.equal(claimants.length, 1, `trial ${trial}: expected 1 claimant`);
      assert.equal(readLedgerRows(box.ledger).length, 1, `trial ${trial}: expected 1 ledger row`);
    } finally {
      box.cleanup();
    }
  }
});

await test("2. parallel native tick contenders (>=4 mixed forms) lose or duplicate no claims", async () => {
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({
      plans: {
        "pa.md": planMd("owner-a", "a-1", "t-a"),
        "pb.md": planMd("owner-b", "b-1", "t-b"),
        "pc.md": planMd("owner-c", "c-1", "t-c"),
        "pd.md": planMd("owner-d", "d-1", "t-d"),
      },
      threads: [stalled("t-a"), stalled("t-b"), stalled("t-c"), stalled("t-d")],
    });
    try {
      const forms: readonly (readonly string[])[] = [
        ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW],
        ["--snapshot", "s.json", "--mine", "owner-b", "--now", NOW],
        ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW],
        ["--snapshot", "s.json", "--now", NOW],
        ["--snapshot", "s.json", "--full", "--now", NOW],
      ];
      const results = await Promise.all(forms.map((argv) => spawnNative(box, argv)));
      for (const [idx, res] of results.entries()) {
        assert.equal(res.status, "handled", `trial ${trial} proc ${idx}: ${JSON.stringify(res)}`);
        assert.equal(res.exitCode, 0, `trial ${trial} proc ${idx}: ${res.stderr}`);
        assert.equal(res.stderr, "", `trial ${trial} proc ${idx}: unexpected stderr`);
      }
      const days = readDays(box.stateFile);
      for (const id of ["a", "b", "c", "d"]) {
        assert.equal(days[`["owner-${id}", "t-${id}"]`], "2026-03-04", `lost owner-${id}`);
        const claimed = results.filter((r) => (r.stdout ?? "").includes(`orchestrator: owner-${id}`));
        assert.equal(claimed.length, 1, `trial ${trial}: duplicate claim for owner-${id}`);
      }
      assert.equal(readLedgerRows(box.ledger).length, 4, `trial ${trial}: expected 4 ledger rows`);
    } finally {
      box.cleanup();
    }
  }
});

async function runMidCallMutation(
  mutatedContent: string,
  check: (res: NativeProcResult, box: Box) => void,
): Promise<void> {
  const box = makeBox({
    plans: { "pa.md": planMd("owner-a", "a-1", "t-a") },
    threads: [stalled("t-a")],
  });
  try {
    const lock = holdLockDb(box.stateFile + ".lock.sqlite");
    let released = false;
    try {
      let readyResolve: (() => void) | undefined;
      const ready = new Promise<void>((r) => (readyResolve = r));
      const childPromise = spawnNative(box, ["--snapshot", "s.json", "--now", NOW], () =>
        readyResolve?.(),
      );
      await ready;
      // Give the child past checkAhead so it is blocked inside holdLockDb.
      await delay(250);
      writeFileSync(box.stateFile, mutatedContent);
      lock.release();
      released = true;
      const res = await childPromise;
      check(res, box);
    } finally {
      if (!released) lock.release();
    }
  } finally {
    box.cleanup();
  }
}

await test("3. mid-call state mutation: UTF-8 merges natively, unmodelled defers, corrupt exits 1", async () => {
  // 3a: valid UTF-8 written between checkAhead and holdLockDb -> merged natively (never exit 1).
  const utf8Key = '["owner-é", "t-日本"]';
  await runMidCallMutation(
    JSON.stringify({ days: { [utf8Key]: "2026-03-04" }, observed_at: NOW, alerts: [] }) + "\n",
    (res, box) => {
      assert.equal(res.status, "handled", `UTF-8 mid-call: ${JSON.stringify(res)}`);
      assert.equal(res.exitCode, 0, res.stdout);
      const days = readDays(box.stateFile);
      assert.equal(days[utf8Key], "2026-03-04");
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04");
    },
  );

  // 3b: valid JSON with integer-index key -> releases lock and defers cleanly (never exit 1 or writeGuard).
  await runMidCallMutation(
    JSON.stringify({ days: { "0": "2026-03-04" }, observed_at: NOW, alerts: [] }) + "\n",
    (res, box) => {
      assert.equal(res.status, "defer", `unmodelled mid-call: ${JSON.stringify(res)}`);
      assert.equal(res.guard, undefined, "must not write before deferring");
      // Lock was released cleanly so another caller can acquire it immediately.
      const reacquired = holdLockDb(box.stateFile + ".lock.sqlite");
      reacquired.release();
    },
  );

  // 3b2: lone surrogate in days key -> releases lock and defers cleanly (never exit 1 or writeGuard).
  await runMidCallMutation(
    '{"days": {"\\ud800": "2026-03-04"}, "observed_at": "' + NOW + '", "alerts": []}\n',
    (res, box) => {
      assert.equal(res.status, "defer", `lone surrogate mid-call: ${JSON.stringify(res)}`);
      assert.equal(res.guard, undefined, "must not write before deferring");
      const reacquired = holdLockDb(box.stateFile + ".lock.sqlite");
      reacquired.release();
    },
  );

  // 3c: corrupt JSON written between checkAhead and holdLockDb -> exits 1 without clobbering file.
  await runMidCallMutation("{", (res, box) => {
    assert.equal(res.status, "handled", `corrupt mid-call: ${JSON.stringify(res)}`);
    assert.equal(res.exitCode, 1, res.stdout);
    assert.equal(res.stdout, RESTORE_LINE);
    assert.equal(readFileSync(box.stateFile, "utf8"), "{");
  });
});

await test("4. concurrent orch tick and entry.ts supervise stay valid and subsequent supervise dedups", async () => {
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({
      plans: {
        "pa.md": planMd("owner-a", "a-1", "t-a"),
        "pb.md": planMd("owner-b", "b-1", "t-b"),
      },
      threads: [stalled("t-a"), stalled("t-b")],
    });
    try {
      const supArgs = [
        supEntry,
        "supervise",
        "--plans-dir",
        box.plans,
        "--snapshot",
        join(box.cwd, "s.json"),
        "--assets",
        box.assets,
        "--now",
        NOW,
      ];
      const [tickRes, supRes] = await Promise.all([
        spawnNative(box, ["--snapshot", "s.json", "--now", NOW]),
        runChild(process.execPath, supArgs, box.cwd, box.env),
      ]);
      assert.equal(tickRes.status, "handled", JSON.stringify(tickRes));
      assert.equal(tickRes.exitCode, 0, tickRes.stderr);
      assert.equal(supRes.code, 0, supRes.stderr);
      assert.equal(supRes.stderr.includes("error:"), false, supRes.stderr);
      const days = readDays(box.stateFile);
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04");
      assert.equal(days['["owner-b", "t-b"]'], "2026-03-04");
      const localState = join(box.plans, ".conversations.local.json");
      if (existsSync(localState)) JSON.parse(readFileSync(localState, "utf8"));

      // Subsequent supervise run must honor days claimed by orch tick (0 duplicate envelopes).
      const follow = spawnSync(process.execPath, supArgs, {
        cwd: box.cwd,
        env: box.env,
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(follow.status, 0, follow.stderr);
      assert.equal(follow.stdout, "", `trial ${trial}: expected 0 envelopes on follow-up`);
    } finally {
      box.cleanup();
    }
  }
});

await test("5. claim lock releases before ledger append and ledger errors never corrupt or defer", async () => {
  // 5a: sibling tick completes immediately while ledger write lock is held by another writer.
  const box = makeBox({
    plans: {
      "pa.md": planMd("owner-a", "a-1", "t-a"),
      "pb.md": planMd("owner-b", "b-1", "t-b"),
    },
    threads: [stalled("t-a"), healthy("t-b")],
  });
  try {
    const ledgerLock = holdLockDb(box.ledger + LEDGER_LOCK);
    let released = false;
    try {
      const tickA = spawnNative(box, ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW]);
      const written = await waitForFile(box.stateFile, "owner-a", 10_000);
      assert.equal(written, true, "tickA did not write claim state while ledger lock held");

      const tickB = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          nativeDriver,
          box.assets,
          box.home,
          "--snapshot",
          "s.json",
          "--mine",
          "owner-b",
          "--now",
          NOW,
        ],
        { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: 5_000 },
      );
      assert.equal(
        tickB.status,
        0,
        `sibling tick blocked while ledger lock held: status=${tickB.status} err=${tickB.error?.message}`,
      );
      const resB = JSON.parse(tickB.stdout) as NativeProcResult;
      assert.equal(resB.status, "handled", JSON.stringify(resB));
      assert.equal(resB.exitCode, 0);

      ledgerLock.release();
      released = true;
      const resA = await tickA;
      assert.equal(resA.status, "handled", JSON.stringify(resA));
      assert.equal(resA.exitCode, 0);
      assert.equal(readLedgerRows(box.ledger).length, 1);
    } finally {
      if (!released) ledgerLock.release();
    }
  } finally {
    box.cleanup();
  }

  // 5b: unwritable ledger warns and exits 0 without corrupting state or deferring post-write.
  if ((process.getuid?.() ?? 0) !== 0) {
    const roBox = makeBox({
      plans: { "pa.md": planMd("owner-a", "a-1", "t-a") },
      threads: [stalled("t-a")],
    });
    try {
      writeFileSync(roBox.ledger, "");
      chmodSync(roBox.ledger, 0o444);
      const res = await spawnNative(roBox, ["--snapshot", "s.json", "--now", NOW]);
      assert.equal(res.status, "handled", JSON.stringify(res));
      assert.equal(res.exitCode, 0);
      assert.equal(
        (res.stdout ?? "").includes("note: quality claim telemetry could not be written"),
        true,
      );
      assert.equal(readDays(roBox.stateFile)['["owner-a", "t-a"]'], "2026-03-04");
    } finally {
      try {
        chmodSync(roBox.ledger, 0o644);
      } catch {
        // cleanup removes dir
      }
      roBox.cleanup();
    }
  }
});
