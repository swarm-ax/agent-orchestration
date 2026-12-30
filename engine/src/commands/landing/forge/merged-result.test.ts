// `_merged_result_check` (orch_landing_preflight, cases.md F17) on scripted ports: the git steps,
// the check's environment, limits and causes, its output lines, the leftover warnings and cleanup.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import { LandingInvariant, mergedResult, mergedResultCheck } from "./entry.ts";
import type { CheckRequest, CheckRun, Holder, Launch, MergedResultPorts } from "./entry.ts";

const TREE = "a".repeat(40);
const DIR = "/t/orch-merged-result-x";
const ROOT = "/r";
const BASE_ENV = { PATH: "/bin", LANG: "C.UTF-8", TMPDIR: "/t", X: "x", "1": "one" };
const out = (status: number, stdout = "", stderr = ""): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: Buffer.from(stdout, "latin1"),
  stderr: Buffer.from(stderr, "latin1"),
});
const EXITED = (status: number, text = "", holders: readonly Holder[] = []): CheckRun => ({
  outcome: { kind: "exit", status },
  output: Buffer.from(text, "latin1"),
  holders: () => holders,
});

type Script = {
  git?: Record<string, ExecOutcome>;
  check?: CheckRun;
  env?: Record<string, string | undefined>;
  extra?: readonly string[];
  command?: readonly string[];
  head?: string;
  tip?: string;
  root?: string;
  deadline?: number | null;
  clock?: number[];
  probe?: Record<string, Launch>;
  make?: () => string;
  mkdir?: (path: string) => void;
  removed?: boolean;
};

/** One run on scripted ports: its result (or what it threw), lines, git runs, check runs and dirs. */
function run(script: Script = {}) {
  const lines: string[] = [];
  const gits: ExecRequest[] = [];
  const checks: CheckRequest[] = [];
  const tree: string[] = [];
  const times = script.clock ?? [];
  const ports: MergedResultPorts = {
    exec: (request) => {
      gits.push(request);
      return script.git?.[request.args[3] ?? ""] ?? out(0, `${TREE}\n`);
    },
    runCheck: (request) => {
      checks.push(request);
      return script.check ?? EXITED(0);
    },
    tree: {
      make: (prefix) => {
        tree.push(`make ${prefix}`);
        return script.make ? script.make() : DIR;
      },
      mkdir: (path) => {
        tree.push(`mkdir ${path}`);
        script.mkdir?.(path);
      },
      remove: (path) => {
        tree.push(`remove ${path}`);
        return script.removed ?? true;
      },
    },
    clock: () => times.shift() ?? 100,
    env: script.env ?? BASE_ENV,
    cwd: "/cwd",
    probe: (path, cwd) => script.probe?.[path.startsWith("/") ? path : `${cwd}/${path}`] ?? "runs",
    out: (line) => lines.push(line),
  };
  const input = {
    root: script.root ?? ROOT,
    tip: script.tip ?? "t".repeat(40),
    head: script.head ?? "h".repeat(40),
    command: script.command ?? ["sh", "-c", "check"],
    env: script.extra ?? ["X", "MISSING"],
    deadline: script.deadline ?? null,
  };
  let result: unknown;
  try {
    result = mergedResultCheck(ports, input);
  } catch (error) {
    result = error;
  }
  return { result, lines, gits, checks, tree };
}

void test("an empty command fails without a directory or a process", () => {
  const done = run({ command: [] });
  assert.equal(done.result, false);
  assert.deepEqual([done.lines, done.gits, done.checks, done.tree], [[], [], [], []]);
});

void test("a passing check runs on the merged tree's checkout with Python's environments", () => {
  const done = run();
  assert.equal(done.result, true);
  assert.deepEqual(done.lines, []);
  assert.deepEqual(done.tree, [
    "make /t/orch-merged-result-",
    `mkdir ${DIR}/home`,
    `mkdir ${DIR}/tmp`,
    `mkdir ${DIR}/checkout`,
    `remove ${DIR}`,
  ]);
  const gitEnv = { PATH: "/bin", LANG: "C.UTF-8", HOME: `${DIR}/home`, TMPDIR: `${DIR}/tmp` };
  assert.deepEqual(
    done.gits.map(({ file, args, cwd, env, timeoutMs, input }) => [
      file,
      args,
      cwd,
      env,
      timeoutMs,
      input.length,
    ]),
    [
      ["merge-tree", "--write-tree", "t".repeat(40), "h".repeat(40)],
      ["read-tree", TREE],
      ["checkout-index", "--all", `--prefix=${DIR}/checkout/`],
    ].map((args) => [
      "git",
      ["-C", ROOT, "--no-replace-objects", ...args],
      "/cwd",
      { ...gitEnv, GIT_INDEX_FILE: `${DIR}/index` },
      60_000,
      0,
    ]),
  );
  const [check] = done.checks;
  assert.deepEqual(check, {
    file: "sh",
    args: ["-c", "check"],
    cwd: `${DIR}/checkout`,
    env: { X: "x", ...gitEnv },
    timeoutMs: 300_000,
    output: `${DIR}/output`,
  });
  assert.deepEqual(Object.keys(check.env), ["X", "PATH", "LANG", "HOME", "TMPDIR"]);
});

void test("the git and check environments keep only what Python copies", () => {
  const env = { HOME: "/h", TEMP: "rel", TMPDIR: "", GIT_INDEX_FILE: "/i", "A=B": "c" };
  const done = run({ env, extra: ["HOME", "GIT_INDEX_FILE", "A=B", "A", "X"], probe: {} });
  assert.ok(done.result instanceof Defer, "no PATH: node and Python search other default paths");
  assert.deepEqual(done.tree, []);
  const pathless = run({ env: { ...env, PATH: "/bin" }, extra: ["HOME", "GIT_INDEX_FILE", "A"] });
  assert.equal(pathless.tree[0], "make /cwd/rel/orch-merged-result-");
  assert.deepEqual(pathless.gits[0]?.env, {
    PATH: "/bin",
    HOME: `${DIR}/home`,
    TMPDIR: `${DIR}/tmp`,
    GIT_INDEX_FILE: `${DIR}/index`,
  });
  assert.deepEqual(pathless.checks[0]?.env, {
    HOME: `${DIR}/home`,
    PATH: "/bin",
    TMPDIR: `${DIR}/tmp`,
  });
  const bases: [Record<string, string>, string][] = [
    [{ TMP: "/x/" }, "/x/"],
    [{}, "/tmp/"],
    [{ TMPDIR: "/d", TEMP: "/e", TMP: "/m" }, "/d/"],
    [{ TEMP: "/e", TMP: "/m" }, "/e/"],
    [{ TMPDIR: "/" }, "/"],
  ];
  for (const [temp, base] of bases) {
    const made = run({ env: { PATH: "/bin", TMPDIR: "", TEMP: "", ...temp } });
    assert.equal(made.tree[0], `make ${base}orch-merged-result-`, JSON.stringify(temp));
  }
});

void test("a failed merged-result cleanup is an OSError, even after a passing check", () => {
  for (const check of [EXITED(0), EXITED(1)]) {
    const done = run({ check, removed: false });
    assert.equal(done.result, false);
    assert.deepEqual(done.lines, ["merged-result: command not found or could not run"]);
    assert.equal(done.checks.length, 1);
  }
  assert.deepEqual(run({ git: { "merge-tree": out(1) }, removed: false }).lines, [
    "merged-result: conflict",
    "merged-result: command not found or could not run",
  ]);
  assert.equal(run({ check: EXITED(1, "caf\xc3\xa9\n") }).lines[0], "merged-result: café");
});

void test("an invalid process result ends the check and cleans its checkout", () => {
  for (const script of [
    { git: { "merge-tree": out(0, `${TREE}\n`, "\xff") } },
    { git: { "merge-tree": out(1, "\xc3") } },
    { git: { "merge-tree": out(NaN) } },
    { check: EXITED(NaN) },
  ]) {
    const done = run(script);
    assert.ok(done.result instanceof LandingInvariant);
    assert.equal(done.tree.at(-1), `remove ${DIR}`);
    assert.deepEqual(done.lines, []);
  }
});

void test("invalid arguments fail before creating the merged checkout", () => {
  for (const script of [
    { command: ["sh", "a\0b"] },
    { command: ["sh", "\ud800"] },
    { head: "h\0" },
    { tip: "\ud800" },
    { root: "/r\0" },
  ]) {
    const done = run(script);
    assert.ok(done.result instanceof LandingInvariant);
    assert.deepEqual([done.tree, done.gits, done.checks], [[], [], []]);
  }
});

void test("what node would pass or order otherwise defers", () => {
  const cases: Script[] = [
    { env: { ...BASE_ENV, PATH: "/b\ufffd" } },
    { env: { ...BASE_ENV, TMPDIR: "/t\ufffd" } },
    { env: { ...BASE_ENV, TMPDIR: "", TEMP: "/e\ufffd" } },
    { env: { ...BASE_ENV, TMPDIR: "", TEMP: "", TMP: "/m\ufffd" } },
    { extra: ["1"] },
    // os.environ holds an undecodable name as surrogates, not as U+FFFD.
    { env: { ...BASE_ENV, "X\ufffd": "v" }, extra: ["X\ufffd"] },
    { env: { ...BASE_ENV, X: "\ufffd" } },
    { env: { ...BASE_ENV, LANG: "\ufffd" } },
    {
      make: () => {
        throw new Error("EACCES");
      },
    },
    { probe: { "/bin/git": "unsure" } },
    { probe: { "/bin/sh": "unsure" } },
    {
      check: {
        outcome: { kind: "error" },
        output: Buffer.from(""),
        holders: () => [],
      },
    },
  ];
  for (const script of cases) {
    const done = run(script);
    assert.ok(done.result instanceof Defer, JSON.stringify(script));
    assert.deepEqual(done.lines, [], JSON.stringify(script));
    if (script.probe) assert.deepEqual(done.tree, [], "ambiguous program before temporary tree");
    // Once the directory exists, it goes.
    if (done.tree.length > 0 && !script.make) assert.equal(done.tree.at(-1), `remove ${DIR}`);
  }
  // A defer names no path or error text of node's (F3).
  const leaks: Script[] = [
    { git: { "merge-tree": { kind: "error", message: "spawnSync /secret/git ENOBUFS" } } },
    { check: { outcome: { kind: "error" }, output: Buffer.from(""), holders: () => [] } },
  ];
  for (const script of leaks) {
    const { result } = run(script);
    assert.ok(result instanceof Defer && !result.message.includes("/"), String(result));
  }
  // A key that is no array index, or one the environment lacks, is no question.
  const big = run({ env: { ...BASE_ENV, "4294967295": "v" }, extra: ["4294967295", "2"] });
  assert.equal(big.result, true);
  assert.deepEqual(Object.keys(big.checks[0]?.env ?? {}), [
    "4294967295",
    "PATH",
    "LANG",
    "HOME",
    "TMPDIR",
  ]);
});

void test("a variable named __proto__ reaches the check as Python passes it", () => {
  const env = Object.fromEntries([...Object.entries(BASE_ENV), ["__proto__", "p"]]);
  const done = run({ env, extra: ["__proto__", "X"] });
  assert.equal(done.result, true);
  const passed = done.checks[0]?.env ?? {};
  assert.equal(Object.getOwnPropertyDescriptor(passed, "__proto__")?.value, "p");
  assert.deepEqual(Object.keys(passed), ["__proto__", "X", "PATH", "LANG", "HOME", "TMPDIR"]);
});

void test("git conflicts, exits, trees, timeouts and missing programs read as Python prints them", () => {
  const rows: [Script, string][] = [
    [{ git: { "merge-tree": out(1, "conflict text") } }, "merged-result: conflict"],
    [{ git: { "merge-tree": out(1, `${TREE}\n`) } }, "merged-result: conflict"],
    [{ git: { "merge-tree": out(2) } }, "merged-result: git exit 2"],
    [
      { git: { "merge-tree": { kind: "error", message: "spawnSync git EAGAIN" } } },
      "merged-result: command not found or could not run",
    ],
    [{ git: { "merge-tree": out(-15) } }, "merged-result: git exit -15"],
    [{ git: { "merge-tree": out(0, "nothex\n") } }, "merged-result: invalid merge tree"],
    [{ git: { "merge-tree": out(0, `${TREE}\n${TREE}\n`) } }, "merged-result: invalid merge tree"],
    [
      { git: { "merge-tree": out(0, `${TREE.toUpperCase()}\n`) } },
      "merged-result: invalid merge tree",
    ],
    [
      { git: { "merge-tree": out(0, `\xef\xbb\xbf${TREE}\n`) } },
      "merged-result: invalid merge tree",
    ],
    [{ git: { "read-tree": out(128) } }, "merged-result: git exit 128"],
    [{ git: { "checkout-index": out(1) } }, "merged-result: git exit 1"],
    [{ git: { "checkout-index": { kind: "timeout" } } }, "merged-result: timeout"],
    [{ probe: { "/bin/git": "missing" } }, "merged-result: command not found or could not run"],
    [{ probe: { "/bin/git": "denied" } }, "merged-result: command not found or could not run"],
    [{ deadline: 100, clock: [100] }, "merged-result: timeout"],
    [
      {
        mkdir: (path) => {
          if (path.endsWith("/tmp")) throw new Error("ENOSPC");
        },
      },
      "merged-result: command not found or could not run",
    ],
  ];
  for (const [script, line] of rows) {
    const done = run(script);
    assert.equal(done.result, false, line);
    assert.deepEqual(done.lines, [line], JSON.stringify(script));
    assert.deepEqual(done.checks, []);
    assert.equal(done.tree.at(-1), `remove ${DIR}`);
  }
  // A Python-stripped tree passes, and so does a 64-digit one.
  for (const tree of [`\x1c ${TREE}\r\n`, `${"b".repeat(64)}`]) {
    const done = run({ git: { "merge-tree": out(0, tree) } });
    assert.equal(done.result, true, JSON.stringify(tree));
    assert.deepEqual(done.gits[1]?.args.slice(3), ["read-tree", tree.trim().replace("\x1c ", "")]);
  }
});

void test("each git run waits the deadline's time left, at most 60 seconds", () => {
  const near = run({ deadline: 100, clock: [99.5, 99.25, 99.75, 0] });
  assert.deepEqual(
    near.gits.map((git) => git.timeoutMs),
    [500, 750, 250],
  );
  const far = run({ deadline: 1000, clock: [0, 0, 0, 0] });
  assert.deepEqual(
    far.gits.map((git) => git.timeoutMs),
    [60_000, 60_000, 60_000],
  );
  // A fraction of a millisecond rounds up.
  const fraction = run({ deadline: 100, clock: [99.9999, 0, 0, 0] });
  assert.equal(fraction.gits[0]?.timeoutMs, 1);
  // The clock reaches the deadline between two git runs.
  const late = run({ deadline: 100, clock: [99, 100] });
  assert.deepEqual(late.lines, ["merged-result: timeout"]);
  assert.equal(late.gits.length, 1);
});

void test("the check waits at most 300 seconds or the time left, and later is a timeout", () => {
  const limited = run({ deadline: 1000, clock: [0, 0, 0, 0, 0, 0] });
  assert.equal(limited.checks[0]?.timeoutMs, 300_000);
  const near = run({ deadline: 100, clock: [0, 0, 0, 99, 99.2505, 99.5] });
  assert.equal(near.checks[0]?.timeoutMs, 750);
  assert.equal(near.result, true);
  // The check ends after its own deadline: Python counts it as a timeout.
  const late = run({ deadline: 100, clock: [0, 0, 0, 99, 99.5, 100.1] });
  assert.deepEqual(late.lines, ["merged-result: timeout"]);
  assert.equal(late.result, false);
  // No time is left once git is done: the check does not run.
  const none = run({ deadline: 100, clock: [0, 0, 0, 100] });
  assert.deepEqual([none.lines, none.checks], [["merged-result: timeout"], []]);
  // No time left at the spawn still gives spawnSync a timeout (0 would mean none).
  const tiny = run({ deadline: 100, clock: [0, 0, 0, 99, 100, 99.9] });
  assert.equal(tiny.checks[0]?.timeoutMs, 1);
  // The deadline is read before the leftover scan, as Python joins its observer last (F2).
  const clock = [0, 0, 0, 99, 99.5, 99.9];
  const scanned: CheckRun = {
    ...EXITED(0),
    holders: () => {
      clock.unshift(200);
      return [];
    },
  };
  assert.equal(run({ deadline: 100, clock, check: scanned }).result, true);
  // Ending at the deadline exactly is no timeout.
  const exact = run({ deadline: 100, clock: [0, 0, 0, 99, 99.5, 100] });
  assert.equal(exact.result, true);
});

void test("a failed check prints its last three output lines, then its cause", () => {
  const rows: [CheckRun, string[]][] = [
    [EXITED(3, "one\ntwo\r\nthree\x1cfour\n"), ["two", "three", "four", "exit 3"]],
    [EXITED(1, "\x80\xbf\x80ok\n\xff\n\xef\xbb\xbfbom\n"), ["ok", "\ufffd", "?bom", "exit 1"]],
    [EXITED(1, "\xef\xbb\xbfstart\n"), ["?start", "exit 1"]],
    [EXITED(1, "a\tb\x01\x7fc\n"), ["a?b??c", "exit 1"]],
    [EXITED(1, `${"x".repeat(250)}\xc3\xa9`), ["x".repeat(200), "exit 1"]],
    [EXITED(1, `${"x".repeat(200)}\xf0\x9f\x98\x80\n`), ["x".repeat(200), "exit 1"]],
    [EXITED(-9), ["signal 9"]],
    [EXITED(0, "", [{ pid: 9, name: "x" }]), []],
    [
      { outcome: { kind: "timeout" }, output: Buffer.from("late\n"), holders: () => [] },
      ["late", "timeout"],
    ],
  ];
  for (const [check, tail] of rows) {
    const done = run({ check });
    const leftovers = check.holders().length > 0;
    assert.equal(done.result, check.outcome.kind === "exit" && check.outcome.status === 0);
    assert.deepEqual(
      done.lines.slice(leftovers ? 2 : 0),
      tail.map((line) => `merged-result: ${line}`),
      JSON.stringify(tail),
    );
  }
  const missing = run({ probe: { "/bin/sh": "missing" } });
  assert.deepEqual([missing.lines, missing.checks], [["merged-result: command not found"], []]);
  const denied = run({ probe: { "/bin/sh": "denied" } });
  assert.deepEqual(denied.lines, ["merged-result: command not found or could not run"]);
  // A path is probed from the checkout; a name on the check's PATH.
  const local = run({ command: ["./check"], probe: { [`${DIR}/checkout/./check`]: "missing" } });
  assert.deepEqual(local.lines, ["merged-result: command not found"]);
  // An empty name on an empty PATH is execve(""), which finds nothing.
  const nameless = run({ command: [""], env: { ...BASE_ENV, PATH: "" } });
  assert.deepEqual(nameless.lines, ["merged-result: command not found"]);
});

void test("leftover processes print in PID order before the check's lines", () => {
  const holders = [
    { pid: 30, name: "sleep" },
    { pid: 4, name: `a\tb${"n".repeat(130)}` },
  ];
  const done = run({ check: EXITED(2, "last\n", holders) });
  assert.deepEqual(done.lines, [
    "warning: Merged-result check left PID 4 (a?b" + "n".repeat(117) + ") running",
    "warning: Merged-result check left PID 30 (sleep) running",
    "warning: The Merged-result check must not leave background processes behind. Edit the check to stop and wait for every process it starts.",
    "merged-result: last",
    "merged-result: exit 2",
  ]);
  assert.equal(done.tree.at(-1), `remove ${DIR}`);
});

void test("mergedResult implements the MergedResultCheck port", () => {
  const lines: string[] = [];
  const check = mergedResult({
    exec: () => out(1),
    runCheck: () => EXITED(0),
    tree: { make: () => DIR, mkdir: () => undefined, remove: () => true },
    clock: () => 0,
    env: BASE_ENV,
    cwd: "/",
    probe: () => "runs",
    out: (line) => lines.push(line),
  });
  const input = { root: ROOT, tip: "t", head: "h", command: ["x"], env: [], deadline: null };
  assert.equal(check.run(input), false);
  assert.deepEqual(lines, ["merged-result: conflict"]);
});
