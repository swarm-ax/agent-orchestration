// Red differential tests for #2086 review round 1: F1 (--assets file/.), F2 (omitted vs empty
// --implementer), and F3 (stamp validation before saveArchiveCache on uncached archive segments).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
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
  const base = mkdtempSync(join(tmpdir(), "defer-r1-"));
  const [home, xdg, work] = [join(base, "home"), join(base, "state"), join(base, "work")];
  for (const d of [home, xdg, work]) mkdirSync(d, { recursive: true });
  const assetsPath = join(work, "custom.yaml");
  writeFileSync(assetsPath, ASSETS);
  return { base, home, xdg, work, assetsPath };
}
type Box = ReturnType<typeof sandbox>;

const runPy = (box: Box, args: readonly string[]) =>
  spawnSync("python3", [orch, "defer", ...args], {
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

function runTs(box: Box, args: readonly string[]) {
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
    const res = runDefer([...args], env);
    if (res.kind === "defer") assert.equal(writeGuard(["defer", ...args]), undefined);
    return res;
  } finally {
    resetWrite();
  }
}

await test("F1: --assets custom.yaml/. matches Python rc 1 or defers with zero writes", () => {
  const [pyBox, tsBox] = [sandbox(), sandbox()];
  try {
    const args = [...BASE, "--assets", "custom.yaml/."];
    const py = runPy(pyBox, args);
    assert.equal(py.status, 1, py.stdout + py.stderr);
    const before = listing(tsBox.work);
    const ts = runTs(tsBox, args);
    assert.deepEqual(listing(tsBox.work), before);
    if (ts.kind === "handled") {
      assert.equal(ts.exitCode, py.status);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
    }
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

for (const [label, flag, value] of [
  ["--assets trailing /", "--assets", "custom.yaml/"],
  ["--assets dot", "--assets", "."],
  ["--ledger trailing /.", "--ledger", "l.jsonl/."],
  ["--ledger trailing /", "--ledger", "l.jsonl/"],
  ["--ledger dot", "--ledger", "."],
  ["--ledger ..", "--ledger", "sub/.."],
] as const) {
  await test(`F1 sweep: ${label} defers cleanly before any write`, () => {
    const tsBox = sandbox();
    try {
      const before = [listing(tsBox.work), listing(tsBox.xdg)];
      const ts = runTs(tsBox, [...BASE, flag, value]);
      assert.equal(ts.kind, "defer", JSON.stringify(ts));
      assert.deepEqual([listing(tsBox.work), listing(tsBox.xdg)], before);
    } finally {
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("F2: omitted --implementer then empty --implementer records two rows or defers", () => {
  const [pyBox, tsBox] = [sandbox(), sandbox()];
  try {
    const py1 = runPy(pyBox, BASE);
    const py2 = runPy(pyBox, [...BASE, "--implementer", ""]);
    assert.equal(py1.status, 5, py1.stdout + py1.stderr);
    assert.equal(py2.status, 5, py2.stdout + py2.stderr);
    const pyRows = listing(pyBox.work).includes("ledger.jsonl")
      ? spawnSync(
          "python3",
          [
            "-c",
            `import sys; print(len(open(sys.argv[1]).read().splitlines()))`,
            join(pyBox.work, "ledger.jsonl"),
          ],
          { encoding: "utf8" },
        ).stdout.trim()
      : "0";
    assert.equal(pyRows, "2");

    const ts1 = runTs(tsBox, BASE);
    assert.equal(ts1.kind, "handled", JSON.stringify(ts1));
    assert.equal(ts1.exitCode, 5);
    const ts2 = runTs(tsBox, [...BASE, "--implementer", ""]);
    if (ts2.kind === "handled") {
      const tsRows = spawnSync(
        "python3",
        [
          "-c",
          `import sys; print(len(open(sys.argv[1]).read().splitlines()))`,
          join(tsBox.work, "ledger.jsonl"),
        ],
        { encoding: "utf8" },
      ).stdout.trim();
      assert.equal(tsRows, "2", "omitted and empty --implementer must not collapse into one row");
    }
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("F3: uncached archive segment with --now 2500-01-01T00:00:00Z writes nothing before defer", async () => {
  const tsBox = sandbox();
  try {
    const archive = JSON.stringify({
      event: "complete",
      role: "implementer",
      provider: "codex",
      model: "gpt-6-2-sol",
      complexity: "standard",
      risk: "low",
      outcome: "ok",
      ts: "2026-12-01T00:00:00+00:00",
    });
    const archivePath = join(tsBox.work, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archivePath, `${archive}\n`);
    writeFileSync(join(tsBox.work, "ledger.jsonl"), "");
    // Wait until archive ctime/mtime pass ledger-cache's 2s racy-stat window so caching would run.
    const st = statSync(archivePath, { bigint: true });
    const latest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    while (BigInt(Date.now()) * 1_000_000n - latest <= 2_100_000_000n) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const before = listing(tsBox.base);
    const args = [
      "--ref",
      "PR-1",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--now",
      "2500-01-01T00:00:00Z",
    ];
    const ts = runTs(tsBox, args);
    assert.equal(ts.kind, "defer", JSON.stringify(ts));
    assert.deepEqual(listing(tsBox.base), before);
  } finally {
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});
