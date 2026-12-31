// `retro-check --release` on a mature ledger (over 1 MiB, rotated, or written meanwhile) against
// `orch.py`: the same answer and the same rows in every segment; a deferral writes nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  existsSync,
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
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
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
  ].map(([name, ledger]) => ({
    name: `${String(name)} in an archive`,
    argv: RELEASE,
    segments: { [ARCHIVE]: ledger as string | Buffer, "ledger.jsonl": "" },
  })),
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

// A late row could only defer from under the lock, and the permanent lock file is never removed, so
// a release that must write on a host without one is left to Python.
void test("defers without a write: a reservation to release and no retro lock yet", () => {
  const box = sandbox({ [ARCHIVE]: HELD, "ledger.jsonl": "" }, false);
  try {
    const before = tree(box.cfg);
    assert.equal(port(box, RELEASE).status, "defer");
    assert.deepEqual(tree(box.cfg), before);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

// Nothing to write: the lock is created as Python does, and a row arriving meanwhile is not read.
for (const [name, segments] of [
  ["no ledger", {}],
  ["no matching reservation", { [ARCHIVE]: filler(1) }],
] as [string, Segments][])
  void test(`matches and creates the retro lock: ${name}`, (t) => {
    const [mine, real] = [sandbox(segments, false), sandbox(segments, false)];
    const late = HELD.replace("{", '{"n":9007199254740993,');
    const ran = during(
      t,
      mine,
      () => existsSync(join(mine.cfg, LOCK)),
      () => appendFileSync(`${mine.cfg}/ledger.jsonl`, late),
    );
    const result = port(mine, RELEASE);
    assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
    assert.equal(ran(), false, "the ledger was listed again under the new lock");
    // The listings below are the test's own.
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const { exitCode, stdout, stderr } = result;
    assert.deepEqual({ exitCode, stdout, stderr }, oracle(t, real));
    assert.deepEqual(readdirSync(mine.cfg).sort(), readdirSync(real.cfg).sort());
  });

// Another writer acting while the release reads.

/** Runs `act` once, inside the first listing of the ledger folder that `ready` accepts. */
function during(t: TestContext, box: Box, ready: () => boolean, act: () => void): () => boolean {
  const folder = fs.realpathSync(box.cfg);
  const list = fs.readdirSync;
  let done = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    if (!done && args[0] === folder && ready()) {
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

const locked = (box: Box) => (): boolean => {
  const free = tryLockDb(join(box.cfg, LOCK));
  free?.release();
  return free === undefined;
};

function rotate(box: Box): void {
  renameSync(`${box.cfg}/ledger.jsonl`, `${box.cfg}/${ARCHIVE}`);
  writeFileSync(`${box.cfg}/ledger.jsonl`, "");
}

function oracle(t: TestContext, box: Box) {
  t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
  return python(box, RELEASE);
}

const moments = [
  ["before the lock", () => () => true],
  ["under the lock", locked],
] as const;

for (const [moment, ready] of moments)
  void test(`a rotation ${moment} is read again`, (t) => {
    const box = sandbox({ "ledger.jsonl": HELD });
    const ran = during(t, box, ready(box), () => rotate(box));
    const result = port(box, RELEASE);
    assert.ok(ran(), "nothing rotated");
    assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
    const real = sandbox({ [ARCHIVE]: HELD, "ledger.jsonl": "" });
    const { exitCode, stdout, stderr } = result;
    assert.deepEqual({ exitCode, stdout, stderr }, oracle(t, real));
    assert.deepEqual(segmentsOf(box.cfg), segmentsOf(real.cfg));
  });

const UNMODELED = '{"event":"dispatch","repo":"demo","ref":"9","n":NaN}\n';
const OTHER = lines({ ts: LIVE, event: "friction", repo: "demo" }).replace("}", ',"n":NaN}');

void test("another event's NaN row under the lock is skipped", (t) => {
  const box = sandbox({ "ledger.jsonl": HELD });
  const ran = during(t, box, locked(box), () => appendFileSync(`${box.cfg}/ledger.jsonl`, OTHER));
  const result = port(box, RELEASE);
  assert.ok(ran(), "nothing appended");
  const real = sandbox({ "ledger.jsonl": HELD + OTHER });
  assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
  const { exitCode, stdout, stderr } = result;
  assert.deepEqual({ exitCode, stdout, stderr }, oracle(t, real));
});

/** A reservation row as `orch.py retro-check --dispatch` itself writes it. */
function dispatched(claim: string): string {
  const box = sandbox({ "ledger.jsonl": "" });
  try {
    const argv = ["--repo", "demo", "--dispatch", "9", "--claim", claim, "--now", LIVE];
    const run = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return fs.readFileSync(`${box.cfg}/ledger.jsonl`, "utf8");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}

// Valid JSON that the port leaves to Python: 200 opening brackets, here inside the claim.
const DEEP = dispatched("[".repeat(200));
const LATE: [string, () => string][] = [
  ["a NaN row", () => UNMODELED],
  ["a row orch.py dispatched", () => DEEP],
  ["a rounded integer", () => HELD.replace("{", '{"n":9007199254740993,')],
];
for (const [name, late] of LATE)
  void test(`${name} under the lock is left to Python`, (t) => {
    const box = sandbox({ "ledger.jsonl": HELD });
    const before = tree(box.cfg);
    const ran = during(t, box, locked(box), () =>
      appendFileSync(`${box.cfg}/ledger.jsonl`, late()),
    );
    const result = port(box, RELEASE);
    assert.ok(ran(), "nothing appended");
    assert.equal(result.status, "defer");
    // Only the other writer's row: the lock and everything else are as they were.
    assert.deepEqual(
      tree(box.cfg),
      before.map(([file, bytes]) => [file, file === "ledger.jsonl" ? HELD + late() : bytes]),
    );
    // What the router runs next, over the tree the port left.
    const real = sandbox({ "ledger.jsonl": HELD + late() });
    const after = oracle(t, box);
    assert.deepEqual(after, oracle(t, real));
    assert.equal(after.exitCode, 0);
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
