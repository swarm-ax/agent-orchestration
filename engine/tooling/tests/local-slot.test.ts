import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { cgroupCpus, cgroupHeadroom, cgroupMemory, sharedCpus } from "../cgroup.ts";
import { acquireVerifySlot, verifySlotCount, withVerifySlot } from "../local-priority.ts";
import { scratchRoot } from "../scratch-root.ts";

const VARIABLES = [
  "CI",
  "AO_VERIFY_SLOT",
  "AO_VERIFY_SLOTS",
  "AO_NATIVE_BUILD_SLOTS",
  "AO_NATIVE_BUILD_MAX_LOAD",
  "AO_VERIFY_SLOT_DIR",
  "AO_VERIFY_SLOT_HELD",
  "AO_NATIVE_BUILD_SLOT_HELD",
  "AO_REPLAY_SLOT_HELD",
  "AO_VERIFY_MEM_MAX_RATIO",
  "AO_VERIFY_MEM_PSI_FULL",
  "XDG_RUNTIME_DIR",
  "HOME",
];
const quiet = { share: 0, full: 0 };
const noWait = {
  memory: () => ({ share: 0.79, full: 14.9 }),
  now: () => 0,
  sleep: () => {
    throw new Error("the slot must be free");
  },
};

function sandbox(t: TestContext, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(scratchRoot(), "local-slot-"));
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) Reflect.deleteProperty(process.env, name);
  const dir = join(root, "slots");
  Object.assign(process.env, {
    HOME: root,
    AO_VERIFY_SLOT_DIR: dir,
    AO_NATIVE_BUILD_SLOTS: "1",
    ...env,
  });
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (text: string) => lines.push(text) > 0);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir, lines };
}

function lock(dir: string, name: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, `${name}.lock.sqlite`));
  db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  return db;
}

/** Advances 1 s per sleep and frees `holder` once `wakes` sleeps have passed. */
function clock(holder: DatabaseSync, wakes: number) {
  const sleeps: number[] = [];
  return {
    sleeps,
    memory: () => quiet,
    now: () => sleeps.length * 1_000,
    sleep: (ms: number) => {
      sleeps.push(ms);
      if (sleeps.length === wakes) holder.close();
    },
  };
}

void test("the slot count is two fifths of the CPUs, with an override", (t) => {
  sandbox(t);
  const table = [
    [1, 1],
    [4, 1],
    [5, 2],
    [10, 4],
    [14, 5],
    [15, 6],
    [20, 8],
    [64, 8],
  ] as const;
  for (const [cpus, slots] of table) assert.equal(verifySlotCount(cpus), slots, `${cpus} CPUs`);
  process.env["AO_VERIFY_SLOTS"] = "7";
  assert.equal(verifySlotCount(20), 7);
  for (const bad of ["0", "-1", "two", "1.5"]) {
    process.env["AO_VERIFY_SLOTS"] = bad;
    assert.throws(() => acquireVerifySlot("verify", noWait), /AO_VERIFY_SLOTS must be a positive/u);
  }
});

void test("native-build validates its own override", (t) => {
  sandbox(t);
  for (const bad of ["0", "-1", "two", "1.5", "10000"]) {
    process.env["AO_NATIVE_BUILD_SLOTS"] = bad;
    assert.throws(
      () => acquireVerifySlot("native-build", noWait),
      /AO_NATIVE_BUILD_SLOTS must be a positive/u,
    );
  }
});

const unavailable = "host MemAvailable unavailable";
const nativeCases = [
  [24 * 2 ** 20, Infinity, false, ""],
  [24 * 2 ** 20 - 1, Infinity, false, "host MemAvailable below 24 GiB"],
  [0, Infinity, false, unavailable],
  [36 * 2 ** 20 - 1, Infinity, true, "host MemAvailable below 36 GiB for concurrent native builds"],
  [36 * 2 ** 20, Infinity, true, ""],
  [64 * 2 ** 20, 24 * 2 ** 30, false, ""],
  [64 * 2 ** 20, 24 * 2 ** 30 - 1, false, "less than 24 GiB left in the cgroup"],
  [64 * 2 ** 20, 36 * 2 ** 30 - 1, true, "less than 36 GiB left in the cgroup"],
] as const;

for (const [index, [memory, room, busyExtra, reason]] of nativeCases.entries())
  void test(
    `native-build host admission case ${index + 1}`,
    { skip: process.platform !== "linux" },
    (t) => {
      const { dir, lines } = sandbox(t, { AO_NATIVE_BUILD_SLOTS: "003" });
      mkdirSync(dir);
      const base = lock(dir, "native-build");
      // Simulate an older checkout occupying slot 0 and a live extra holder above a free slot.
      const extra = busyExtra ? lock(dir, "native-build-3") : undefined;
      t.after(() => {
        if (base.isOpen) base.close();
        extra?.close();
      });
      const host = reason === "" ? noWait : clock(base, 6);
      const readHostFile = () => (memory ? `MemAvailable: ${memory} kB` : "MemFree: 123 kB");
      const slot = acquireVerifySlot("native-build", {
        ...host,
        readHostFile,
        headroom: () => room,
      });
      try {
        assert.throws(
          () => lock(dir, reason === "" ? "native-build-1" : "native-build"),
          /database is locked/u,
        );
        if (reason === "") {
          assert.deepEqual(lines, []);
          acquireVerifySlot("verify", noWait).release();
          assert.equal(existsSync(join(dir, "slot-0.lock.sqlite")), false);
        } else {
          assert.equal(slot.waitedMs, 6_000);
          assert.equal(lines.length, 1);
          assert.equal(lines[0]?.includes(reason), true);
        }
      } finally {
        slot.release();
      }
    },
  );

void test("a held slot excludes others, stays empty on disk and is private", (t) => {
  const { dir } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  const slot = acquireVerifySlot("verify", noWait);
  assert.equal(process.env["AO_VERIFY_SLOT_HELD"], "1");
  assert.throws(() => lock(dir, "slot-0"), /database is locked/u);
  // SQLite keeps a zeroed journal header beside the empty database while the lock is held.
  assert.deepEqual(readdirSync(dir).toSorted(), [
    "slot-0.lock.sqlite",
    "slot-0.lock.sqlite-journal",
  ]);
  assert.equal(statSync(join(dir, "slot-0.lock.sqlite")).size, 0);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  slot.release();
  assert.equal(process.env["AO_VERIFY_SLOT_HELD"], undefined);
  assert.deepEqual(readdirSync(dir), ["slot-0.lock.sqlite"]);
  lock(dir, "slot-0").close();
});

void test("an existing pool of this user is made private, whatever the umask", (t) => {
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const { dir } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  mkdirSync(dir, { mode: 0o755 });
  writeFileSync(join(dir, "slot-0.lock.sqlite"), "", { mode: 0o644 });
  chmodSync(dir, 0o755);
  const slots = [acquireVerifySlot("verify", noWait), acquireVerifySlot("replay", noWait)];
  const modes = ["", ...readdirSync(dir).toSorted()].map((name) => [
    name,
    (statSync(join(dir, name)).mode & 0o777).toString(8),
  ]);
  for (const slot of slots) slot.release();
  assert.deepEqual(modes, [
    ["", "700"],
    ["replay.lock.sqlite", "600"],
    ["replay.lock.sqlite-journal", "600"],
    ["slot-0.lock.sqlite", "600"],
    ["slot-0.lock.sqlite-journal", "600"],
  ]);
});

void test("nested holders keep the slot until the last release", (t) => {
  const { dir } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  const outer = acquireVerifySlot("verify", noWait);
  const inner = acquireVerifySlot("verify", noWait);
  outer.release();
  outer.release();
  assert.throws(() => lock(dir, "slot-0"), /database is locked/u);
  inner.release();
  lock(dir, "slot-0").close();
});

void test("a child of a holder does not wait when every slot is taken", (t) => {
  const { dir } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  acquireVerifySlot("verify", noWait).release();
  const holders = [lock(dir, "slot-0"), lock(dir, "native-build")];
  process.env["AO_VERIFY_SLOT_HELD"] = "1";
  acquireVerifySlot("verify", noWait).release();
  assert.equal(process.env["AO_VERIFY_SLOT_HELD"], "1");
  assert.throws(() => acquireVerifySlot("native-build", noWait), /must be free/u);
  delete process.env["AO_VERIFY_SLOT_HELD"];
  process.env["AO_NATIVE_BUILD_SLOT_HELD"] = "1";
  acquireVerifySlot("native-build", noWait).release();
  acquireVerifySlot("verify", noWait).release();
  delete process.env["AO_NATIVE_BUILD_SLOT_HELD"];
  process.env["AO_REPLAY_SLOT_HELD"] = "1";
  acquireVerifySlot("verify", noWait).release();
  acquireVerifySlot("replay", noWait).release();
  assert.throws(() => acquireVerifySlot("native-build", noWait), /must be free/u);
  for (const holder of holders) holder.close();
});

for (const env of [{ CI: "true" }, { CI: "false" }, { AO_VERIFY_SLOT: "0" }])
  void test(`${JSON.stringify(env)} changes nothing`, async (t) => {
    const { root, lines } = sandbox(t, { ...env, AO_VERIFY_SLOTS: "bad" });
    const before = { ...process.env };
    await withVerifySlot("verify", () => assert.deepEqual({ ...process.env }, before));
    await withVerifySlot("native-build", () => assert.deepEqual({ ...process.env }, before));
    assert.deepEqual(readdirSync(root), []);
    assert.deepEqual(lines, []);
  });

const notices = [
  [
    "verify",
    "slot-0",
    "[verify-slot] waiting for a free verification slot (1 of 1 busy); set AO_VERIFY_SLOTS=N or AO_VERIFY_SLOT=0 to override; 1 waiting\n",
  ],
  [
    "native-build",
    "native-build",
    "[verify-slot] waiting for the native-build slot (1 of 1 busy); set AO_VERIFY_SLOT=0 to override; 1 waiting\n",
  ],
  [
    "replay",
    "replay",
    "[verify-slot] waiting for the replay slot (1 of 1 busy); set AO_VERIFY_SLOT=0 to override; 1 waiting\n",
  ],
] as const;
for (const [kind, file, message] of notices)
  void test(`${kind} waits, reports the wait once after 5 s and returns it`, (t) => {
    const { dir, lines } = sandbox(t, { AO_VERIFY_SLOTS: kind === "verify" ? "1" : "3" });
    acquireVerifySlot(kind, noWait).release();
    const early = clock(lock(dir, file), 5);
    const first = acquireVerifySlot(kind, early);
    assert.equal(first.waitedMs, 5_000);
    first.release();
    assert.equal(lines.length, 0);
    const late = clock(lock(dir, file), 6);
    const second = acquireVerifySlot(kind, late);
    assert.equal(second.waitedMs, 6_000);
    second.release();
    assert.deepEqual(
      lines.map((line) => line.replace(/; holders: [^\n]+/u, "")),
      [message],
    );
    for (const ms of [...early.sleeps, ...late.sleeps]) assert.ok(ms >= 150 && ms <= 350);
  });

const GiB = 2 ** 30;
const memoryFiles = (limit: string, current: number, stat: string, full = "0.00") => ({
  "memory.max": `${limit}\n`,
  "memory.current": `${current}\n`,
  "memory.stat": stat,
  "memory.pressure": `some avg10=99.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`,
});
const statText = (stat: Record<string, number>) =>
  Object.entries(stat)
    .map(([name, bytes]) => `${name} ${Math.round(bytes)}\n`)
    .join("");
const LIMIT = String(48 * GiB);
// Three states of one 48 GiB cgroup: a cache-heavy one as the kernel reported it, and a normal one
// and one during OOM kills rebuilt from their recorded totals.
const samples = [
  [
    60.2,
    51_537_776_640,
    {
      file: 30_184_337_408,
      shmem: 16_630_411_264,
      inactive_file: 13_088_825_344,
      active_file: 465_117_184,
      slab_reclaimable: 6_949_822_856,
    },
  ],
  [
    66.3,
    (31.82 + 3 + 0.87) * GiB,
    { file: 15.12 * GiB, shmem: 11.25 * GiB, inactive_file: 3 * GiB, active_file: 0.87 * GiB },
  ],
  [
    85.6,
    (41.1 + 3) * GiB,
    {
      file: 34.5 * GiB,
      shmem: 31.5 * GiB,
      inactive_file: 3.5 * GiB,
      file_dirty: 0.4 * GiB,
      file_writeback: 0.1 * GiB,
    },
  ],
] as const;

function levelIn(root: string, name: string, files: Record<string, string>): string {
  mkdirSync(join(root, name));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, name, file), text);
  return join(root, name);
}

void test("reclaimable cache does not hold a slot, and memory that stays does", (t) => {
  const { root } = sandbox(t);
  for (const [percent, current, stat] of samples) {
    const level = levelIn(
      root,
      String(percent),
      memoryFiles(LIMIT, Math.round(current), statText(stat)),
    );
    const memory = cgroupMemory([level]);
    assert.equal(Math.round(memory.share * 1_000) / 10, percent);
    assert.equal(memory.full, 0);
    const acquire = () =>
      acquireVerifySlot("verify", { ...noWait, memory: () => memory }).release();
    if (percent < 80) acquire();
    else assert.throws(acquire, /must be free/u);
  }
});

void test("without a readable memory.stat nothing counts as reclaimable", (t) => {
  const { root } = sandbox(t);
  const at = (used: number) => {
    const files = { "memory.max": "1000\n", "memory.current": `${used}\n` };
    const memory = cgroupMemory([levelIn(root, String(used), files)]);
    return () => acquireVerifySlot("verify", { ...noWait, memory: () => memory }).release();
  };
  at(799)();
  assert.throws(at(800), /must be free/u);
});

const shortages = [
  [{ share: 0.8, full: 0 }, { share: 0.799, full: 0 }, "80% of its limit, full avg10=0"],
  [{ share: 0.1, full: 15 }, { share: 0.1, full: 14.99 }, "10% of its limit, full avg10=15"],
] as const;
for (const [short, enough, text] of shortages)
  void test(`memory at ${text} pauses admission until it drops`, (t) => {
    const { lines } = sandbox(t);
    let sleeps = 0;
    const slot = acquireVerifySlot("verify", {
      now: () => sleeps * 1_000,
      sleep: () => {
        sleeps += 1;
        assert.ok(sleeps < 20, "admission must resume");
      },
      memory: () => (sleeps < 7 ? short : enough),
    });
    slot.release();
    assert.equal(slot.waitedMs, 7_000);
    assert.deepEqual(lines, [
      `[verify-slot] waiting for memory (cgroup at ${text}); set AO_VERIFY_SLOT=0 to override; 1 waiting\n`,
    ]);
  });

void test("the memory thresholds have overrides", (t) => {
  sandbox(t, { AO_VERIFY_MEM_MAX_RATIO: "0.9", AO_VERIFY_MEM_PSI_FULL: "30" });
  const at = (share: number, full: number) => () =>
    acquireVerifySlot("verify", { ...noWait, memory: () => ({ share, full }) }).release();
  at(0.89, 29)();
  assert.throws(at(0.9, 0), /must be free/u);
  assert.throws(at(0, 30), /must be free/u);
  process.env["AO_VERIFY_MEM_MAX_RATIO"] = "high";
  assert.throws(at(0, 0), /AO_VERIFY_MEM_MAX_RATIO must be a positive number/u);
});

void test("the tightest cgroup level sets the CPU count and the memory state", (t) => {
  const { root } = sandbox(t);
  const stat = "inactive_file 10\n";
  const open = levelIn(root, "open", {
    "cpu.max": "max 100000\n",
    ...memoryFiles("max", 99, stat, "50.00"),
  });
  const wide = levelIn(root, "wide", {
    "cpu.max": "1200000 100000\n",
    ...memoryFiles("100", 30, stat, "7.50"),
  });
  const tight = levelIn(root, "tight", {
    "cpu.max": "250000 100000\n",
    ...memoryFiles("20", 15, stat, "2.00"),
  });
  const bare = levelIn(root, "bare", { "memory.max": "10\n", "memory.current": "9\n" });
  const dirty = levelIn(root, "dirty", memoryFiles("10", 9, "inactive_file 5\nfile_dirty 9\n"));
  const none = { share: 0, full: 0 };
  assert.deepEqual([cgroupCpus(16, []), cgroupMemory([])], [16, none]);
  assert.deepEqual([cgroupCpus(16, [open, root]), cgroupMemory([open, root])], [16, none]);
  for (const levels of [
    [wide, tight, open],
    [tight, wide],
  ])
    assert.deepEqual(
      [cgroupCpus(16, levels), cgroupMemory(levels)],
      [2, { share: 0.25, full: 7.5 }],
    );
  assert.deepEqual(cgroupMemory([bare, wide]), { share: 0.9, full: 7.5 });
  assert.equal(cgroupMemory([dirty]).share, 0.9);
});

void test("an unusable reading hides neither the rest of its level nor its ancestors", (t) => {
  const { root } = sandbox(t);
  const parent = levelIn(root, "parent", memoryFiles("1000", 856, "inactive_file 0\n", "15.00"));
  const usual = memoryFiles("1000", 100, "inactive_file 0\n", "16.00");
  const at = (name: string, files: Record<string, string>) =>
    cgroupMemory([levelIn(root, name, { ...usual, ...files }), parent]);
  const pressed = { share: 0.856, full: 16 };
  const calm = { share: 0.856, full: 15 };
  assert.deepEqual(at("no-current", { "memory.current": "" }), pressed);
  assert.deepEqual(at("bad-current", { "memory.current": "many\n" }), pressed);
  assert.deepEqual(at("bad-stat", { "memory.stat": "inactive_file invalid\n" }), pressed);
  assert.deepEqual(at("bad-limit", { "memory.max": "1e9\n" }), calm);
  for (const value of ["1..5", "x", "99.", "9e9"])
    assert.deepEqual(
      at(`pressure ${value}`, { "memory.pressure": `full avg10=${value} avg60=0.00\n` }),
      calm,
      value,
    );
});

void test("the directory falls back from the override to the runtime and home directories", (t) => {
  const { root, dir, lines } = sandbox(t);
  const [runtime, blocked] = [join(root, "run"), join(root, "file")];
  writeFileSync(blocked, "");
  process.env["XDG_RUNTIME_DIR"] = runtime;
  acquireVerifySlot("native-build", noWait).release();
  assert.deepEqual([existsSync(dir), existsSync(runtime)], [true, false]);
  process.env["AO_VERIFY_SLOT_DIR"] = join(blocked, "slots");
  acquireVerifySlot("native-build", noWait).release();
  assert.deepEqual(readdirSync(join(runtime, "agent-verify-slots-v1")), [
    "native-build.lock.sqlite",
  ]);
  assert.equal(existsSync(join(root, ".local")), false);
  delete process.env["XDG_RUNTIME_DIR"];
  acquireVerifySlot("native-build", noWait).release();
  assert.deepEqual(readdirSync(join(root, ".local/state/agent-verify-slots-v1")), [
    "native-build.lock.sqlite",
  ]);
  assert.deepEqual(lines, []);
});

void test("without a writable directory the work runs after one warning", async (t) => {
  const { root, lines } = sandbox(t);
  const blocked = join(root, "file");
  writeFileSync(blocked, "");
  for (const name of ["AO_VERIFY_SLOT_DIR", "XDG_RUNTIME_DIR", "HOME"]) process.env[name] = blocked;
  assert.equal(await withVerifySlot("verify", () => "ran", noWait), "ran");
  assert.equal(await withVerifySlot("verify", () => "ran", noWait), "ran");
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^\[verify-slot\] running without a slot: .*\n$/u);
});

void test("a pool of another user is refused, not used or replaced", (t) => {
  const { root, dir, lines } = sandbox(t);
  mkdirSync(dir, { mode: 0o755 });
  const uid = process.getuid?.() ?? 0;
  t.mock.method(process as { getuid(): number }, "getuid", () => uid + 1);
  acquireVerifySlot("verify", noWait).release();
  assert.deepEqual(readdirSync(root), ["slots"]);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(lines, [
    `[verify-slot] running without a slot: ${dir} is not a directory of this user\n`,
  ]);
});

// "/" at the end would make lstat follow the link.
for (const [name, target, suffix] of [
  ["a link to an own directory", "target", ""],
  ["a link with a final slash", "target", "/"],
  ["a dangling link", "missing", ""],
  ["a file", undefined, ""],
] as const) {
  void test(`${name} as the pool is refused, not followed or replaced`, (t) => {
    const { root, dir, lines } = sandbox(t);
    mkdirSync(join(root, "target"));
    chmodSync(join(root, "target"), 0o755);
    if (target === undefined) writeFileSync(dir, "");
    else symlinkSync(join(root, target), dir);
    process.env["AO_VERIFY_SLOT_DIR"] = dir + suffix;
    process.env["XDG_RUNTIME_DIR"] = join(root, "run");
    for (let i = 0; i < 2; i += 1) acquireVerifySlot("verify", noWait).release();
    assert.deepEqual(readdirSync(root).toSorted(), ["slots", "target"]);
    assert.deepEqual(readdirSync(join(root, "target")), []);
    assert.equal(statSync(join(root, "target")).mode & 0o777, 0o755);
    assert.deepEqual(lines, [
      `[verify-slot] running without a slot: ${dir} is not a directory of this user\n`,
    ]);
  });
}

for (const [name, target] of [
  ["a link to a file", "victim"],
  ["a dangling link", "missing"],
  ["a directory", undefined],
] as const) {
  void test(`${name} as a slot file is refused, not followed`, (t) => {
    const { root, dir, lines } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
    const [path, victim] = [join(dir, "slot-0.lock.sqlite"), join(root, "victim")];
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    writeFileSync(victim, "kept");
    chmodSync(victim, 0o644);
    if (target === undefined) mkdirSync(path);
    else symlinkSync(join(root, target), path);
    acquireVerifySlot("verify", noWait).release();
    assert.deepEqual(readdirSync(root).toSorted(), ["slots", "victim"]);
    assert.equal(statSync(victim).mode & 0o777, 0o644);
    assert.deepEqual(readdirSync(dir), ["slot-0.lock.sqlite"]);
    assert.deepEqual(lines, [
      `[verify-slot] running without a slot: ${path} is not a file of this user\n`,
    ]);
  });
}

for (const mode of [0o400, 0]) {
  void test(`a slot file with mode ${mode.toString(8)} still excludes others`, (t) => {
    const { dir, lines } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
    mkdirSync(dir);
    writeFileSync(join(dir, "slot-0.lock.sqlite"), "");
    chmodSync(join(dir, "slot-0.lock.sqlite"), mode);
    const slot = acquireVerifySlot("verify", noWait);
    assert.throws(() => lock(dir, "slot-0"), /database is locked/u);
    slot.release();
    assert.deepEqual(lines, []);
  });
}

void test("a slot file of another user or with other content is refused, not waited for", (t) => {
  const { dir, lines } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  const path = join(dir, "slot-0.lock.sqlite");
  mkdirSync(dir);
  writeFileSync(path, "not a database ".repeat(100));
  chmodSync(path, 0o644);
  const uid = process.getuid?.() ?? 0;
  const owners = [uid, uid + 1];
  t.mock.method(process as { getuid(): number }, "getuid", () => owners.shift() ?? uid);
  acquireVerifySlot("verify", noWait).release();
  assert.equal(statSync(path).mode & 0o777, 0o644);
  acquireVerifySlot("verify", noWait).release();
  assert.deepEqual(lines, [
    `[verify-slot] running without a slot: ${path} is not a file of this user\n`,
    "[verify-slot] running without a slot: file is not a database\n",
  ]);
});

void test("failed work releases the slot", async (t) => {
  const { dir } = sandbox(t, { AO_VERIFY_SLOTS: "1" });
  await assert.rejects(
    withVerifySlot("verify", () => Promise.reject(new Error("work failed")), noWait),
    /work failed/u,
  );
  lock(dir, "slot-0").close();
});

void test("a shared pool follows cpusets and quotas, not the caller's affinity", (t) => {
  const level = mkdtempSync(join(scratchRoot(), "shared-cpus-"));
  t.after(() => rmSync(level, { recursive: true, force: true }));
  assert.equal(sharedCpus(20, [], ""), 20);
  assert.equal(sharedCpus(20, [], "Cpus_allowed_list:\t0-3,8\n"), 5);
  assert.equal(sharedCpus(20, [level], "Cpus_allowed_list:\t0-19\n"), 20);
  writeFileSync(join(level, "cpuset.cpus.effective"), "4-5\n");
  assert.equal(sharedCpus(20, [level], "Cpus_allowed_list:\t0\n"), 2);
  assert.equal(sharedCpus(20, [level], ""), 2);
  writeFileSync(join(level, "cpuset.cpus.effective"), "0-9,16-25\n");
  writeFileSync(join(level, "cpu.max"), "800000 100000\n");
  assert.equal(sharedCpus(32, [level], ""), 8);
});

void test("cgroup headroom counts droppable cache as free and ignores unlimited levels", (t) => {
  const open = mkdtempSync(join(scratchRoot(), "headroom-"));
  const limited = mkdtempSync(join(scratchRoot(), "headroom-"));
  t.after(() => {
    for (const dir of [open, limited]) rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(open, "memory.max"), "max\n");
  writeFileSync(join(open, "memory.current"), "900\n");
  assert.equal(cgroupHeadroom([open]), Infinity);
  writeFileSync(join(limited, "memory.max"), "1000\n");
  writeFileSync(join(limited, "memory.current"), "900\n");
  writeFileSync(join(limited, "memory.stat"), "inactive_file 300\nslab_reclaimable 100\n");
  assert.equal(cgroupHeadroom([open, limited]), 500);
});

void test(
  "a freed first slot does not let a build skip the memory rule",
  { skip: process.platform !== "linux" },
  (t) => {
    const { dir, lines } = sandbox(t, { AO_NATIVE_BUILD_SLOTS: "3" });
    mkdirSync(dir);
    const running = lock(dir, "native-build-1");
    t.after(() => {
      if (running.isOpen) running.close();
    });
    let room = 24 * 2 ** 30 - 1;
    const host = clock(running, 6);
    const slot = acquireVerifySlot("native-build", {
      ...host,
      readHostFile: () => `MemAvailable: ${64 * 2 ** 20} kB`,
      headroom: () => room,
    });
    assert.equal(slot.waitedMs, 6_000);
    assert.equal(lines[0]?.includes("less than 24 GiB left in the cgroup"), true);
    slot.release();
    room = 0;
    acquireVerifySlot("native-build", { ...noWait, headroom: () => room }).release();
  },
);
