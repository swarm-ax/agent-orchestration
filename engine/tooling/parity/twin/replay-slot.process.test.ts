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

void test("both sides writing on first divergence without again keeps conservative diverged verdict", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-first-mut-"));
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
    const orch = join(top, "note.py");
    const engine = join(top, "note.mjs");
    writeFileSync(
      orch,
      `import os, sys, time
if sys.argv[1:] == ["note", "--now"]:
    sys.exit("error: unrecognized arguments: --now")
with open(os.path.expanduser("~/.config/agent-orchestration/notes.jsonl"), "a") as f:
    f.write("py\\n")
digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
print("%.*f" % (digits, time.time()))
`,
    );
    writeFileSync(
      engine,
      `import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
appendFileSync(join(homedir(), ".config/agent-orchestration/notes.jsonl"), "py\\n");
process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:(Date.now()/1000).toFixed(6)+"\\n",stderr:""}));
`,
    );
    const rows = replay([{ argv: ["note"], cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch,
      engine: [process.execPath, engine],
    });
    assert.equal(rows[0]?.reran, false);
    assert.equal(rows[0].verdict, "diverged");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("normal mode retries from real state even after an earlier equal mutating call", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-second-mut-"));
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
    const orch = join(top, "note2.py");
    const engine = join(top, "note2.mjs");
    writeFileSync(
      orch,
      `import os, sys, time
if sys.argv[1:] in (["seed", "--now"], ["note", "--now"]):
    sys.exit("error: unrecognized arguments: --now")
with open(os.path.expanduser("~/.config/agent-orchestration/notes.jsonl"), "a") as f:
    f.write(sys.argv[1] + "\\n")
if sys.argv[1] == "seed":
    print("seeded")
else:
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print("%.*f" % (digits, time.time()))
`,
    );
    writeFileSync(
      engine,
      `import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const [cmd] = JSON.parse(process.argv[2]);
appendFileSync(join(homedir(), ".config/agent-orchestration/notes.jsonl"), cmd + "\\n");
const out = cmd === "seed" ? "seeded\\n" : (Date.now()/1000).toFixed(6)+"\\n";
process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:out,stderr:""}));
`,
    );
    const rows = replay(
      [
        { argv: ["seed"], cwd: work },
        { argv: ["note"], cwd: work },
      ],
      {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch,
        engine: [process.execPath, engine],
      },
    );
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(rows[1]?.reran, true);
    assert.equal(rows[1].verdict, "not reproducible");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("external edits to real config between calls never leak into retry", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-host-edit-"));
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
    const orch = join(top, "note3.py");
    const engine = join(top, "note3.mjs");
    writeFileSync(
      orch,
      `import os, sys, time
if sys.argv[1:] in (["seed", "--now"], ["note", "--now"]):
    sys.exit("error: unrecognized arguments: --now")
with open(os.path.expanduser("~/.config/agent-orchestration/notes.jsonl"), "a") as f:
    f.write(sys.argv[1] + "\\n")
if sys.argv[1] == "seed":
    print("seeded")
else:
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print("%.*f" % (digits, time.time()))
`,
    );
    writeFileSync(
      engine,
      `import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const [cmd] = JSON.parse(process.argv[2]);
appendFileSync(join(homedir(), ".config/agent-orchestration/notes.jsonl"), cmd + "\\n");
const out = cmd === "seed" ? "seeded\\n" : (Date.now()/1000).toFixed(6)+"\\n";
process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:out,stderr:""}));
`,
    );
    const rows = replay(
      [
        { argv: ["seed"], cwd: work },
        { argv: ["note"], cwd: work },
      ],
      {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch,
        engine: [process.execPath, engine],
        progress: (done) => {
          if (done === 1) writeFileSync(join(real.config, "external.txt"), "host-edit\n");
        },
      },
    );
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(rows[1]?.reran, true);
    assert.equal(rows[1].verdict, "not reproducible");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("bilateral replace then ensureAgain then in-place Python write does not mutate again", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-again-isolated-"));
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
    const orch = join(top, "iso.py");
    const engine = join(top, "iso.mjs");
    writeFileSync(
      orch,
      `import os, sys, time
if sys.argv[1:] in (["replace", "--now"], ["write", "--now"]):
    sys.exit("error: unrecognized arguments: --now")
p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl.archive-2026122800000001")
if sys.argv[1] == "replace":
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        f.write('{"a":2}\\n')
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
    print("ok")
else:
    with open(p, "a") as f:
        f.write('{"a":3}\\n')
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print("%.*f" % (digits, time.time()))
`,
    );
    writeFileSync(
      engine,
      `import { appendFileSync, chmodSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const [cmd] = JSON.parse(process.argv[2]);
const p = join(homedir(), ".config/agent-orchestration/ledger.jsonl.archive-2026122800000001");
if (cmd === "replace") {
  const tmp = p + ".tmp";
  writeFileSync(tmp, '{"a":2}\\n');
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:"ok\\n",stderr:""}));
} else {
  appendFileSync(p, '{"a":3}\\n');
  process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:(Date.now()/1000).toFixed(6)+"\\n",stderr:""}));
}
`,
    );
    const rows = replay(
      [
        { argv: ["replace"], cwd: work },
        { argv: ["write"], cwd: work },
      ],
      {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch,
        engine: [process.execPath, engine],
      },
    );
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(rows[1]?.reran, true);
    assert.equal(rows[1].verdict, "not reproducible");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
