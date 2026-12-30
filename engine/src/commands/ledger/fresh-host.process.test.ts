import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand } from "../ops/entry.ts";
import { runLogMutation } from "./log.ts";
import { prepareHostId } from "./store.ts";

const root = join(import.meta.dirname, "../../../..");
const scripts = join(root, "skills/agent-orchestration/scripts");
const bridge = join(root, "engine/bridge.py");
const skillVersion =
  readFileSync(join(root, "skills/agent-orchestration/SKILL.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (skillVersion === "") throw new Error("metadata.version not found in SKILL.md");
const GENERATED_ID = pythonRegex("[a-f0-9]{32}", "g");
const ALREADY_LOGGED = pythonRegex("already logged");
const HEX32 = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const root0 = typeof process.getuid === "function" && process.getuid() === 0;
const WHEN = ["--now", "2026-01-01T00:00:00+00:00"];
const SEL = [
  "--event",
  "select",
  "--repo",
  "demo",
  "--surface",
  "subagent",
  "--complexity",
  "trivial",
  "--risk",
  "low",
  "--provider",
  "openai",
  "--model",
  "gpt",
  "--effort",
  "low",
  "--role",
  "reviewer",
  ...WHEN,
];
const USAGE = ["--from", "manual", "--run-id", "fresh-1", "--role", "reviewer", ...WHEN];
const USAGE_ASSETS = "preferences:\n  ledger:\n    usage_enabled: true\n";

const modeOf = (path: string): number => lstatSync(path).mode & 0o7777;

function makeBox(prefix = "fresh-host-"): {
  base: string;
  home: string;
  work: string;
  cleanup: () => void;
  unlock: (path: string) => void;
} {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const home = join(base, "home");
  const work = join(base, "work");
  const locked: string[] = [];
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return {
    base,
    home,
    work,
    unlock: (path: string) => {
      locked.push(path);
    },
    cleanup: () => {
      for (const path of locked) {
        try {
          chmodSync(path, 0o755);
        } catch {
          void 0;
        }
      }
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function baseEnv(
  home: string,
  assets: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: undefined,
    XDG_STATE_HOME: undefined,
    ...extra,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function runPy(argv: readonly string[], cwd: string, env: Record<string, string>) {
  return spawnSync("python3", ["-I", bridge, "--cli", ...argv], {
    cwd,
    env,
    encoding: "utf8",
  });
}

function snapshotTree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  return entries.map((name) => {
    const full = join(dir, name);
    const info = lstatSync(full);
    const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
    return `${name}:${kind}:${(info.mode & 0o7777).toString(8)}`;
  });
}

function readRow(path: string): Record<string, unknown> {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0] ?? "") as Record<string, unknown>;
}

await test("fresh HOME: log creates host-id and ledger dir matching Python modes and format", () => {
  const tsBox = makeBox("fresh-ts-");
  const pyBox = makeBox("fresh-py-");
  try {
    const tsAssets = join(tsBox.home, "cfg/sub/assets.yaml");
    const pyAssets = join(pyBox.home, "cfg/sub/assets.yaml");
    const tsEnv = baseEnv(tsBox.home, tsAssets);
    const pyEnv = baseEnv(pyBox.home, pyAssets);

    const tsRes = runLogMutation(SEL, {
      cwd: tsBox.work,
      assetsPath: tsAssets,
      env: tsEnv,
      skillVersion,
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = runPy(["log", ...SEL], pyBox.work, pyEnv);
    assert.equal(pyRes.status, 0, pyRes.stderr);

    assert.equal(tsRes.stdout, pyRes.stdout.replaceAll(pyBox.home, tsBox.home));
    assert.equal(tsRes.stderr, pyRes.stderr);

    const tsHostPath = join(tsBox.home, ".local/state/agent-orchestration/host-id");
    const pyHostPath = join(pyBox.home, ".local/state/agent-orchestration/host-id");
    const tsRaw = readFileSync(tsHostPath, "utf8");
    const pyRaw = readFileSync(pyHostPath, "utf8");
    assert.match(tsRaw.slice(0, -1), HEX32);
    assert.ok(tsRaw.endsWith("\n"));
    assert.match(pyRaw.slice(0, -1), HEX32);
    assert.ok(pyRaw.endsWith("\n"));
    assert.equal(modeOf(tsHostPath), modeOf(pyHostPath));
    assert.equal(modeOf(dirname(tsHostPath)), modeOf(dirname(pyHostPath)));
    assert.equal(modeOf(dirname(dirname(tsHostPath))), modeOf(dirname(dirname(pyHostPath))));
    assert.equal(
      modeOf(dirname(dirname(dirname(tsHostPath)))),
      modeOf(dirname(dirname(dirname(pyHostPath)))),
    );
    assert.equal(modeOf(tsHostPath + ".lock"), modeOf(pyHostPath + ".lock"));
    assert.equal(modeOf(join(tsBox.home, "cfg")), modeOf(join(pyBox.home, "cfg")));
    assert.equal(modeOf(join(tsBox.home, "cfg/sub")), modeOf(join(pyBox.home, "cfg/sub")));

    const tsRow = readRow(join(tsBox.home, "cfg/sub/ledger.jsonl"));
    const pyRow = readRow(join(pyBox.home, "cfg/sub/ledger.jsonl"));
    assert.equal(tsRow.host_id, tsRaw.slice(0, -1));
    assert.equal(pyRow.host_id, pyRaw.slice(0, -1));
    const tsEntries = readdirSync(dirname(tsHostPath)).sort();
    const pyEntries = readdirSync(dirname(pyHostPath)).sort();
    assert.deepEqual(tsEntries, pyEntries);
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("XDG_STATE_HOME: host-id created under XDG_STATE_HOME with Python directory modes", () => {
  const tsBox = makeBox("xdg-ts-");
  const pyBox = makeBox("xdg-py-");
  try {
    const tsXdg = join(tsBox.base, "xdg/deep");
    const pyXdg = join(pyBox.base, "xdg/deep");
    const tsAssets = join(tsBox.home, "assets.yaml");
    const pyAssets = join(pyBox.home, "assets.yaml");
    const tsRes = runLogMutation(SEL, {
      cwd: tsBox.work,
      assetsPath: tsAssets,
      env: baseEnv(tsBox.home, tsAssets, { XDG_STATE_HOME: tsXdg }),
      skillVersion,
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = runPy(
      ["log", ...SEL],
      pyBox.work,
      baseEnv(pyBox.home, pyAssets, { XDG_STATE_HOME: pyXdg }),
    );
    assert.equal(pyRes.status, 0, pyRes.stderr);

    const tsHost = join(tsXdg, "agent-orchestration/host-id");
    const pyHost = join(pyXdg, "agent-orchestration/host-id");
    assert.equal(modeOf(tsXdg), modeOf(pyXdg));
    assert.equal(modeOf(dirname(tsXdg)), modeOf(dirname(pyXdg)));
    assert.equal(modeOf(dirname(tsHost)), modeOf(dirname(pyHost)));
    assert.equal(modeOf(tsHost), modeOf(pyHost));
    assert.equal(existsSync(join(tsBox.home, ".local")), false);
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("fresh HOME: named --ledger in missing folder creates parent dir with Python umask mode", () => {
  const tsBox = makeBox("named-ts-");
  const pyBox = makeBox("named-py-");
  try {
    const tsAssets = join(tsBox.home, "assets.yaml");
    const pyAssets = join(pyBox.home, "assets.yaml");
    const tsLedger = join(tsBox.base, "logs/nested/custom.jsonl");
    const pyLedger = join(pyBox.base, "logs/nested/custom.jsonl");
    const argv = [
      "--event",
      "friction",
      "--ref",
      "item-1",
      "--note",
      "fresh",
      "--repo",
      "demo",
      ...WHEN,
    ];

    const tsRes = runLogMutation([...argv, "--ledger", tsLedger], {
      cwd: tsBox.work,
      assetsPath: tsAssets,
      env: baseEnv(tsBox.home, tsAssets),
      skillVersion,
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = runPy(
      ["log", ...argv, "--ledger", pyLedger],
      pyBox.work,
      baseEnv(pyBox.home, pyAssets),
    );
    assert.equal(pyRes.status, 0, pyRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout.replaceAll(pyBox.base, tsBox.base));
    assert.equal(modeOf(join(tsBox.base, "logs")), modeOf(join(pyBox.base, "logs")));
    assert.equal(modeOf(join(tsBox.base, "logs/nested")), modeOf(join(pyBox.base, "logs/nested")));
    assert.equal(
      readRow(tsLedger).host_id,
      readFileSync(join(tsBox.home, ".local/state/agent-orchestration/host-id"), "utf8").trim(),
    );
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("fresh HOME: usage creates missing ledger parent dir and host-id matching Python", () => {
  const tsBox = makeBox("usage-ts-");
  const pyBox = makeBox("usage-py-");
  try {
    for (const box of [tsBox, pyBox]) {
      mkdirSync(join(box.home, ".config/agent-orchestration"), { recursive: true });
      writeFileSync(join(box.home, ".config/agent-orchestration/assets.yaml"), USAGE_ASSETS);
    }
    const tsLedger = join(tsBox.base, "ulogs/deep/ledger.jsonl");
    const pyLedger = join(pyBox.base, "ulogs/deep/ledger.jsonl");
    const tsAssets = join(tsBox.home, ".config/agent-orchestration/assets.yaml");
    const pyAssets = join(pyBox.home, ".config/agent-orchestration/assets.yaml");

    const tsRes = runOpsCommand("usage", [...USAGE, "--ledger", tsLedger], {
      cwd: tsBox.work,
      env: baseEnv(tsBox.home, tsAssets),
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = runPy(
      ["usage", ...USAGE, "--ledger", pyLedger],
      pyBox.work,
      baseEnv(pyBox.home, pyAssets),
    );
    assert.equal(pyRes.status, 0, pyRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout);
    assert.equal(modeOf(join(tsBox.base, "ulogs")), modeOf(join(pyBox.base, "ulogs")));
    assert.equal(modeOf(join(tsBox.base, "ulogs/deep")), modeOf(join(pyBox.base, "ulogs/deep")));
    assert.equal(
      readRow(tsLedger).host_id,
      readFileSync(join(tsBox.home, ".local/state/agent-orchestration/host-id"), "utf8").trim(),
    );
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("symlinked state and ledger directories keep symlinks and create files inside targets", () => {
  const tsBox = makeBox("sym-ts-");
  const pyBox = makeBox("sym-py-");
  try {
    for (const box of [tsBox, pyBox]) {
      mkdirSync(join(box.base, "real-state"), { mode: 0o750 });
      mkdirSync(join(box.base, "real-ledger"), { mode: 0o755 });
      mkdirSync(join(box.home, ".local/state"), { recursive: true });
      symlinkSync(join(box.base, "real-state"), join(box.home, ".local/state/agent-orchestration"));
      symlinkSync(join(box.base, "real-ledger"), join(box.home, "cfg"));
    }
    const tsAssets = join(tsBox.home, "cfg/sub/assets.yaml");
    const pyAssets = join(pyBox.home, "cfg/sub/assets.yaml");

    const tsRes = runLogMutation(SEL, {
      cwd: tsBox.work,
      assetsPath: tsAssets,
      env: baseEnv(tsBox.home, tsAssets),
      skillVersion,
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0, tsRes.stderr);

    const pyRes = runPy(["log", ...SEL], pyBox.work, baseEnv(pyBox.home, pyAssets));
    assert.equal(pyRes.status, 0, pyRes.stderr);

    assert.equal(
      lstatSync(join(tsBox.home, ".local/state/agent-orchestration")).isSymbolicLink(),
      true,
    );
    assert.equal(lstatSync(join(tsBox.home, "cfg")).isSymbolicLink(), true);
    assert.equal(statSync(join(tsBox.base, "real-state/host-id")).isFile(), true);
    assert.equal(statSync(join(tsBox.base, "real-ledger/sub/ledger.jsonl")).isFile(), true);
    assert.equal(
      modeOf(join(tsBox.base, "real-state/host-id")),
      modeOf(join(pyBox.base, "real-state/host-id")),
    );
    assert.equal(
      modeOf(join(tsBox.base, "real-ledger/sub")),
      modeOf(join(pyBox.base, "real-ledger/sub")),
    );
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("existing host-id with wrong mode or garbage content matches Python or defers cleanly", () => {
  const cases: { name: string; content: string; mode: number; expect: "handled" | "defer" }[] = [
    { name: "mode 0644 valid", content: "deadbeef01234567\n", mode: 0o644, expect: "handled" },
    { name: "mode 0000 unreadable", content: "deadbeef01234567\n", mode: 0o000, expect: "defer" },
    { name: "empty content", content: "\n", mode: 0o600, expect: "defer" },
  ];
  for (const tc of cases) {
    if (tc.mode === 0o000 && root0) continue;
    const box = makeBox("mode-");
    try {
      const stateDir = join(box.home, ".local/state/agent-orchestration");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const hostPath = join(stateDir, "host-id");
      writeFileSync(hostPath, tc.content, { mode: tc.mode });
      chmodSync(hostPath, tc.mode);
      box.unlock(hostPath);
      const assets = join(box.home, "missing/assets.yaml");
      const before = snapshotTree(box.home);
      const res = runLogMutation(SEL, {
        cwd: box.work,
        assetsPath: assets,
        env: baseEnv(box.home, assets),
        skillVersion,
      });
      assert.equal(res.status, tc.expect, tc.name);
      if (tc.expect === "defer") {
        assert.deepEqual(snapshotTree(box.home), before, tc.name);
      } else {
        assert.equal(readRow(join(box.home, "missing/ledger.jsonl")).host_id, "deadbeef01234567");
      }
    } finally {
      box.cleanup();
    }
  }
});

await test("Python host identities preserve Unicode and explicit overrides", () => {
  const cases = [
    { content: "\r\n\u0085office café\rwest\u3000\r\n", expected: "office café\nwest" },
    { content: "not a valid id\n", expected: "not a valid id" },
    { override: ' office café "$&" ', expected: ' office café "$&" ' },
  ];
  for (const { content, override, expected } of cases) {
    const pyBox = makeBox();
    const tsBox = makeBox();
    try {
      const setup = (box: ReturnType<typeof makeBox>) => {
        const assets = join(box.home, "assets.yaml");
        if (content !== undefined) {
          const state = join(box.home, ".local/state/agent-orchestration");
          mkdirSync(state, { recursive: true });
          writeFileSync(join(state, "host-id"), content);
        }
        return { assets, env: baseEnv(box.home, assets, { AO_HOST_ID: override }) };
      };
      const py = setup(pyBox);
      const oracle = runPy(["log", ...SEL], pyBox.work, py.env);
      assert.equal(oracle.status, 0, oracle.stderr);
      const pyLedger = join(pyBox.home, "ledger.jsonl");
      assert.equal(readRow(pyLedger).host_id, expected);
      const ts = setup(tsBox);
      const native = runLogMutation(SEL, {
        cwd: tsBox.work,
        assetsPath: ts.assets,
        env: ts.env,
        skillVersion,
      });
      assert.equal(native.status, "handled", JSON.stringify(native));
      const tsLedger = join(tsBox.home, "ledger.jsonl");
      assert.deepEqual(
        [native.exitCode, native.stdout.replaceAll(tsBox.home, pyBox.home), native.stderr],
        [oracle.status, oracle.stdout, oracle.stderr],
      );
      assert.equal(
        readFileSync(tsLedger, "utf8").replaceAll(GENERATED_ID, "<id>"),
        readFileSync(pyLedger, "utf8").replaceAll(GENERATED_ID, "<id>"),
      );
      assert.deepEqual(snapshotTree(tsBox.home), snapshotTree(pyBox.home));
    } finally {
      tsBox.cleanup();
      pyBox.cleanup();
    }
  }
});

await test("a duplicate managed log creates the host identity without appending", () => {
  const pyBox = makeBox();
  const tsBox = makeBox();
  try {
    const ref = "orch-1234567890abcdef12345678";
    const row = JSON.stringify({ event: "select", repo: "demo", role: "orchestrator", ref }) + "\n";
    const args = [
      ...SEL.slice(0, SEL.indexOf("--role")),
      "--role",
      "orchestrator",
      "--ref",
      ref,
      ...WHEN,
    ];
    const setup = (box: ReturnType<typeof makeBox>) => {
      const assets = join(box.home, "assets.yaml");
      writeFileSync(join(box.home, "ledger.jsonl"), row);
      return { assets, env: baseEnv(box.home, assets) };
    };
    const py = setup(pyBox);
    const oracle = runPy(["log", ...args], pyBox.work, py.env);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.match(oracle.stdout, ALREADY_LOGGED);
    assert.equal(readFileSync(join(pyBox.home, "ledger.jsonl"), "utf8"), row);
    assert.match(
      readFileSync(join(pyBox.home, ".local/state/agent-orchestration/host-id"), "utf8").trim(),
      HEX32,
    );

    const ts = setup(tsBox);
    const native = runLogMutation(args, {
      cwd: tsBox.work,
      assetsPath: ts.assets,
      env: ts.env,
      skillVersion,
    });
    assert.equal(native.status, "handled", JSON.stringify(native));
    assert.deepEqual(
      [native.exitCode, native.stdout, native.stderr],
      [oracle.status, oracle.stdout, oracle.stderr],
    );
    assert.equal(readFileSync(join(tsBox.home, "ledger.jsonl"), "utf8"), row);
    assert.match(
      readFileSync(join(tsBox.home, ".local/state/agent-orchestration/host-id"), "utf8").trim(),
      HEX32,
    );
    assert.deepEqual(snapshotTree(tsBox.home), snapshotTree(pyBox.home));
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("unwritable parent for host-id or ledger defers and creates nothing", () => {
  if (root0) return;
  const roState = makeBox("ro-state-");
  try {
    const stateParent = join(roState.home, ".local/state");
    mkdirSync(stateParent, { recursive: true });
    chmodSync(stateParent, 0o555);
    roState.unlock(stateParent);
    const assets = join(roState.home, "cfg/assets.yaml");
    const before = snapshotTree(roState.home);
    const res = runLogMutation(SEL, {
      cwd: roState.work,
      assetsPath: assets,
      env: baseEnv(roState.home, assets),
      skillVersion,
    });
    assert.equal(res.status, "defer");
    assert.deepEqual(snapshotTree(roState.home), before);
  } finally {
    roState.cleanup();
  }

  const roLedger = makeBox("ro-ledger-");
  try {
    const parent = join(roLedger.home, "locked");
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0o555);
    roLedger.unlock(parent);
    const assets = join(parent, "sub/assets.yaml");
    const before = snapshotTree(roLedger.home);
    const res = runLogMutation(SEL, {
      cwd: roLedger.work,
      assetsPath: assets,
      env: baseEnv(roLedger.home, assets),
      skillVersion,
    });
    assert.equal(res.status, "defer");
    assert.deepEqual(snapshotTree(roLedger.home), before);
  } finally {
    roLedger.cleanup();
  }
});

await test("defer on another check leaves no host-id and no ledger folder", () => {
  const box = makeBox("defer-clean-");
  try {
    const assets = join(box.home, "newdir/assets.yaml");
    const before = snapshotTree(box.home);
    const res = runLogMutation([...SEL, "--unknown-flag", "x"], {
      cwd: box.work,
      assetsPath: assets,
      env: baseEnv(box.home, assets),
      skillVersion,
    });
    assert.equal(res.status, "defer");
    assert.deepEqual(snapshotTree(box.home), before);
  } finally {
    box.cleanup();
  }
});

function collect(proc: ReturnType<typeof spawn>, label: string): Promise<string> {
  return new Promise<string>((resolveOut, rejectOut) => {
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("close", (code) => {
      if (code !== 0) rejectOut(new Error(`${label} exit ${code}: ${stderr}`));
      else resolveOut(stdout.trim());
    });
  });
}

await test("native and Python race on missing host-id: one id wins and both read the same", async () => {
  for (let round = 0; round < 6; round++) {
    const box = makeBox("race-");
    try {
      const env = baseEnv(box.home, join(box.home, "assets.yaml"));
      const pyScript = [
        "import sys",
        `sys.path.insert(0, ${JSON.stringify(scripts)})`,
        "import orch_ledger, orch_store",
        `store = orch_store.JsonlStore(orch_ledger, ${JSON.stringify(join(box.home, "ledger.jsonl"))}, orch_ledger._Settings)`,
        "sys.stdin.readline()",
        "print(store._read_host_id())",
      ].join("\n");
      const pyProc = spawn("python3", ["-B", "-c", pyScript], { env, stdio: "pipe" });
      const tsWorker = [
        `import { prepareHostId } from ${JSON.stringify(join(import.meta.dirname, "store.ts"))};`,
        `const h = prepareHostId(${JSON.stringify(env)});`,
        "process.stdin.resume();",
        'process.stdin.once("data", () => { console.log(h.ensure()); });',
      ].join("\n");
      const tsProc = spawn(process.execPath, ["--input-type=module", "-e", tsWorker], {
        env,
        stdio: "pipe",
      });
      const [pyOut, tsOut] = [collect(pyProc, "python"), collect(tsProc, "node")];
      pyProc.stdin.end("\n");
      tsProc.stdin.end("\n");
      const [pyId, tsId] = await Promise.all([pyOut, tsOut]);
      const diskId = readFileSync(
        join(box.home, ".local/state/agent-orchestration/host-id"),
        "utf8",
      ).trim();
      assert.match(diskId, HEX32, `round ${round}`);
      assert.equal(pyId, diskId, `round ${round}: python`);
      assert.equal(tsId, diskId, `round ${round}: native`);
      const leftovers = readdirSync(join(box.home, ".local/state/agent-orchestration")).filter(
        (n) => n.startsWith(".host-id-"),
      );
      assert.deepEqual(leftovers, [], `round ${round}: leftovers`);
    } finally {
      box.cleanup();
    }
  }
});

await test("host-id lock exclusion: native waits while Python holds host-id.lock", async () => {
  const box = makeBox("lock-wait-");
  try {
    const stateDir = join(box.home, ".local/state/agent-orchestration");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lockPath = join(stateDir, "host-id.lock");
    const hostPath = join(stateDir, "host-id");
    const pyId = "0123456789abcdef0123456789abcdef";
    const pyScript = [
      "import fcntl, sys",
      `f = open(${JSON.stringify(lockPath)}, "a+b")`,
      "fcntl.flock(f.fileno(), fcntl.LOCK_EX)",
      'print("locked", flush=True)',
      "sys.stdin.readline()",
      `open(${JSON.stringify(hostPath)}, "w").write(${JSON.stringify(pyId + "\n")})`,
      "f.close()",
    ].join("\n");
    const pyProc = spawn("python3", ["-c", pyScript], { stdio: "pipe" });
    await new Promise<void>((resolveReady, rejectReady) => {
      pyProc.stdout.once("data", () => resolveReady());
      pyProc.once("exit", (code) => rejectReady(new Error(`early exit ${code}`)));
    });
    const env = baseEnv(box.home, join(box.home, "assets.yaml"));
    const tsWorker = [
      `import { prepareHostId } from ${JSON.stringify(join(import.meta.dirname, "store.ts"))};`,
      `console.log(prepareHostId(${JSON.stringify(env)}).ensure());`,
    ].join("\n");
    const tsProc = spawn(process.execPath, ["--input-type=module", "-e", tsWorker], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tsDone = false;
    const tsOut = collect(tsProc, "node").then((value) => {
      tsDone = true;
      return value;
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(tsDone, false);
    pyProc.stdin.end("\n");
    assert.equal(await tsOut, pyId);
    assert.equal(readFileSync(hostPath, "utf8"), `${pyId}\n`);
  } finally {
    box.cleanup();
  }
});

await test("prepareHostId leaves disk untouched until ensure is called", () => {
  const box = makeBox("lazy-host-");
  try {
    const assets = join(box.home, "assets.yaml");
    const env = baseEnv(box.home, assets);
    const prepared = prepareHostId(env);
    assert.equal(prepared.value, undefined);
    assert.equal(existsSync(join(box.home, ".local")), false);
    const created = prepared.ensure();
    assert.match(created, HEX32);
    assert.equal(
      readFileSync(join(box.home, ".local/state/agent-orchestration/host-id"), "utf8"),
      `${created}\n`,
    );
  } finally {
    box.cleanup();
  }
});
