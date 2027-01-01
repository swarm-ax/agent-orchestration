// Edge differential tests for stalled-claim quality-ledger rows: F1 (refusal before --mine defer),
// F2 (RLIMIT_FSIZE zero-byte and partial writes warn and exit 0 like Python), F3 (mid-batch
// rotation across multiple stalled rows), F4 (float rotate_bytes defers via oddStorageText), and
// F5 (trimNoBom in itemLabel/cleanRef).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runTick } from "./entry.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const entryUrl = new URL("./entry.ts", import.meta.url).href;
const NOW = "2026-03-04T05:06:07Z";
const USAGE_ON = "preferences:\n  ledger:\n    usage_enabled: true\n";
const HOST_ID = "00000000000000000000000000000001";

const planMd = (owner: string, items: readonly { id: string; ref?: string; threads: string }[]) =>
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
    ...items.map(
      (i) => `| ${i.id} | ${i.id} t | in progress | ${i.ref ?? ""} | no | ${i.threads} | |`,
    ),
    "",
  ].join("\n");

const stalled = (id: string) => ({
  id,
  status: "idle",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T01:00:00Z",
});

type Box = {
  root: string;
  home: string;
  cwd: string;
  ao: string;
  plans: string;
  assets: string;
  ledger: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
};

function makeBox(opts: {
  assets?: string;
  plans?: Record<string, string>;
  threads?: unknown[];
  ledger?: string;
}): Box {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "tick-edge-"));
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
  writeFileSync(assets, opts.assets ?? USAGE_ON);
  writeFileSync(join(stateDir, "host-id"), `${HOST_ID}\n`);
  for (const [name, text] of Object.entries(opts.plans ?? {}))
    writeFileSync(join(plans, name), text);
  writeFileSync(join(cwd, "s.json"), JSON.stringify({ threads: opts.threads ?? [] }));
  if (opts.ledger !== undefined) writeFileSync(ledger, opts.ledger);
  return {
    root: dir,
    home,
    cwd,
    ao,
    plans,
    assets,
    ledger,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TZ: "UTC" },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function readRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function runWithFsize(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  limit: number,
) {
  const py =
    "import os,resource,sys;" +
    `resource.setrlimit(resource.RLIMIT_FSIZE,(${limit},${limit}));` +
    "os.execvpe(sys.argv[1],sys.argv[1:],os.environ)";
  return spawnSync("python3", ["-I", "-c", py, cmd, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

await test("F1: refusal beats early --mine defer even when plans exist", () => {
  const box = makeBox({
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  });
  try {
    const argv = ["--from", "t3", "--snapshot", "s.json", "--mine", "owner-1", "--now", NOW];
    const py = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: box.cwd,
      env: { ...box.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const nat = runTick(argv, {
      cwd: box.cwd,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    assert.equal(nat.status, "handled", JSON.stringify(nat));
    assert.equal(nat.exitCode, py.status);
    assert.equal(nat.stdout, py.stdout);
  } finally {
    box.cleanup();
  }
});

await test("F1b: missing input with --mine and a plan still answers natively", () => {
  const forms: readonly { label: string; argv: readonly string[]; withAssets: boolean }[] = [
    {
      label: "missing snapshot without assets.yaml",
      argv: ["--snapshot", "missing.json", "--mine", "owner-1", "--now", NOW],
      withAssets: false,
    },
    {
      label: "missing snapshot with assets.yaml",
      argv: ["--snapshot", "missing.json", "--mine", "owner-1", "--now", NOW],
      withAssets: true,
    },
    {
      label: "from t3 with missing listing",
      argv: ["--from", "t3", "missing.json", "--mine", "owner-1", "--now", NOW],
      withAssets: true,
    },
  ];
  for (const form of forms) {
    const box = makeBox({
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [],
    });
    try {
      if (!form.withAssets) rmSync(box.assets);
      const py = spawnSync("python3", [orch, "tick", ...form.argv], {
        cwd: box.cwd,
        env: { ...box.env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      const nat = runTick(form.argv, {
        cwd: box.cwd,
        assetsPath: box.assets,
        home: box.home,
        env: box.env,
      });
      assert.equal(nat.status, "handled", `${form.label}: ${JSON.stringify(nat)}`);
      assert.equal(nat.exitCode, py.status, form.label);
      assert.equal(nat.stdout, py.stdout, form.label);
      assert.equal(nat.stderr, py.stderr, form.label);
    } finally {
      box.cleanup();
    }
  }
});

await test("F2: RLIMIT_FSIZE zero-byte and partial ledger writes warn and exit 0 like Python", () => {
  // Seed ledger.jsonl above the 8 KiB SQLite lock page size so RLIMIT_FSIZE hits the ledger write.
  const largeSeed =
    '{"event":"note","ts":"2026-03-04T00:00:00+00:00","note":"' + "z".repeat(10_000) + '"}\n';
  const runner =
    `import { runTick } from ${JSON.stringify(entryUrl)};` +
    "const [cwd, assetsPath, home, now] = process.argv.slice(1);" +
    `const res = runTick(["--snapshot", "s.json", "--now", now], { cwd, assetsPath, home, env: process.env });` +
    "process.stdout.write(JSON.stringify(res));";
  for (const [label, extraBytes] of [
    ["zero-byte", 0],
    ["partial", 40],
  ] as const) {
    const opts = {
      assets: USAGE_ON + "    rotate_bytes: 0\n",
      plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
      threads: [stalled("t-1")],
      ledger: largeSeed,
    };
    const nat = makeBox(opts);
    const py = makeBox(opts);
    try {
      const limit = Buffer.byteLength(largeSeed, "utf8") + extraBytes;
      const pyRes = runWithFsize(
        "python3",
        [orch, "tick", "--snapshot", "s.json", "--now", NOW],
        py.cwd,
        { ...py.env, _AO_HANDED_OFF: "1" },
        limit,
      );
      const natProc = runWithFsize(
        process.execPath,
        ["--input-type=module", "-e", runner, nat.cwd, nat.assets, nat.home, NOW],
        nat.cwd,
        nat.env,
        limit,
      );
      assert.equal(pyRes.status, 0, `${label} py stderr: ${pyRes.stderr}`);
      assert.equal(natProc.status, 0, `${label} nat stderr: ${natProc.stderr}`);
      const natRes = JSON.parse(natProc.stdout) as {
        status: string;
        exitCode?: number;
        stdout?: string;
        stderr?: string;
      };
      assert.equal(natRes.status, "handled", `${label}: ${natProc.stdout}`);
      assert.equal(natRes.exitCode, 0, `${label}: ${natProc.stdout}`);
      const stdout = natRes.stdout ?? "";
      assert.equal(
        stdout.replaceAll(nat.root, "<root>"),
        pyRes.stdout.replaceAll(py.root, "<root>"),
        label,
      );
      assert.equal(
        stdout.startsWith("note: quality claim telemetry could not be written"),
        true,
        `${label}: ${stdout}`,
      );
      assert.equal(stdout.includes("orchestrator: owner-1"), true, `${label}: lost recovery`);
    } finally {
      nat.cleanup();
      py.cleanup();
    }
  }
});

await test("F3: multi-row stalled batch rotates mid-batch like Python", () => {
  const opts = {
    assets: USAGE_ON + "    rotate_bytes: 250\n",
    plans: {
      "p.md": planMd("owner-1", [
        { id: "a-1", threads: "t-1" },
        { id: "a-2", threads: "t-2" },
        { id: "a-3", threads: "t-3" },
      ]),
    },
    threads: [stalled("t-1"), stalled("t-2"), stalled("t-3")],
    ledger: "",
  };
  const nat = makeBox(opts);
  const py = makeBox(opts);
  try {
    const argv = ["--snapshot", "s.json", "--now", NOW];
    const pyRes = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: py.cwd,
      env: { ...py.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const natRes = runTick(argv, {
      cwd: nat.cwd,
      assetsPath: nat.assets,
      home: nat.home,
      env: nat.env,
    });
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    const archives = (dir: string) =>
      readdirSync(dir)
        .filter((n) => n.startsWith("ledger.jsonl.archive-"))
        .sort();
    assert.deepEqual(archives(nat.ao), archives(py.ao));
    assert.equal(
      archives(nat.ao).length,
      2,
      `expected 2 archives, got ${archives(nat.ao).join(",")}`,
    );
    for (const seg of [...archives(nat.ao), "ledger.jsonl"]) {
      assert.equal(readRows(join(nat.ao, seg)).length, readRows(join(py.ao, seg)).length, seg);
    }
  } finally {
    nat.cleanup();
    py.cleanup();
  }
});

await test("F4: float rotate_bytes defers cleanly before writing state or lock", () => {
  const box = makeBox({
    assets: USAGE_ON + "    rotate_bytes: 100.0\n",
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  });
  try {
    const beforePlans = readdirSync(box.plans).sort();
    const beforeAo = readdirSync(box.ao).sort();
    const res = runTick(["--snapshot", "s.json", "--now", NOW], {
      cwd: box.cwd,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.deepEqual(readdirSync(box.plans).sort(), beforePlans);
    assert.deepEqual(readdirSync(box.ao).sort(), beforeAo);
  } finally {
    box.cleanup();
  }
});

await test("F5: BOM-prefixed ref in itemLabel matches Python", () => {
  const opts = {
    plans: { "p.md": planMd("owner-1", [{ id: "a-1", ref: "\ufeff#42", threads: "t-1" }]) },
    threads: [stalled("t-1")],
  };
  const nat = makeBox(opts);
  const py = makeBox(opts);
  try {
    const argv = ["--snapshot", "s.json", "--now", NOW];
    const pyRes = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: py.cwd,
      env: { ...py.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const natRes = runTick(argv, {
      cwd: nat.cwd,
      assetsPath: nat.assets,
      home: nat.home,
      env: nat.env,
    });
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    assert.equal(readRows(nat.ledger)[0]?.ref, readRows(py.ledger)[0]?.ref);
  } finally {
    nat.cleanup();
    py.cleanup();
  }
});
