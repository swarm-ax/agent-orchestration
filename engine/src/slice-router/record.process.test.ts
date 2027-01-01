import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { readDeferHealth } from "./defer-health.ts";
import { readRecords, recordCall } from "./record.ts";
import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";

const EXPECTED_SKILL_VERSION = (() => {
  const text = readFileSync(
    new URL("../../../skills/agent-orchestration/SKILL.md", import.meta.url),
    "utf8",
  );
  const line = text.split("\n").find((row) => row.startsWith('  version: "'));
  const found = line?.slice('  version: "'.length).replace('"', "").trim();
  assert.notEqual(found, undefined, "SKILL.md front matter must contain a version");
  return found;
})();

/** The size at which `record.ts` stops writing to a day's file. */
const DAY_LIMIT = 1024 * 1024;

const SECRET = "ghp_S3cretValue";

const today = () => `engine-calls-${new Date().toISOString().slice(0, 10)}.jsonl`;

/** A record folder as the writer makes it. */
function ownFolder(folder: string) {
  mkdirSync(folder, { recursive: true });
  chmodSync(folder, 0o700);
}

const modeOf = (path: string) => statSync(path).mode & 0o777;

function box() {
  const dir = mkdtempSync(join(tmpdir(), "ao-record-"));
  const folder = join(dir, "state/agent-orchestration/engine-calls");
  // The comparison has its own tests (`shadow*.test.ts`); here the engine's answer is recorded.
  const env = {
    HOME: join(dir, "home"),
    XDG_STATE_HOME: join(dir, "state"),
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "0",
  };
  return {
    dir,
    folder,
    env,
    get file() {
      return join(folder, today());
    },
    lines: () => readRecords(env).records,
    text: () => readFileSync(join(folder, today()), "utf8"),
    allText: () =>
      existsSync(folder)
        ? readdirSync(folder)
            .filter((name) => name.startsWith("engine-calls-") && name.endsWith(".jsonl"))
            .toSorted()
            .map((name) => readFileSync(join(folder, name), "utf8"))
            .join("")
        : "",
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
    // Every stage 1 form counts as proven, so the engine's own answer is what is recorded.
    proven: new Set(["classify", "policy", "plan-check", "operator-turn"]),
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
  };
  return { code: await runPorted(argv, options), out: out.join("") };
}

const FIXED_DAY = "2026-03-02T12:00:00.000Z";
const pinClock = () => mock.timers.enable({ apis: ["Date"], now: Date.parse(FIXED_DAY) });

await test("a hybrid call records command, subcommand, flag names, stage, outcome and time", async () => {
  pinClock();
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
      {
        v: 1,
        command: "policy",
        flags: ["--repo", "--full"],
        stage: 1,
        exit: 3,
        skill_version: EXPECTED_SKILL_VERSION,
      },
      {
        v: 1,
        command: "operator-turn",
        sub: "status",
        flags: ["--owner"],
        stage: 1,
        exit: 3,
        skill_version: EXPECTED_SKILL_VERSION,
      },
      {
        v: 1,
        command: "operator-turn",
        sub: "acquire",
        flags: ["--owner"],
        stage: null,
        defer: "stage not approved",
        skill_version: EXPECTED_SKILL_VERSION,
      },
    ]);
    assert.deepEqual(
      [modeOf(join(at.folder, "..")), modeOf(at.folder), modeOf(at.file)],
      [0o700, 0o700, 0o600],
    );
    assert.equal(at.text().split("\n").length, rows.length + 1);
  } finally {
    mock.timers.reset();
    at.done();
  }
});

await test("no value of any argument reaches the file", async () => {
  pinClock();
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
    mock.timers.reset();
    at.done();
  }
});

await test("the off switch leaves an existing folder and file as they are", async () => {
  pinClock();
  const at = box();
  try {
    ownFolder(at.folder);
    writeFileSync(at.file, "kept\n");
    chmodSync(at.file, 0o640);
    await call(["classify"], { ...at.env, AO_ENGINE_RECORD: "0" });
    assert.deepEqual(readdirSync(at.folder), [today()]);
    assert.equal(at.text(), "kept\n");
    assert.deepEqual([modeOf(at.folder), modeOf(at.file)], [0o700, 0o640]);
  } finally {
    mock.timers.reset();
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
  pinClock();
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
    mock.timers.reset();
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
      ownFolder(join(at.dir, "target"));
      symlinkSync(join(at.dir, "target"), at.folder);
    },
    "dangling link": (at) => symlinkSync(join(at.dir, "target"), at.folder),
    file: (at) => writeFileSync(at.folder, "kept"),
    "another user's": (at) => {
      ownFolder(at.folder);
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
        assert.deepEqual([readdirSync(target), modeOf(target)], [[], 0o700]);
        assert.equal(lstatSync(at.folder).isSymbolicLink(), true);
      }
      if (name === "dangling link") assert.equal(existsSync(target), false);
      if (name === "file") assert.equal(readFileSync(at.folder, "utf8"), "kept");
      if (name === "another user's")
        assert.deepEqual([readdirSync(at.folder), modeOf(at.folder)], [[], 0o700]);
    } finally {
      mock.restoreAll();
      at.done();
    }
  }
});

await test("an existing folder with another mode is not adopted", () => {
  for (const mode of [0o777, 0o755, 0o500]) {
    const at = box();
    try {
      mkdirSync(at.folder, { recursive: true });
      chmodSync(at.folder, mode);
      record(at.env);
      assert.deepEqual([readdirSync(at.folder), modeOf(at.folder)], [[], mode]);
    } finally {
      chmodSync(at.folder, 0o700);
      at.done();
    }
  }
});

await test("a link or a FIFO at the day file is not written, and does not block", () => {
  pinClock();
  try {
    for (const kind of ["link", "fifo", "fifo with a reader"]) {
      const at = box();
      let reader = -1;
      try {
        ownFolder(at.folder);
        const target = join(at.dir, "target");
        if (kind === "link") {
          writeFileSync(target, "kept\n");
          symlinkSync(target, at.file);
        } else {
          assert.equal(spawnSync("mkfifo", [at.file]).status, 0);
        }
        if (kind === "fifo with a reader")
          reader = openSync(at.file, constants.O_RDONLY | constants.O_NONBLOCK);
        record(at.env);
        if (kind === "link") assert.equal(readFileSync(target, "utf8"), "kept\n");
        if (reader !== -1) assert.equal(readSync(reader, Buffer.alloc(1)), 0, kind);
      } finally {
        if (reader !== -1) closeSync(reader);
        at.done();
      }
    }
  } finally {
    mock.timers.reset();
  }
});

await test("another user's day file is not written", () => {
  pinClock();
  const at = box();
  const uid = process.getuid?.() ?? 0;
  try {
    ownFolder(at.folder);
    writeFileSync(at.file, "kept\n");
    // The folder is looked at first and is ours; the file is not.
    let looks = 0;
    mock.method(process as { getuid: () => number }, "getuid", () =>
      looks++ === 0 ? uid : uid + 1,
    );
    record(at.env);
    assert.equal(at.text(), "kept\n");
  } finally {
    mock.restoreAll();
    mock.timers.reset();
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
    atClock("2026-03-02T00:00:00.001Z", () => record(at.env));
    assert.deepEqual(readdirSync(at.folder).toSorted(), [
      "engine-calls-2026-03-01.jsonl",
      "engine-calls-2026-03-02.jsonl",
    ]);
    assert.deepEqual(
      readRecords(at.env).records.map((row) => row.at),
      ["2026-03-01T23:59:59.999Z", "2026-03-02T00:00:00.001Z"],
    );
    assert.equal(at.allText().split("\n").length, 3);
  } finally {
    at.done();
  }
});

await test("a day file at the limit gets no more lines", () => {
  pinClock();
  const at = box();
  try {
    ownFolder(at.folder);
    writeFileSync(at.file, "x".repeat(DAY_LIMIT - 2) + "\n");
    record(at.env);
    const size = statSync(at.file).size;
    assert.equal(size > DAY_LIMIT, true);
    writeFileSync(at.file, "x".repeat(DAY_LIMIT - 1) + "\n");
    record(at.env);
    assert.equal(statSync(at.file).size, DAY_LIMIT);
  } finally {
    mock.timers.reset();
    at.done();
  }
});

await test("an overlong line is skipped", () => {
  pinClock();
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
    mock.timers.reset();
    at.done();
  }
});

await test("a day's first record deletes day files past the age limit, and nothing else", () => {
  const at = box();
  try {
    ownFolder(at.folder);
    const day = (date: string) => `engine-calls-${date}.jsonl`;
    // The last two are not this record's files, however old their names look.
    const names = [day("2026-01-30"), day("2026-01-31"), day("2026-03-01")];
    const diffs = ["engine-calls-2026-01-30.diffs.jsonl", "engine-calls-2026-01-31.diffs.jsonl"];
    for (const name of [...names, ...diffs, "2020-01-01.jsonl", "engine-calls-2020-01-01.txt"])
      writeFileSync(join(at.folder, name), "");
    atClock("2026-03-02T12:00:00Z", () => record(at.env));
    assert.deepEqual(readdirSync(at.folder).toSorted(), [
      "2020-01-01.jsonl",
      "engine-calls-2020-01-01.txt",
      "engine-calls-2026-01-31.diffs.jsonl",
      day("2026-01-31"),
      day("2026-03-01"),
      day("2026-03-02"),
    ]);
  } finally {
    at.done();
  }
});

await test("the reader skips and counts torn and invalid lines, and returns the rest", () => {
  pinClock();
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
    mock.timers.reset();
    at.done();
  }
});

await test("a last line with no newline is skipped, even one that parses", () => {
  pinClock();
  const at = box();
  try {
    record(at.env);
    const good = at.text();
    writeFileSync(at.file, `${good}${good.trim()}`);
    const read = readRecords(at.env);
    assert.deepEqual([read.records.length, read.skipped], [1, 1]);
  } finally {
    mock.timers.reset();
    at.done();
  }
});

await test("a day file gone after the listing is passed over, other failures are not", () => {
  const at = box();
  try {
    record(at.env);
    // Listed, and absent when read, as one pruned in between.
    symlinkSync(join(at.dir, "gone"), join(at.folder, "engine-calls-2000-01-01.jsonl"));
    const read = readRecords(at.env);
    assert.deepEqual([read.records.length, read.skipped], [1, 0]);
    mkdirSync(join(at.folder, "engine-calls-2000-01-02.jsonl"));
    assert.throws(() => readRecords(at.env), { code: "EISDIR" });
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
        timeout: PROCESS_HANG_TIMEOUT_MS,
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
      // Python's own answer, as the launcher's child gives it: no hand-off to scripts/orch.
      const python = run("python3", [orch.pathname, ...args], {
        _AO_LAUNCHER_PID: String(process.pid),
      });
      const off = run(process.execPath, [cli, ...args], { AO_ENGINE_RECORD: "0" });
      const on = run(process.execPath, [cli, ...args], {});
      assert.deepEqual(off, python, args.join(" "));
      assert.deepEqual(on, python, args.join(" "));
    }
    assert.equal(at.lines().length, forms.length);
    assert.equal(at.allText().includes(SECRET), false);
  } finally {
    at.done();
  }
});

await test("handler failed records err_class and safe err_code without leaking error details", async () => {
  const at = box();
  try {
    const runWith = (error: unknown, mode: "defer" | "throw") => {
      const dispatch: Dispatch = () => {
        if (mode === "throw") throw error;
        noteHandlerError(error);
        return {
          status: "defer",
          reason: `handler failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      };
      return runPorted(["classify"], {
        native: true,
        node: false,
        env: mode === "throw" ? { ...at.env, AO_ENGINE_SHADOW: "1" } : at.env,
        cwd: "/work",
        read: () => undefined,
        load: () => Promise.resolve(dispatch),
        proven: mode === "throw" ? new Set() : new Set(["classify"]),
        random: () => 0,
        stdout: () => {},
        stderr: () => {},
      });
    };

    await runWith(new TypeError(`boom /secret/path ${SECRET}`), "defer");
    await runWith(
      Object.assign(new Error(`/secret/db ${SECRET}`), { code: "SQLITE_BUSY" }),
      "defer",
    );
    await runWith(`raw-secret-string-${SECRET}`, "defer");
    await runWith(Object.assign(new Error("bad code"), { code: "/etc/passwd" }), "throw");
    await call(["policy"], at.env, "repeated flag");

    const text = at.allText();
    assert.equal(text.includes("S3cret"), false);
    assert.equal(text.includes("/secret/"), false);
    assert.equal(text.includes("/etc/passwd"), false);
    assert.equal(text.includes("raw-secret-string"), false);

    const rows = at.lines().map(({ defer, err_class, err_code }) => ({
      defer,
      err_class,
      err_code,
    }));
    assert.deepEqual(rows, [
      { defer: "handler failed", err_class: "TypeError", err_code: undefined },
      { defer: "handler failed", err_class: "Error", err_code: "SQLITE_BUSY" },
      { defer: "handler failed", err_class: "NonError", err_code: undefined },
      { defer: "handler failed", err_class: "Error", err_code: undefined },
      { defer: "repeated flag", err_class: undefined, err_code: undefined },
    ]);
  } finally {
    at.done();
  }
});

await test("hybrid records land-check but leaves the answer to Python", async () => {
  const at = box();
  try {
    const result = await call(["land-check", "--ref", "PR-7", "--risk", "low"], at.env);
    assert.deepEqual(result, { code: undefined, out: "" });
    assert.deepEqual(
      at.lines().map(({ at: _at, ms: _ms, ...row }) => row),
      [
        {
          v: 1,
          command: "land-check",
          flags: ["--ref", "--risk"],
          stage: null,
          defer: "stage not approved",
          skill_version: EXPECTED_SKILL_VERSION,
        },
      ],
    );
  } finally {
    at.done();
  }
});

await test("readRecords and readDeferHealth stay tolerant of old rows without skill_version", () => {
  pinClock();
  const at = box();
  try {
    ownFolder(at.folder);
    const oldRow = JSON.stringify({
      v: 1,
      at: FIXED_DAY,
      command: "policy",
      flags: ["--full"],
      stage: 1,
      exit: 0,
      ms: 5,
    });
    writeFileSync(at.file, `${oldRow}\n`);
    const read = readRecords(at.env);
    assert.equal(read.skipped, 0);
    assert.equal(read.records.length, 1);
    assert.equal(read.records[0]?.skill_version, undefined);
    const health = readDeferHealth(at.env, {
      now: Date.parse(FIXED_DAY),
      proven: new Set(["policy"]),
    });
    assert.equal(health.length, 1);
    const [policyHealth] = health;
    assert.ok(policyHealth !== undefined);
    assert.equal(policyHealth.answered, 1);
    assert.equal(policyHealth.deferred, 0);
  } finally {
    mock.timers.reset();
    at.done();
  }
});
