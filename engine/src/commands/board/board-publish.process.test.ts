import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runOrchPython } from "../../../tooling/python-oracle-worker.ts";
import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

const NOW = "2026-03-04T05:06:07+00:00";
const SIDECARS = ["", "-journal", "-wal", "-shm"] as const;
const LOCK_BASES = [
  ".tick.json.lock.sqlite",
  ".items.lock.sqlite",
  ".board-nudges.json.lock.sqlite",
  ".skill-versions.json.lock.sqlite",
] as const;
const LEGACY_LOCKS = [".board-nudges.json.lock", ".skill-versions.json.lock"] as const;
const FORGE_LOCKS = [
  ".forge-states.json",
  ".forge-states.json.lock",
  ...SIDECARS.map((suffix) => ".forge-states.json.lock.sqlite" + suffix),
] as const;

function makeBox() {
  const box = mkdtempSync(join(tmpdir(), "board-publish-"));
  const pdir = join(box, "plans");
  mkdirSync(pdir);
  writeFileSync(join(pdir, "p.md"), plan([row("p1", "running", "#12")], "Owner thread: owner-1"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: box,
    XDG_CONFIG_HOME: join(box, ".config"),
    LANG: "C.UTF-8",
  };
  const cfgDir = join(box, ".config", "agent-orchestration");
  mkdirSync(cfgDir, { recursive: true });
  const assets = join(cfgDir, "assets.yaml");
  writeFileSync(assets, "version: 1\n");
  return { box, pdir, assets, env };
}

for (const base of LOCK_BASES) {
  for (const suffix of SIDECARS) {
    const name = base + suffix;
    void test(`board --publish refuses protected ${name} in parity with Python`, () => {
      const { box, pdir, assets, env } = makeBox();
      try {
        const target = join(pdir, name);
        const args = ["--publish", target, "--plans-dir", pdir, "--now", NOW];
        const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
        const py = runOrchPython(["board", ...args], {
          cwd: box,
          input: "",
          env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
          timeoutMs: 30_000,
          isolated: false,
        });
        assert.equal(ts.status, "handled", JSON.stringify(ts));
        assert.equal(ts.exitCode, 1);
        assert.equal(py.status, 1);
        assert.equal(ts.stdout, py.stdout);
        assert.equal(ts.stderr, py.stderr);
        assert.equal(existsSync(target), false);
      } finally {
        rmSync(box, { recursive: true, force: true });
      }
    });
  }
}

for (const name of [...LEGACY_LOCKS, ...FORGE_LOCKS]) {
  void test(`board --publish refuses protected ${name}`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const target = join(pdir, name);
      const args = ["--publish", target, "--plans-dir", pdir, "--now", NOW];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.ok(
        ts.stdout.includes("restore plan access and pass a writable board --publish file"),
        ts.stdout,
      );
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board --publish writes indented JSON matching Python", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const tsTarget = join(box, "ts-board.md");
    const pyTarget = join(box, "py-board.md");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runOrchPython(["board", "--publish", pyTarget, ...baseArgs], {
      cwd: box,
      input: "",
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
      timeoutMs: 30_000,
      isolated: false,
    });
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
