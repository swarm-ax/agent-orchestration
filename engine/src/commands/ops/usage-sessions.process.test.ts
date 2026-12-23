import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { comparable } from "../shared/lock-files.process.test.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

// `usage --from claude` in bulk. Handled scenarios run the real `orch.py` and the port in two
// identical sandboxes and compare the exit code, both streams and every byte of the tree but the
// random `idempotency_key`. Deferred ones must leave the sandbox exactly as it was.
const root = new URL("../../../../", import.meta.url).pathname;
const ORCH = join(root, "skills/agent-orchestration/scripts/orch.py");
const KEY = pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`);
const CFG = "home/.config/agent-orchestration/";
const LEDGER = `${CFG}ledger.jsonl`;
const PROJECTS = "home/.claude/projects/";
const ENABLED = "preferences:\n  ledger:\n    usage_enabled: true\n";
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const BASE = ["--from", "claude", ...NOW];

type Files = Record<string, string>;
type Scenario = {
  name: string;
  files?: Files;
  links?: Files;
  args?: string[];
  env?: Files;
  runs?: number;
};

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
const flow = (window: string): string =>
  `models: [{id: claude-opus-5-5, context_window:${window}}]\n`;
const recorded = (keys: number): string =>
  Array.from({ length: keys }, (_, at) =>
    JSON.stringify({ event: "usage", run_key: `k${at}` }),
  ).join("\n") + "\n";

const handled: Scenario[] = [
  { name: "one request", files: session(request("a")) },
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
  { name: "a codex capture", args: ["--from", "codex", "--sessions", "in", ...NOW] },
  ...[["--since", "2026-12-01T00:00:00Z"], ["--skip-incomplete"], ["--map-from", "x"]].map(
    (args) => ({ name: args.join(" "), files: session(request("a")), args: [...BASE, ...args] }),
  ),
  ...["~/x", "in/", "in/../in", "missing"].map((path) => ({
    name: `sessions ${path}`,
    files: { "work/in/s.jsonl": request("a") },
    args: [...BASE, "--sessions", path],
  })),
  ...[
    ["a torn line", request("a") + '{"type":'],
    ["a carriage return", request("a").replace("\n", "\r\n")],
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
    name: "the row limit",
    files: {
      ...session(request("a"), request("b")),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_max_rows: 1\n",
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
  {
    name: "a ledger row behind a byte order mark",
    files: { ...session(request("a")), [LEDGER]: "\ufeff" + recorded(1) },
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
  { name: "a bad ledger row", files: { ...session(request("a")), [LEDGER]: "{bad\n" } },
  { name: "a partial ledger row", files: { ...session(request("a")), [LEDGER]: "{" } },
  { name: "a split ledger", files: { ...session(request("a")), [`${LEDGER}.order`]: "S" } },
  { name: "plan files", files: { ...session(request("a")), [`${CFG}plans/a.md`]: "# A\n" } },
];

function sandbox(spec: Scenario): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-sessions-"));
  const files = {
    [`${CFG}assets.yaml`]: ENABLED,
    "home/.local/state/agent-orchestration/host-id": "abc123\n",
    ...spec.files,
  };
  mkdirSync(join(dir, "work"), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const [path, to] of Object.entries(spec.links ?? {})) symlinkSync(to, join(dir, path));
  return dir;
}

function snapshot(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .toSorted()
    .flatMap((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return [`${prefix}${name} ->`];
      if (info.isDirectory()) return snapshot(path, `${prefix}${name}/`);
      const text = comparable(path, readFileSync(path).toString("latin1"))
        .split(KEY)
        .join('"idempotency_key"');
      return [`${prefix}${name} ${(info.mode & 0o777).toString(8)} ${text}`];
    });
}

const envFor = (dir: string, spec: Scenario): Files => ({
  HOME: join(dir, "home"),
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  ...spec.env,
});
const python = (dir: string, spec: Scenario, args: string[]): OpsCommandResult => {
  const out = spawnSync("python3", ["-I", ORCH, "usage", ...args], {
    cwd: join(dir, "work"),
    env: envFor(dir, spec),
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: "handled", exitCode: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
};
const port = (dir: string, spec: Scenario, args: string[]): OpsCommandResult =>
  runOpsCommand("usage", args, { cwd: join(dir, "work"), env: envFor(dir, spec) });

for (const spec of handled)
  await test(spec.name, () => {
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    const args = [...BASE, ...(spec.args ?? [])];
    try {
      for (let run = 0; run < (spec.runs ?? 1); run++) {
        const expected = python(py, spec, args);
        assert.equal(expected.status === "handled" && expected.exitCode, 0);
        assert.deepEqual(port(ts, spec, args), expected);
        assert.deepEqual(snapshot(ts), snapshot(py));
      }
    } finally {
      rmSync(py, { recursive: true, force: true });
      rmSync(ts, { recursive: true, force: true });
    }
  });

for (const spec of deferred)
  await test(`defers ${spec.name}`, () => {
    const dir = sandbox(spec);
    try {
      const before = snapshot(dir);
      assert.equal(port(dir, spec, spec.args ?? BASE).status, "defer");
      assert.deepEqual(snapshot(dir), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      timeout: 10_000,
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

for (const spec of climbing)
  await test(`defers a .. in ${spec.name}, where Python captures the session`, () => {
    const dir = sandbox(spec);
    try {
      const args = spec.args ?? BASE;
      const before = snapshot(dir);
      assert.equal(port(dir, spec, args).status, "defer");
      assert.deepEqual(snapshot(dir), before);
      const fallback = python(dir, spec, args);
      assert.ok(fallback.status === "handled" && fallback.stdout.includes("1 recorded"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
