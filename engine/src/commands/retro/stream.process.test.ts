// `retro-check --release` on a mature ledger (over 1 MiB, rotated, or written meanwhile) against
// `orch.py`: the same answer and the same rows in every segment; a deferral writes nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { runRetroUpstream, type RetroCommandResult } from "./entry.ts";

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
const NOW = "2026-12-20T12:00:00-05:00";
const LIVE = "2026-12-20T11:00:00-05:00";
const RELEASE = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"];
const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
const LOCK = "ledger.jsonl.retro.lock.sqlite";

const lines = (...rows: object[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const HELD = lines({
  ts: LIVE,
  event: "dispatch",
  repo: "demo",
  ref: "12",
  claim: "c-1",
  reservation_state: "reserved",
  expires_at: "2026-12-20T13:00:00-05:00",
});
type Segments = Record<string, string | Buffer>;
type Box = {
  root: string;
  cfg: string;
  work: string;
  assetsPath: string;
  env: Record<string, string>;
};

/**
 * One sandbox with assets, so both engines take the configured-host route. `locked`: with the retro
 * lock that the dispatch of any reservation leaves behind.
 */
function sandbox(segments: Segments, locked = true): Box {
  const root = mkdtempSync(join(tmpdir(), "retro-stream-"));
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  const state = join(root, "state/agent-orchestration");
  for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  const assetsPath = join(cfg, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  for (const [name, content] of Object.entries(segments)) writeFileSync(join(cfg, name), content);
  if (locked) holdLockDb(join(cfg, LOCK)).release();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  return { root, cfg, work, assetsPath, env };
}

/** Every ledger segment, with the writer's random key masked. */
const segmentsOf = (cfg: string): string[] =>
  readdirSync(cfg)
    .filter((name) => name === "ledger.jsonl" || name.startsWith("ledger.jsonl.archive-"))
    .sort()
    .map((name) => readFileSync(join(cfg, name), "latin1").replaceAll(KEY, "$1<key>"));

/** Every file beside the ledger with its bytes. */
const tree = (cfg: string): [string, string][] =>
  readdirSync(cfg)
    .sort()
    .map((name) => [name, readFileSync(join(cfg, name), "latin1")]);

const port = (box: Box, argv: string[]): RetroCommandResult =>
  runRetroUpstream("retro-check", [...argv, "--now", NOW], {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
    skillVersion: VERSION,
  });

/** `orch.py retro-check` over `box`, at the same clock. */
function python(
  box: Box,
  argv: string[],
): { exitCode: number | null; stdout: string; stderr: string } {
  const run = spawnSync("python3", [ORACLE, "retro-check", ...argv, "--now", NOW], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** Rows of other events, `size` bytes of them or a little more. */
const filler = (size: number): string => {
  const row = lines({ ts: LIVE, event: "note", repo: "demo", text: "x".repeat(1000) });
  return row.repeat(Math.ceil(size / row.length));
};
const OVER = filler(1.2 * 1024 * 1024);

type Case = { name: string; argv: string[]; segments: Segments };

const answered: Case[] = [
  { name: "release over 1 MiB", argv: RELEASE, segments: { "ledger.jsonl": HELD + OVER } },
  {
    name: "release of an archived reservation",
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD + OVER, "ledger.jsonl": filler(1) },
  },
  {
    name: "release of an archived reservation with no active file",
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD },
  },
  {
    name: "release with no match and no active file",
    argv: RELEASE,
    segments: { [ARCHIVE]: filler(1) },
  },
  { name: "release with no ledger at all", argv: RELEASE, segments: {} },
  {
    name: "release that the active file supersedes",
    argv: RELEASE,
    segments: {
      [ARCHIVE]: HELD,
      "ledger.jsonl": HELD.replace('"reserved"', '"released"'),
    },
  },
  {
    name: "release with no match beside an archive",
    argv: RELEASE,
    segments: { [ARCHIVE]: OVER, "ledger.jsonl": "" },
  },
  {
    name: "release that rotates",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD + filler(2.1 * 1024 * 1024) },
  },
  {
    name: "release of a reservation holding integers",
    argv: RELEASE,
    segments: {
      "ledger.jsonl": HELD.replace("{", `{"n":42,"deep":{"a":[-3,9007199254740991]},`),
    },
  },
  {
    name: "release with CRLF rows",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replaceAll("\n", "\r\n") },
  },
  {
    name: "release of a reservation a filing row holds",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace('"dispatch"', '"filing"') },
  },
  {
    name: "release of an already released reservation Python alone could rewrite",
    argv: RELEASE,
    segments: {
      "ledger.jsonl": HELD.replace('"reserved"', '"released"').replace("{", '{"weight":1.0,'),
    },
  },
  {
    name: "release beside another event's NaN row",
    argv: RELEASE,
    segments: {
      "ledger.jsonl":
        HELD + lines({ ts: LIVE, event: "friction", repo: "demo" }).replace("}", ',"n":NaN}'),
    },
  },
];

const deferred: Case[] = [
  // Python cannot hash these, or keys `1` apart from `"1"`.
  ...[
    ['"reserved"', '["reserved"]'],
    ['"claim":"c-1"', '"claim":"c-1","signature":1'],
  ].map(([from, to]) => ({
    name: `a reservation holding ${String(to)}`,
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace(String(from), String(to)) },
  })),
  ...[
    ["a bare carriage return", HELD + '{"event":"note"}\r{}\n'],
    ["bytes that are not UTF-8", Buffer.concat([Buffer.from(HELD), Buffer.from([0xff])])],
    ["a row only Python decodes", HELD + '{"event":"dispatch","n":NaN}\n'],
    ["a row nested past 200 brackets", HELD + HELD.replace("c-1", "[".repeat(200))],
  ].map(([name, ledger]) => ({
    name: `${String(name)} in an archive`,
    argv: RELEASE,
    segments: { [ARCHIVE]: ledger as string | Buffer, "ledger.jsonl": "" },
  })),
  {
    name: "a rounded integer in the matched reservation",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace("{", '{"n":9007199254740993,') },
  },
  // Numbers this writer may spell unlike Python's `repr`, at any depth.
  ...[
    "9007199254740993",
    "1.0",
    "-0.0",
    "-0",
    "0.000001",
    "1e-06",
    "1e+21",
    "1E400",
    "0.5",
    `{"a":[0.000001]}`,
  ].map((literal) => ({
    name: `a reservation holding the number ${literal}`,
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD.replace("{", `{"weight":${literal},`), "ledger.jsonl": "" },
  })),
  ...["ledger.jsonl.rollup-0000000000000001", "ledger.jsonl.usage.jsonl", "ledger.jsonl.order"].map(
    (name) => ({
      name,
      argv: RELEASE,
      segments: { "ledger.jsonl": HELD + OVER, [name]: "" },
    }),
  ),
];

for (const each of answered) {
  void test(`matches: ${each.name}`, () => {
    const [mine, real] = [sandbox(each.segments), sandbox(each.segments)];
    try {
      const result = port(mine, each.argv);
      assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
      const { exitCode, stdout, stderr } = result;
      assert.deepEqual({ exitCode, stdout, stderr }, python(real, each.argv));
      assert.deepEqual(segmentsOf(mine.cfg), segmentsOf(real.cfg));
      assert.deepEqual(readdirSync(mine.cfg).sort(), readdirSync(real.cfg).sort());
    } finally {
      for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
    }
  });
}

for (const each of deferred) {
  void test(`defers without a write: ${each.name}`, () => {
    const box = sandbox(each.segments);
    try {
      const before = tree(box.cfg);
      assert.equal(port(box, each.argv).status, "defer");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}

// `resolve` would rewrite these into the ledger Python cannot open.
for (const path of ["ledger.jsonl/", "ledger.jsonl/.", "missing/../ledger.jsonl"])
  void test(`defers without a write: --ledger ${path}`, () => {
    const box = sandbox({ "ledger.jsonl": HELD });
    try {
      const argv = [...RELEASE, "--ledger", `${box.cfg}/${path}`];
      const before = tree(box.cfg);
      assert.equal(port(box, argv).status, "defer");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

/** Every value Python reads as false, spelled as a ledger holds it. */
const EMPTY = ["[]", "{}", '""', "0", "0.0", "null", "false"];
/** The fields of a reservation that decide a release, and those that decide its rewrite. */
const FIELDS = ["reservation_state", "signature", "claim", "ref", "expires_at", "ts"].concat([
  "repo",
  "event",
  "ref_identity",
  "component",
  "idempotency_key",
]);

for (const field of FIELDS)
  void test(`an empty ${field} matches orch.py or defers without a write`, () => {
    for (const value of EMPTY) {
      const row = JSON.stringify({ ...JSON.parse(HELD), [field]: "@" }).replace('"@"', value);
      for (const argv of [RELEASE, [...RELEASE, "--signature", "a:b:c"]]) {
        const [mine, real] = [
          sandbox({ "ledger.jsonl": row + "\n" }),
          sandbox({ "ledger.jsonl": row + "\n" }),
        ];
        try {
          const result = port(mine, argv);
          const label = `${field}=${value} ${argv.join(" ")}`;
          if (result.status === "defer") {
            assert.deepEqual(segmentsOf(mine.cfg), [row + "\n"], label);
            continue;
          }
          const { exitCode, stdout, stderr } = result;
          assert.deepEqual({ exitCode, stdout, stderr }, python(real, argv), label);
          assert.deepEqual(segmentsOf(mine.cfg), segmentsOf(real.cfg), label);
        } finally {
          for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
        }
      }
    }
  });

// Dispatch release routes:
// - Missing lock, creatable lock path, stable ledger without a match: refuse without writing.
// - Missing lock with an uncreatable path: defer without attempting to create the lock.
// - Missing lock with a match, or a lock appearing during the read: defer without locking or writing.
// - Empty lock: defer without reading the ledger or opening the lock.
// - Existing lock: decide from the ledger under that lock (the cases above).
const missingReservation = {
  exitCode: 1,
  stdout: "action: pass the reservation's --dispatch ref and its --claim if it has one\n",
  stderr: "",
};
for (const [name, segments] of [
  ["absent ledger", {}],
  ["unrelated active row", { "ledger.jsonl": HELD.replace('"c-1"', '"c-2"') }],
  ["unrelated archive", { [ARCHIVE]: filler(1) }],
] satisfies [string, Segments][])
  void test(`refuses without a retro lock: ${name}`, () => {
    const mine = sandbox(segments, false);
    const real = sandbox(segments, false);
    try {
      const before = tree(mine.cfg);
      assert.deepEqual(python(real, RELEASE), missingReservation);
      assert.deepEqual(
        tree(real.cfg).filter(([file]) => file !== LOCK),
        before,
      );
      assert.deepEqual(port(mine, RELEASE), { status: "handled", ...missingReservation });
      assert.deepEqual(
        readdirSync(mine.cfg).sort(),
        before.map(([file]) => file),
      );
      assert.deepEqual(tree(mine.cfg), before);
    } finally {
      for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
    }
  });

const unlocked: [string, Segments][] = [
  ["a live reservation", { [ARCHIVE]: HELD, "ledger.jsonl": "" }],
  ["an already released one", { "ledger.jsonl": HELD.replace('"reserved"', '"released"') }],
  ["an expired one", { "ledger.jsonl": HELD.replace("T13:00", "T11:30") }],
  // Another writer has made the file and not yet its schema.
  ["a lock still being created", { "ledger.jsonl": HELD, [LOCK]: "" }],
];

void test("defers without a retro lock when an unsafe sidecar remains", () => {
  const box = sandbox({ [LOCK + "-journal"]: "" }, false);
  try {
    chmodSync(join(box.cfg, LOCK + "-journal"), 0o644);
    const before = tree(box.cfg);
    assert.equal(port(box, RELEASE).status, "defer");
    assert.deepEqual(tree(box.cfg), before);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

for (const [name, relative] of [
  ["the default ledger parent", undefined],
  ["an explicit ledger parent", "ledger.jsonl"],
  ["a missing ledger parent", "missing/ledger.jsonl"],
] as const)
  void test(`defers without a retro lock when ${name} cannot host it`, (t) => {
    if (process.getuid?.() === 0) return t.skip("root can create files in a mode-0500 directory");
    const segments = { "ledger.jsonl": HELD.replace('"c-1"', '"c-2"') };
    const boxes = [sandbox(segments, false), sandbox(segments, false)] as const;
    const [mine, real] = boxes;
    try {
      for (const { cfg } of boxes) chmodSync(cfg, 0o500);
      const args = (box: Box): string[] =>
        relative === undefined ? RELEASE : [...RELEASE, "--ledger", join(box.cfg, relative)];
      const before = tree(mine.cfg);
      assert.deepEqual(python(real, args(real)), {
        exitCode: 1,
        stdout: "action: restore access to the retro ledger and rerun retro-check\n",
        stderr: "",
      });
      assert.equal(port(mine, args(mine)).status, "defer");
      assert.deepEqual(tree(mine.cfg), before);
    } finally {
      for (const { cfg, root } of boxes) {
        chmodSync(cfg, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

void test("defers without a retro lock when the SQLite path is too long", () => {
  const box = sandbox({}, false);
  try {
    const directory = join(box.cfg, "a".repeat(200), "b".repeat(200), "c".repeat(100));
    mkdirSync(directory, { recursive: true });
    const argv = [...RELEASE, "--ledger", join(directory, "ledger.jsonl")];
    assert.equal(port(box, argv).status, "defer");
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

void test("defers when a missing ledger folder name exceeds 255 bytes", () => {
  const [mine, real] = [sandbox({}, false), sandbox({}, false)];
  try {
    const args = (box: Box): string[] => [
      ...RELEASE,
      "--ledger",
      join(box.cfg, "missing", "a".repeat(300), "ledger.jsonl"),
    ];
    const before = tree(mine.cfg);
    assert.deepEqual(python(real, args(real)), {
      exitCode: 1,
      stdout: "action: restore access to the retro ledger and rerun retro-check\n",
      stderr: "",
    });
    assert.deepEqual(port(mine, args(mine)), {
      status: "defer",
      reason: "ledger folder name is too long",
    });
    assert.deepEqual(tree(mine.cfg), before);
  } finally {
    for (const { root } of [mine, real]) rmSync(root, { recursive: true, force: true });
  }
});

for (const [name, segments] of unlocked)
  void test(`defers without a write or a lock: ${name}`, () => {
    const box = sandbox(segments, false);
    try {
      const before = tree(box.cfg);
      const result = port(box, RELEASE);
      assert.equal(result.status === "defer" ? result.reason : result.stdout, "no retro lock yet");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

// The release finds no lock and finishes reading before `orch.py` creates the lock and reserves.
void test("defers: a dispatch creates the retro lock while the release runs", (t) => {
  const box = sandbox({ "ledger.jsonl": "" }, false);
  const lock = join(box.cfg, LOCK);
  const lstat = fs.lstatSync;
  let after: [string, string][] | undefined;
  let checks = 0;
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
    if (args[0] === lock && ++checks === 2) {
      const argv = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--now", LIVE];
      const run = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
        cwd: box.work,
        env: box.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      after = tree(box.cfg);
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(box.root, { recursive: true, force: true });
  });
  const result = port(box, RELEASE);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(result, { status: "defer", reason: "retro lock appeared during release" });
  assert.deepEqual(tree(box.cfg), after);
  // What the router runs next releases the reservation the dispatch made.
  assert.equal(python(box, RELEASE).stdout, "ok: released dispatch reservation for 12\n");
});

// Another writer acting while the release reads.

/** Runs `act` once, inside the first listing of the ledger folder. */
function during(t: TestContext, box: Box, act: () => void): () => boolean {
  const folder = fs.realpathSync(box.cfg);
  const list = fs.readdirSync;
  let done = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    if (!done && args[0] === folder) {
      done = true;
      act();
    }
    return list(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(box.root, { recursive: true, force: true });
  });
  return () => done;
}

function rotate(box: Box): void {
  renameSync(`${box.cfg}/ledger.jsonl`, `${box.cfg}/${ARCHIVE}`);
  writeFileSync(`${box.cfg}/ledger.jsonl`, "");
}

// A writer that rotates the ledger does not hold the retro lock.
void test("a rotation between opening the ledger and listing it is read again", (t) => {
  const box = sandbox({ "ledger.jsonl": HELD });
  const ran = during(t, box, () => rotate(box));
  const result = port(box, RELEASE);
  assert.ok(ran(), "nothing rotated");
  assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
  const real = sandbox({ [ARCHIVE]: HELD, "ledger.jsonl": "" });
  t.after(() => rmSync(real.root, { recursive: true, force: true }));
  const { exitCode, stdout, stderr } = result;
  assert.deepEqual({ exitCode, stdout, stderr }, python(real, RELEASE));
  assert.deepEqual(segmentsOf(box.cfg), segmentsOf(real.cfg));
});

// Retried in a loop: each attempt closes its descriptor before the next one opens.
void test("35 rotations in a row complete under 48 descriptors", (t) => {
  const box = sandbox({ "ledger.jsonl": HELD });
  t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
  const reader = join(import.meta.dirname, "../ledger/reader.ts");
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const folder = fs.realpathSync(${JSON.stringify(box.cfg)});
    const ledger = folder + "/ledger.jsonl";
    const list = fs.readdirSync;
    let left = 35;
    fs.readdirSync = (...args) => {
      if (args[0] === folder && left > 0) {
        fs.renameSync(ledger, ledger + ".archive-" + String(left--).padStart(16, "0"));
        fs.writeFileSync(ledger, "");
      }
      return list(...args);
    };
    syncBuiltinESMExports();
    const { ledgerLines } = await import(${JSON.stringify(reader)});
    const lines = [...ledgerLines(ledger, { follow: true })];
    console.log(left, lines.length);
  `;
  const run = spawnSync(
    "bash",
    ["-c", 'ulimit -n 48 && exec "$0" --input-type=module -e "$1"', process.execPath, script],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(run.stdout, "0 1\n", run.stderr);
});
