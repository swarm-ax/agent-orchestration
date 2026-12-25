import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { appendRow } from "../assets/failure-ledger.ts";
import { runOpsCommand } from "../ops/entry.ts";
import { reviewWriter } from "../review/review-append.ts";
import { runLogMutation } from "./log.ts";

const root = join(import.meta.dirname, "../../../..");
const bridge = join(root, "engine/bridge.py");
const skillVersion = "0.145.0";
const WHEN = ["--now", "2026-01-01T00:00:00+00:00"];
const USAGE_ASSETS = "preferences:\n  ledger:\n    usage_enabled: true\n";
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

function makeBox(prefix: string) {
  const base = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { base, home, work, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function envOf(home: string, assets: string, extra: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: undefined,
    XDG_STATE_HOME: undefined,
    ...extra,
  };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

await test("D1: manual usage on already-recorded run_key creates host-id, lock, and 0700 dir matching Python", () => {
  const tsBox = makeBox("d1-ts-");
  const pyBox = makeBox("d1-py-");
  try {
    const args = ["--from", "manual", "--run-id", "dup-1", "--role", "reviewer", ...WHEN];
    for (const box of [tsBox, pyBox]) {
      mkdirSync(join(box.home, ".config/agent-orchestration"), { recursive: true });
      writeFileSync(join(box.home, ".config/agent-orchestration/assets.yaml"), USAGE_ASSETS);
      const assets = join(box.home, ".config/agent-orchestration/assets.yaml");
      const first = runOpsCommand("usage", args, { cwd: box.work, env: envOf(box.home, assets) });
      assert.equal(first.status, "handled");
      assert.equal(first.exitCode, 0);
      rmSync(join(box.home, ".local"), { recursive: true, force: true });
    }
    const tsAssets = join(tsBox.home, ".config/agent-orchestration/assets.yaml");
    const pyAssets = join(pyBox.home, ".config/agent-orchestration/assets.yaml");
    const tsRes = runOpsCommand("usage", args, {
      cwd: tsBox.work,
      env: envOf(tsBox.home, tsAssets),
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 0);
    const pyRes = spawnSync("python3", ["-I", bridge, "--cli", "usage", ...args], {
      cwd: pyBox.work,
      env: envOf(pyBox.home, pyAssets),
      encoding: "utf8",
    });
    assert.equal(pyRes.status, 0, pyRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout);
    const tsState = join(tsBox.home, ".local/state/agent-orchestration");
    const pyState = join(pyBox.home, ".local/state/agent-orchestration");
    assert.deepEqual(readdirSync(tsState).sort(), readdirSync(pyState).sort());
    assert.equal(lstatSync(tsState).mode & 0o7777, lstatSync(pyState).mode & 0o7777);
    assert.equal(
      lstatSync(join(tsState, "host-id")).mode & 0o7777,
      lstatSync(join(pyState, "host-id")).mode & 0o7777,
    );
  } finally {
    tsBox.cleanup();
    pyBox.cleanup();
  }
});

await test("D3: failure appendRow early-return on duplicate creates host-id and lock matching Python commit", () => {
  const box = makeBox("d3-");
  try {
    const ledger = join(box.home, "ledger.jsonl");
    const row = {
      ts: "2026-01-01T00:00:00+00:00",
      event: "friction",
      repo: "demo",
      ref: "item-1",
      error_hash: "abc",
      note: "dup",
    };
    writeFileSync(ledger, JSON.stringify(row) + "\n");
    const assets = join(box.home, "assets.yaml");
    appendRow(
      ledger,
      row,
      { cwd: box.work, assetsPath: assets, env: envOf(box.home, assets), skillVersion },
      2 * 1024 * 1024,
      true,
    );
    const state = join(box.home, ".local/state/agent-orchestration");
    assert.deepEqual(readdirSync(state).sort(), ["host-id", "host-id.lock"]);
  } finally {
    box.cleanup();
  }
});

await test("reviewWriter Held path creates host-id and lock matching Python commit", () => {
  const box = makeBox("rv-held-");
  try {
    const ledger = join(box.home, "newdir/ledger.jsonl");
    const assets = { map: new Map(), text: "" };
    const env = envOf(box.home, join(box.home, "assets.yaml"));
    const write = reviewWriter(ledger, assets, { env, skillVersion });
    const held = write(
      { event: "self-review", repo: "demo", ref: "item-1", run_id: "s1", result: "clean" },
      () => "hold: snapshot changed",
    );
    assert.equal(held, "hold: snapshot changed");
    assert.equal(existsSync(join(box.home, "newdir")), true);
    assert.deepEqual(readdirSync(join(box.home, ".local/state/agent-orchestration")).sort(), [
      "host-id",
      "host-id.lock",
    ]);
  } finally {
    box.cleanup();
  }
});

await test("D2: base-dir matrix defers on .., relative, empty, and // in HOME or XDG_STATE_HOME", () => {
  const box = makeBox("d2-");
  try {
    const real = join(box.base, "real/sub");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, join(box.base, "link"));
    const dotdot = `${join(box.base, "link")}/..`;
    const cases: [string, Record<string, string | undefined>][] = [
      ["HOME with ..", { HOME: dotdot, XDG_STATE_HOME: undefined }],
      ["HOME empty", { HOME: "", XDG_STATE_HOME: undefined }],
      ["HOME relative", { HOME: "rel", XDG_STATE_HOME: undefined }],
      ["HOME leading //", { HOME: `/${box.home}`, XDG_STATE_HOME: undefined }],
      ["XDG with ..", { HOME: box.home, XDG_STATE_HOME: dotdot }],
      ["XDG relative", { HOME: box.home, XDG_STATE_HOME: "rel" }],
      ["XDG leading //", { HOME: box.home, XDG_STATE_HOME: `/${box.home}` }],
    ];
    for (const [name, extra] of cases) {
      const assets = join(box.home, "newdir/assets.yaml");
      const res = runLogMutation(SEL, {
        cwd: box.work,
        assetsPath: assets,
        env: envOf(box.home, assets, extra),
        skillVersion,
      });
      assert.equal(res.status, "defer", name);
      assert.equal(existsSync(join(box.home, "newdir")), false, name);
      assert.equal(existsSync(join(box.base, "real/agent-orchestration")), false, name);
      assert.equal(existsSync(join(box.base, "agent-orchestration")), false, name);
    }
  } finally {
    box.cleanup();
  }
});
