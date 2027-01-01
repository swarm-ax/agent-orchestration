// The review append on a real ledger under the assets' ledger preferences. Python's own append
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// (`_append_ledger` under `command_settings`) runs on a twin ledger and every segment both leave is
// compared: the size the ledger rotates at, the archive number, and the row. Then another process
// rotates the ledger while the port waits for the writers' lock, and writers of both runtimes append
// across rotations without losing, repeating or misplacing a row.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { parseYaml } from "../../core/entry.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { reviewRotation, reviewWriter } from "./entry.ts";
import { Defer } from "./report-text.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const temp = realpathSync(mkdtempSync(join(tmpdir(), "ao-review-storage-")));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
let made = 0;
const folder = (): string => {
  const dir = join(temp, `case-${made++}`);
  mkdirSync(dir);
  return dir;
};

/** A host's ledger preferences: usage telemetry, its rotation size and repository aliases. */
const host = (size: number) => `providers:
  - id: lab
preferences:
  ledger:
    usage_enabled: true
    usage_max_rows: 1000000
    usage_source_bytes: 1073741824
    rotate_bytes: ${size}
    repo_aliases:
      old-org/app: new-org/app
`;
const LOCK = ".write.lock.sqlite";
const ROW = {
  event: "review-round",
  run_id: "r1",
  repo: "new-org/app",
  ref: "PR-7",
  result: "clean",
};
const ENV = { AO_HOST_ID: "h" };

/** The writer over `ledger` with the assets file `assets`, read as the round reads it. */
function writer(ledger: string, assets: string) {
  let text = "";
  try {
    text = readFileSync(assets, "utf8");
  } catch {
    // an absent file reads as no assets, as `_read_assets` does
  }
  const map = text === "" ? new Map() : parseYaml(text, { pythonNumerals: true });
  return reviewWriter(
    ledger,
    { map: map as Parameters<typeof reviewWriter>[1]["map"], text },
    {
      env: ENV,
      skillVersion: "1.2.3",
      durable: false,
    },
  );
}

/** Every segment beside `ledger` but the locks, with the fields each append makes up removed. */
function segments(dir: string): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const name of readdirSync(dir).sort()) {
    if (name.includes(".lock") || name === "assets.yaml") continue;
    out[name] = readFileSync(join(dir, name), "latin1")
      .split("\n")
      .map((line) => {
        if (!line.startsWith("{")) return line;
        const row = JSON.parse(line) as Record<string, unknown>;
        delete row.idempotency_key;
        delete row.skill_version;
        return row;
      });
  }
  return out;
}

const PYTHON = String.raw`
import json, sys
from types import SimpleNamespace as NS
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
for case in json.load(sys.stdin):
    with core._ledger.command_settings(core, NS(assets=case["assets"])):
        core._append_ledger(case["ledger"], dict(case["row"]))
`;

type Case = {
  name: string;
  assets?: string;
  /** The active file: that many newlines, or that text; none when undefined. */
  active?: number | string;
  archives?: number[];
};
const R = 1500;
const CASES: Case[] = [
  { name: "no assets, no ledger yet" },
  { name: "no assets, under 2 MB", active: 1000 },
  { name: "no assets, at 2 MB", active: 2 * 1024 * 1024 },
  { name: "the host's preferences, one byte under", assets: host(R), active: R - 1 },
  { name: "the host's preferences, at the size", assets: host(R), active: R },
  { name: "over the size, after archive 3", assets: host(R), active: R + 300, archives: [3] },
  { name: "a last line without its newline", assets: host(R), active: '{"a":1}' },
  { name: "at the size without its newline", assets: host(8), active: '{"a":1,"b":2}' },
  { name: "rotate_bytes of 2 GiB", assets: host(2_147_483_648), active: 2 * 1024 * 1024 + 5 },
  { name: "rotate_bytes 0", assets: host(0), active: 2 * 1024 * 1024 + 5 },
  { name: "the host's 25 MB, under", assets: host(25_000_000), active: 24_999_999 },
  { name: "the host's 25 MB, at", assets: host(25_000_000), active: 25_000_000 },
];

/** Lays `item` out in `dir`: the assets, the active file and any archive. */
function lay(dir: string, item: Case): { ledger: string; assets: string } {
  const ledger = join(dir, "ledger.jsonl");
  const assets = join(dir, "assets.yaml");
  if (item.assets !== undefined) writeFileSync(assets, item.assets);
  if (typeof item.active === "number") writeFileSync(ledger, Buffer.alloc(item.active, 0x0a));
  else if (item.active !== undefined) writeFileSync(ledger, item.active);
  for (const number of item.archives ?? [])
    writeFileSync(`${ledger}.archive-${String(number).padStart(16, "0")}`, "{}\n");
  return { ledger, assets };
}

void test("the append rotates where Python's does and leaves the same segments", () => {
  const twins = CASES.map((item) => ({ item, ts: lay(folder(), item), py: lay(folder(), item) }));
  const input = twins.map(({ py }) => ({ ...py, row: ROW }));
  const python = spawnSync("python3", ["-c", PYTHON], {
    cwd: root,
    input: JSON.stringify(input),
    env: { PATH: process.env.PATH, HOME: temp, ...ENV },
    encoding: "utf8",
  });
  assert.equal(python.status, 0, python.stderr);
  for (const { item, ts, py } of twins) {
    assert.equal(
      writer(ts.ledger, ts.assets)(ROW, () => undefined),
      undefined,
      item.name,
    );
    const dir = (path: string) => path.slice(0, -"/ledger.jsonl".length);
    assert.deepEqual(segments(dir(ts.ledger)), segments(dir(py.ledger)), item.name);
  }
});

/** Assets texts that set the rotation, each with a `#` (and a ` #` comment) at every position. */
function hashed(): string[] {
  const templates = [
    (v: string) => `preferences:\n  ledger: {repo_aliases: {a: org}, rotate_bytes: ${v}}\n`,
    (v: string) => `preferences:\n  ledger: {repo_aliases: {a: 'org'}, rotate_bytes: ${v}}\n`,
    (v: string) => `preferences:\n  ledger: {repo_aliases: {a: "org"}, rotate_bytes: ${v}}\n`,
    (v: string) => `preferences:\n  ledger:\n    repo_aliases: {a: org}\n    rotate_bytes: ${v}\n`,
    (v: string) =>
      `preferences: {ledger: {rotate_bytes: 9, repo_aliases: {a: org}, rotate_bytes: ${v}}}\n`,
  ];
  const texts: string[] = [];
  for (const template of templates)
    for (const value of ["1.0", "2.0", "0.0", "9", "12"]) {
      const text = template(value);
      for (let at = 0; at <= text.length; at++)
        for (const mark of ["#", " #"]) texts.push(text.slice(0, at) + mark + text.slice(at));
    }
  return texts;
}

/** Python's layout and rotation size under each assets text, from `command_settings`. */
const SETTINGS = String.raw`
import json, os, sys
from types import SimpleNamespace as NS
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
out = []
for n, text in enumerate(json.load(sys.stdin)):
    path = os.path.join(sys.argv[1], f"assets-{n}.yaml")
    with open(path, "w") as stream:
        stream.write(text)
    try:
        with core._ledger.command_settings(core, NS(assets=path)):
            settings = core._ledger._options.get()()
        out.append([settings.layout, settings.rotate_bytes])
    except BaseException as error:
        out.append(["error", type(error).__name__])
print(json.dumps(out))
`;

void test("a `#` at any position of the rotation's assets: the append rotates where Python's does, or defers (rw-r2 R2-1)", () => {
  const texts = hashed();
  const dir = folder();
  const python = spawnSync("python3", ["-c", SETTINGS, dir], {
    cwd: root,
    input: JSON.stringify(texts),
    env: { PATH: process.env.PATH, HOME: temp, ...ENV },
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  assert.equal(python.status, 0, python.stderr);
  const settings = JSON.parse(python.stdout) as [string, number | string][];
  let agreed = 0;
  const diverged: string[] = [];
  texts.forEach((text, n) => {
    let size: number;
    try {
      size = reviewRotation(
        {
          map: parseYaml(text, { pythonNumerals: true }) as Parameters<
            typeof reviewWriter
          >[1]["map"],
          text,
        },
        {},
      );
    } catch (error) {
      assert.ok(error instanceof Defer, String(error));
      return;
    }
    const [layout, limit] = settings[n] ?? [];
    if (layout === "single" && size === limit) agreed++;
    else diverged.push(JSON.stringify([text, size, settings[n]]));
  });
  assert.deepEqual(diverged, []);
  // Most texts still write: the plain sizes with a comment, and a `#` on another line.
  assert.ok(agreed > 1000, String(agreed));
});

void test("a split layout defers in the writer's check and in its append, and nothing is written", () => {
  const dir = folder();
  const { ledger, assets } = lay(dir, {
    name: "split",
    assets: "preferences:\n  ledger:\n    layout: split\n",
    active: '{"a":1}\n',
  });
  const write = writer(ledger, assets);
  assert.throws(() => write.check(), Defer);
  assert.throws(() => write({ event: "review-round" }, () => assert.fail("admitted")), Defer);
  assert.equal(readFileSync(ledger, "utf8"), '{"a":1}\n');
  assert.deepEqual(readdirSync(dir).sort(), ["assets.yaml", "ledger.jsonl"].sort());
});

/** A process that takes the writers' lock, says so, changes the ledger and lets go. */
const lockDb = new URL("../shared/lock-db.ts", import.meta.url).href;
const ROTATOR = `import { renameSync, writeFileSync } from "node:fs";
import { holdLockDb } from ${JSON.stringify(lockDb)};
const [real, change] = process.argv.slice(1);
const held = holdLockDb(real + ${JSON.stringify(LOCK)});
console.log("locked");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
if (change === "rotate") {
  renameSync(real, real + ".archive-0000000000000001");
  writeFileSync(real, "");
} else writeFileSync(real + change, "");
held.release();`;

/** The child's first line, or its exit when it ends before saying anything. */
const said = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.stdout?.once("data", () => resolve());
    child.once("exit", () => resolve());
  });
const exited = (child: ChildProcess) =>
  new Promise<[number | null, string | null]>((resolve) =>
    child.once("exit", (code, signal) => resolve([code, signal])),
  );

void test(
  "a rotation while the append waits for the lock puts the row in the new file",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async () => {
    for (const change of ["rotate", ".order"]) {
      const dir = folder();
      const { ledger, assets } = lay(dir, {
        name: change,
        assets: host(R),
        active: '{"seed":1}\n',
      });
      const write = writer(ledger, assets);
      const other = spawn(
        process.execPath,
        ["--input-type=module", "-e", ROTATOR, "--", ledger, change],
        {
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const done = exited(other);
      await said(other);
      if (change === "rotate") {
        assert.equal(
          write(ROW, () => undefined),
          undefined,
        );
        assert.equal(readFileSync(`${ledger}.archive-0000000000000001`, "utf8"), '{"seed":1}\n');
        const rows = readFileSync(ledger, "utf8").split("\n").filter(Boolean);
        assert.deepEqual(
          rows.map((line) => (JSON.parse(line) as { run_id: string }).run_id),
          ["r1"],
        );
      } else {
        // An ordered layout appears while the append waits: it defers and writes nothing.
        assert.throws(() => write(ROW, () => undefined), Defer);
        assert.equal(readFileSync(ledger, "utf8"), '{"seed":1}\n');
      }
      assert.deepEqual(await done, [0, null]);
    }
  },
);

const review = new URL("./entry.ts", import.meta.url).href;
const core = new URL("../../core/entry.ts", import.meta.url).href;
const ENGINE = `import { readFileSync } from "node:fs";
import { parseYaml } from ${JSON.stringify(core)};
import { reviewWriter } from ${JSON.stringify(review)};
const [rows, at, real, assets] = process.argv.slice(1);
const text = readFileSync(assets, "utf8");
const map = parseYaml(text, { pythonNumerals: true });
const write = reviewWriter(real, { map, text }, { env: process.env, skillVersion: "1.0.0", durable: false });
console.log("ready");
for (let row = 0; row < Number(rows); row++) {
  const id = "w" + at + "-" + row;
  if (write({ event: "review-round", run_id: id, model: id, repo: "r", ref: "main" }, () => undefined) !== undefined)
    process.exit(1);
}`;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const PYTHON_LOG = `import subprocess, sys
rows, orch, at = sys.argv[1:]
print("ready", flush=True)
for row in range(int(rows)):
    model = "w%s-%d" % (at, row)
    subprocess.run([sys.executable, "-B", orch, "log", "--event", "select", "--repo", "r", "--complexity", "standard",
                    "--risk", "low", "--provider", "p", "--model", model, "--effort", "low", "--role", "reviewer",
                    "--now", "2026-03-04T05:06:07Z"], check=True, stdout=subprocess.DEVNULL)`;
const WRITERS = 12;
const ROWS = 5;

const modelsOf = (texts: readonly string[]): string[] =>
  texts
    .flatMap((text) => text.split("\n"))
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as { model: string }).model);

void test(
  "review writers and Python's writers lose, repeat and misplace no row across rotations",
  { timeout: 240_000 },
  async () => {
    const dir = folder();
    const { ledger, assets } = lay(dir, { name: "busy", assets: host(R) });
    const seed = JSON.stringify({ event: "seed", model: "seed", pad: "x".repeat(R) }) + "\n";
    writeFileSync(ledger, seed);
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: "h",
      _AO_HANDED_OFF: "1",
    };
    const held = holdLockDb(ledger + LOCK);
    const writers = Array.from({ length: WRITERS }, (_, at) =>
      at % 3 === 0
        ? spawn("python3", ["-c", PYTHON_LOG, String(ROWS), orch, String(at)], {
            cwd: dir,
            env,
            stdio: ["ignore", "pipe", "inherit"],
          })
        : spawn(
            process.execPath,
            ["--input-type=module", "-e", ENGINE, "--", String(ROWS), String(at), ledger, assets],
            { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] },
          ),
    );
    const exits = Promise.all(writers.map(exited));
    await Promise.all(writers.map(said));
    assert.equal(readFileSync(ledger, "utf8"), seed, "nobody writes or rotates without the lock");
    held.release();
    assert.deepEqual(
      await exits,
      writers.map(() => [0, null]),
    );
    const archives = readdirSync(dir)
      .filter((name) => name.startsWith("ledger.jsonl.archive-"))
      .sort();
    assert.deepEqual(
      archives,
      archives.map((_, at) => `ledger.jsonl.archive-${String(at + 1).padStart(16, "0")}`),
    );
    const texts = [...archives, "ledger.jsonl"].map((name) =>
      readFileSync(join(dir, name), "utf8"),
    );
    // Every segment ends below R plus its longest row, so the rows fill at least this many archives.
    const all = texts.join("");
    const rows = all.split("\n").filter((line) => line !== "");
    const longest = Math.max(...rows.slice(1).map((line) => line.length + 1));
    const least = Math.ceil(all.length / (R + longest)) - 1;
    assert.ok(least >= 5 && archives.length >= least, `${archives.length} of ${least} rotations`);
    const expected = Array.from({ length: WRITERS * ROWS }, (_, at) => {
      return `w${Math.floor(at / ROWS)}-${at % ROWS}`;
    });
    assert.deepEqual(modelsOf(texts).sort(), ["seed", ...expected].sort());
    assert.equal(texts[0], seed, "the first archive is the ledger as it was");
    // The last row of an archive is the one that filled it.
    for (const text of texts.slice(0, -1)) {
      const last = text.lastIndexOf("\n", text.length - 2) + 1;
      assert.ok(text.endsWith("\n") && text.length >= R && last < R, `${last} ${text.length}`);
    }
  },
);
