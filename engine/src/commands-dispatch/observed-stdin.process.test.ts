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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  lines,
  NOW,
  receipt,
  ref,
  root,
  sandbox,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

// `dispatch-check --observed -` through the real CLI and the real bridge, against `orch.py` alone on
// the same standard input. The `python3` first on the engine's PATH keeps the bytes it was given.
const cli = join(root, "engine/src/cli.ts");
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
  /** The receipt is already bound to a turn of this other item. */
  boundTo?: string;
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
        ...(spec.boundTo === undefined
          ? []
          : [
              { event: "select", run_id: "sel-1", worker_run: "run-0", ref: spec.boundTo, ts: NOW },
            ]),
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
providers:
  - id: ${pool.id}
    probe:
      kind: ${pool.kind}
    models: [${pool.model}]
`,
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
    timeout: 25_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

/** A `python3` that keeps its standard input in `$KEPT` and then runs the real one on it. */
function recorder(base: string): string {
  const bin = join(base, "bin");
  mkdirSync(bin);
  const text = `#!/bin/sh
if [ "$REPLAY" = 1 ]; then cat >"$KEPT"; exec "${python}" "$@" <"$KEPT"; fi
: >"$KEPT"; exec "${python}" "$@"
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
  { name: "unknown receipt with an open writer", input: "", feed: "open", selection: "sel-9" },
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
    boundTo: "item-2",
    defers: true,
  },

  { name: "another model", input: seen({ model: "claude-sonnet-5-5" }), defers: true },
  { name: "another model, slowly", input: seen({ model: "x" }), feed: "slow", defers: true },
  { name: "another model in a file", input: seen({ model: "x" }), feed: "file", defers: true },
  { name: "resumed", input: seen(), extra: ["--resumed"], defers: true },
  {
    name: "resumed with another model",
    input: seen({ model: "claude-sonnet-5-5" }),
    extra: ["--resumed"],
    defers: true,
  },
  {
    name: "context flag against the receipt",
    input: seen(),
    extra: ["--risk", "high"],
    defers: true,
  },
  { name: "settings flag too", input: seen(), extra: ["--effort", "high"], defers: true },
  { name: "empty", input: "", defers: true },
  { name: "empty device", input: "", feed: "null", defers: true },
  { name: "closed", input: "", feed: "closed", defers: true },
  { name: "terminal", input: "", feed: "tty", defers: true },
  { name: "invalid JSON", input: "{not json\n", defers: true },
  { name: "a list", input: "[]", defers: true },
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
      writeFileSync(input, spec.input);
      const unread = ["null", "closed", "tty", "open"].includes(spec.feed ?? "pipe");
      const actual = call(engine, spec, input, [process.execPath, cli], {
        AO_ENGINE: "ts",
        KEPT: kept,
        REPLAY: unread ? "0" : "1",
        PATH: `${recorder(base)}:${process.env.PATH ?? ""}`,
      });
      const alone: StdinCase = spec.feed === "closed" ? { ...spec, feed: "null" } : spec;
      const expected = call(oracle, alone, input, [python, orch], {});
      assert.equal(existsSync(kept), spec.defers === true, JSON.stringify({ actual, expected }));
      if (spec.defers === true && !unread)
        assert.ok(readFileSync(kept).equals(Buffer.from(spec.input)), "Python gets the same bytes");
      const plain = (text: string): string => text.replaceAll(join(base, "a"), join(base, "b"));
      assert.deepEqual({ ...actual, stdout: plain(actual.stdout) }, expected);
      assert.notEqual(expected.stdout, "");
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
