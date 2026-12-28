// Verifies that twin replay holds `replay.lock.sqlite` (S_replay = 1) while running, releases it
// even on cleanup failure, skips creating the lazy `again` copy when no call diverges, materializes
// `again` upfront in `--chain` mode, and catches in-place writes to hardlinked archives.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { tryLock } from "../../scratch-dir.ts";
import { bwrapWorks } from "./box.ts";
import { replay } from "./replay.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
const CLASSIFY = [
  "classify",
  "--size",
  "1",
  "--uncertainty",
  "1",
  "--deps",
  "1",
  "--consequences",
  "1",
  "--verification",
  "1",
  "--coordination",
  "1",
];

void test("replay holds replay.lock.sqlite while running and skips creating again on equal calls", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-slot-"));
  const slotDir = join(top, "slots");
  mkdirSync(slotDir, { mode: 0o700 });
  const lockPath = join(slotDir, "replay.lock.sqlite");
  const saved = {
    ci: process.env["CI"],
    dir: process.env["AO_VERIFY_SLOT_DIR"],
    bypass: process.env["AO_VERIFY_SLOT"],
  };
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    process.env["CI"] = "";
    process.env["AO_VERIFY_SLOT_DIR"] = slotDir;
    Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
    let sawLockHeld = false;
    let sawAgainAbsent = false;
    const rows = replay([{ argv: CLASSIFY, cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch: ORCH,
      progress: () => {
        sawLockHeld = existsSync(lockPath) && tryLock(lockPath, false) === undefined;
        const [entry] = readdirSync(scratch);
        sawAgainAbsent = entry !== undefined && !existsSync(join(scratch, entry, "again"));
      },
    });
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(sawLockHeld, true, "replay.lock.sqlite must be held during replay");
    assert.equal(sawAgainAbsent, true, "again copy must not be created when no call diverges");
    const released = tryLock(lockPath, false);
    assert.notEqual(released, undefined, "replay.lock.sqlite must be released after replay");
    released?.close();
  } finally {
    for (const [key, value] of [
      ["CI", saved.ci],
      ["AO_VERIFY_SLOT_DIR", saved.dir],
      ["AO_VERIFY_SLOT", saved.bypass],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(top, { recursive: true, force: true });
  }
});

void test("in-place mutation of a hardlinked archive by Python is reported as diverged", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-archive-mut-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    writeFileSync(join(real.config, "ledger.jsonl.archive-2026122800000001"), '{"a":1}\n');
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    const orch = join(top, "mut.py");
    const engine = join(top, "noop.mjs");
    writeFileSync(
      orch,
      `import os, sys
if sys.argv[1:] == ["touch", "--now"]:
    sys.exit("error: unrecognized arguments: --now")
p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl.archive-2026122800000001")
with open(p, "a") as f:
    f.write('{"b":2}\\n')
print("ok")
`,
    );
    writeFileSync(
      engine,
      'process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:"ok\\n",stderr:""}));',
    );
    const rows = replay([{ argv: ["touch"], cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch,
      engine: [process.execPath, engine],
    });
    assert.equal(rows[0]?.verdict, "diverged", "shared archive mutation must not pass as equal");
    assert.equal(
      rows[0].differences.some(
        (d) => d.where === "tree" && d.path === "config/ledger.jsonl.archive-2026122800000001",
      ),
      true,
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("chain mode materializes again upfront for pre-call parity", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-again-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    let sawAgainExists = false;
    replay([{ argv: CLASSIFY, cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch: ORCH,
      chain: true,
      progress: () => {
        const [entry] = readdirSync(scratch);
        sawAgainExists = entry !== undefined && existsSync(join(scratch, entry, "again"));
      },
    });
    assert.equal(sawAgainExists, true, "--chain must materialize again upfront");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("cleanup failure releases replay.lock.sqlite", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-cleanup-err-"));
  const slotDir = join(top, "slots");
  mkdirSync(slotDir, { mode: 0o700 });
  const lockPath = join(slotDir, "replay.lock.sqlite");
  const saved = {
    ci: process.env["CI"],
    dir: process.env["AO_VERIFY_SLOT_DIR"],
    bypass: process.env["AO_VERIFY_SLOT"],
  };
  let lockedDir = "";
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    process.env["CI"] = "";
    process.env["AO_VERIFY_SLOT_DIR"] = slotDir;
    Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
    try {
      replay([{ argv: CLASSIFY, cwd: work }], {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch: ORCH,
        progress: () => {
          const [entry] = readdirSync(scratch);
          if (entry !== undefined) {
            lockedDir = join(scratch, entry, "python", "config");
            chmodSync(lockedDir, 0o555);
          }
        },
      });
    } catch {
      // Expected cleanup failure when python/config is read-only.
    }
    const released = tryLock(lockPath, false);
    assert.notEqual(
      released,
      undefined,
      "replay.lock.sqlite must be released even if rmSync fails",
    );
    released?.close();
  } finally {
    if (lockedDir !== "" && existsSync(lockedDir)) chmodSync(lockedDir, 0o700);
    for (const [key, value] of [
      ["CI", saved.ci],
      ["AO_VERIFY_SLOT_DIR", saved.dir],
      ["AO_VERIFY_SLOT", saved.bypass],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(top, { recursive: true, force: true });
  }
});
