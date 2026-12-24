import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { readRecords, recordCall } from "./record.ts";
import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";

/** The size at which `record.ts` stops writing to a day's file. */
const DAY_LIMIT = 1024 * 1024;

const SECRET = "ghp_S3cretValue";

const today = () => `${new Date().toISOString().slice(0, 10)}.jsonl`;

const modeOf = (path: string) => statSync(path).mode & 0o777;

function box() {
  const dir = mkdtempSync(join(tmpdir(), "ao-record-"));
  const folder = join(dir, "state/agent-orchestration/engine-calls");
  const env = { HOME: join(dir, "home"), XDG_STATE_HOME: join(dir, "state"), AO_ENGINE: "hybrid" };
  return {
    dir,
    folder,
    env,
    get file() {
      return join(folder, today());
    },
    lines: () => readRecords(env).records,
    text: () => readFileSync(join(folder, today()), "utf8"),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function call(argv: string[], env: Record<string, string>, reason?: string) {
  const out: string[] = [];
  const dispatch: Dispatch = () =>
    reason === undefined
      ? { status: "handled", exitCode: 3, stdout: "out\n", stderr: "err\n" }
      : { status: "defer", reason };
  const options: WireOptions = {
    native: true,
    node: false,
    env,
    cwd: "/work",
    read: () => undefined,
    load: () => Promise.resolve(dispatch),
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
  };
  return { code: await runPorted(argv, options), out: out.join("") };
}

await test("a hybrid call records command, subcommand, flag names, stage, outcome and time", async () => {
  const at = box();
  try {
    await call(["policy", "--repo", "/secret/path", "--full"], at.env);
    await call(["operator-turn", "status", "--owner=t-1"], at.env);
    await call(["operator-turn", "acquire", "--owner", "t-1"], at.env);
    const rows = at.lines().map(({ at: when, ms, ...rest }) => {
      assert.equal(new Date(String(when)).toISOString(), when);
      assert.equal(Number.isInteger(ms) && Number(ms) >= 0, true);
      return rest;
    });
    assert.deepEqual(rows, [
      { v: 1, command: "policy", flags: ["--repo", "--full"], stage: 1, exit: 3 },
      { v: 1, command: "operator-turn", sub: "status", flags: ["--owner"], stage: 1, exit: 3 },
      {
        v: 1,
        command: "operator-turn",
        sub: "acquire",
        flags: ["--owner"],
        stage: null,
        defer: "stage not approved",
      },
    ]);
    assert.deepEqual(
      [modeOf(join(at.folder, "..")), modeOf(at.folder), modeOf(at.file)],
      [0o700, 0o700, 0o600],
    );
    assert.equal(at.text().split("\n").length, rows.length + 1);
  } finally {
    at.done();
  }
});

await test("no value of any argument reaches the file", async () => {
  const at = box();
  try {
    const values = [SECRET, `--${SECRET}`, `-${SECRET}`, `--repo=${SECRET}`, "--", "--full"];
    await call(["classify", ...values], at.env);
    await call(["operator-turn", SECRET], at.env, SECRET);
    await call(["policy"], at.env, `handler failed: ENOENT ${SECRET}`);
    await call(["policy"], at.env, `${SECRET}: expected a top-level mapping`);
    await call(["policy"], at.env, "repeated flag");
    await call(["policy"], at.env, "default native preference; Node 26 runtime unavailable");
    assert.equal(at.text().includes("S3cret"), false);
    const rows = at.lines();
    assert.deepEqual(rows[0]?.flags, ["--?", "--?", "--repo"]);
    assert.equal(rows[1]?.sub, undefined);
    assert.deepEqual(
      rows.slice(1).map((row) => row.defer),
      ["stage not approved", "handler failed", "other", "repeated flag", "Node 26 unavailable"],
    );
  } finally {
    at.done();
  }
});

await test("ts, python and the off switch record nothing", async () => {
  const at = box();
  try {
    for (const over of [{ AO_ENGINE: "ts" }, { AO_ENGINE: "python" }, { AO_ENGINE_RECORD: "0" }])
      await call(["classify"], { ...at.env, ...over });
    assert.equal(existsSync(at.env.XDG_STATE_HOME), false);
  } finally {
    at.done();
  }
});

await test("without XDG_STATE_HOME the file is under HOME; with no absolute folder, nowhere", async () => {
  const at = box();
  try {
    const { XDG_STATE_HOME: _, ...env } = at.env;
    await call(["classify"], env);
    assert.equal(
      existsSync(join(env.HOME, ".local/state/agent-orchestration/engine-calls", today())),
      true,
    );
    const relative = { ...at.env, XDG_STATE_HOME: "relative-state", HOME: "relative-home" };
    await call(["classify"], relative);
    assert.deepEqual([existsSync("relative-state"), existsSync("relative-home")], [false, false]);
  } finally {
    at.done();
  }
});

/** One `classify` row written now; a start in the future makes `ms` 0, so every row is as long. */
const record = (env: Record<string, string>, args: string[] = []) =>
  recordCall(env, ["classify", ...args], Number.MAX_SAFE_INTEGER, { exit: 0 });

await test("a record folder that is a link, a file or another user's gets nothing", async () => {
  const plain = box();
  const expected = await call(["classify"], plain.env);
  plain.done();
  const uid = process.getuid?.() ?? 0;
  const setups: Record<string, (at: ReturnType<typeof box>) => void> = {
    "link to a folder": (at) => {
      mkdirSync(join(at.dir, "target"), { mode: 0o755 });
      symlinkSync(join(at.dir, "target"), at.folder);
    },
    "dangling link": (at) => symlinkSync(join(at.dir, "target"), at.folder),
    file: (at) => writeFileSync(at.folder, "kept"),
    "another user's": (at) => {
      mkdirSync(at.folder);
      chmodSync(at.folder, 0o755);
      mock.method(process as { getuid: () => number }, "getuid", () => uid + 1);
    },
  };
  for (const [name, setup] of Object.entries(setups)) {
    const at = box();
    try {
      mkdirSync(join(at.folder, ".."), { recursive: true });
      setup(at);
      assert.deepEqual(await call(["classify"], at.env), expected, name);
      mock.restoreAll();
      const target = join(at.dir, "target");
      if (name === "link to a folder") {
        assert.deepEqual([readdirSync(target), modeOf(target)], [[], 0o755]);
        assert.equal(lstatSync(at.folder).isSymbolicLink(), true);
      }
      if (name === "dangling link") assert.equal(existsSync(target), false);
      if (name === "file") assert.equal(readFileSync(at.folder, "utf8"), "kept");
      if (name === "another user's")
        assert.deepEqual([readdirSync(at.folder), modeOf(at.folder)], [[], 0o755]);
    } finally {
      mock.restoreAll();
      at.done();
    }
  }
});

await test("an own record folder that others could reach is made private", () => {
  const at = box();
  try {
    mkdirSync(at.folder, { recursive: true });
    chmodSync(at.folder, 0o777);
    record(at.env);
    assert.equal(modeOf(at.folder), 0o700);
    assert.equal(at.lines().length, 1);
  } finally {
    at.done();
  }
});

/** Runs `body` with the clock fixed at `at`. */
function atClock(when: string, body: () => void) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse(when) });
  try {
    body();
  } finally {
    mock.timers.reset();
  }
}

await test("each UTC day has its own file, and the reader reads them oldest first", () => {
  const at = box();
  try {
    atClock("2026-03-01T23:59:59.999Z", () => record(at.env));
    atClock("2026-03-02T00:00:00.000Z", () => record(at.env));
    assert.deepEqual(readdirSync(at.folder).toSorted(), ["2026-03-01.jsonl", "2026-03-02.jsonl"]);
    assert.deepEqual(
      readRecords(at.env).records.map((row) => row.at),
      ["2026-03-01T23:59:59.999Z", "2026-03-02T00:00:00.000Z"],
    );
  } finally {
    at.done();
  }
});

await test("a day file at the limit gets no more lines", () => {
  const at = box();
  try {
    mkdirSync(at.folder, { recursive: true });
    writeFileSync(at.file, "x".repeat(DAY_LIMIT - 2) + "\n");
    record(at.env);
    const size = statSync(at.file).size;
    assert.equal(size > DAY_LIMIT, true);
    writeFileSync(at.file, "x".repeat(DAY_LIMIT - 1) + "\n");
    record(at.env);
    assert.equal(statSync(at.file).size, DAY_LIMIT);
  } finally {
    at.done();
  }
});

await test("an overlong line is skipped", () => {
  const at = box();
  try {
    record(at.env, Array<string>(1000).fill("-x"));
    record(at.env);
    assert.deepEqual(
      at.lines().map((row) => row.flags),
      [[]],
    );
    assert.equal(at.text().split("\n").length, 2);
  } finally {
    at.done();
  }
});

await test("a day's first record deletes day files past the age limit, and nothing else", () => {
  const at = box();
  try {
    mkdirSync(at.folder, { recursive: true });
    const names = ["2026-01-30.jsonl", "2026-01-31.jsonl", "2026-03-01.jsonl", "2020-01-01.txt"];
    for (const name of names) writeFileSync(join(at.folder, name), "");
    atClock("2026-03-02T12:00:00Z", () => record(at.env));
    assert.deepEqual(readdirSync(at.folder).toSorted(), [
      "2020-01-01.txt",
      "2026-01-31.jsonl",
      "2026-03-01.jsonl",
      "2026-03-02.jsonl",
    ]);
  } finally {
    at.done();
  }
});

await test("the reader skips and counts torn and invalid lines, and returns the rest", () => {
  const at = box();
  try {
    record(at.env);
    const good = at.text();
    const broken = [
      ['"v":1', '"v":2'],
      ['"at":', '"was":'],
      ['"command":"classify"', '"command":1'],
      ['"flags":[]', '"flags":{}'],
      ['"ms":0', '"ms":"0"'],
    ] as const;
    const invalid = ["null", "[1]", "7", ...broken.map(([a, b]) => good.replace(a, b).trim())];
    const torn = good.slice(0, 20);
    writeFileSync(at.file, `${good}${invalid.join("\n")}\n\n${torn}${good}${good}${torn}`);
    const read = readRecords(at.env);
    assert.equal(read.records.length, 2);
    // Each invalid row, the torn line that took the next row with it, and the torn tail.
    assert.equal(read.skipped, invalid.length + 2);
  } finally {
    at.done();
  }
});

await test("the reader finds nothing where nothing was recorded", () => {
  const at = box();
  try {
    assert.deepEqual(readRecords(at.env), { records: [], skipped: 0 });
    assert.deepEqual(readRecords({}), { records: [], skipped: 0 });
    assert.equal(existsSync(at.env.XDG_STATE_HOME), false);
  } finally {
    at.done();
  }
});

await test("the real CLI answers the same bytes with recording on, off and in Python", () => {
  const cli = new URL("../cli.ts", import.meta.url).pathname;
  const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
  const forms = [
    ["classify", "--size", "1", "--uncertainty", "1", "--deps", "1", "--consequences", "1"].concat([
      "--verification",
      "1",
      "--coordination",
      "1",
    ]),
    ["policy"],
    ["plan-check", "missing.md"],
    ["operator-turn", "status"],
    ["operator-turn", "status", "--resource", SECRET],
  ];
  const at = box();
  try {
    mkdirSync(join(at.dir, "work"));
    const run = (file: string, args: string[], env: Record<string, string>) => {
      const done = spawnSync(file, args, {
        cwd: join(at.dir, "work"),
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...at.env,
          PATH: process.env.PATH ?? "",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          ...env,
        },
      });
      return [done.status, done.stdout, done.stderr];
    };
    for (const args of forms) {
      const python = run("python3", [orch.pathname, ...args], {});
      const off = run(process.execPath, [cli, ...args], { AO_ENGINE_RECORD: "0" });
      const on = run(process.execPath, [cli, ...args], {});
      assert.deepEqual(off, python, args.join(" "));
      assert.deepEqual(on, python, args.join(" "));
    }
    assert.equal(at.lines().length, forms.length);
    assert.equal(at.text().includes(SECRET), false);
  } finally {
    at.done();
  }
});
