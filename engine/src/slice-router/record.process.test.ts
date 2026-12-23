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
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/** The size at which `record.ts` rotates. */
const RECORD_LIMIT = 1024 * 1024;
import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";

const SECRET = "ghp_S3cretValue";

function box() {
  const dir = mkdtempSync(join(tmpdir(), "ao-record-"));
  const folder = join(dir, "state/agent-orchestration");
  const file = join(folder, "engine-calls.jsonl");
  return {
    dir,
    folder,
    file,
    env: { HOME: join(dir, "home"), XDG_STATE_HOME: join(dir, "state"), AO_ENGINE: "hybrid" },
    lines: () =>
      readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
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
      assert.equal(Number.isInteger(ms) && (ms as number) >= 0, true);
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
    assert.equal(statSync(at.file).mode & 0o777, 0o600);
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
    assert.equal(readFileSync(at.file, "utf8").includes("S3cret"), false);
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
    assert.equal(existsSync(at.file), false);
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
      existsSync(join(env.HOME, ".local/state/agent-orchestration/engine-calls.jsonl")),
      true,
    );
    const relative = { ...at.env, XDG_STATE_HOME: "relative-state", HOME: "relative-home" };
    await call(["classify"], relative);
    assert.deepEqual([existsSync("relative-state"), existsSync("relative-home")], [false, false]);
  } finally {
    at.done();
  }
});

await test("a loose mode is tightened before a row is written", async () => {
  const at = box();
  try {
    mkdirSync(at.folder, { recursive: true });
    writeFileSync(at.file, "");
    chmodSync(at.file, 0o644);
    await call(["classify"], at.env);
    assert.equal(statSync(at.file).mode & 0o777, 0o600);
  } finally {
    at.done();
  }
});

await test("a full file rotates once, keeping one older file", async () => {
  const at = box();
  try {
    mkdirSync(at.folder, { recursive: true });
    writeFileSync(`${at.file}.1`, "oldest");
    writeFileSync(at.file, "x".repeat(RECORD_LIMIT - 1));
    await call(["classify"], at.env);
    assert.equal(readFileSync(`${at.file}.1`, "utf8"), "oldest");
    await call(["classify"], at.env);
    assert.equal(statSync(`${at.file}.1`).size >= RECORD_LIMIT, true);
    assert.equal(at.lines().length, 1);
  } finally {
    at.done();
  }
});

await test("a symlink, a FIFO or an unusable folder is left alone and changes nothing", async () => {
  const plain = box();
  const expected = await call(["classify"], plain.env);
  plain.done();
  let reader = -1;
  const setups: Record<string, (at: ReturnType<typeof box>) => void> = {
    symlink: (at) => symlinkSync(join(at.dir, "target"), at.file),
    "symlink to a full file": (at) => {
      writeFileSync(join(at.dir, "target"), "x".repeat(RECORD_LIMIT));
      symlinkSync(join(at.dir, "target"), at.file);
    },
    fifo: (at) => assert.equal(spawnSync("mkfifo", [at.file]).status, 0),
    // A reader lets a write-only open succeed, so only the descriptor check refuses this one.
    "fifo with a reader": (at) => {
      assert.equal(spawnSync("mkfifo", [at.file]).status, 0);
      reader = openSync(at.file, constants.O_RDONLY | constants.O_NONBLOCK);
    },
    "folder is a file": (at) => {
      rmSync(at.folder, { recursive: true });
      writeFileSync(at.folder, "");
    },
  };
  for (const [name, setup] of Object.entries(setups)) {
    const at = box();
    try {
      mkdirSync(at.folder, { recursive: true });
      setup(at);
      assert.deepEqual(await call(["classify"], at.env), expected, name);
      if (name === "fifo with a reader") {
        assert.equal(readSync(reader, Buffer.alloc(1)), 0, name);
        closeSync(reader);
      }
      const target = join(at.dir, "target");
      if (existsSync(target)) assert.equal(statSync(target).size, RECORD_LIMIT, name);
      if (name.startsWith("symlink")) assert.equal(lstatSync(at.file).isSymbolicLink(), true, name);
      assert.equal(existsSync(`${at.file}.1`), false, name);
    } finally {
      at.done();
    }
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
    assert.equal(readFileSync(at.file, "utf8").includes(SECRET), false);
  } finally {
    at.done();
  }
});
