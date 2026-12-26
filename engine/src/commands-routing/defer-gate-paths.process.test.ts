// Differential path & symlink sweep for plain `orch.py defer` (#2024 F1, #618 comment 8082749628).
// Tests blank/whitespace `--assets`/`--ledger`, spaced non-blank paths, symlink repoint during lock wait,
// and symlink unchanged during rotation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  gatesLockPath,
  nodeLocks,
  nodeStateFiles,
  recordGate,
  type GatePorts,
} from "../commands/entry.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { parseGateStamp } from "./defer-gate-ports.ts";
import { runDefer } from "./entry.ts";

const root = join(import.meta.dirname, "../../..");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const BASE = [
  "--ref",
  "PR-1",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--now",
  NOW,
];
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";

const listing = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "defer-paths-"));
  const [home, xdg, work] = [join(base, "home"), join(base, "state"), join(base, "work")];
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(cfg, "assets.yaml");
  writeFileSync(assetsPath, ASSETS);
  return { base, home, xdg, work, cfg, assetsPath };
}
type Box = ReturnType<typeof sandbox>;

const runPy = (box: Box, extra: readonly string[]) =>
  spawnSync("python3", [orch, "defer", ...BASE, ...extra], {
    cwd: box.work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });

function runTs(box: Box, extra: readonly string[]): ReturnType<typeof runDefer> {
  const env = {
    cwd: box.work,
    assetsPath: box.assetsPath,
    repoRoot: box.work,
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
    },
  };
  resetWrite();
  try {
    const res = runDefer([...BASE, ...extra], env);
    if (res.kind === "defer") assert.equal(writeGuard(["defer", ...BASE, ...extra]), undefined);
    return res;
  } finally {
    resetWrite();
  }
}

const blanks: readonly [string, string][] = [
  ["empty", ""],
  ["spaces", "  "],
  ["tab-newline", "\t\n"],
  ["ascii-ctrl-ws", "\x1c\x1d\x1e\x1f"],
  ["mixed-ctrl-nbsp", "\x1c\u00a0"],
  ["unicode-nel", "\x85"],
  ["unicode-nbsp", "\u00a0"],
  ["unicode-fullwidth", "\u3000"],
];

for (const flag of ["--assets", "--ledger"] as const) {
  for (const [label, value] of blanks) {
    await test(`${flag} ${label} matches Python exit 1 or defers with zero writes`, () => {
      const [pyBox, tsBox] = [sandbox(), sandbox()];
      try {
        const pyBefore = [listing(pyBox.home), listing(pyBox.work)];
        const expected = runPy(pyBox, [flag, value]);
        assert.equal(expected.status, 1, expected.stdout + expected.stderr);
        assert.deepEqual([listing(pyBox.home), listing(pyBox.work)], pyBefore);

        const tsBefore = [listing(tsBox.home), listing(tsBox.work)];
        const actual = runTs(tsBox, [flag, value]);
        assert.deepEqual([listing(tsBox.home), listing(tsBox.work)], tsBefore);
        if (actual.kind === "defer") {
          return;
        }
        assert.equal(actual.exitCode, expected.status);
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
      } finally {
        rmSync(pyBox.base, { recursive: true, force: true });
        rmSync(tsBox.base, { recursive: true, force: true });
      }
    });
  }
}

const spacedPaths: readonly [string, "--assets" | "--ledger", string][] = [
  ["assets surrounding spaces", "--assets", "  custom.yaml  "],
  ["assets inner space", "--assets", "my dir/a.yaml"],
  ["ledger surrounding spaces", "--ledger", "  my.jsonl  "],
  ["ledger inner space", "--ledger", "my dir/l.jsonl"],
  ["assets bom is not blank", "--assets", "\ufeff"],
  ["ledger bom is not blank", "--ledger", "\ufeff"],
];

for (const [label, flag, value] of spacedPaths) {
  await test(`${label} is used as given and matches Python`, () => {
    const [pyBox, tsBox] = [sandbox(), sandbox()];
    try {
      const expected = runPy(pyBox, [flag, value]);
      const actual = runTs(tsBox, [flag, value]);
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.deepEqual(listing(tsBox.work), listing(pyBox.work));
    } finally {
      rmSync(pyBox.base, { recursive: true, force: true });
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("--ledger symlink repointed while waiting for lock matches Python (writes old target A)", () => {
  const [pyBox, tsBox] = [sandbox(), sandbox()];
  const setup = (box: Box) => {
    const [dirA, dirB] = [join(box.base, "a"), join(box.base, "b")];
    mkdirSync(dirA);
    mkdirSync(dirB);
    const [targetA, targetB, link] = [
      join(dirA, "ledger.jsonl"),
      join(dirB, "ledger.jsonl"),
      join(box.work, "ledger.jsonl"),
    ];
    writeFileSync(targetA, "");
    writeFileSync(targetB, "");
    symlinkSync(targetA, link);
    return { targetA, targetB, link };
  };
  try {
    const py = setup(pyBox);
    const pyScript = `
import contextlib, os, sys
from types import SimpleNamespace
sys.path.insert(0, ${JSON.stringify(join(root, "skills/agent-orchestration/scripts"))})
import orch_core as core, orch_gate_state as gs
from datetime import datetime, timezone
assets, link, target_b = sys.argv[1], sys.argv[2], sys.argv[3]
orig_lock = core._sqlite_lock
@contextlib.contextmanager
def repointing_lock(path):
    os.unlink(link)
    os.symlink(target_b, link)
    with orig_lock(path):
        yield
core._sqlite_lock = repointing_lock
args = SimpleNamespace(assets=assets, ledger=link, ref="PR-7", now=None)
gs._Gate(core, args, "defer", repo="demo", now=datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc))._record("usable-selection")
`;
    const pyRun = spawnSync("python3", ["-c", pyScript, pyBox.assetsPath, py.link, py.targetB], {
      cwd: pyBox.work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: pyBox.home,
        XDG_STATE_HOME: pyBox.xdg,
        AO_HOST_ID: "test-host",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    assert.equal(pyRun.status, 0, pyRun.stdout + pyRun.stderr);

    const ts = setup(tsBox);
    const files = nodeStateFiles(tsBox.work);
    const realLocks = nodeLocks({ sleep: () => undefined });
    const rows: Record<string, string>[] = [];
    const notes: string[] = [];
    let tries = 0;
    let repointed = false;
    let time = 0;
    const lockA = gatesLockPath(`${ts.targetA}.gates.json`);
    const ports: GatePorts = {
      files,
      locks: {
        lock: (path, work) => realLocks.lock(path, work),
        tryLock<T>(path: string, work: () => T) {
          if (path === lockA && tries === 0) {
            tries += 1;
            // Repoint while waiting for targetA's lock; parity with orch_gate_state.py:68-93 keeps targetA.
            unlinkSync(ts.link);
            symlinkSync(ts.targetB, ts.link);
            repointed = true;
            return undefined;
          }
          return realLocks.tryLock(path, work);
        },
      },
      clock: {
        monotonic: () => time,
        sleep: (s) => {
          time += s;
        },
      },
      ledger: ts.link,
      append: (row) => rows.push(row),
      print: (line) => notes.push(line),
    };
    const stamp = parseGateStamp(NOW);
    recordGate(
      ports,
      {
        gate: "defer",
        label: "PR-7",
        repo: () => "demo",
        now: () => stamp,
        inputs: () => null,
        inputDigest: "0".repeat(64),
        retryAfter: null,
        grants: new Map(),
      },
      { reason: "usable-selection" },
    );
    assert.equal(repointed, true);
    assert.deepEqual(notes, []);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      [existsSync(`${ts.targetA}.gates.json`), existsSync(`${ts.targetB}.gates.json`)],
      [existsSync(`${py.targetA}.gates.json`), existsSync(`${py.targetB}.gates.json`)],
    );
    assert.equal(existsSync(`${ts.targetA}.gates.json`), true, "Python writes old target A");
    assert.equal(existsSync(`${ts.targetB}.gates.json`), false, "Python leaves new target B empty");
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("--ledger symlink unchanged while target rotates in place writes to same target", () => {
  const box = sandbox();
  try {
    const dir = join(box.base, "real");
    mkdirSync(dir);
    const [target, dirLink] = [join(dir, "ledger.jsonl"), join(box.work, "linked-dir")];
    writeFileSync(target, "");
    symlinkSync(dir, dirLink);
    // Rotate the target ledger in place before the call runs.
    renameSync(target, join(dir, "ledger.archive-1.jsonl"));
    writeFileSync(target, "");
    const actual = runTs(box, ["--ledger", join(dirLink, "ledger.jsonl")]);
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 5);
    assert.equal(existsSync(`${target}.gates.json`), true);
    assert.equal(existsSync(target), true);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});
