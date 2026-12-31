import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { holdLockDb } from "../shared/lock-db.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const entryUrl = new URL("./entry.ts", import.meta.url).href;
const wroteUrl = new URL("../../slice-router/wrote.ts", import.meta.url).href;
const supEntry = join(root, "engine/src/supervision/entry.ts");
const NOW = "2026-03-04T05:06:07Z";
const USAGE_ON = "preferences:\n  ledger:\n    usage_enabled: true\n";
const SUP_ASSETS = "preferences:\n  tick:\n    sources: local\n  fleet:\n    supervisor: true\n";
const HOST_ID = "00000000000000000000000000000001";
const RESTORE_LINE =
  "error: 1 problem(s); action: restore access to valid plan and conversation tick state\n";

type Box = {
  root: string;
  home: string;
  cwd: string;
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
type Handle<T> = {
  pid: number;
  exited: () => boolean;
  reached?: () => boolean;
  done: Promise<T>;
};

const planMd = (owner: string, id: string, thread: string): string =>
  `# plan\n\n## Current state\n\n- Owner thread: ${owner}\n\n### Items\n` +
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses |\n" +
  "| --- | --- | --- | --- | --- | --- | --- |\n" +
  `| ${id} | ${id} title | in progress | | no | ${thread} | |\n`;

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
  ledgerText?: string;
}): Box {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tick-conc-"));
  const home = join(dir, "home");
  const cwd = join(dir, "cwd");
  const ao = join(home, ".config/agent-orchestration");
  const plans = join(ao, "plans");
  const stateDir = join(home, ".local/state/agent-orchestration");
  for (const p of [plans, stateDir, cwd]) mkdirSync(p, { recursive: true });
  const assets = join(ao, "assets.yaml");
  const ledger = join(ao, "ledger.jsonl");
  const stateFile = join(plans, ".conversations.tick.json");
  writeFileSync(assets, USAGE_ON);
  // Seed an empty ledger so concurrent ticks never see a brand-new inode mid-scan.
  writeFileSync(ledger, opts.ledgerText ?? "");
  writeFileSync(join(stateDir, "host-id"), `${HOST_ID}\n`);
  for (const [name, text] of Object.entries(opts.plans)) writeFileSync(join(plans, name), text);
  const snap = JSON.stringify({ threads: opts.threads });
  writeFileSync(join(cwd, "s.json"), snap);
  writeFileSync(join(plans, ".conversations.snapshot.json"), snap);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { root: dir, home, cwd, plans, assets, ledger, stateFile, env, cleanup };
}

const pyEnv = (box: Box): NodeJS.ProcessEnv => ({ ...box.env, _AO_HANDED_OFF: "1" });
const nativeDriver = [
  `import { runTick } from ${JSON.stringify(entryUrl)};`,
  `import { resetWrite, writeGuard } from ${JSON.stringify(wroteUrl)};`,
  "const [assetsPath, home, ...argv] = process.argv.slice(1);",
  "resetWrite();",
  "const res = runTick(argv, { cwd: process.cwd(), assetsPath, home, env: process.env });",
  "process.stdout.write(JSON.stringify({ ...res, guard: writeGuard(['tick', ...argv]) }));",
].join("\n");

const nativeArgs = (box: Box, argv: readonly string[]): string[] => [
  "--input-type=module",
  "-e",
  nativeDriver,
  box.assets,
  box.home,
  ...argv,
];

const pyDriver =
  "import runpy,sqlite3,sys;o=sqlite3.connect\n" +
  "def h(p,*a,**k):\n" +
  " if str(p).endswith('.conversations.tick.json.lock.sqlite'):sys.stderr.write('LOCKING\\n');sys.stderr.flush()\n" +
  " return o(p,*a,**k)\n" +
  "sqlite3.connect=h;sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')";

function startChild(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  marker?: string,
): Handle<ProcResult> {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let closed = false;
  let marked = false;
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    if (marker !== undefined && text.includes(marker)) marked = true;
    stderr += marker === undefined ? text : text.replace(marker, "");
  });
  const done = new Promise<ProcResult>((resolve) => {
    child.on("close", (code) => {
      closed = true;
      resolve({ code, stdout, stderr });
    });
  });
  return {
    pid: child.pid ?? 0,
    exited: () => closed,
    ...(marker === undefined ? {} : { reached: () => marked }),
    done,
  };
}

const startPyTick = (box: Box, argv: readonly string[]) =>
  startChild("python3", ["-c", pyDriver, orch, "tick", ...argv], box.cwd, pyEnv(box), "LOCKING\n");

function startNative(box: Box, argv: readonly string[]): Handle<NativeProcResult> {
  const h = startChild(process.execPath, nativeArgs(box, argv), box.cwd, box.env);
  const done = h.done.then(({ code, stdout, stderr }) => {
    if (code !== 0) throw new Error(`native exited ${code}: stderr=${stderr} stdout=${stdout}`);
    return JSON.parse(stdout) as NativeProcResult;
  });
  return { pid: h.pid, exited: h.exited, done };
}

function hasOpenPath(pid: number, targetReal: string): boolean {
  if (pid <= 0) return false;
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return readlinkSync(`/proc/${pid}/fd/${fd}`) === targetReal;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hold the claim lock until every contender has opened it (proving checkAhead completed). */
async function withBarrier<T extends readonly Handle<unknown>[]>(
  box: Box,
  spawnAll: () => T,
  beforeRelease?: () => void,
): Promise<{ [K in keyof T]: Awaited<T[K]["done"]> }> {
  const lockPath = box.stateFile + ".lock.sqlite";
  const lock = holdLockDb(lockPath);
  let released = false;
  try {
    const handles = spawnAll();
    const lockReal = realpathSync(lockPath);
    const seen = new Set<number>();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const h of handles) {
        assert.equal(h.exited(), false, `contender pid ${h.pid} exited while claim lock was held`);
        if (h.reached !== undefined ? h.reached() : hasOpenPath(h.pid, lockReal)) seen.add(h.pid);
      }
      if (seen.size === handles.length) break;
      await delay(15);
    }
    assert.equal(
      seen.size,
      handles.length,
      `timed out waiting for contenders to reach ${lockReal}`,
    );
    beforeRelease?.();
    lock.release();
    released = true;
    return (await Promise.all(handles.map((h) => h.done))) as {
      [K in keyof T]: Awaited<T[K]["done"]>;
    };
  } finally {
    if (!released) lock.release();
  }
}

const readLedgerRows = (path: string): Record<string, unknown>[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

const readDays = (path: string): Record<string, string> =>
  (JSON.parse(readFileSync(path, "utf8")) as { days: Record<string, string> }).days;

async function waitForFile(path: string, needle: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, "utf8").includes(needle)) return true;
    await delay(20);
  }
  return false;
}

function assertHandled0(res: NativeProcResult, label = ""): void {
  assert.equal(res.status, "handled", `${label}${JSON.stringify(res)}`);
  assert.equal(res.exitCode, 0, `${label}${res.stderr ?? res.stdout ?? ""}`);
}

const singlePlan = () => ({ "pa.md": planMd("owner-a", "a-1", "t-a") });
const twoPlans = () => ({ ...singlePlan(), "pb.md": planMd("owner-b", "b-1", "t-b") });

await test("1. TS and Python interop with barrier (--mine A vs B and --mine A vs A)", async () => {
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({ plans: twoPlans(), threads: [stalled("t-a"), stalled("t-b")] });
    try {
      const [tsRes, pyRes] = await withBarrier(
        box,
        () =>
          [
            startNative(box, ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW]),
            startPyTick(box, ["--snapshot", "s.json", "--mine", "owner-b", "--now", NOW]),
          ] as const,
      );
      assertHandled0(tsRes);
      assert.equal(pyRes.code, 0, pyRes.stderr);
      assert.equal((tsRes.stdout ?? "").includes("orchestrator: owner-a"), true);
      assert.equal(pyRes.stdout.includes("orchestrator: owner-b"), true);
      const days = readDays(box.stateFile);
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04", `trial ${trial}: lost owner-a`);
      assert.equal(days['["owner-b", "t-b"]'], "2026-03-04", `trial ${trial}: lost owner-b`);
      assert.equal(readLedgerRows(box.ledger).length, 2, `trial ${trial}: expected 2 rows`);
    } finally {
      box.cleanup();
    }
  }

  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({ plans: singlePlan(), threads: [stalled("t-a")] });
    try {
      const argv = ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW];
      const [tsRes, pyRes] = await withBarrier(
        box,
        () => [startNative(box, argv), startPyTick(box, argv)] as const,
      );
      assertHandled0(tsRes);
      assert.equal(pyRes.code, 0, pyRes.stderr);
      const claimants = [tsRes.stdout ?? "", pyRes.stdout].filter((s) =>
        s.includes("orchestrator: owner-a"),
      );
      assert.equal(claimants.length, 1, `trial ${trial}: expected 1 claimant`);
      assert.equal(readLedgerRows(box.ledger).length, 1, `trial ${trial}: expected 1 row`);
    } finally {
      box.cleanup();
    }
  }
});

await test("2. parallel native tick contenders (>=4 mixed forms) with barrier lose or duplicate no claims", async () => {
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
      const results = await withBarrier(box, () => forms.map((argv) => startNative(box, argv)));
      for (const [idx, res] of results.entries()) {
        assertHandled0(res, `trial ${trial} proc ${idx}: `);
        assert.equal(res.stderr, "", `trial ${trial} proc ${idx}: unexpected stderr`);
      }
      const days = readDays(box.stateFile);
      for (const id of ["a", "b", "c", "d"]) {
        assert.equal(days[`["owner-${id}", "t-${id}"]`], "2026-03-04", `lost owner-${id}`);
        const claimed = results.filter((r) =>
          (r.stdout ?? "").includes(`orchestrator: owner-${id}`),
        );
        assert.equal(claimed.length, 1, `trial ${trial}: duplicate claim for owner-${id}`);
      }
      assert.equal(readLedgerRows(box.ledger).length, 4, `trial ${trial}: expected 4 rows`);
    } finally {
      box.cleanup();
    }
  }
});

async function runMidCallMutation(
  mutation: string | ((box: Box) => void),
  check: (res: NativeProcResult, box: Box) => void,
): Promise<void> {
  const box = makeBox({ plans: singlePlan(), threads: [stalled("t-a")] });
  try {
    const [res] = await withBarrier(
      box,
      () => [startNative(box, ["--snapshot", "s.json", "--now", NOW])] as const,
      () => (typeof mutation === "string" ? writeFileSync(box.stateFile, mutation) : mutation(box)),
    );
    check(res, box);
  } finally {
    box.cleanup();
  }
}

await test("3. mid-call state mutation: UTF-8 merges natively, unmodelled defers, corrupt exits 1", async () => {
  const utf8Key = '["owner-é", "t-日本"]';
  await runMidCallMutation(
    JSON.stringify({ days: { [utf8Key]: "2026-03-04" }, observed_at: NOW, alerts: [] }) + "\n",
    (res, box) => {
      assertHandled0(res, "UTF-8 mid-call: ");
      const days = readDays(box.stateFile);
      assert.equal(days[utf8Key], "2026-03-04");
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04");
    },
  );

  const deferPayloads: readonly [string, string][] = [
    ["index key", JSON.stringify({ days: { "0": "2026-03-04" }, observed_at: NOW, alerts: [] })],
    [
      "lone surrogate",
      `{"days": {"\\ud800": "2026-03-04"}, "observed_at": "${NOW}", "alerts": []}`,
    ],
    ["NaN", `{"days": {}, "n": NaN, "observed_at": "${NOW}", "alerts": []}`],
    ["Infinity", `{"days": {}, "n": Infinity, "observed_at": "${NOW}", "alerts": []}`],
    ["-Infinity", `{"days": {}, "n": -Infinity, "observed_at": "${NOW}", "alerts": []}`],
  ];
  for (const [label, payload] of deferPayloads) {
    await runMidCallMutation(payload + "\n", (res, box) => {
      assert.equal(res.status, "defer", `${label} mid-call: ${JSON.stringify(res)}`);
      assert.equal(res.guard, undefined, `${label}: must not write before deferring`);
      holdLockDb(box.stateFile + ".lock.sqlite").release();
    });
  }

  await runMidCallMutation("{", (res, box) => {
    assert.equal(res.status, "handled", `corrupt mid-call: ${JSON.stringify(res)}`);
    assert.equal(res.exitCode, 1, res.stdout);
    assert.equal(res.stdout, RESTORE_LINE);
    assert.equal(readFileSync(box.stateFile, "utf8"), "{");
  });
});

const supArgs = (box: Box): string[] => {
  const supAssets = join(box.root, "sup-assets.yaml");
  writeFileSync(supAssets, SUP_ASSETS);
  return [
    supEntry,
    "supervise",
    "--plans-dir",
    box.plans,
    "--snapshot",
    join(box.cwd, "s.json"),
    "--assets",
    supAssets,
    "--now",
    NOW,
  ];
};

await test("4. supervise honors tick claims without local state, and concurrent tick + supervise stay valid", async () => {
  // 4a: tick claims first; supervise without .conversations.local.json must emit 0 envelopes.
  const seqBox = makeBox({ plans: twoPlans(), threads: [stalled("t-a"), stalled("t-b")] });
  try {
    assertHandled0(await startNative(seqBox, ["--snapshot", "s.json", "--now", NOW]).done);
    assert.equal(existsSync(join(seqBox.plans, ".conversations.local.json")), false);
    const sup = spawnSync(process.execPath, supArgs(seqBox), {
      cwd: seqBox.cwd,
      env: { ...seqBox.env, AO_FLEET_SUPERVISOR: "on" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(sup.status, 0, sup.stderr);
    assert.equal(sup.stderr.includes("error:"), false, sup.stderr);
    assert.equal(existsSync(join(seqBox.plans, ".supervision.index.json")), true);
    assert.equal(sup.stdout, "", `supervise ignored .conversations.tick.json: ${sup.stdout}`);
  } finally {
    seqBox.cleanup();
  }

  // 4b: concurrent orch tick and entry.ts supervise stay valid without torn reads or crashes.
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({ plans: twoPlans(), threads: [stalled("t-a"), stalled("t-b")] });
    try {
      const [tickRes, supRes] = await Promise.all([
        startNative(box, ["--snapshot", "s.json", "--now", NOW]).done,
        startChild(process.execPath, supArgs(box), box.cwd, {
          ...box.env,
          AO_FLEET_SUPERVISOR: "on",
        }).done,
      ]);
      assertHandled0(tickRes);
      assert.equal(supRes.code, 0, supRes.stderr);
      assert.equal(supRes.stderr.includes("error:"), false, supRes.stderr);
      const days = readDays(box.stateFile);
      assert.equal(days['["owner-a", "t-a"]'], "2026-03-04");
      assert.equal(days['["owner-b", "t-b"]'], "2026-03-04");
      const localState = join(box.plans, ".conversations.local.json");
      if (existsSync(localState)) JSON.parse(readFileSync(localState, "utf8"));
    } finally {
      box.cleanup();
    }
  }
});

await test("5. claim lock releases before ledger append, and RLIMIT_FSIZE / unwritable ledger never defer", async () => {
  // 5a: sibling tick completes immediately while ledger write lock is held by another writer.
  const box = makeBox({ plans: twoPlans(), threads: [stalled("t-a"), healthy("t-b")] });
  try {
    const ledgerLock = holdLockDb(box.ledger + LEDGER_LOCK);
    let released = false;
    try {
      const tickA = startNative(box, ["--snapshot", "s.json", "--mine", "owner-a", "--now", NOW]);
      assert.equal(await waitForFile(box.stateFile, "owner-a", 10_000), true);
      const tickB = spawnSync(
        process.execPath,
        nativeArgs(box, ["--snapshot", "s.json", "--mine", "owner-b", "--now", NOW]),
        { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: 5_000 },
      );
      assert.equal(tickB.status, 0, `sibling blocked: ${tickB.error?.message}`);
      assertHandled0(JSON.parse(tickB.stdout) as NativeProcResult);
      ledgerLock.release();
      released = true;
      assertHandled0(await tickA.done);
      assert.equal(readLedgerRows(box.ledger).length, 1);
    } finally {
      if (!released) ledgerLock.release();
    }
  } finally {
    box.cleanup();
  }

  // 5b: RLIMIT_FSIZE fails appendBestEffort after claim state is written -> warns, exits 0, no defer.
  const pad = `{"event":"note","ts":"2026-03-04T00:00:00+00:00","note":"${"x".repeat(1900)}"}\n`;
  const fsizeBox = makeBox({ plans: singlePlan(), threads: [stalled("t-a")], ledgerText: pad });
  try {
    const limit = Buffer.byteLength(pad) + 16;
    const raw = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `import os,resource,sys;resource.setrlimit(resource.RLIMIT_FSIZE,(${limit},${limit}));os.execvpe(sys.argv[1],sys.argv[1:],os.environ)`,
        process.execPath,
        ...nativeArgs(fsizeBox, ["--snapshot", "s.json", "--now", NOW]),
      ],
      { cwd: fsizeBox.cwd, env: fsizeBox.env, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(raw.status, 0, raw.stderr);
    const res = JSON.parse(raw.stdout) as NativeProcResult;
    assertHandled0(res);
    assert.equal(
      (res.stdout ?? "").includes("note: quality claim telemetry could not be written"),
      true,
    );
    assert.equal(readDays(fsizeBox.stateFile)['["owner-a", "t-a"]'], "2026-03-04");
  } finally {
    fsizeBox.cleanup();
  }

  // 5c: unwritable ledger warns and exits 0 without corrupting state or deferring post-write.
  if ((process.getuid?.() ?? 0) !== 0) {
    const roBox = makeBox({ plans: singlePlan(), threads: [stalled("t-a")] });
    try {
      chmodSync(roBox.ledger, 0o444);
      const res = await startNative(roBox, ["--snapshot", "s.json", "--now", NOW]).done;
      assertHandled0(res);
      assert.equal(
        (res.stdout ?? "").includes("note: quality claim telemetry could not be written"),
        true,
      );
      assert.equal(readDays(roBox.stateFile)['["owner-a", "t-a"]'], "2026-03-04");
    } finally {
      chmodSync(roBox.ledger, 0o644);
      roBox.cleanup();
    }
  }
});

const tierRow = (tier: string, time: string): string =>
  `{"event":"usage","ts":"2026-03-04T${time}Z","observed_at":"2026-03-04T${time}Z","source":"codex","tier_thread":"t-a","service_tier":"${tier}"}\n`;
const RANDOM_KEY = pythonRegex(String.raw`"idempotency_key": ?"[0-9a-f]{32}"`, "g");
const CLAIM = pythonRegex(String.raw`"claim": ?"[0-9a-f]{64}"`, "g");
const ARGV = ["--snapshot", "s.json", "--now", NOW];
const seen = (box: Box, stdout: string): string[] => [
  stdout.replaceAll(box.root, "<root>"),
  readFileSync(box.ledger, "utf8").replaceAll(RANDOM_KEY, "<key>").replaceAll(CLAIM, "<claim>"),
  readFileSync(box.stateFile, "utf8"),
];

async function appendDuringWait(
  start: typeof startNative | typeof startPyTick,
  wait: "claim" | "quality",
  before: string,
): Promise<string[]> {
  const threads = [wait === "claim" ? healthy("t-a") : stalled("t-a")];
  const box = makeBox({ plans: singlePlan(), threads, ledgerText: tierRow(before, "04:00:00") });
  const during = before === "fast" ? "default" : "fast";
  const append = () => appendFileSync(box.ledger, tierRow(during, "04:30:00.123456789"));
  const lock = wait === "quality" ? holdLockDb(box.ledger + LEDGER_LOCK) : undefined;
  try {
    if (wait === "claim") {
      const [res] = await withBarrier(box, () => [start(box, ARGV)] as const, append);
      return seen(box, res.stdout ?? "");
    }
    const child = start(box, ARGV);
    assert.equal(await waitForFile(box.stateFile, "owner-a", 15_000), true);
    append();
    lock?.release();
    return seen(box, (await child.done).stdout ?? "");
  } finally {
    lock?.release();
    box.cleanup();
  }
}

await test("6. a usage row appended while the tick waits decides its fast-tier actions, as in Python", async () => {
  for (const wait of ["quality", "claim"] as const)
    for (const before of ["fast", "default"]) {
      const native = await appendDuringWait(startNative, wait, before);
      assert.deepEqual(native, await appendDuringWait(startPyTick, wait, before));
      assert.equal(native[0]?.includes("switch t-a to default"), before !== "fast");
    }
});

await test("7. a usage row needing Python that arrives during the claim wait defers before any write", async () => {
  await runMidCallMutation(
    (box) => writeFileSync(box.ledger, tierRow("fast", "24:00:00")),
    (res, box) => {
      assert.equal(res.status, "defer", JSON.stringify(res));
      assert.equal(res.guard, undefined, "must not write before deferring");
      assert.equal(existsSync(box.stateFile), false);
    },
  );
});
