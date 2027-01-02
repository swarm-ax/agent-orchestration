import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { comparable, putFile } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

// `usage` with telemetry on, decided here for `--from manual` single runs. Every scenario runs the
// real `orch.py` and the port in two identical sandboxes and compares the exit code, both streams
// and the whole tree (type, mode, exact bytes). The only masked bytes are the random
// `idempotency_key` (checked for shape) and, without `--now`, the wall-clock part of `ts`.
const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const HEX = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const CLOCK = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);

type Layout = {
  files?: Record<string, string | Uint8Array>;
  links?: Record<string, string>;
  git?: string;
};
type Scenario = Layout & {
  name: string;
  steps: string[][];
  umask?: number;
  env?: Record<string, string>;
  cwd?: string;
  /** Where the ledger ends up, below the sandbox; the default ledger when absent. */
  read?: string;
};

const CFG = "home/.config/agent-orchestration/";
const STATE = "home/.local/state/agent-orchestration/";
const LEDGER = `${CFG}ledger.jsonl`;
const ENABLED = "preferences:\n  ledger:\n    usage_enabled: true\n";
const ID = ["--from", "manual", "--run-id", "r1", "--role", "implementer"];
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const U = (...more: string[]): string[] => [...ID, ...NOW, ...more];
const run = (id: string, ...more: string[]): string[] => [
  "--from",
  "manual",
  "--run-id",
  id,
  "--role",
  "reviewer",
  ...NOW,
  ...more,
];
const keyOf = (id: string): string =>
  createHash("sha256")
    .update(`["manual", ${JSON.stringify(id)}]`)
    .digest("hex");
const row = (event: string, id: string): string =>
  JSON.stringify({ event, run_key: keyOf(id), source: "manual", role: "reviewer", ts: "x" }) + "\n";
const ledger = (text: string): Layout => ({ files: { [LEDGER]: text } });
/** A usage row whose `run_key` is spelled with a JSON escape for its first character. */
const escaped = (id: string): string => {
  const key = keyOf(id);
  const first = key.charCodeAt(0).toString(16).padStart(4, "0");
  return `{"event":"usage","run_key":"\\u${first}${key.slice(1)}"}\n`;
};
const ok = (name: string, steps: string[][], more: Partial<Scenario> = {}): Scenario => ({
  name,
  steps,
  ...more,
});
const each = <T>(items: T[], make: (item: T) => Scenario): Scenario[] => items.map(make);

const handled: Scenario[] = [
  ok("encoded spellings remain distinct", [run("A"), run("%41"), run("%41"), run("%25252541")]),
  ok(
    "mixed ledger endings",
    [U()],
    ledger(row("usage", "x").replace("\n", "\r") + row("usage", "r1").replace("\n", "\r\n")),
  ),
  ok("CRLF archive", [U()], {
    read: `${LEDGER}.archive-0000000000000001`,
    files: { [`${LEDGER}.archive-0000000000000001`]: row("usage", "r1").replace("\n", "\r\n") },
  }),
  ok("a first capture", [U()]),
  ok("the same capture twice is recorded once", [U(), U()]),
  ok("two runs, then the first again", [U(), run("r2"), run("r1")]),
  ...each(["orchestrator", "reviewer", "implementer"], (role) =>
    ok(`role ${role}`, [[...ID.slice(0, 5), role, ...NOW]]),
  ),
  ok("--full is accepted", [U("--full")]),
  ok("glued flags", [["--from=manual", "--run-id=r1", "--role=reviewer", ...NOW]]),
  ...each(["#12", "PR-5", "a b", "a  b", " lead ", "/abs/dir/x/", "../up/name", "./here"], (ref) =>
    ok(`ref ${JSON.stringify(ref)}`, [U("--ref", ref)]),
  ),
  ...each(
    [
      "C:\\p\\q",
      "~/home/x",
      "~",
      "/",
      "a:b#c",
      "x".repeat(70),
      "a\tb\nc",
      "   ",
      "user:pass@host/path",
      "a@b.c",
    ],
    (ref) => ok(`ref ${JSON.stringify(ref).slice(0, 24)}`, [U("--ref", ref)]),
  ),
  ok("a ref cut at 64 characters keeps an inner dash", [U("--ref", "a-" + "b".repeat(62) + "-c")]),
  ok("a blank ref is dropped", [U("--ref", "")]),
  ...each(
    ["input_tokens=100", "output_tokens=0", "cached_input_tokens=7", "cache_write_input_tokens=1"],
    (estimate) => ok(`estimate ${estimate}`, [U("--estimate", estimate)]),
  ),
  ...each(
    ["duration_ms=5", "context_input_tokens=1", "context_cached_input_tokens=1"],
    (estimate) => ok(`estimate ${estimate}`, [U("--estimate", estimate)]),
  ),
  ...each(["input_tokens=0000000007", "input_tokens=9007199254740991"], (estimate) =>
    ok(`estimate ${estimate}`, [U("--estimate", estimate)]),
  ),
  ok("an explicit ledger", [U("--ledger", "out/l.jsonl")], {
    files: { "work/out/x": "" },
    read: "work/out/l.jsonl",
  }),
  ok("an absolute ledger", [U("--ledger", "%S/home/other.jsonl")], { read: "home/other.jsonl" }),
  ok("a ledger path with dots", [U("--ledger", "o/../o/l.jsonl")], {
    files: { "work/o/x": "" },
    read: "work/o/l.jsonl",
  }),
  ok("a linked ledger directory", [U("--ledger", "l/a.jsonl"), U("--ledger", "l/a.jsonl")], {
    files: { "elsewhere/x": "" },
    links: { "work/l": "../elsewhere" },
    read: "elsewhere/a.jsonl",
  }),
  ok("an explicit assets file", [U("--assets", "a/assets.yaml")], {
    files: { "work/a/assets.yaml": ENABLED },
    read: "work/a/ledger.jsonl",
  }),
  ok("a literal tilde in the assets path", [U("--assets", "~/assets.yaml")], {
    files: { "work/~/assets.yaml": ENABLED },
    read: "work/~/ledger.jsonl",
  }),
  ok("a literal tilde in the ledger path", [U("--ledger", "~/l.jsonl")], {
    files: { "work/~/x": "" },
    read: "work/~/l.jsonl",
  }),
  ok("the assets variable", [U()], {
    files: { "work/e/assets.yaml": ENABLED },
    env: { AGENT_ORCHESTRATION_ASSETS: "%S/work/e/assets.yaml" },
    read: "work/e/ledger.jsonl",
  }),
  ok("other preferences are ignored", [U()], {
    files: { [`${CFG}assets.yaml`]: ENABLED + "  plans:\n    state: markdown\n" },
  }),
  ok("an empty ledger", [U()], ledger("")),
  ok(
    "other events and rows",
    [U()],
    ledger(row("usage", "z") + row("friction", "r1") + "[1]\n\n{bad\n"),
  ),
  ok("the run is already recorded", [U()], ledger(row("usage", "r1"))),
  ok(
    "the run is recorded early in a long ledger",
    [U()],
    ledger(row("usage", "r1") + row("friction", "o").repeat(400)),
  ),
  ok("the run is recorded with a JSON escape", [U()], ledger(escaped("r1"))),
  ok("an old lock file", [U()], { files: { [`${LEDGER}.lock`]: "" } }),
  ok("a lock database", [U()], { files: { [`${LEDGER}.write.lock.sqlite`]: "" } }),
  ok("the usage stream lock beside a single ledger", [U()], {
    files: { [`${LEDGER}.usage.jsonl.write.lock.sqlite`]: "", [`${LEDGER}.usage.jsonl.lock`]: "" },
  }),
  ok("a repository without a policy", [U()], {
    git: "work",
    files: { "work/AGENTS.md": "# A\n## Orchestrations\n- Ledger: x\n" },
  }),
  ok("a policy heading inside a fence", [U()], {
    git: "work",
    files: { "work/AGENTS.md": "```\n## Orchestration\n- Ledger: x\n```\n" },
  }),
  ok("a subdirectory of a repository", [U()], {
    git: "work",
    cwd: "work/sub",
    files: { "work/sub/x": "" },
  }),
  ok("manual usage has no thread to attribute", [U("--plans-dir", "p")], {
    files: {
      "work/p/a.md": "# Example plan\n",
      "work/p/a.threads.json": "{}",
      [`${CFG}assets.yaml`]: ENABLED + "    repo_aliases: {old: sample}\n",
    },
  }),
  ok("unrelated plan files", [U()], {
    files: { [`${CFG}plans/a.log.md`]: "", [`${CFG}plans/notes.txt`]: "" },
  }),
  ok("a custom plans directory", [U("--plans-dir", "p")], { files: { "work/p/x.txt": "" } }),
  ...each([0o022, 0o077, 0o000, 0o027], (umask) =>
    ok(`umask ${umask.toString(8).padStart(3, "0")}`, [U(), run("r2")], { umask }),
  ),
  ok("the wall clock", [ID]),
  ok("the wall clock, TZ set", [ID], { env: { TZ: "Asia/Tokyo" } }),
  ok("the wall clock, TZ empty", [ID], { env: { TZ: "" } }),
  ...each(
    ["2026-12-21T10:00:00Z", "2026-12-21T10:00:00-05:30", "1000-01-01T00:00:00+00:00"],
    (now) => ok(`--now ${now}`, [[...ID, "--now", now]]),
  ),
];

function sandbox(layout: Layout): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-active-"));
  const put = (path: string, make: (full: string) => void): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    make(join(dir, path));
  };
  const files = {
    [`${CFG}assets.yaml`]: ENABLED,
    [`${STATE}host-id`]: "abc123\n",
    ...layout.files,
  };
  for (const name of ["work", CFG, STATE]) mkdirSync(join(dir, name), { recursive: true });
  chmodSync(join(dir, STATE), 0o700);
  for (const [path, body] of Object.entries(files)) put(path, (full) => putFile(full, body));
  for (const [path, to] of Object.entries(layout.links ?? {}))
    put(path, (full) => symlinkSync(to, full));
  chmodSync(join(dir, `${STATE}host-id`), 0o600);
  if (layout.git !== undefined) {
    const repo = join(dir, layout.git);
    const setupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "maintenance.auto",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "gc.auto",
      GIT_CONFIG_VALUE_1: "0",
    };
    delete setupEnv["GIT_DIR"];
    delete setupEnv["GIT_WORK_TREE"];
    delete setupEnv["GIT_COMMON_DIR"];
    delete setupEnv["GIT_INDEX_FILE"];
    assert.equal(
      spawnSync(
        "git",
        ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "--template=", repo],
        { env: setupEnv },
      ).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", repo, "config", "--local", "maintenance.auto", "false"], {
        env: setupEnv,
      }).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", repo, "config", "--local", "gc.auto", "0"], { env: setupEnv }).status,
      0,
    );
  }
  return dir;
}

function mask(text: string, tag: string, width: number, keep = 0): string {
  let out = "";
  let at = 0;
  for (let hit = text.indexOf(tag); hit >= 0; hit = text.indexOf(tag, at)) {
    const start = hit + tag.length;
    out += text.slice(at, start) + "~" + text.slice(start + width - keep, start + width);
    at = start + width;
  }
  return out + text.slice(at);
}

/** Type, mode and exact bytes of everything below `dir`, with the random and wall-clock bytes masked. */
function snapshot(dir: string, wall: boolean, prefix = ""): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      const mode = (info.mode & 0o7777).toString(8);
      if (info.isDirectory())
        return [`${prefix}${name}/ ${mode}`, ...snapshot(path, wall, `${prefix}${name}/`)];
      if (info.isSymbolicLink()) return [`${prefix}${name} -> ${readlinkSync(path)}`];
      const text = comparable(path, readFileSync(path).toString("latin1"));
      return [
        `${prefix}${name} ${mode} ${JSON.stringify(mask(wall ? mask(text, '"ts":"', 25, 6) : text, '"idempotency_key":"', 32))}`,
      ];
    });
}

const envFor = (dir: string, spec: Pick<Scenario, "env">): Record<string, string> => ({
  HOME: join(dir, "home"),
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  ...Object.fromEntries(
    Object.entries(spec.env ?? {}).map(([key, value]) => [key, value.replaceAll("%S", dir)]),
  ),
});
const argsFor = (dir: string, args: string[]): string[] =>
  args.map((arg) => arg.replaceAll("%S", dir));
const fds = (): number => readdirSync("/proc/self/fd").length;

function withTz<T>(zone: string | undefined, work: () => T): T {
  const kept = process.env.TZ;
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  try {
    return work();
  } finally {
    if (kept === undefined) delete process.env.TZ;
    else process.env.TZ = kept;
  }
}

const python = (dir: string, spec: Scenario, args: string[]): OpsCommandResult => {
  const out = spawnSync(orch.file, [...orch.lead, "usage", ...argsFor(dir, args)], {
    cwd: join(dir, spec.cwd ?? "work"),
    env: { ...envFor(dir, spec), PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    timeout: 20000,
  });
  return { status: "handled", exitCode: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
};
const port = (dir: string, spec: Scenario, args: string[]): OpsCommandResult => {
  const before = fds();
  const ctx = { cwd: join(dir, spec.cwd ?? "work"), env: envFor(dir, spec) };
  const got = withTz(spec.env?.TZ ?? process.env.TZ, () =>
    runOpsCommand("usage", argsFor(dir, args), ctx),
  );
  assert.equal(fds(), before, "a descriptor leaked");
  return got;
};

for (const spec of handled) {
  await test(spec.name, () => {
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    const wall = !JSON.stringify(spec.steps).includes("--now");
    const old = process.umask(spec.umask ?? 0o022);
    try {
      const firstSecond = Math.floor(Date.now() / 1000) * 1000;
      for (const args of spec.steps) {
        const expected = python(py, spec, args);
        assert.deepEqual(port(ts, spec, args), expected, args.join(" "));
        assert.deepEqual(snapshot(ts, wall), snapshot(py, wall), `tree after ${args.join(" ")}`);
      }
      const finishedAt = Date.now();
      const text = readFileSync(join(ts, spec.read ?? LEDGER), "latin1");
      const keys = text
        .split('"idempotency_key":"')
        .slice(1)
        .map((part) => part.slice(0, 32));
      assert.ok(keys.every((key) => HEX.test(key)) && new Set(keys).size === keys.length);
      const stamp = text.slice(text.indexOf('"ts":"') + 6).slice(0, 25);
      if (wall) {
        assert.match(stamp.slice(0, 19), CLOCK);
        const ms = Date.parse(stamp);
        assert.ok(ms >= firstSecond && ms <= finishedAt, stamp);
      }
    } finally {
      process.umask(old);
      rmSync(py, { recursive: true, force: true });
      rmSync(ts, { recursive: true, force: true });
    }
  });
}

await test("the engines read each other's rows and never repeat a run", () => {
  const dir = sandbox({});
  const spec: Scenario = { name: "", steps: [] };
  const ours = (id: string): OpsCommandResult => port(dir, spec, run(id));
  const theirs = (id: string): OpsCommandResult => python(dir, spec, run(id));
  const said = (text: string): OpsCommandResult => ({
    status: "handled",
    exitCode: 0,
    stdout: text,
    stderr: "",
  });
  try {
    assert.deepEqual(ours("a"), said("ok: usage recorded\n"));
    assert.deepEqual(theirs("a"), said("ok: usage already recorded\n"));
    assert.deepEqual(theirs("b"), said("ok: usage recorded\n"));
    assert.deepEqual(ours("b"), said("ok: usage already recorded\n"));
    assert.deepEqual(ours("c"), said("ok: usage recorded\n"));
    assert.equal(readFileSync(join(dir, LEDGER), "utf8").split("\n").length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs the port while a Python writer holds the lock: it prepares, waits, then ends its work. */
async function besideWriter(dir: string, prepare: string, finish: string) {
  const script = [
    `import sys, time; sys.path.insert(0, ${JSON.stringify(scripts)}); import orch_ledger`,
    `ledger = ${JSON.stringify(join(dir, LEDGER))}`,
    "with orch_ledger._sqlite_lock(ledger + '.write.lock.sqlite'):",
    `    ${prepare}`,
    "    print('held', flush=True); time.sleep(0.6)",
    `    ${finish}`,
  ].join("\n");
  const holder = spawn("python3", ["-B", "-c", script], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((done) => holder.stdout.once("data", () => done()));
    return port(dir, { name: "", steps: [] }, U());
  } finally {
    holder.kill();
  }
}

const append = (text: string): string =>
  `with open(ledger, 'a') as f: f.write(${JSON.stringify(text)})`;
const whole = row("usage", "r1");
for (const [name, prepare, finish] of [
  [
    "a writer that holds the lock makes the port look again before it appends",
    "pass",
    append(whole),
  ],
  [
    "a row another writer has half written is read again under the lock",
    append(whole.slice(0, 20)),
    append(whole.slice(20)),
  ],
] as const)
  await test(name, async () => {
    const dir = sandbox({});
    try {
      assert.deepEqual(await besideWriter(dir, prepare, finish), {
        status: "handled",
        exitCode: 0,
        stdout: "ok: usage already recorded\n",
        stderr: "",
      });
      assert.equal(readFileSync(join(dir, LEDGER), "utf8"), whole);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

for (const [name, finish, left] of [
  ["split", "open(ledger + '.order', 'wb').write(b'S')", "ledger.jsonl.order"],
  ["left with a partial row", append("{"), "ledger.jsonl"],
] as const)
  await test(`a ledger ${name} while the port waits for the lock defers without a row`, async () => {
    const dir = sandbox({});
    try {
      assert.equal((await besideWriter(dir, "pass", finish)).status, "defer");
      const names = readdirSync(dirname(join(dir, LEDGER)));
      assert.ok(names.includes(left));
      if (names.includes("ledger.jsonl"))
        assert.equal(readFileSync(join(dir, LEDGER), "utf8"), "{");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

await test("a manual run already recorded in an archive reports already recorded", () => {
  const dir = sandbox({
    files: {
      [`${LEDGER}.archive-0000000000000001`]: row("usage", "r1"),
    },
  });
  try {
    const result = port(dir, { name: "", steps: [] }, U("--run-id", "r1"));
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 0,
      stdout: "ok: usage already recorded\n",
      stderr: "",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("encoded IDs preserve raw keys and invalid IDs leave no state", () => {
  const spec: Scenario = { name: "encoded", steps: [] };
  const dir = sandbox(spec);
  try {
    const before = snapshot(dir, false);
    const invalid = port(dir, spec, run("%2525252541"));
    assert.equal(invalid.status, "handled");
    assert.equal(invalid.exitCode, 1);
    assert.deepEqual(snapshot(dir, false), before);
    const ids = ["A", "%41", "%25252541", "x".repeat(197) + "%41"];
    for (const id of [...ids, "%41"]) {
      const result = port(dir, spec, run(id));
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 0);
    }
    const lines = readFileSync(join(dir, LEDGER), "utf8").trimEnd().split("\n");
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as { run_key: string }).run_key),
      ids.map(keyOf),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("sandbox git setup isolates maintenance.auto and gc.auto from parent GIT_DIR", () => {
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const decoy = mkdtempSync(join(tmpdir(), "usage-active-decoy-"));
  const savedGitDir = process.env["GIT_DIR"];
  let dir = "";
  try {
    assert.equal(spawnSync("git", ["init", "-q", decoy], { env: cleanEnv }).status, 0);
    process.env["GIT_DIR"] = join(decoy, ".git");
    dir = sandbox({ git: "work" });
    for (const [key, expected] of [
      ["maintenance.auto", "false"],
      ["gc.auto", "0"],
    ] as const) {
      const decoyCfg = spawnSync("git", ["-C", decoy, "config", "--local", "--get", key], {
        env: cleanEnv,
        encoding: "utf8",
      });
      assert.notEqual(decoyCfg.status, 0, `decoy ${key} must not be modified`);
      const fixtureCfg = spawnSync(
        "git",
        ["-C", join(dir, "work"), "config", "--local", "--get", key],
        { env: cleanEnv, encoding: "utf8" },
      );
      assert.equal(fixtureCfg.status, 0, fixtureCfg.stderr);
      assert.equal(fixtureCfg.stdout.trim(), expected, `fixture ${key}`);
    }
  } finally {
    if (savedGitDir === undefined) delete process.env["GIT_DIR"];
    else process.env["GIT_DIR"] = savedGitDir;
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
    rmSync(decoy, { recursive: true, force: true });
  }
});
