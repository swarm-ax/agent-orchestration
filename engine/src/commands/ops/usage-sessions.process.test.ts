import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { mock } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  BASE,
  CFG,
  ENABLED,
  LEDGER,
  PROJECTS,
  climbAll,
  compare,
  deferAll,
  envFor,
  flow,
  port,
  python,
  recorded,
  sandbox,
  snapshot,
  type Files,
  type Scenario,
} from "./usage-harness.process.test.ts";

// `usage --from claude` in bulk. Handled scenarios run the real `orch.py` and the port in two
// identical sandboxes and compare the exit code, both streams and every byte of the tree but the
// random `idempotency_key`. Deferred ones must leave the sandbox exactly as it was.
const usage = (more: object = {}): object => ({
  input_tokens: 10,
  cache_read_input_tokens: 20,
  cache_creation_input_tokens: 5,
  output_tokens: 7,
  ...more,
});
type Line = Record<string, unknown> & { message?: object };
const request = (id: string, line: Line = {}, message: object = {}): string =>
  JSON.stringify({
    type: "assistant",
    sessionId: "sess-1",
    cwd: "/x",
    requestId: id,
    timestamp: "2026-12-20T09:00:00.123Z",
    ...line,
    message: { id: `msg_${id}`, model: "claude-opus-5-5", usage: usage(), ...message },
  }) + "\n";
const session = (...lines: string[]): Files => ({ [`${PROJECTS}p/s.jsonl`]: lines.join("") });
const withUsage = (id: string, value: object): string => request(id, {}, { usage: value });
const local = (text: string): Files => ({
  ...session(request("a")),
  [`${CFG}catalog.local.yaml`]: text,
});
const cutoff = ["--since", "2026-12-20T10:00:00.123+01:00"];
const dated = session(
  request("early", { timestamp: "2026-12-20T09:00:00.122999Z" }),
  request("equal"),
  request("late", { timestamp: "2026-12-20T09:00:00.123001Z" }),
  request("missing", { timestamp: undefined }),
);
await test("since includes equality and counts missing response times", () => {
  const spec = { name: "cutoff", files: dated };
  const dir = sandbox(spec);
  try {
    const result = port(dir, spec, [...BASE, ...cutoff]);
    assert.equal(result.status, "handled");
    assert.equal(
      result.stdout,
      "usage: 2 recorded, 0 already recorded, 1 without a response timestamp\naction: none\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
const handled: Scenario[] = [
  {
    name: "Claude since compares offset instants at microsecond precision",
    files: dated,
    args: cutoff,
    runs: 2,
  },
  {
    name: "Claude CRLF and blank lines",
    files: session("\r\n" + request("a").replaceAll("\n", "\r\n")),
  },
  ...["providers: []\n", "harnesses: {}\n"].map((section) => ({
    name: `empty provider or harness layout (${section.trim()})`,
    files: { ...session(request("a")), [`${CFG}assets.yaml`]: ENABLED + section },
    env: { T3CODE_THREAD_ID: "thread-1" },
  })),
  {
    name: "the active harness overrides the cap and inherits telemetry enablement",
    files: {
      ...session(request("a"), request("b")),
      [`${CFG}assets.yaml`]:
        ENABLED +
        `    usage_max_rows: 1
harnesses:
  fixture:
    preferences:
      ledger:
        usage_max_rows: 2
  t3:
    preferences:
      ledger:
        usage_enabled: false
`,
    },
    env: { T3CODE_THREAD_ID: "thread-1", AGENT_ORCHESTRATION_HARNESS: " fixture " },
  },
  {
    name: "a decimal cap in the active harness falls back instead of truncating capture",
    files: {
      ...session(request("a"), request("b")),
      [`${CFG}assets.yaml`]:
        ENABLED +
        `    usage_max_rows: 1
harnesses:
  t3:
    preferences:
      ledger:
        usage_max_rows: 1.0
`,
    },
    env: { T3CODE_THREAD_ID: "thread-1" },
  },
  { name: "one request", files: session(request("a")) },
  ...["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"].map((name) => ({
    name: `capture with ${name}`,
    files: session(request("a", {}, { usage: usage({ speed: "fast" }) })),
    env: { [name]: name === "AGENT_ORCHESTRATION_HARNESS" ? "t3" : "thread-1" },
  })),
  { name: "captured twice", files: session(request("a"), request("b")), runs: 2 },
  { name: "no sessions", files: { [`${PROJECTS}p/notes.txt`]: "x" } },
  {
    name: "duplicates in one file and across files",
    files: {
      ...session(request("a"), request("a"), request("b")),
      [`${PROJECTS}q/agent.jsonl`]: request("b"),
      [`${PROJECTS}top.jsonl`]: request("c"),
    },
  },
  {
    name: "tiers, sidechains, offsets and microseconds",
    files: session(
      request(
        "a",
        { timestamp: "2026-12-20T09:00:00.000001-05:30" },
        {
          usage: usage({ speed: "standard" }),
        },
      ),
      request(
        "b",
        { isSidechain: true, agentId: "agent-1", timestamp: "2026-12-20T09:00:00Z" },
        {
          usage: usage({ speed: " fast " }),
        },
      ),
      request("c", { timestamp: undefined }, { usage: usage({ speed: "" }) }),
    ),
  },
  {
    name: "rows that carry no usage",
    files: session(
      "\n",
      "[1]\n",
      JSON.stringify({ type: "user", message: "héllo ✓" }) + "\n",
      request("s", {}, { model: "<synthetic>" }),
      withUsage("n", {}),
      withUsage("f", { input_tokens: 1.5, output_tokens: -1 }),
      request("k", { note: "non-ASCII é text" }),
    ),
  },
  {
    name: "partial counters, clamps and unknown models",
    files: session(
      withUsage("a", { output_tokens: 3 }),
      withUsage("b", usage({ cache_creation_input_tokens: null })),
      request("c", {}, { model: "vendor/model" }),
      request("d", {}, { model: "not-in-the-catalog" }),
      request("e", {}, { model: 3 }),
    ),
  },
  {
    name: "message ids and requests without a usable id",
    files: session(
      request("a", { requestId: undefined }),
      request("b", { requestId: null }),
      request("has space"),
      request("x", { requestId: undefined }, { id: undefined }),
    ),
  },
  {
    name: "a ledger row behind a byte order mark",
    files: { ...session(request("a")), [LEDGER]: "\ufeff" + recorded(1) },
  },
  { name: "a bad ledger row", files: { ...session(request("a")), [LEDGER]: "{bad\n" } },
  {
    name: "an existing ledger",
    files: { ...session(request("a")), [LEDGER]: recorded(3) },
  },
  {
    name: "linked folders are not entered and linked files are read",
    files: { ...session(request("a")), "elsewhere/s.jsonl": request("b") },
    links: { [`${PROJECTS}folder`]: "../../../elsewhere", [`${PROJECTS}z.jsonl`]: "p/s.jsonl" },
  },
  {
    name: "an explicit sessions folder and ledger",
    files: { "work/in/s.jsonl": request("a") },
    args: ["--sessions", "in", "--ledger", "l.jsonl"],
  },
  {
    name: "the Claude config folder",
    files: { "work/c/projects/p/s.jsonl": request("a") },
    env: { CLAUDE_CONFIG_DIR: "c" },
  },
  ...[
    ["block", "models:\n  - id: claude-opus-5-5\n    context_window: 1234  # note\n"],
    ["flow", flow(" 1234")],
    ["CRLF", "models:\r\n  - id: claude-opus-5-5\r\n    context_window: 1234\r\n"],
  ].map(([form = "", text = ""]) => ({
    name: `an integer context_window in ${form} form`,
    files: local(text),
  })),
  {
    name: "raised limits",
    files: {
      ...session(request("a")),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_max_rows: 7\n    usage_source_bytes: 5000\n",
    },
  },
];

const deferred: Scenario[] = [
  ...(
    [
      ["without a ledger", {}],
      ["with a split usage stream", { [`${LEDGER}.usage.jsonl`]: "" }],
      ["with a ledger directory", { [`${LEDGER}/placeholder`]: "" }],
      ["with a ledger parent that is a file", { "work/blocked": "" }],
    ] as const
  ).map(([name, files]) => ({
    name: `conflicting bulk flags ${name}`,
    files: { "work/sessions/notes.txt": "", ...files },
    args: [
      ...BASE,
      "--sessions",
      "sessions",
      "--role",
      "reviewer",
      ...(name === "with a ledger parent that is a file" ? ["--ledger", "blocked/ledger"] : []),
    ],
  })),
  ...[
    ["a long integer", "1".repeat(5000)],
    ["deeply nested arrays", "[".repeat(200_000) + "0" + "]".repeat(200_000)],
  ].map(([name, value]) => ({
    name: `a T3 export with ${name}`,
    files: { "work/export.json": `{"threads":[],"extra":${value}}` },
    args: ["--from", "t3", "--input", "export.json"],
  })),
  ...[
    ["--since", "20261201T000000Z"],
    ["--map-from", "x"],
  ].map((args) => ({
    name: args.join(" "),
    files: session(request("a")),
    args: [...BASE, ...args],
  })),
  ...["", "   "].map((path) => ({
    name: `--map-from t3 with ${path === "" ? "empty" : "whitespace"} path and telemetry disabled`,
    files: {
      [`${CFG}assets.yaml`]: "preferences:\n  ledger:\n    usage_enabled: false\n",
    },
    args: ["--from", "claude", "--map-from", "t3", path],
  })),
  ...["", "   "].map((path) => ({
    name: `--map-from t3 with ${path === "" ? "empty" : "whitespace"} path and --refresh-from`,
    files: {
      "work/sessions/notes.txt": "",
      [LEDGER]: "",
      "home/.local/state/agent-orchestration/host-id": "0123456789abcdef\n",
    },
    args: [...BASE, "--sessions", "sessions", "--map-from", "t3", path, "--refresh-from", "x"],
  })),
  ...["--ref", "--model"].map((flag) => ({
    name: `conflicting bulk flag ${flag} with empty value on existing ledger`,
    files: {
      "work/sessions/notes.txt": "",
      [LEDGER]: "",
      "home/.local/state/agent-orchestration/host-id": "0123456789abcdef\n",
    },
    args: [...BASE, "--sessions", "sessions", flag, ""],
  })),
  {
    name: "--map-from t3 with tilde path on existing ledger",
    files: {
      "work/sessions/notes.txt": "",
      "work/~/export.json": '{"threads":[]}',
      "home/export.json": '{"threads":[{"threadId":"t1"}]}',
      [LEDGER]: "",
      "home/.local/state/agent-orchestration/host-id": "0123456789abcdef\n",
    },
    args: [...BASE, "--sessions", "sessions", "--map-from", "t3", "~/export.json"],
  },
  ...["~/x", "in/", "in/../in"].map((path) => ({
    name: `sessions ${path}`,
    files: { "work/in/s.jsonl": request("a") },
    args: [...BASE, "--sessions", path],
  })),
  ...[
    ["a torn line", request("a") + '{"type":'],
    ["a byte order mark", "\ufeff" + request("a")],
    ["a naive timestamp", request("a", { timestamp: "2026-12-20T09:00:00" })],
    ["an impossible date", request("a", { timestamp: "2026-02-30T09:00:00Z" })],
    [
      "a huge counter",
      request("a").replace('"output_tokens":7', '"output_tokens":9007199254740993'),
    ],
    ["a non-ASCII tier", withUsage("a", usage({ speed: "rápido" }))],
  ].map(([name = "", text = ""]) => ({ name, files: session(text) })),
  {
    name: "a session file over the limit",
    files: {
      ...session(request("a")),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_source_bytes: 10\n",
    },
  },
  {
    name: "a rotation preference",
    files: {
      ...session(request("a")),
      [`${CFG}assets.yaml`]: ENABLED + "    rotate_bytes: 100\n",
    },
  },
  {
    name: "a ledger about to rotate",
    files: { ...session(request("a")), [LEDGER]: `{"pad":"${"x".repeat(2 * 1024 * 1024)}"}\n` },
  },
  ...[
    ["a float", "models:\n  - id: claude-opus-5-5\n    context_window: 1234.0\n"],
    ["a float on the next flow line", flow("\n  1234.0")],
    ["a float behind a comment", flow(" # note\n  1234.0")],
    ["a split key and colon in a", "models: [{id: claude-opus-5-5, context_window\n  : 1234.0}]\n"],
  ].map(([form = "", text = ""]) => ({ name: `${form} context_window`, files: local(text) })),
  {
    name: "a year before datetime",
    files: session(request("a", { timestamp: "0000-12-20T09:00:00Z" })),
  },
  {
    name: "a session file past the default limit under a raised one",
    files: {
      ...session(request("a"), " ".repeat(64 * 1024 * 1024)),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_source_bytes: 100000000.0\n",
    },
  },
  { name: "a partial ledger row", files: { ...session(request("a")), [LEDGER]: "{" } },
  { name: "a split ledger", files: { ...session(request("a")), [`${LEDGER}.order`]: "S" } },
  { name: "plan files", files: { ...session(request("a")), [`${CFG}plans/a.md`]: "# A\n" } },
];

await test("a session file that grows after it is measured is read to the measured size", () => {
  const first = request("a");
  const spec: Scenario = {
    name: "",
    files: {
      ...session(first),
      [`${CFG}assets.yaml`]: ENABLED + `    usage_source_bytes: ${first.length}\n`,
    },
  };
  const [py, ts] = [sandbox(spec), sandbox(spec)];
  const source = `${PROJECTS}p/s.jsonl`;
  let grown = false;
  const grow = <T>(info: T): T => {
    const stats = info as { size?: number; isFile?: () => boolean } | undefined;
    if (!grown && stats?.size === first.length && stats.isFile?.() === true) {
      grown = true;
      appendFileSync(join(ts, source), request("appended"));
    }
    return info;
  };
  const { fstatSync, statSync } = fs;
  try {
    const expected = python(py, spec, BASE);
    mock.method(fs, "fstatSync", (fd: number) => grow(fstatSync(fd)));
    mock.method(fs, "statSync", (path: string, options?: fs.StatOptions) =>
      grow(statSync(path, options)),
    );
    syncBuiltinESMExports();
    const got = port(ts, spec, BASE);
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(grown);
    assert.deepEqual(got, expected);
    appendFileSync(join(py, source), request("appended"));
    assert.deepEqual(snapshot(ts), snapshot(py));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(py, { recursive: true, force: true });
    rmSync(ts, { recursive: true, force: true });
  }
});

await test("the local catalog is read once, so a swap to a decimal cannot slip in", () => {
  const spec: Scenario = { name: "", files: local(flow(" 1234")) };
  const [py, ts] = [sandbox(spec), sandbox(spec)];
  const catalog = join(ts, `${CFG}catalog.local.yaml`);
  const opened = new Set<number>();
  let reads = 0;
  const swap = (): void => {
    writeFileSync(`${catalog}.new`, flow(" 1234.0"));
    renameSync(`${catalog}.new`, catalog);
  };
  const { closeSync, openSync, readFileSync: read } = fs;
  try {
    const expected = python(py, spec, BASE);
    // Both ways of reading a path: swap the file as soon as one of them has its bytes.
    mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      const got = read(...args);
      if (args[0] === catalog && ++reads === 1) swap();
      return got;
    });
    mock.method(fs, "openSync", (path: string, flags: number, mode?: number) => {
      const fd = openSync(path, flags, mode);
      if (path === catalog) opened.add(fd);
      return fd;
    });
    mock.method(fs, "closeSync", (fd: number) => {
      closeSync(fd);
      if (opened.delete(fd) && ++reads === 1) swap();
    });
    syncBuiltinESMExports();
    const got = port(ts, spec, BASE);
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(reads, 1);
    assert.deepEqual(got, expected);
    assert.equal(readFileSync(catalog, "utf8"), flow(" 1234.0"));
    writeFileSync(catalog, flow(" 1234"));
    assert.deepEqual(snapshot(ts), snapshot(py));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(py, { recursive: true, force: true });
    rmSync(ts, { recursive: true, force: true });
  }
});

await test("a FIFO local catalog defers unopened, leaving its one writer to Python", () => {
  const spec: Scenario = { name: "", files: session(request("a")) };
  const dir = sandbox(spec);
  const fifo = join(dir, `${CFG}catalog.local.yaml`);
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const writer = spawn("sh", ["-c", 'printf %s "$1" > "$0"', fifo, flow(" 1234")]);
  // A child process: a blocking open in this one could not be timed out.
  const script = `import { runOpsCommand } from "${new URL("./entry.ts", import.meta.url).href}";
const [cwd, env, args] = process.argv.slice(1).map((each) => JSON.parse(each));
process.stdout.write(runOpsCommand("usage", args, { cwd, env }).status);`;
  const values = [join(dir, "work"), envFor(dir, spec), BASE].map((each) => JSON.stringify(each));
  try {
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", script, ...values], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(out.stdout, "defer", out.stderr);
    assert.ok(!readdirSync(join(dir, CFG)).includes("ledger.jsonl"));
    const fallback = python(dir, spec, BASE);
    assert.equal(fallback.status === "handled" && fallback.exitCode, 0);
  } finally {
    writer.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

// Python follows `link` before the `..` after it; `join` would not.
const climbing: Scenario[] = [
  {
    name: "CLAUDE_CONFIG_DIR",
    files: { ...session(request("a")), "work/projects/notes.txt": "x" },
    links: { "work/link": "../home/.claude/projects" },
    env: { CLAUDE_CONFIG_DIR: "link/.." },
  },
  {
    name: "HOME",
    files: {
      ...session(request("a")),
      "work/.claude/projects/notes.txt": "x",
    },
    links: { "work/link": "../home/.claude" },
    // A relative HOME defers on the host id file by itself.
    env: { HOME: "link/..", AO_HOST_ID: "abc123" },
    args: [...BASE, "--assets", `../${CFG}assets.yaml`],
  },
];

await compare(handled);
await deferAll(deferred, BASE);
await climbAll(climbing, BASE);

await test("Claude row cap commits only the prefix and counts skips up to the excess request", () => {
  const spec = {
    name: "capped",
    files: {
      ...session(
        request("a"),
        request("missing", { timestamp: undefined }),
        request("b"),
        request("late", { timestamp: undefined }),
      ),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_max_rows: 1\n",
    },
  };
  const py = sandbox(spec);
  const ts = sandbox(spec);
  const args = [...BASE, ...cutoff];
  try {
    const expected = python(py, spec, args);
    assert.equal(expected.status === "handled" && expected.exitCode, 1);
    assert.deepEqual(port(ts, spec, args), expected);
    assert.deepEqual(snapshot(ts), snapshot(py));
  } finally {
    for (const dir of [py, ts]) rmSync(dir, { recursive: true, force: true });
  }
});

await compare([
  {
    name: "a harness pool override changes no session entry",
    files: {
      ...session(request("a")),
      [`${CFG}assets.yaml`]: `${ENABLED}providers:\n  - id: claude\nharnesses:\n  t3:\n    providers:\n      claude: {service_tier: fast, effort_key: reasoningEffort}\n`,
    },
    env: { T3CODE_THREAD_ID: "t-1" },
  },
]);
