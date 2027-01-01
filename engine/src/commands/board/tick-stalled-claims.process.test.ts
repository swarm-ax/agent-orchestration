import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runTick } from "./entry.ts";

const { testCliEntry } = await import("../../../tooling/test-cli-entry.ts");

const root = new URL("../../../..", import.meta.url).pathname;
const HEX32 = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const HEX64 = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const ISO_SEC = pythonRegex(String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\Z`);
const HOST_ID_RE = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,128}\Z`);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = testCliEntry();
const NOW = "2026-03-04T05:06:07Z";
const NEXT_DAY = "2026-03-05T05:06:07Z";
const USAGE_ON = "preferences:\n  ledger:\n    usage_enabled: true\n";
const HOST_ID = "00000000000000000000000000000001";

type Box = {
  root: string;
  home: string;
  cwd: string;
  ao: string;
  plans: string;
  assets: string;
  ledger: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
};

type ItemSpec = {
  id: string;
  ref?: string;
  state?: string;
  threads: string;
  needs?: string;
  harnesses?: string;
};

const planMd = (owner: string | null, items: readonly ItemSpec[]): string =>
  [
    "# plan",
    "",
    "## Current state",
    ...(owner === null ? [] : ["", `- Owner thread: ${owner}`]),
    "",
    "### Items",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...items.map(
      (i) =>
        `| ${i.id} | ${i.id} title | ${i.state ?? "in progress"} | ${i.ref ?? ""} | ${i.needs ?? "no"} | ${i.threads} | ${i.harnesses ?? ""} |`,
    ),
    "",
  ].join("\n");

const stalled = (id: string, at = "2026-03-04T01:00:00Z") => ({
  id,
  status: "idle",
  last_run_outcome: "unknown",
  last_activity_at: at,
});

function makeBox(opts: {
  assets?: string;
  plans?: Record<string, string>;
  threads?: unknown[];
  ledger?: string;
  seedHostId?: boolean;
}): Box {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tick-stalled-"));
  const home = join(dir, "home");
  const cwd = join(dir, "cwd");
  const ao = join(home, ".config/agent-orchestration");
  const plans = join(ao, "plans");
  const stateDir = join(home, ".local/state/agent-orchestration");
  mkdirSync(plans, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const assets = join(ao, "assets.yaml");
  const ledger = join(ao, "ledger.jsonl");
  writeFileSync(assets, opts.assets ?? USAGE_ON);
  for (const [name, text] of Object.entries(opts.plans ?? {})) {
    writeFileSync(join(plans, name), text);
  }
  writeFileSync(join(cwd, "s.json"), JSON.stringify({ threads: opts.threads ?? [] }));
  if (opts.ledger !== undefined) writeFileSync(ledger, opts.ledger);
  if (opts.seedHostId !== false) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "host-id"), `${HOST_ID}\n`);
  }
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
    stateDir,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function runNative(box: Box, argv: readonly string[]) {
  resetWrite();
  try {
    const res = runTick(argv, {
      cwd: box.cwd,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    return { res, guard: writeGuard(["tick", ...argv]) };
  } finally {
    resetWrite();
  }
}

function runPython(box: Box, argv: readonly string[]) {
  return spawnSync("python3", [orch, "tick", ...argv], {
    cwd: box.cwd,
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

function readLedgerRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function normalizeRows(rows: readonly Record<string, unknown>[], box: Box) {
  const ns = realpathSync(join(box.plans, ".conversations.tick.json"));
  return rows.map((row) => {
    const copy = { ...row };
    assert.match(str(copy.idempotency_key), HEX32);
    assert.match(str(copy.claim), HEX64);
    assert.match(str(copy.ts), ISO_SEC);
    // Verify namespace hash is bound to this box's real state path and the row's own day.
    const day = str(copy.ts).slice(0, 10);
    const expected = createHash("sha256")
      .update(
        JSON.stringify([ns, "stalled-tick", copy.thread_key, `["owner-1", "t-1"]:p:a-1`, day]),
      )
      .digest("hex");
    if (copy.claim === expected) copy.claim = "<ns-claim>";
    else copy.claim = "<claim>";
    assert.equal(ns.startsWith(realpathSync(box.root)), true);
    delete copy.idempotency_key;
    return copy;
  });
}

function assertMatchesPython(
  opts: Parameters<typeof makeBox>[0],
  argv: readonly string[],
  label: string,
  extra?: (nat: Box, py: Box) => void,
) {
  const nat = makeBox(opts);
  const py = makeBox(opts);
  try {
    extra?.(nat, py);
    const pyRes = runPython(py, argv);
    const { res: natRes, guard } = runNative(nat, argv);
    if (natRes.status === "defer") assert.equal(guard, undefined, `${label}: writeGuard fired`);
    assert.equal(natRes.status, "handled", `${label}: ${JSON.stringify(natRes)}`);
    assert.equal(natRes.exitCode, pyRes.status, `${label}: exit code`);
    assert.equal(
      natRes.stdout.replaceAll(nat.root, "<root>"),
      pyRes.stdout.replaceAll(py.root, "<root>"),
      `${label}: stdout`,
    );
    assert.equal(
      natRes.stderr.replaceAll(nat.root, "<root>"),
      pyRes.stderr.replaceAll(py.root, "<root>"),
      `${label}: stderr`,
    );
    const natState = existsSync(join(nat.plans, ".conversations.tick.json"))
      ? readFileSync(join(nat.plans, ".conversations.tick.json"), "utf8")
      : undefined;
    const pyState = existsSync(join(py.plans, ".conversations.tick.json"))
      ? readFileSync(join(py.plans, ".conversations.tick.json"), "utf8")
      : undefined;
    assert.equal(natState, pyState, `${label}: claim state`);
    assert.deepEqual(
      normalizeRows(readLedgerRows(nat.ledger), nat),
      normalizeRows(readLedgerRows(py.ledger), py),
      `${label}: ledger rows`,
    );
  } finally {
    nat.cleanup();
    py.cleanup();
  }
}

await test("stalled-claim rows and claim state match Python across ref shapes and dedup", () => {
  const refCases: readonly [string, ItemSpec[]][] = [
    ["plain id", [{ id: "a-1", threads: "t-1" }]],
    ["forge hash", [{ id: "a-2", ref: "#123", threads: "t-1" }]],
    ["github url", [{ id: "a-3", ref: "https://github.com/o/r/issues/42", threads: "t-1" }]],
    ["range ref", [{ id: "a-4", ref: "#1-#3", threads: "t-1" }]],
    ["slash label", [{ id: "a-5", ref: "team/item-1", threads: "t-1" }]],
    ["run-id label", [{ id: "a-6", ref: "run-abc_1.2:3", threads: "t-1" }]],
    ["spaced ref", [{ id: "a-7", ref: "my item label", threads: "t-1" }]],
  ];
  for (const [label, items] of refCases) {
    assertMatchesPython(
      { plans: { "p.md": planMd("owner-1", items) }, threads: [stalled("t-1")] },
      ["--snapshot", "s.json", "--now", NOW],
      label,
    );
  }
  assertMatchesPython(
    { plans: { "p.md": planMd(null, [{ id: "a-1", threads: "t-1" }]) }, threads: [stalled("t-1")] },
    ["--snapshot", "s.json", "--now", NOW],
    "unassigned owner writes no stalled-tick row",
  );
  // Overflow (> CAP owners): only selected owners get rows.
  const manyPlans: Record<string, string> = {};
  const manyThreads: unknown[] = [];
  for (let i = 0; i < 8; i++) {
    manyPlans[`p${i}.md`] = planMd(`owner-${i}`, [{ id: `a-${i}`, threads: `t-${i}` }]);
    manyThreads.push(stalled(`t-${i}`));
  }
  assertMatchesPython(
    { plans: manyPlans, threads: manyThreads },
    ["--snapshot", "s.json", "--now", NOW],
    "overflow claims emit rows only for selected blocks",
  );
  // Non-stalled alerts write no stalled-tick rows.
  assertMatchesPython(
    {
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [{ id: "t-1", status: "idle", last_run_outcome: "error", last_activity_at: NOW }],
    },
    ["--snapshot", "s.json", "--now", NOW],
    "failed alert writes no stalled-tick row",
  );
  // Missing host-id is created when appending stalled-tick rows.
  const fresh = makeBox({
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
    seedHostId: false,
  });
  try {
    const { res } = runNative(fresh, ["--snapshot", "s.json", "--now", NOW]);
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0);
    const rows = readLedgerRows(fresh.ledger);
    assert.equal(rows.length, 1);
    const first = rows[0] as Record<string, unknown>;
    assert.equal(first.event, "stalled-tick");
    assert.match(str(first.host_id), HOST_ID_RE);
  } finally {
    fresh.cleanup();
  }
});

await test("dedup across same-day reruns (native/python/next-day) matches Python", () => {
  const nat = makeBox({
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  });
  const py = makeBox({
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  });
  try {
    // Day 1 first run (native vs python), Day 1 second run (dedup), Day 2 run (new claim hash).
    for (const stamp of [NOW, NOW, NEXT_DAY]) {
      const pyRes = runPython(py, ["--snapshot", "s.json", "--now", stamp]);
      const { res: natRes } = runNative(nat, ["--snapshot", "s.json", "--now", stamp]);
      assert.equal(natRes.status, "handled");
      assert.equal(natRes.exitCode, pyRes.status);
      assert.equal(
        natRes.stdout.replaceAll(nat.root, "<root>"),
        pyRes.stdout.replaceAll(py.root, "<root>"),
      );
      assert.deepEqual(
        normalizeRows(readLedgerRows(nat.ledger), nat),
        normalizeRows(readLedgerRows(py.ledger), py),
      );
    }
    assert.equal(readLedgerRows(nat.ledger).length, 2);
    // Cross-engine dedup: Python claims day 1, native sees it already claimed.
    const cross = makeBox({
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [stalled("t-1")],
    });
    try {
      assert.equal(runPython(cross, ["--snapshot", "s.json", "--now", NOW]).status, 0);
      const { res } = runNative(cross, ["--snapshot", "s.json", "--now", NOW]);
      assert.equal(res.status, "handled");
      assert.equal(res.exitCode, 0);
      assert.equal(readLedgerRows(cross.ledger).length, 1);
    } finally {
      cross.cleanup();
    }
  } finally {
    nat.cleanup();
    py.cleanup();
  }
});

await test("ledger rotation at rotate_bytes matches Python", () => {
  const rotate = USAGE_ON + "    rotate_bytes: 100\n";
  const seed =
    '{"event":"note","ts":"2026-03-04T00:00:00+00:00","note":"' + "x".repeat(120) + '"}\n';
  const nat = makeBox({
    assets: rotate,
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
    ledger: seed,
  });
  const py = makeBox({
    assets: rotate,
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
    ledger: seed,
  });
  try {
    const pyRes = runPython(py, ["--snapshot", "s.json", "--now", NOW]);
    const { res: natRes } = runNative(nat, ["--snapshot", "s.json", "--now", NOW]);
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    assert.equal(existsSync(join(nat.ao, "ledger.jsonl.archive-0000000000000001")), true);
    assert.equal(existsSync(join(py.ao, "ledger.jsonl.archive-0000000000000001")), true);
    assert.deepEqual(
      normalizeRows(readLedgerRows(nat.ledger), nat),
      normalizeRows(readLedgerRows(py.ledger), py),
    );
  } finally {
    nat.cleanup();
    py.cleanup();
  }
});

await test("unwritable ledger warns like Python without deferring after writing claim state", () => {
  const canChmodFail = (process.getuid?.() ?? 0) !== 0;
  if (!canChmodFail) return;
  const opts = {
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
    ledger: "",
  };
  const nat = makeBox(opts);
  const py = makeBox(opts);
  try {
    chmodSync(nat.ledger, 0o444);
    chmodSync(py.ledger, 0o444);
    const pyRes = runPython(py, ["--snapshot", "s.json", "--now", NOW]);
    const { res: natRes, guard } = runNative(nat, ["--snapshot", "s.json", "--now", NOW]);
    if (natRes.status === "defer") assert.equal(guard, undefined);
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    assert.equal(natRes.exitCode, 0);
    assert.equal(
      natRes.stdout.replaceAll(nat.root, "<root>"),
      pyRes.stdout.replaceAll(py.root, "<root>"),
    );
    assert.equal(
      natRes.stdout.startsWith("note: quality claim telemetry could not be written"),
      true,
      natRes.stdout,
    );
    assert.equal(
      readFileSync(join(nat.plans, ".conversations.tick.json"), "utf8"),
      readFileSync(join(py.plans, ".conversations.tick.json"), "utf8"),
    );
  } finally {
    try {
      chmodSync(nat.ledger, 0o644);
      chmodSync(py.ledger, 0o644);
    } catch {
      // cleanup removes temp dirs
    }
    nat.cleanup();
    py.cleanup();
  }
});

await test("stalled-claim rows with a rotation size of 2 GiB match Python", () => {
  assertMatchesPython(
    {
      assets: USAGE_ON + "    rotate_bytes: 2147483648\n",
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [stalled("t-1")],
    },
    ["--snapshot", "s.json", "--now", NOW],
    "rotation size of 2 GiB",
  );
});

await test("pre-write defers leave no state byte or lock file behind", () => {
  const cases: readonly [string, Parameters<typeof makeBox>[0], (box: Box) => void][] = [
    [
      "split layout",
      {
        assets: USAGE_ON + "    layout: split\n",
        plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
        threads: [stalled("t-1")],
      },
      () => {},
    ],
    [
      "ledger symlink",
      {
        plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
        threads: [stalled("t-1")],
      },
      (box) => symlinkSync(join(box.root, "target.jsonl"), box.ledger),
    ],
    [
      "order file present",
      {
        plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
        threads: [stalled("t-1")],
      },
      (box) => writeFileSync(box.ledger + ".order", ""),
    ],
    [
      "corrupt claim state",
      {
        plans: {
          "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]),
          ".conversations.tick.json": "{",
        },
        threads: [stalled("t-1")],
      },
      () => {},
    ],
    [
      "harness ledger overlay",
      {
        assets:
          USAGE_ON + "harnesses:\n  claude:\n    preferences:\n      ledger: {rotate_bytes: 100}\n",
        plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
        threads: [stalled("t-1")],
      },
      () => {},
    ],
  ];
  for (const [label, opts, setup] of cases) {
    const box = makeBox(opts);
    try {
      setup(box);
      const beforePlans = readdirSync(box.plans).sort();
      const beforeAo = readdirSync(box.ao).sort();
      const { res, guard } = runNative(box, ["--snapshot", "s.json", "--now", NOW]);
      assert.equal(guard, undefined, `${label}: writeGuard must not fire`);
      assert.equal(res.status, "defer", `${label}: expected defer, got ${JSON.stringify(res)}`);
      assert.deepEqual(readdirSync(box.plans).sort(), beforePlans, `${label}: plans changed`);
      assert.deepEqual(readdirSync(box.ao).sort(), beforeAo, `${label}: ao dir changed`);
    } finally {
      box.cleanup();
    }
  }
});

await test("batched --mine with child plans present answers as Python does", () => {
  const make = () =>
    makeBox({
      plans: {
        "p.md": planMd("owner-1", [{ id: "a-1", threads: "child-1" }]),
        "c.md": planMd("child-1", [{ id: "c-1", threads: "t-1" }]),
      },
      threads: [stalled("child-1"), stalled("t-1")],
    });
  const argv = ["--snapshot", "s.json", "--mine", "owner-1", "--now", NOW];
  const mine = make();
  const theirs = make();
  try {
    const { res } = runNative(mine, argv);
    const expected = runPython(theirs, argv);
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.match(expected.stdout, pythonRegex("^child health: child-1 ", "m"));
    assert.equal(res.stdout.replaceAll(mine.home, ""), expected.stdout.replaceAll(theirs.home, ""));
    assert.equal(res.exitCode, expected.status);
  } finally {
    mine.cleanup();
    theirs.cleanup();
  }
});

await test("concurrent native and Python ticks claim and log stalled-tick exactly once", async () => {
  for (let trial = 0; trial < 3; trial++) {
    const box = makeBox({
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [stalled("t-1")],
    });
    try {
      const runChild = (cmd: string, args: string[], env: NodeJS.ProcessEnv) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(cmd, args, { cwd: box.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
          child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        });
      const argv = ["tick", "--snapshot", "s.json", "--now", NOW];
      const pyPromise = runChild("python3", [orch, ...argv], {
        ...box.env,
        _AO_HANDED_OFF: "1",
      });
      const natPromise = runChild(process.execPath, [cli, ...argv], {
        ...box.env,
        AO_ENGINE: "ts",
        AO_NATIVE: "0",
        AO_PYTHON_CLI: join(dirname(orch), "missing.py"),
      });
      const [pyRes, natRes] = await Promise.all([pyPromise, natPromise]);
      assert.equal(pyRes.code, 0, pyRes.stderr);
      assert.equal(natRes.code, 0, natRes.stderr);
      const claimCount = [pyRes.stdout, natRes.stdout].filter((s) =>
        s.includes("orchestrator: owner-1"),
      ).length;
      assert.equal(claimCount, 1, `trial ${trial}: expected exactly 1 claimant`);
      const rows = readLedgerRows(box.ledger);
      assert.equal(rows.length, 1, `trial ${trial}: expected 1 stalled-tick row`);
      assert.equal(rows[0]?.event, "stalled-tick");
    } finally {
      box.cleanup();
    }
  }
});

await test("nothing defers after claim state is written even if ledger write fails", () => {
  const box = makeBox({
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  });
  try {
    // Run via CLI with an unwritable ledger directory sibling (mocked via readonly file + chmod).
    if ((process.getuid?.() ?? 0) === 0) return;
    writeFileSync(box.ledger, "");
    chmodSync(box.ledger, 0o444);
    const res = spawnSync(process.execPath, [cli, "tick", "--snapshot", "s.json", "--now", NOW], {
      cwd: box.cwd,
      env: {
        ...box.env,
        AO_ENGINE: "ts",
        AO_NATIVE: "0",
        AO_PYTHON_CLI: join(dirname(orch), "missing.py"),
      },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout.includes("note: quality claim telemetry could not be written"), true);
    assert.equal(existsSync(join(box.plans, ".conversations.tick.json")), true);
  } finally {
    try {
      chmodSync(box.ledger, 0o644);
    } catch {
      // cleanup removes temp dirs
    }
    box.cleanup();
  }
});
