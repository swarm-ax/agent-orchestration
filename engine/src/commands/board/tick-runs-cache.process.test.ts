import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { cachePathForArchive, ledgerCacheDir } from "../../host/ledger-cache.ts";
import { runTick } from "./entry.ts";
import { hasFastRuns } from "./tick-runs.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const oracle = join(repoRoot, "skills/agent-orchestration/scripts/orch.py");
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const PLAN = [
  "# plan",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-1",
  "",
  "### Items",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| a-1 | a-1 title | in progress | no | t-1 |",
  "",
].join("\n");
const AT_WORK = {
  id: "t-1",
  status: "running",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T05:00:00Z",
};
const usage = (extra: Record<string, unknown>): string =>
  JSON.stringify({
    event: "usage",
    ts: "2026-03-04T04:00:00Z",
    source: "codex",
    provider: "codex",
    tier_thread: "t-1",
    ...extra,
  }) + "\n";

const UNWEIGHED = { source: "t3", provider: "pool-x", model: "m-x", service_tier: "fast" };

function withFutureNow<T>(offsetMs: number, run: () => T): T {
  const real = Date.now;
  Date.now = () => real() + offsetMs;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}

function makeSandbox(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "ao-tick-cache-"));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  const cache = join(root, "xdg-cache");
  const aoDir = join(home, ".config/agent-orchestration");
  const plansDir = join(aoDir, "plans");
  mkdirSync(plansDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(plansDir, "p.md"), PLAN);
  writeFileSync(join(cwd, "s.json"), JSON.stringify({ threads: [AT_WORK] }));
  for (const [name, content] of Object.entries(files)) {
    const dest = join(aoDir, name);
    writeFileSync(dest, content);
  }
  const env = {
    cwd,
    home,
    assetsPath: join(aoDir, "assets.yaml"),
    env: { HOME: home, XDG_CACHE_HOME: cache, PATH: process.env.PATH ?? "" },
  };
  return {
    root,
    home,
    cwd,
    cache,
    aoDir,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runPython(box: ReturnType<typeof makeSandbox>, args: string[]) {
  return spawnSync("python3", [oracle, "tick", ...args], {
    cwd: box.cwd,
    env: { HOME: box.home, XDG_CACHE_HOME: box.cache, PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
}

void test("tick caches settled archive summary on final answer and matches Python", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001":
      usage({ service_tier: "default" }) +
      usage({ service_tier: "fast", tier_thread: "t-other" }) +
      '{"event":"usage","tier_thread":"t-1","service_tier":"default","service_tier":"default"}\n',
    "ledger.jsonl": usage({ service_tier: "auto" }),
  });
  try {
    const args = ["--snapshot", "s.json", ...NOW];
    const py = runPython(box, args);
    assert.equal(py.status, 0, py.stderr);

    const first = withFutureNow(10_000, () => runTick(args, box.env));
    assert.equal(first.status, "handled");
    assert.equal(first.exitCode, py.status);
    assert.equal(first.stdout, py.stdout);
    assert.equal(first.stderr, py.stderr);

    const dir = ledgerCacheDir(box.env.env);
    assert.ok(dir !== undefined && existsSync(dir));
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    const strictPath = cachePathForArchive(
      join(box.aoDir, "ledger.jsonl.archive-0000000000000001"),
      box.env.env,
    );
    assert.ok(strictPath !== undefined && !existsSync(strictPath));

    const second = withFutureNow(10_000, () => runTick(args, box.env));
    assert.equal(second.status, "handled");
    assert.equal(second.stdout, py.stdout);
  } finally {
    box.cleanup();
  }
});

void test("tick does not persist archive cache before a defer", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": usage(UNWEIGHED),
  });
  try {
    const result = withFutureNow(10_000, () => runTick(["--snapshot", "s.json", ...NOW], box.env));
    assert.deepEqual(result, { status: "defer", reason: "tier runs need Python" });
    const dir = ledgerCacheDir(box.env.env);
    assert.equal(dir !== undefined && existsSync(dir) ? readdirSync(dir).length : 0, 0);
  } finally {
    box.cleanup();
  }
});

void test("tick detects fast row in active file even when archive is cached", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": usage({ service_tier: "default" }),
  });
  try {
    const args = ["--snapshot", "s.json", ...NOW];
    assert.equal(withFutureNow(10_000, () => runTick(args, box.env)).status, "handled");
    writeFileSync(join(box.aoDir, "ledger.jsonl"), usage(UNWEIGHED));
    assert.deepEqual(
      withFutureNow(10_000, () => runTick(args, box.env)),
      { status: "defer", reason: "tier runs need Python" },
    );
  } finally {
    box.cleanup();
  }
});

void test("tick matches Python with corrupt, disabled, and unwritable cache", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001":
      usage({ service_tier: "default" }) +
      "not-json\n" +
      '{"event":"usage","tier_thread":"t-1","service_tier":"default","x":NaN}\n' +
      usage({ service_tier: "fast", tier_thread: "t-old" }),
    "ledger.jsonl": "",
  });
  try {
    const args = ["--snapshot", "s.json", ...NOW];
    const py = runPython(box, args);
    assert.equal(py.status, 0, py.stderr);
    assert.equal(withFutureNow(10_000, () => runTick(args, box.env)).status, "handled");

    const dir = ledgerCacheDir(box.env.env);
    assert.ok(dir !== undefined);
    for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "corrupt!!!");
    const afterCorrupt = withFutureNow(10_000, () => runTick(args, box.env));
    assert.equal(afterCorrupt.status, "handled");
    assert.equal(afterCorrupt.stdout, py.stdout);

    const disabled = withFutureNow(10_000, () =>
      runTick(args, {
        ...box.env,
        env: { ...box.env.env, AO_LEDGER_CACHE: "0" },
      }),
    );
    assert.equal(disabled.status, "handled");
    assert.equal(disabled.stdout, py.stdout);

    const ro = join(box.root, "ro");
    mkdirSync(ro, { mode: 0o555 });
    try {
      const unwritable = withFutureNow(10_000, () =>
        runTick(args, {
          ...box.env,
          env: { ...box.env.env, XDG_CACHE_HOME: ro },
        }),
      );
      assert.equal(unwritable.status, "handled");
      assert.equal(unwritable.stdout, py.stdout);
    } finally {
      chmodSync(ro, 0o755);
    }
  } finally {
    box.cleanup();
  }
});

void test("tick matches Python on escaped service_tier and duplicate keys in archives", () => {
  const escaped =
    '{"event":"usage","source":"t3","provider":"pool-x","model":"m-x","tier_thread":"t-1","service\\u005ftier":"fast"}\n';
  const dup =
    '{"event":"usage","source":"t3","provider":"pool-x","model":"m-x","tier_thread":"t-1","service_tier":"default","service_tier":"fast"}\n';
  for (const [name, line] of [
    ["escaped", escaped],
    ["duplicate", dup],
  ] as const) {
    const box = makeSandbox({
      "ledger.jsonl.archive-0000000000000001": line,
      "ledger.jsonl": "",
    });
    try {
      const result = runTick(["--snapshot", "s.json", ...NOW], box.env);
      assert.deepEqual(result, { status: "defer", reason: "tier runs need Python" }, name);
    } finally {
      box.cleanup();
    }
  }
});

void test("hasFastRuns defers on rotation in afterRead and does not record pending writes", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": "",
  });
  try {
    const ledger = join(box.aoDir, "ledger.jsonl");
    const archive = join(box.aoDir, "ledger.jsonl.archive-0000000000000001");
    const st = statSync(archive, { bigint: true });
    const nowNs = () => (st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs) + 3_000_000_000n;
    const pending: unknown[] = [];
    assert.throws(
      () =>
        hasFastRuns(undefined, new Map(), ledger, new Set(["t-1"]), {
          env: box.env.env,
          nowNs,
          pending: pending as never,
          afterRead: () => {
            writeFileSync(join(box.aoDir, "ledger.jsonl.archive-0000000000000002"), "");
          },
        }),
      (err: unknown) =>
        err instanceof Error && err.message.includes("ledger rotated while reading"),
    );
    assert.equal(pending.length, 0);
  } finally {
    box.cleanup();
  }
});

void test("tick --from codex defers on an unmodelled assets section without effects", () => {
  const box = makeSandbox({ "assets.yaml": ": : : invalid yaml [\n" });
  try {
    const args = ["--from", "codex", resolve(box.cwd, "s.json"), ...NOW];
    const py = runPython(box, args);
    assert.equal(py.status, 1);
    assert.equal(
      py.stdout,
      "error: 1 problem(s); action: provide readable Codex rollouts with session metadata, or use App Server status in tick --snapshot\n",
    );
    assert.equal(py.stderr, "");
    const tree = () =>
      readdirSync(box.root, { recursive: true, withFileTypes: true })
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [
            path.slice(box.root.length),
            entry.isFile() ? readFileSync(path, "hex") : "directory",
          ];
        })
        .sort(([a], [b]) => String(a).localeCompare(String(b)));
    const before = tree();
    const result = guardDefer(args, () => runTick(args, box.env));
    assert.deepEqual(result, {
      status: "defer",
      reason: "assets hold a section that is not modelled",
    });
    assert.deepEqual(tree(), before);
    const script =
      "const {runTick} = await import(process.argv[1]); process.stdout.write(JSON.stringify(runTick(JSON.parse(process.argv[2]), JSON.parse(process.argv[3]))));";
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script,
        new URL("./entry.ts", import.meta.url).href,
        JSON.stringify(args),
        JSON.stringify(box.env),
      ],
      { cwd: box.cwd, env: box.env.env, encoding: "utf8" },
    );
    assert.equal(child.status, 0);
    assert.equal(child.stdout, JSON.stringify(result));
    assert.equal(child.stderr, "");
    assert.deepEqual(tree(), before);
    const dir = ledgerCacheDir(box.env.env);
    assert.equal(dir !== undefined && existsSync(dir) ? readdirSync(dir).length : 0, 0);
  } finally {
    box.cleanup();
  }
});

void test("tick does not persist archive cache when a later check defers", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": usage(UNWEIGHED),
  });
  try {
    const result = withFutureNow(10_000, () => runTick(["--snapshot", "s.json", ...NOW], box.env));
    assert.deepEqual(result, {
      status: "defer",
      reason: "tier runs need Python",
    });
    const dir = ledgerCacheDir(box.env.env);
    assert.equal(dir !== undefined && existsSync(dir) ? readdirSync(dir).length : 0, 0);
  } finally {
    box.cleanup();
  }
});

void test("tick does not persist a just-written archive under the default clock", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": "",
  });
  try {
    const result = runTick(["--snapshot", "s.json", ...NOW], box.env);
    assert.equal(result.status, "handled");
    const dir = ledgerCacheDir(box.env.env);
    assert.equal(dir !== undefined && existsSync(dir) ? readdirSync(dir).length : 0, 0);
  } finally {
    box.cleanup();
  }
});

void test("tick with AO_LEDGER_CACHE=0 writes no cache file", () => {
  const box = makeSandbox({
    "ledger.jsonl.archive-0000000000000001": usage({ service_tier: "default" }),
    "ledger.jsonl": "",
  });
  try {
    const result = withFutureNow(10_000, () =>
      runTick(["--snapshot", "s.json", ...NOW], {
        ...box.env,
        env: { ...box.env.env, AO_LEDGER_CACHE: "0" },
      }),
    );
    assert.equal(result.status, "handled");
    const dir = ledgerCacheDir(box.env.env);
    assert.equal(dir !== undefined && existsSync(dir) ? readdirSync(dir).length : 0, 0);
  } finally {
    box.cleanup();
  }
});
