import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { executeRpc } from "../../rpc-executor.ts";
import { dispatchSliceC } from "../../slice-router/slice-c.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import type { Dispatch } from "../../slice-router/wire.ts";

// The public route with a scripted agy, against Python on the same seed and paths.
// Answered: exit, output, agy calls (home, folder, argv), assets, history and locks all match.
// Deferred: no agy call and no change to any file.
// Never: a second call for a target, or Python after a call, however the transport ends.
const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const BRIDGE = resolve(import.meta.dirname, "../../../bridge.py");
const NOW = "2026-12-25T12:00:00+00:00";
const HEAD = "version: 1\nproviders:\n";
const A = "  - id: antigravity\n";
const row = (id: string, probe: string) => `  - id: ${id}\n    probe: {${probe}}\n`;
const OTHER = row("other", "kind: antigravity, home: ~/other");
const bucket = (remaining_fraction: number) => ({
  remaining_fraction,
  window: "weekly",
  reset_time: "2026-12-29T00:00:00Z",
});
const USAGE = JSON.stringify({
  command: {
    data: {
      groups: [
        { name: "Fast", models: ["Local Name", "unknown"], buckets: [bucket(0.8)] },
        { name: "Deep", models: ["deep"], buckets: [bucket(0.01)] },
      ],
    },
  },
});
const GOOD = `cat <<'EOF'\n${USAGE}\nEOF`;

type Seed = {
  readonly rows?: string | undefined;
  readonly agy?: string | undefined;
  readonly path?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
};

function box(
  t: TestContext,
  { rows, agy = GOOD, path = "ROOT/bin", args = [], cwd = "ROOT/work" }: Seed,
) {
  const home = fs.mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "probe-agy-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: path.replaceAll("ROOT", home) + ":/usr/bin:/bin",
    TZ: "UTC",
    AO_HOST_ID: "probe-agy",
    AO_LEDGER_CACHE: "0",
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
  };
  const file = join(home, "cfg/assets.yaml");
  function seed() {
    for (const name of fs.readdirSync(home)) fs.rmSync(join(home, name), { recursive: true });
    for (const dir of ["cfg", "work", "bin", "other"]) fs.mkdirSync(join(home, dir));
    if (rows !== undefined) fs.writeFileSync(file, HEAD + rows, { mode: 0o600 });
    fs.writeFileSync(
      join(home, "cfg/catalog.local.yaml"),
      "models:\n  - {id: local-model, provider: antigravity, name: Local Name}\n",
    );
    const script = `#!/bin/sh\necho "$HOME $(pwd) $*" >> ${home}/calls\n${agy.replaceAll("ROOT", home)}\n`;
    fs.writeFileSync(join(home, "bin/agy"), script, { mode: 0o700 });
  }
  seed();
  return {
    home,
    cwd: cwd.replace("ROOT", home),
    env,
    file,
    seed,
    argv: ["probe", "--assets", file, "--now", NOW, ...args],
  };
}
type Box = ReturnType<typeof box>;

const calls = ({ home }: Box) => {
  const path = join(home, "calls");
  return fs.existsSync(path) ? fs.readFileSync(path, "utf8").trim().split("\n") : [];
};

const ID = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
function tree({ home }: Box) {
  return fs
    .readdirSync(home, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(home, name);
      const info = fs.lstatSync(path);
      const opaque = !info.isFile() || name.endsWith(".sqlite");
      return [name, info.mode, opaque ? "" : fs.readFileSync(path, "utf8").replace(ID, "ID")];
    });
}

async function native(f: Box, load?: () => Promise<Dispatch>, stdout?: (text: string) => void) {
  const out = { stdout: "", stderr: "" };
  const status = await runNodePorted(f.argv, {
    env: { ...f.env, AO_ENGINE: "ts" },
    cwd: f.cwd,
    stdout: stdout ?? ((text) => (out.stdout += text)),
    stderr: (text) => (out.stderr += text),
    python: () => assert.fail("Python ran beside the native probe"),
    ...(load === undefined ? {} : { load }),
  });
  return { status, ...out };
}

function oracle(f: Box) {
  const py = spawnSync("python3", ["-B", ORCH, ...f.argv], {
    cwd: f.cwd,
    env: { ...f.env, AO_ENGINE: "python", AO_NATIVE: "0" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ifError(py.error);
  return { status: py.status, stdout: py.stdout, stderr: py.stderr };
}

/** The native run and every reason it deferred for. */
async function traced(f: Box) {
  const reasons: string[] = [];
  const run = await native(f, () =>
    Promise.resolve((command, argv, ctx) => {
      const out = dispatchSliceC(command, argv, ctx);
      if (out.status === "defer") reasons.push(out.reason);
      return out;
    }),
  );
  return { ...run, reasons };
}

const TARGET = ["--provider", "antigravity"];
const ALL = ["--available", "antigravity:m,other:m,odd:m"];
const answered: readonly (readonly [string, Seed, number, number?])[] = [
  ["explicit", { rows: A, args: TARGET }, 1],
  [
    "partial approval readings",
    {
      rows:
        A +
        OTHER +
        `preferences:
  approved_fast: [{target: antigravity, until: next-reset}, {target: other, until: next-reset}]
  approved_emergency: [{target: "antigravity:*", until: "reset:weekly"}]
`,
      args: ALL,
      agy: `case "$HOME" in */other) exit 7;; esac\n${GOOD}`,
    },
    2,
  ],
  ["implicit", { rows: A, cwd: process.cwd() }, 1],
  ["alias", { rows: `${A}    aliases: [agy-pool]\n`, args: ["--provider", "agy-pool"] }, 1],
  ["relative PATH", { rows: A, args: TARGET, path: "../missing:../bin" }, 1],
  [
    "exhausted group",
    { rows: row("antigravity", "kind: antigravity, group: DEEP"), args: TARGET },
    1,
    4,
  ],
  ["account home", { rows: OTHER, args: ["--provider", "other", "--full"] }, 1],
  ["two accounts", { rows: A + OTHER, args: ALL }, 2],
  [
    "failing second account",
    { rows: A + OTHER, args: ALL, agy: `case "$HOME" in */other) exit 7;; esac\n${GOOD}` },
    2,
  ],
  ["unknown text kind", { rows: A + row("odd", "kind: odd"), args: ALL }, 1],
  ["exit", { rows: A, args: TARGET, agy: "exit 7" }, 1],
  ["empty output", { rows: A, args: TARGET, agy: "exit 0" }, 1],
  ["bad JSON", { rows: A, args: TARGET, agy: "echo '{'" }, 1],
  [
    "no matching group",
    { rows: row("antigravity", "kind: antigravity, group: z"), args: TARGET },
    1,
  ],
  [
    "not installed",
    { rows: A + row("other", "kind: antigravity, group: deep"), args: ALL, path: "ROOT/none" },
    0,
  ],
  ["filtered out", { rows: `${A}  - id: manual\n`, args: ["--provider", "manual"] }, 0],
  ["init", { args: ["--init"] }, 1],
  ["unsaved", { args: TARGET }, 1],
];
for (const [name, given, count, exit = 0] of answered) {
  void test(`native Antigravity matches Python: ${name}`, async (t) => {
    const f = box(t, given);
    const py = oracle(f);
    assert.equal(py.status, exit, py.stdout + py.stderr);
    assert.equal(calls(f).length, count);
    const expected = tree(f);
    f.seed();
    assert.deepEqual(await native(f), py);
    assert.deepEqual(tree(f), expected);
  });
}

void test("an unobserved reset defers before any agy call", async (t) => {
  const f = box(t, {
    rows:
      A +
      `  - id: omitted
    resets_at: 2026-12-29T00:00:00Z
preferences:
  approved_fast: [{target: omitted, until: reset}]
`,
    args: TARGET,
  });
  const before = tree(f);
  const result = await traced(f);
  assert.equal(result.status, undefined);
  assert.deepEqual(result.reasons, ["approval reset belongs to an unobserved provider"]);
  assert.deepEqual(calls(f), []);
  assert.deepEqual(tree(f), before);
});

void test("native Antigravity --capabilities matches Python", async (t) => {
  const f = box(t, {
    rows: A + row("other", "kind: antigravity, home: ~/other"),
    args: [...ALL, "--capabilities"],
  });
  const py = oracle(f);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(calls(f).length, 2);
  const expected = tree(f);
  f.seed();
  assert.deepEqual(await native(f), py);
  assert.deepEqual(tree(f), expected);
});

void test("native Antigravity defers untouched before dispatch: keyed capabilities", async (t) => {
  const f = box(t, {
    rows: A + row("other", "kind: antigravity, home: ~/other"),
    args: [...ALL, "--capabilities", "--idempotency-key=test"],
  });
  const before = tree(f);
  const { reasons, ...run } = await traced(f);
  assert.deepEqual(run, { status: undefined, stdout: "", stderr: "" });
  assert.deepEqual(reasons, []);
  assert.deepEqual(calls(f), []);
  assert.deepEqual(tree(f), before);
});

for (const [name, probe, reason] of [
  ["an invalid Claude account beside it", "kind: claude, config_dir: [x]", "unknown probe account"],
  ["an unknown account", "kind: antigravity, home: [x]", "unknown probe account"],
  [
    "another user's home",
    "kind: antigravity, home: ~someone",
    "agy home needs caller account resolution",
  ],
] as const) {
  void test(`native Antigravity defers untouched: ${name}`, async (t) => {
    const f = box(t, { rows: A + row("other", probe), args: ALL });
    const before = tree(f);
    const { reasons, ...run } = await traced(f);
    assert.deepEqual(run, { status: undefined, stdout: "", stderr: "" });
    if (reason === "unknown probe account") {
      const [msg = ""] = reasons;
      assert.equal(reasons.length, 1);
      assert.ok(msg.startsWith("unknown probe account (other:"), msg);
      assert.ok(msg.includes("--provider antigravity"), msg);
    } else {
      assert.deepEqual(reasons, [reason]);
    }
    assert.deepEqual(calls(f), []);
    assert.deepEqual(tree(f), before);
  });
}

for (const [name, after] of [
  ["throws", () => assert.fail("dispatcher")],
  ["defers", () => ({ status: "defer", reason: "late" }) as const],
] as const) {
  for (const agy of [GOOD, "exit 7"]) {
    void test(`a dispatcher that ${name} after agy ran ${agy === GOOD ? "well" : "badly"} never reaches Python`, async (t) => {
      const f = box(t, { rows: A, args: TARGET, agy });
      const dispatch: Dispatch = (command, argv, ctx) => {
        dispatchSliceC(command, argv, ctx);
        return after();
      };
      const run = await native(f, () => Promise.resolve(dispatch));
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.match(run.stderr, pythonRegex("skipped Python fallback\naction: run .* check"));
      assert.equal(calls(f).length, 1);
    });
  }
}

void test("a lost answer is not retried", async (t) => {
  const f = box(t, { rows: A, args: TARGET });
  const lost = native(f, undefined, () => {
    throw new Error("EPIPE");
  });
  await assert.rejects(lost, pythonRegex("EPIPE"));
  assert.equal(calls(f).length, 1);
});

void test("agy runs after the assets lock and before ledger publication", async (t) => {
  const f = box(t, { rows: A, args: TARGET, agy: `ls ROOT/cfg > "$HOME/seen"\n${GOOD}` });
  const run = await native(f);
  assert.equal(run.status, 0);
  assert.equal(
    fs.readFileSync(join(f.home, "seen"), "utf8"),
    "assets.yaml\nassets.yaml.lock.sqlite\ncatalog.local.yaml\n",
  );
});

for (const [name, agy] of [
  ["a good reading", GOOD],
  ["a failed agy", "exit 7"],
  ["another writer", `echo "# edit" >> ROOT/cfg/assets.yaml\n${GOOD}`],
] as const) {
  void test(`a prefixed RPC probe asks agy once and matches Python: ${name}`, (t) => {
    const f = box(t, { rows: A, args: ["--available", "antigravity:m"], agy });
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "probe", argv: f.argv.slice(1), harness: "codex" },
    });
    const py = spawnSync("sh", ["-c", `umask 022; exec python3 -I -B "$0"`, BRIDGE], {
      cwd: f.cwd,
      env: { ...f.env, AO_ENGINE: "python", AO_NATIVE: "0" },
      input: request,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(py.status, 0, py.stderr);
    assert.equal(calls(f).length, 1);
    const expected = tree(f);
    f.seed();
    // `undefined` is a deferral, which a transport hands to Python.
    const reply = executeRpc(Buffer.from(request), {
      cwd: f.cwd,
      env: f.env,
      umask: 0o022,
    });
    assert.ok(reply !== undefined, "deferred");
    const answer: unknown = JSON.parse(reply);
    assert.deepEqual(answer, JSON.parse(py.stdout));
    assert.partialDeepStrictEqual(answer, { result: { status: 0 } });
    assert.equal(calls(f).length, 1);
    assert.deepEqual(tree(f), expected);
  });
}

// Python tries every agy on PATH until one starts and never falls back to a shell.
// The first agy          Native answer
// Starts                 Runs it, once
// Cannot be executed     Skipped, as Python skips it
// May fail to start      Deferred before any request or write
const foreign = Buffer.from(fs.readFileSync("/bin/sh").subarray(0, 4096));
foreign.writeUInt16LE(8, 18);
const orphan = fs.readFileSync("/bin/sh");
orphan.write("/lib/gone", orphan.indexOf("/lib"), "latin1");
type Place = (path: string, home: string) => void;
const file =
  (text: string | Buffer, mode = 0o700): Place =>
  (path) =>
    fs.writeFileSync(path, text, { mode });
const uncertain = "agy may not start";
const launchers: readonly (readonly [string, Place, string?])[] = [
  ["a directory", (path) => fs.mkdirSync(path)],
  ["a file without execute permission", file(`#!/bin/sh\n${GOOD}`, 0o600)],
  ["a dangling link", (path) => fs.symlinkSync("gone", path)],
  [
    "an executable pipe",
    (path) => assert.equal(spawnSync("mkfifo", ["-m", "700", path]).status, 0),
    uncertain,
  ],
  ["a CRLF interpreter line", file("#!/bin/sh\r\nexit 3\r\n"), uncertain],
  ["a deleted interpreter", file("#!/gone/sh\nexit 3\n"), uncertain],
  ["an interpreter that is a directory", file("#!/usr\nexit 3\n"), uncertain],
  [
    "an interpreter without execute permission",
    (path, home) => {
      fs.writeFileSync(join(home, "plain"), "", { mode: 0o600 });
      fs.writeFileSync(path, `#!${home}/plain\n`, { mode: 0o700 });
    },
    uncertain,
  ],
  ["no interpreter line", file(`exec ../bin/agy "$@"\n`), uncertain],
  ["an empty file", file(""), uncertain],
  ["a program for another CPU", file(foreign), uncertain],
  ["a truncated program", file(foreign.subarray(0, 40)), uncertain],
  ["a program whose loader is missing", file(orphan), uncertain],
];
for (const [name, place, reason] of launchers) {
  for (const second of [true, false]) {
    void test(`agy selection matches Python: ${name}, ${second ? "then a good agy" : "alone"}`, async (t) => {
      const path = second ? "ROOT/first:ROOT/bin" : "ROOT/first";
      const f = box(t, { rows: A, args: TARGET, path });
      const seed = () => {
        f.seed();
        fs.mkdirSync(join(f.home, "first"));
        place(join(f.home, "first/agy"), f.home);
      };
      seed();
      const py = oracle(f);
      // The oracle asks the second agy exactly once and never runs the first.
      assert.equal(calls(f).length, second ? 1 : 0, py.stdout);
      const expected = tree(f);
      seed();
      const before = tree(f);
      const { reasons, ...run } = await traced(f);
      if (reason === undefined) {
        assert.deepEqual(run, py);
        assert.deepEqual(tree(f), expected);
        return;
      }
      assert.deepEqual(reasons, [reason]);
      assert.deepEqual(run, { status: undefined, stdout: "", stderr: "" });
      assert.deepEqual(tree(f), before);
    });
  }
}

void test("a program built for this CPU runs once", async (t) => {
  const f = box(t, { rows: A, args: TARGET, path: "ROOT/first:ROOT/bin" });
  fs.mkdirSync(join(f.home, "first"));
  fs.copyFileSync("/bin/true", join(f.home, "first/agy"));
  const py = oracle(f);
  assert.match(py.stdout, pythonRegex("agy exited 0"));
  assert.deepEqual(await native(f), py);
  assert.deepEqual(calls(f), []);
});

// `!` marks an agy held open for writing, which the system refuses to start (ETXTBSY).
// Python goes on to the next agy only while none has started.
const EXIT = "#!/bin/sh\nexit 7\n";
const SECOND = `#!/bin/sh\necho second >> "$HOME/calls"\n${GOOD}\n`;
for (const [name, scripts, count, reason] of [
  ["a busy agy, then a good one", ["!" + EXIT, SECOND], 1],
  ["two busy ones, then a good one", ["!" + EXIT, "!" + EXIT, SECOND], 1],
  ["only a busy agy", ["!" + SECOND], 0],
  ["an agy that starts and fails, then a good one", [EXIT, SECOND], 0],
  ["an agy that starts and is killed, then a good one", ["#!/bin/sh\nkill -9 $$\n", SECOND], 0],
  ["a busy agy, then one that may not start", ["!" + EXIT, "exit 3\n", SECOND], 1, uncertain],
] as const) {
  void test(`agy start matches Python: ${name}`, async (t) => {
    const path = scripts.map((_, i) => `ROOT/${i}`).join(":");
    const f = box(t, { rows: A, args: TARGET, path });
    const held: number[] = [];
    const release = () => held.splice(0).forEach((fd) => fs.closeSync(fd));
    t.after(release);
    const seed = () => {
      release();
      f.seed();
      for (const [i, script] of scripts.entries()) {
        const agy = join(f.home, String(i), "agy");
        fs.mkdirSync(join(f.home, String(i)));
        fs.writeFileSync(agy, script.replace("!#", "#"), { mode: 0o700 });
        if (script.startsWith("!")) held.push(fs.openSync(agy, "r+"));
      }
    };
    seed();
    const py = oracle(f);
    assert.equal(calls(f).length, count, py.stdout);
    const expected = tree(f);
    seed();
    const before = tree(f);
    const { reasons, ...run } = await traced(f);
    assert.deepEqual(reasons, reason === undefined ? [] : [reason]);
    assert.deepEqual(
      run,
      reason === undefined ? py : { status: undefined, stdout: "", stderr: "" },
    );
    assert.deepEqual(tree(f), reason === undefined ? expected : before);
  });
}

for (const [label, names] of [
  ["same window", ["Fast"]],
  ["same group", ["Fast", "Fast"]],
  ["unnamed", [undefined, undefined]],
  ["unicode", ["Gémini 🌿"]],
  ["numeric", ["3.0"]],
] as const) {
  void test(`P20 binds sampled group readings without retry: ${label}`, async (t) => {
    const groups = names.map((name, i) => ({
      name,
      models: [`model-${i}`],
      buckets: label === "same window" ? [bucket(0.8), bucket(0.7)] : [bucket(0.8 - i * 0.1)],
    }));
    const f = box(t, {
      rows: A + "preferences:\n  approved_fast: [{target: antigravity, until: next-reset}]\n",
      args: TARGET,
      agy: `cat <<'EOF'\n${JSON.stringify({ groups })}\nEOF`,
    });
    const py = oracle(f);
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.equal(calls(f).length, 1);
    const expected = tree(f);
    f.seed();
    assert.deepEqual(await native(f), py);
    assert.deepEqual(tree(f), expected);
  });
}
