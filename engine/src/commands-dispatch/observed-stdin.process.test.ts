import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import {
  lines,
  NOW,
  receipt,
  ref,
  root,
  rounds,
  sandbox,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

// `dispatch-check --observed -` through the real CLI and the real bridge, against `orch.py` alone on
// the same standard input. The `python3` first on the engine's PATH keeps the bytes it was given.
const cli = testCliEntry();
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const python = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();

/** How the call gets its input; `$IN` is the file that holds it and `"$@"` the command. */
const feeds = {
  pipe: 'cat "$IN" | "$@"',
  slow: '{ head -c 20 "$IN"; sleep 0.4; tail -c +21 "$IN"; } | "$@"',
  file: '"$@" <"$IN"',
  null: '"$@" </dev/null',
  // Node reopens a closed descriptor on `/dev/null`, so that is what Python has always been given.
  closed: '"$@" <&-',
  // The writer stays open, so reading to the end would outlast the timeout.
  open: '{ sleep 30 & echo $! >"$IN.pid"; wait; } | { "$@"; code=$?; kill "$(cat "$IN.pid")"; exit $code; }',
  // Slower than the engine waits for the end, then an end. Writes the prefix before launching the
  // command so the bytes are buffered before the wait timer starts, then releases the remainder
  // once the Python handoff recorder starts (bounded by a fallback timeout).
  late: '{ head -c 20 "$IN"; : >"$PREFIX_READY"; i=0; while [ ! -f "$HANDED_OFF" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; tail -c +21 "$IN"; sleep 0.05; } | { i=0; while [ ! -f "$PREFIX_READY" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i+1)); done; if [ ! -f "$PREFIX_READY" ]; then echo "prefix-ready barrier timed out" >&2; exit 1; fi; "$@"; }',
  // Everything at once, but the end only after the engine hands off to Python. Buffers an initial
  // prefix (<=4 KiB, well below the pipe capacity) before launching the command without blocking on
  // multi-megabyte inputs.
  held: '{ head -c 4096 "$IN"; : >"$PREFIX_READY"; tail -c +4097 "$IN"; i=0; while [ ! -f "$HANDED_OFF" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; } | { i=0; while [ ! -f "$PREFIX_READY" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i+1)); done; if [ ! -f "$PREFIX_READY" ]; then echo "prefix-ready barrier timed out" >&2; exit 1; fi; "$@"; }',
  socket: `"${python}" -c 'import os, socket, subprocess, sys
ours, theirs = socket.socketpair()
child = subprocess.Popen(sys.argv[1:], stdin=theirs)
theirs.close()
ours.sendall(open(os.environ["IN"], "rb").read())
ours.close()
sys.exit(child.wait())' "$@"`,
  // Ctrl-D: an empty terminal.
  tty: `printf '\\004' | "${python}" -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' "$@"`,
};

type StdinCase = {
  name: string;
  input: string | Buffer;
  feed?: keyof typeof feeds;
  extra?: string[];
  observed?: string[];
  selection?: string;
  ref?: string;
  /** The receipt is already bound to one turn of each of these items. */
  boundTo?: string[];
  /** Further files of the home, and lines of the assets file's preferences. */
  files?: Record<string, string>;
  preferences?: string;
  rows?: Fields[];
  pool?: { id: string; kind: string; model: string };
  /** The engine leaves the call to Python, which must be given every byte. */
  defers?: boolean;
};

const claude = { id: "work", kind: "claude", model: "claude-opus-5-5" };

const seen = (over: Fields = {}, option = "effort", pool = claude): string =>
  JSON.stringify({
    childRunId: "run-1",
    model: pool.model,
    options: [{ id: option, value: "high" }],
    providerInstanceId: pool.id,
    ...over,
  });

function build(spec: StdinCase, base: string): Sandbox {
  mkdirSync(base);
  const pool = spec.pool ?? claude;
  const rung = `${pool.id}:${pool.model}@high`;
  return sandbox(
    {
      name: spec.name,
      ledger: lines(
        ...(spec.rows ?? []),
        ...(spec.boundTo ?? []).map((item, at) => ({
          event: "select",
          run_id: "sel-1",
          worker_run: `run-${at}0`,
          ref: item,
          ts: NOW,
        })),
        receipt({
          rung,
          candidates: [rung],
          provider_instance: pool.id,
          score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
        }),
      ),
      files: {
        "assets.yaml": `version: 1
preferences:
  pay_per_use: never
${spec.preferences ?? ""}providers:
  - id: ${pool.id}
    probe:
      kind: ${pool.kind}
    models: [${pool.model}]
`,
        ...spec.files,
      },
    },
    base,
  );
}

function call(
  side: Sandbox,
  spec: StdinCase,
  input: string,
  command: string[],
  more: Record<string, string>,
) {
  const args = [
    "dispatch-check",
    "--ref",
    spec.ref ?? ref,
    "--selection",
    spec.selection ?? "sel-1",
  ];
  args.push("--now", NOW, "--harness", "t3", ...(spec.observed ?? ["--observed", "-"]));
  args.push(...(spec.extra ?? []));
  const feed = feeds[spec.feed ?? "pipe"];
  const done = spawnSync("sh", ["-c", feed, "sh", ...command, ...args], {
    cwd: side.cwd,
    env: { ...side.env, IN: input, ...more },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

/** A `python3` that keeps its standard input in `$KEPT` and then runs the real one on it. */
function recorder(base: string): string {
  const bin = join(base, "bin");
  mkdirSync(bin);
  const text = `#!/bin/sh
if [ -n "$HANDED_OFF" ]; then : >"$HANDED_OFF"; fi
if [ "$REPLAY" = 1 ]; then cat >"$KEPT"; exec "${python}" "$@" <"$KEPT"; fi
if [ -n "$KEPT" ]; then : >"$KEPT"; fi
exec "${python}" "$@"
`;
  writeFileSync(join(bin, "python3"), text);
  chmodSync(join(bin, "python3"), 0o755);
  return bin;
}

const cases: StdinCase[] = [
  { name: "effort option", input: seen() },
  {
    name: "reasoningEffort option",
    pool: { id: "codex-work", kind: "codex", model: "gpt-6-2-sol" },
    input: seen({}, "reasoningEffort", { id: "codex-work", kind: "", model: "gpt-6-2-sol" }),
  },
  {
    name: "thought_level option",
    pool: { id: "ag-work", kind: "antigravity", model: "gemini-4-neon" },
    input: seen({}, "thought_level", { id: "ag-work", kind: "", model: "gemini-4-neon" }),
  },
  { name: "joined flag", input: seen(), observed: ["--observed=-"] },
  { name: "structured content", input: `{"structuredContent": ${seen()}}\r\n` },
  { name: "explicit standard tier", input: seen({ serviceTier: "standard" }) },
  { name: "slow pipe", input: seen(), feed: "slow" },
  { name: "regular file", input: seen(), feed: "file" },
  {
    name: "unknown receipt with an open writer",
    input: "",
    feed: "open",
    selection: "sel-9",
    defers: true,
  },
  {
    name: "another ref with an open writer",
    input: "",
    feed: "open",
    ref: "item-2",
    defers: true,
  },
  {
    name: "invalid worker run with an open writer",
    input: "",
    feed: "open",
    extra: ["--worker-run", "bad run"],
    defers: true,
  },
  {
    name: "bound elsewhere with an open writer",
    input: "",
    feed: "open",
    boundTo: ["item-2"],
    defers: true,
  },
  {
    name: "several bound rows with an open writer",
    input: "",
    feed: "open",
    boundTo: [ref, ref],
    defers: true,
  },
  {
    name: "another range with an open writer",
    input: "",
    feed: "open",
    extra: ["--base", "a".repeat(40), "--head", "b".repeat(40)],
    defers: true,
  },
  {
    name: "another risk with an open writer",
    input: "",
    feed: "open",
    extra: ["--risk", "high"],
    defers: true,
  },
  {
    name: "bad model preferences with an open writer",
    input: "",
    feed: "open",
    preferences: "  models:\n    avoid: 3\n",
    defers: true,
  },
  {
    name: "bad dispatch.verify with an open writer",
    input: "",
    feed: "open",
    preferences: "  dispatch:\n    verify: maybe\n",
    defers: true,
  },
  {
    name: "unreadable catalog with an open writer",
    input: "",
    feed: "open",
    files: { "catalog.local.yaml/a-folder": "" },
    defers: true,
  },
  {
    name: "review-cap hold with an open writer",
    input: "",
    feed: "open",
    rows: rounds(6),
    defers: true,
  },
  { name: "written later than the wait", input: seen(), feed: "late", defers: true },
  { name: "ended later than the wait", input: seen(), feed: "held", defers: true },
  {
    name: "invalid and late",
    input: "{not json, and more than twenty",
    feed: "late",
    defers: true,
  },
  {
    name: "over the limit and held open",
    input: seen().padEnd(3_000_001) + "\n",
    feed: "held",
    defers: true,
  },
  {
    name: "over the limit in a file",
    input: seen().padEnd(3_000_001) + "\n",
    feed: "file",
    defers: true,
  },
  { name: "socket", input: seen(), feed: "socket", defers: true },

  { name: "another model", input: seen({ model: "claude-sonnet-5-5" }), defers: true },
  { name: "another model, slowly", input: seen({ model: "x" }), feed: "slow", defers: true },
  { name: "another model in a file", input: seen({ model: "x" }), feed: "file", defers: true },
  { name: "resumed", input: seen(), extra: ["--resumed"] },
  {
    name: "resumed with another model",
    input: seen({ model: "claude-sonnet-5-5" }),
    extra: ["--resumed"],
  },
  {
    name: "context flag against the receipt",
    input: seen(),
    extra: ["--risk", "high"],
  },
  { name: "settings flag too", input: seen(), extra: ["--effort", "high"] },
  { name: "empty", input: "" },
  { name: "empty device", input: "", feed: "null", defers: true },
  { name: "closed", input: "", feed: "closed", defers: true },
  { name: "terminal", input: "", feed: "tty", defers: true },
  { name: "invalid JSON", input: "{not json\n" },
  { name: "a list", input: "[]" },
  { name: "byte order mark", input: "\uFEFF" + seen(), defers: true },
  { name: "non-ASCII title", input: seen({ title: "ñandú" }), defers: true },
  {
    name: "not UTF-8",
    input: Buffer.concat([Buffer.from(seen()), Buffer.from([0xff, 0x00, 0xfe])]),
    defers: true,
  },
  { name: "at the limit", input: seen().padEnd(256 * 1024) },
  { name: "one byte over the limit", input: seen().padEnd(256 * 1024 + 1), defers: true },
  { name: "far over the limit", input: seen().padEnd(3_000_001) + "\n", defers: true },
];

for (const spec of cases)
  void test(`dispatch-check --observed -: ${spec.name}`, () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-stdin-")));
    try {
      const engine = build(spec, join(base, "a"));
      const oracle = build(spec, join(base, "b"));
      const input = join(base, "input");
      const kept = join(base, "kept");
      const handedOff = join(base, "handed-off");
      const prefixReady = join(base, "prefix-ready");
      writeFileSync(input, spec.input);
      const unread = ["null", "closed", "tty", "open"].includes(spec.feed ?? "pipe");
      const shortWait = spec.feed === "open" || spec.feed === "late" || spec.feed === "held";
      const actual = call(engine, spec, input, [process.execPath, cli], {
        AO_ENGINE: "ts",
        ...(shortWait ? { AO_STDIN_WAIT_MS: "150" } : {}),
        HANDED_OFF: handedOff,
        PREFIX_READY: prefixReady,
        KEPT: kept,
        REPLAY: unread ? "0" : "1",
        PATH: `${recorder(base)}:${process.env.PATH ?? ""}`,
      });
      const alone: StdinCase =
        spec.feed === "closed"
          ? { ...spec, feed: "null" }
          : spec.feed === "late" || spec.feed === "held" || spec.feed === "slow"
            ? { ...spec, feed: "pipe" }
            : spec;
      const expected = call(oracle, alone, input, [python, orch], {});
      // Only Linux can bound a pipe read, so elsewhere a pipe is Python's, unread.
      const defers = spec.defers === true || (process.platform !== "linux" && spec.feed !== "file");
      assert.equal(existsSync(kept), defers, JSON.stringify({ actual, expected }));
      if (defers && !unread)
        assert.ok(readFileSync(kept).equals(Buffer.from(spec.input)), "Python gets the same bytes");
      const plain = (text: string): string => text.replaceAll(join(base, "a"), join(base, "b"));
      assert.deepEqual({ ...actual, stdout: plain(actual.stdout) }, expected);
      assert.notEqual(expected.stdout, "");
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

void test("dispatch-check --observed -: no Python, with an open writer", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-stdin-")));
  try {
    const spec: StdinCase = { name: "no Python", input: "", feed: "open" };
    const side = build(spec, join(base, "a"));
    const bin = join(base, "bin");
    mkdirSync(bin);
    for (const tool of ["sh", "cat", "sleep", "git"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
      symlinkSync(found.stdout.trim(), join(bin, tool));
    }
    const input = join(base, "input");
    const more = { AO_ENGINE: "ts", AO_STDIN_WAIT_MS: "150", PATH: bin };
    const done = call(side, spec, input, [process.execPath, cli], more);
    assert.equal(done.code, 1, JSON.stringify(done));
    assert.ok(done.stderr.includes("Python is unavailable"), done.stderr);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const driver = `import os, signal, subprocess, sys, time
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE)
child.stdin.write(b"{")
child.stdin.flush()
wait_file = os.environ.get("WAIT_FILE", "")
if wait_file:
    deadline = time.monotonic() + 10.0
    while not os.path.exists(wait_file):
        if child.poll() is not None: sys.exit(99)
        if time.monotonic() >= deadline: sys.exit(98)
        time.sleep(0.02)
else:
    time.sleep(float(os.environ["AFTER"]))
if child.poll() is not None: sys.exit(99)
child.send_signal(int(os.environ["SIGNAL"]))
code = child.wait(10)
sys.exit(code if code >= 0 else 128 - code)`;

for (const phase of ["waiting", "streaming"] as const)
  for (const signal of [2, 15])
    void test(`dispatch-check --observed -: signal ${signal} while ${phase}`, () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-stdin-")));
      try {
        const spec: StdinCase = { name: "signal", input: "", feed: "null" };
        const side = build(spec, join(base, "a"));
        const before = side.state();
        const handedOff = join(base, "handed-off");
        const bin = join(base, "signal-bin");
        if (phase === "streaming") {
          // Mark readiness only after the receiver can take a signal and has the forwarded prefix.
          mkdirSync(bin);
          writeFileSync(
            join(bin, "python3"),
            `#!/bin/sh
exec "${python}" -c 'import os, signal
signal.signal(signal.SIGINT, signal.SIG_DFL)
assert os.read(0, 1) == b"{"
open(os.environ["HANDED_OFF"], "w").close()
while os.read(0, 4096): pass'`,
            { mode: 0o755 },
          );
        }
        const phaseEnv: Record<string, string> =
          phase === "streaming"
            ? {
                AO_STDIN_WAIT_MS: "150",
                HANDED_OFF: handedOff,
                WAIT_FILE: handedOff,
                PATH: `${bin}:${process.env.PATH ?? ""}`,
              }
            : { AFTER: "0.7" };
        const done = call(side, spec, "", [python, "-c", driver, process.execPath, cli], {
          AO_ENGINE: "ts",
          ...phaseEnv,
          SIGNAL: String(signal),
        });
        assert.equal(done.code, 128 + signal, JSON.stringify(done));
        assert.deepEqual(side.state(), before);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
