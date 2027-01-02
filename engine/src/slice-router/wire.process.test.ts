import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";

// The real entry point (`node src/cli.ts`) next to the real orch.py (`ORCH_BIN` when set). The
// child's PATH holds no Python, so a command the TypeScript engine handled prints the oracle's exact
// bytes; for a bridged command the PATH holds a recording `python3` that shows the exact
// arguments the bridge received.
const root = new URL("../../../", import.meta.url).pathname;
const cli = testCliEntry();
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const bridgePath = new URL("../../bridge.py", import.meta.url).pathname;
const bridgeFailure = "Cannot run Python dispatcher";
const recorder = `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > "$RECORD.args"\necho bridge-ran\n`;
const rubric = [
  "size",
  "uncertainty",
  "deps",
  "consequences",
  "verification",
  "coordination",
].flatMap((key, at) => [`--${key}`, String(at % 3)]);

function sandbox(assets?: string): { home: string; cwd: string; bin: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ao-wire-"));
  const home = join(dir, "home");
  const cwd = join(dir, "work");
  mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
  mkdirSync(cwd);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "python3"), recorder);
  chmodSync(join(bin, "python3"), 0o755);
  if (assets !== undefined)
    writeFileSync(join(home, ".config/agent-orchestration/assets.yaml"), assets);
  return { home, cwd, bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function run(
  file: string,
  args: string[],
  dir: { home: string; cwd: string },
  env = {},
  input = "",
) {
  return spawnSync(file, args, {
    cwd: dir.cwd,
    encoding: "utf8",
    input,
    timeout: 60_000,
    env: { HOME: dir.home, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", ...env },
  });
}

const viaCli = (args: string[], dir: { home: string; cwd: string }, env = {}, input = "") =>
  run(process.execPath, [cli, ...args], dir, { PATH: "", ...env }, input);

function expectHandled(args: string[], env: Record<string, string>, assets?: string, entry = cli) {
  const dir = sandbox(assets);
  try {
    const expected = run(orch.file, [...orch.lead, ...args], dir, {
      PATH: process.env.PATH ?? "",
      _AO_HANDED_OFF: "1",
    });
    const actual = run(process.execPath, [entry, ...args], dir, { PATH: "", ...env });
    assert.equal(actual.stderr.includes(bridgeFailure), false, actual.stderr);
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.notEqual(actual.stdout + actual.stderr, "");
  } finally {
    dir.done();
  }
}

function expectBridge(args: string[], env: Record<string, string>, assets?: string) {
  const dir = sandbox(assets);
  try {
    const record = join(dir.cwd, "record");
    const actual = viaCli(args, dir, { PATH: dir.bin, RECORD: record, ...env });
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout, "bridge-ran\n");
    const received = readFileSync(`${record}.args`, "utf8").split("\n").slice(0, -1);
    assert.equal(received.length, args.length + 3, received.join(" "));
    assert.deepEqual(received.slice(0, 1), ["-I"]);
    assert.equal(received[1], bridgePath, received.join(" "));
    assert.deepEqual(received.slice(2), ["--cli", ...args]);
  } finally {
    dir.done();
  }
}

function expectRefused(args: string[], env: Record<string, string>) {
  const dir = sandbox();
  try {
    const actual = viaCli(args, dir, env);
    assert.equal(actual.status, 2, actual.stderr);
    assert.equal(actual.stdout, "");
  } finally {
    dir.done();
  }
}

const engine = (name: string) => `preferences:\n  runtime:\n    engine: ${name}\n`;

await test("root help and invalid prefixes stay with Python when available", () => {
  for (const args of [
    ["--help"],
    ["-h"],
    ["--harness", "custom", "--help"],
    ["--harness"],
    ["--harness", "--help"],
    ["--harness=demo"],
  ])
    expectBridge(args, { AO_ENGINE: "ts" });
});

await test("only admitted prefixed forms run without the Python bridge", () => {
  expectHandled(["--harness=demo", "classify", ...rubric], { AO_ENGINE: "ts" });
  expectHandled(["--harness", "first", "--harness=demo", "surface"], { AO_ENGINE: "ts" });
  const overlay =
    "harnesses:\n  demo:\n    preferences:\n      severity_scale:\n" +
    [0, 1, 2, 3, 4].map((n) => `        P${n}: Custom ${n}\n`).join("");
  expectHandled(["--harness=first", "--harness", "demo", "severity"], { AO_ENGINE: "ts" }, overlay);
  expectBridge(["--harness", "demo", "board", "--help"], { AO_ENGINE: "ts" });
  expectBridge(["--harness", "demo", "log", "--event", "bogus"], { AO_ENGINE: "ts" });
  expectBridge(
    ["--har", "demo", "select", "--available", "x:y", "--role", "implementer", "--ref", "#7"],
    { AO_ENGINE: "ts" },
  );
  const heldBox = sandbox();
  try {
    const pick = ["--available", "x:y", "--implementer", "m", "--ref", "#7"];
    const held = viaCli(["--har", "demo", "select", ...pick], heldBox, {
      PATH: heldBox.bin,
      AO_ENGINE: "ts",
    });
    assert.equal(held.status, 3, held.stderr);
    assert.ok(held.stdout.startsWith("action: hold selection; "), held.stdout);
    assert.equal(existsSync(join(heldBox.home, ".config/agent-orchestration/ledger.jsonl")), false);
  } finally {
    heldBox.done();
  }
  expectBridge(["--harness=demo", "surface"], { AO_ENGINE: "python" });
});

await test("native entry handles root and prefixed commands with Python disabled", () => {
  const native = new URL("../native.ts", import.meta.url).pathname;
  for (const args of [
    ["--help"],
    ["--harness", "--bad"],
    ["--harness=t3", "surface"],
    ["--harness", "demo", "classify", ...rubric],
  ])
    expectHandled(args, { AO_ALLOW_PYTHON: "0" }, undefined, native);
});

await test("hybrid answers select while the default still uses Python", () => {
  const args = ["select", "--available", "claude:claude-opus-5-5", "--role", "reviewer"];
  expectHandled(args, { AO_ENGINE: "hybrid" });
  expectBridge(args, {});
});

await test("AO_ENGINE=ts runs a Slice A command in TypeScript with the oracle's bytes", () => {
  expectHandled(["classify", ...rubric], { AO_ENGINE: "ts" });
  expectHandled(["select", "--available", "claude:claude-opus-5-5", "--role", "reviewer"], {
    AO_ENGINE: "ts",
  });
});

await test("preferences.runtime.engine opts in the same way", () => {
  expectHandled(["classify", ...rubric], {}, engine("ts"));
  // `hybrid` opts in too, and Python answers until a form is proven.
  expectBridge(["classify", ...rubric], {}, engine("hybrid"));
});

await test("the CLI leaves direct help to Python outside UTF-8 output", () => {
  for (const vars of [
    { LANG: "en_US.ISO-8859-1" },
    { LANG: "C", PYTHONUTF8: "0" },
    { PYTHONIOENCODING: "latin-1" },
  ]) {
    for (const command of ["severity", "policy", "land-check"]) {
      expectBridge([command, "--help"], { ...vars, AO_ENGINE: "ts" }, engine("ts"));
    }
  }
  for (const LANG of ["C.UTF-8", "C", "POSIX"]) {
    expectHandled(["severity", "--help"], { LANG, AO_ENGINE: "ts" }, engine("ts"));
  }
});

await test("under hybrid, a later stage and a python slice override run the bridge", () => {
  expectBridge(["operator-turn", "acquire", "--owner", "t-1"], { AO_ENGINE: "hybrid" });
  const pinned = `${engine("hybrid")}    slice_overrides:\n      classify: python\n`;
  expectBridge(["classify", ...rubric], {}, pinned);
  const checkOverride =
    "preferences:\n  runtime:\n    slice_overrides:\n      check: python\n      item: python\n      log: python\n      dispatch-check: python\n      select: python\n";
  expectBridge(["check"], { AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "0" }, checkOverride);
  expectBridge(["check"], { _AO_RELEASED: "1" }, checkOverride);
  expectBridge(["item", "p.md", "a", "--note", "n"], { AO_ENGINE: "hybrid" }, checkOverride);
  expectBridge(["item", "p.md", "a", "--note", "n"], { _AO_RELEASED: "1" }, checkOverride);
  expectBridge(
    ["log", "--event", "friction", "--ref", "r", "--note", "n"],
    { AO_ENGINE: "hybrid" },
    checkOverride,
  );
  expectBridge(
    ["log", "--event", "friction", "--ref", "r", "--note", "n"],
    { _AO_RELEASED: "1" },
    checkOverride,
  );
  expectBridge(["select", "--help"], { AO_ENGINE: "hybrid" }, checkOverride);
  expectBridge(["dispatch-check", "--help"], { AO_ENGINE: "hybrid" }, checkOverride);
  expectBridge(["dispatch-check", "--help"], { _AO_RELEASED: "1" }, checkOverride);
});

await test("_AO_RELEASED=1 answers check, item, log and dispatch-check without Python and respects python pins", () => {
  const clean = "version: 1\n";
  expectHandled(["check"], { _AO_RELEASED: "1" }, clean);
  for (const args of [
    ["check"],
    ["item", "p.md", "a", "--note", "n"],
    ["log", "--event", "friction", "--ref", "r", "--note", "n"],
    ["dispatch-check", "--help"],
  ]) {
    expectBridge(args, { _AO_RELEASED: "1" }, engine("python"));
    expectBridge(args, { _AO_RELEASED: "1", AO_ENGINE: "python" }, clean);
  }
  const dir = sandbox(clean);
  try {
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const gitBin = join(dir.home, "git-only");
    mkdirSync(gitBin);
    symlinkSync(git, join(gitBin, "git"));
    const plan =
      "# Plan\n\n## Current state\nOwner thread: t-1\n\n" +
      "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |\n" +
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n" +
      "| a | First | pending | #1 | no |  | old |  |  |\n";
    writeFileSync(join(dir.cwd, "p.md"), plan);
    const itemRun = viaCli(
      ["item", "p.md", "a", "--note", "new", "--now", "2026-03-02T12:00:00+00:00"],
      dir,
      { PATH: gitBin, _AO_RELEASED: "1" },
    );
    assert.equal(itemRun.status, 0, itemRun.stderr);
    assert.equal(itemRun.stderr.includes(bridgeFailure), false, itemRun.stderr);
    assert.equal(readFileSync(join(dir.cwd, "p.md"), "utf8").includes("| new |"), true);

    const logRun = viaCli(
      [
        "log",
        "--event",
        "friction",
        "--ledger",
        "ledger.jsonl",
        "--repo",
        "r",
        "--ref",
        "i-1",
        "--note",
        "n",
      ],
      dir,
      { PATH: gitBin, AO_HOST_ID: "test-host", _AO_RELEASED: "1" },
    );
    assert.equal(logRun.status, 0, logRun.stderr);
    assert.equal(logRun.stderr.includes(bridgeFailure), false, logRun.stderr);
    const ledgerRow = JSON.parse(readFileSync(join(dir.cwd, "ledger.jsonl"), "utf8").trim()) as {
      event?: string;
      ref?: string;
    };
    assert.deepEqual([ledgerRow.event, ledgerRow.ref], ["friction", "i-1"]);
    const dcRun = viaCli(["dispatch-check", "--help"], dir, { PATH: gitBin, _AO_RELEASED: "1" });
    assert.equal(dcRun.status, 0, dcRun.stderr);
    assert.equal(dcRun.stderr.includes(bridgeFailure), false, dcRun.stderr);
    assert.equal(dcRun.stdout.includes("dispatch-check"), true, dcRun.stdout);
    assert.equal(existsSync(join(dir.home, ".local/state/agent-orchestration")), false);
  } finally {
    dir.done();
  }
});

await test("released check through the launcher leaves no engine-calls record while explicit hybrid records", () => {
  const launcher = join(root, "skills/agent-orchestration/scripts/orch");
  const dir = sandbox("version: 1\n");
  try {
    const wrapper = join(dir.bin, "fake-engine");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const statePy = join(dir.home, "state-py");
    const stateReleased = join(dir.home, "state-released");
    const stateHybrid = join(dir.home, "state-hybrid");
    const shared = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      AO_OFFLINE: "1",
      AO_BIN_PATH: wrapper,
    };
    const expected = run(orch.file, [...orch.lead, "check"], dir, {
      PATH: shared.PATH,
      XDG_STATE_HOME: statePy,
      _AO_HANDED_OFF: "1",
    });
    const released = run("/bin/sh", [launcher, "check"], dir, {
      ...shared,
      XDG_STATE_HOME: stateReleased,
    });
    assert.deepEqual(
      [released.status, released.stdout, released.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    const listFiles = (rootDir: string, prefix = ""): string[] => {
      if (!existsSync(rootDir)) return [];
      const out: string[] = [];
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) out.push(...listFiles(join(rootDir, entry.name), rel));
        else out.push(rel);
      }
      return out.sort();
    };
    assert.deepEqual(listFiles(stateReleased), listFiles(statePy));
    assert.equal(existsSync(join(stateReleased, "agent-orchestration")), false);

    const hybrid = run("/bin/sh", [launcher, "check"], dir, {
      ...shared,
      AO_ENGINE: "hybrid",
      AO_ENGINE_SHADOW: "0",
      XDG_STATE_HOME: stateHybrid,
    });
    assert.deepEqual(
      [hybrid.status, hybrid.stdout, hybrid.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    const recordsDir = join(stateHybrid, "agent-orchestration/engine-calls");
    const files = readdirSync(recordsDir).filter((name) => name.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const row = JSON.parse(readFileSync(join(recordsDir, files[0] ?? ""), "utf8").trim()) as {
      command?: string;
    };
    assert.equal(row.command, "check");
  } finally {
    dir.done();
  }
});

await test("the real launcher with a python pin answers check in Python with no AO_ENGINE action line", () => {
  const launcher = join(root, "skills/agent-orchestration/scripts/orch");
  const dir = sandbox(`version: 1\n${engine("python")}`);
  try {
    const wrapper = join(dir.bin, "fake-engine");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const shared = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      AO_OFFLINE: "1",
      AO_BIN_PATH: wrapper,
    };
    const expected = run(orch.file, [...orch.lead, "check"], dir, {
      PATH: shared.PATH,
      _AO_HANDED_OFF: "1",
    });
    const actual = run("/bin/sh", [launcher, "check"], dir, shared);
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.equal(actual.stdout.includes("AO_ENGINE"), false, actual.stdout);
    assert.equal(actual.stderr.includes("AO_ENGINE"), false, actual.stderr);
  } finally {
    dir.done();
  }
});

await test("a Slice C command is handled in TypeScript on an empty host", () => {
  expectHandled(["ledger-check"], { AO_ENGINE: "ts" });
  expectHandled(["plan-check", "missing.md"], { AO_ENGINE: "ts" });
});

await test("released scope answers on a Git repository without Python and respects a slice pin", () => {
  const dir = sandbox("version: 1\n");
  const released = { _AO_RELEASED: "1" };
  const args = ["scope", "--base", "HEAD"];
  try {
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const gitEnv = { HOME: dir.home, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const options = { cwd: dir.cwd, env: gitEnv };
    execFileSync(git, ["init", "-q", "--template="], options);
    execFileSync(
      git,
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "base",
        "--allow-empty",
      ],
      options,
    );
    const gitBin = join(dir.home, "git-only");
    mkdirSync(gitBin);
    symlinkSync(git, join(gitBin, "git"));
    const actual = viaCli(args, dir, { ...released, PATH: gitBin });
    assert.equal(actual.status, 0, actual.stderr);
    assert.ok(actual.stdout.includes("action: ok"), actual.stdout);
    assert.equal(actual.stderr, "");
  } finally {
    dir.done();
  }
  const pin = "version: 1\npreferences:\n  runtime:\n    slice_overrides:\n      scope: python\n";
  expectBridge(args, released, pin);
  expectBridge(args, { AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "0" }, pin);
});

await test("the default engine and an explicit python pin run the Python bridge", () => {
  expectBridge(["classify", ...rubric], {});
  expectBridge(["classify", ...rubric], {}, engine("python"));
  expectBridge(["classify", ...rubric], { AO_ENGINE: "ts" }, engine("python"));
  expectBridge(["classify", ...rubric], { AO_ENGINE: "python" });
});

await test("a form the TypeScript engine defers, and a command it does not port, run Python", () => {
  expectBridge(["plan", "close", "x.md", "--note", "n"], { AO_ENGINE: "ts" });
  expectBridge(["doctor-not-ported"], { AO_ENGINE: "ts" });
});

await test("an environment the bridge refuses is refused on the TypeScript path too", () => {
  expectRefused(["classify", ...rubric], { AO_ENGINE: "ts", UNRELATED: "\uFFFD" });
});

await test("invalid runtime settings keep every command on the bridge", () => {
  expectBridge(["classify", ...rubric], { AO_ENGINE: "turbo" });
  expectBridge(["classify", ...rubric], {}, engine("turbo"));
});

await test("an assets path that is a pipe is left for Python to read", () => {
  const tiers = 'preferences:\n  orchestrator:\n    tiers:\n      "2": T4\n';
  const dir = sandbox();
  try {
    // A shell pipe (not spawnSync's socket) so that `/dev/stdin` can be opened by path.
    const piped = (file: string, args: string[], extra: Record<string, string> = {}) =>
      spawnSync("sh", ["-c", 'printf "%s" "$TIERS" | exec "$@"', "sh", file, ...args], {
        cwd: dir.cwd,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          HOME: dir.home,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          PATH: process.env.PATH ?? "",
          AGENT_ORCHESTRATION_ASSETS: "/dev/stdin",
          TIERS: tiers,
          ...extra,
        },
      });
    const expected = piped(orch.file, [...orch.lead, "classify", ...rubric], {
      _AO_HANDED_OFF: "1",
    });
    const actual = piped(process.execPath, [cli, "classify", ...rubric]);
    assert.deepEqual([actual.status, actual.stdout], [expected.status, expected.stdout]);
    assert.ok(actual.stdout.includes("orchestrator: T4"), actual.stdout);
  } finally {
    dir.done();
  }
});

await test("a FIFO without a writer as the assets path does not block the default engine", () => {
  const dir = sandbox();
  try {
    const fifo = join(dir.cwd, "assets.fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const record = join(dir.cwd, "record");
    const actual = viaCli(["classify", ...rubric], dir, {
      PATH: dir.bin,
      RECORD: record,
      AGENT_ORCHESTRATION_ASSETS: fifo,
    });
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout, "bridge-ran\n");
  } finally {
    dir.done();
  }
});

await test("a FIFO with a writer waiting is left for Python, which still reads it", () => {
  const tiers = 'preferences:\n  orchestrator:\n    tiers:\n      "2": T4\n';
  const dir = sandbox();
  try {
    const fifo = join(dir.cwd, "assets.fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    // The writer starts first and waits for a reader; the command must be the reader it gets.
    const script = 'printf "%s" "$TIERS" > "$FIFO" & sleep 0.2; "$@"; code=$?; wait; exit $code';
    const piped = (file: string, args: string[], extra: Record<string, string> = {}) =>
      spawnSync("sh", ["-c", script, "sh", file, ...args], {
        cwd: dir.cwd,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          HOME: dir.home,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          PATH: process.env.PATH ?? "",
          AGENT_ORCHESTRATION_ASSETS: fifo,
          FIFO: fifo,
          TIERS: tiers,
          ...extra,
        },
      });
    const expected = piped(orch.file, [...orch.lead, "classify", ...rubric], {
      _AO_HANDED_OFF: "1",
    });
    const actual = piped(process.execPath, [cli, "classify", ...rubric]);
    assert.deepEqual([actual.status, actual.stdout], [expected.status, expected.stdout]);
    assert.ok(actual.stdout.includes("orchestrator: T4"), actual.stdout);
  } finally {
    dir.done();
  }
});

const cutoverScript = `
import { runNodePorted } from ${JSON.stringify(new URL("./wire-node.ts", import.meta.url).href)};
process.exitCode = (await runNodePorted(process.argv.slice(1), {
  defaultEngine: "ts",
  allowPython: false,
  lastPython: { tag: "v0.0.0-fixture", migrationReference: "references/no-python.md" },
})) ?? 99;
`;

const viaCutover = (args: string[], dir: ReturnType<typeof sandbox>, env = {}) =>
  run(process.execPath, ["--input-type=module", "-e", cutoverScript, ...args], dir, {
    PATH: "",
    ...env,
  });

await test("TypeScript-only Node uses the Python assets reader's root and flow semantics", () => {
  for (const body of [
    "{}\n",
    "null\n",
    "---\nversion: 1\n",
    "foo: [a,, b]\n",
    "foo: [,a]\n",
    "foo: [a, b]]\n",
  ]) {
    const dir = sandbox(body);
    try {
      const args = ["classify", ...rubric];
      const expected = run(orch.file, [...orch.lead, ...args], dir, {
        PATH: process.env.PATH ?? "",
        _AO_HANDED_OFF: "1",
      });
      assert.equal(expected.status, 0, expected.stderr);
      const actual = viaCutover(args, dir);
      assert.deepEqual(
        [actual.status, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
        body,
      );
    } finally {
      dir.done();
    }
  }
});

await test("TypeScript-only check refuses an alternate Python pin before unrelated checks", () => {
  const dir = sandbox();
  try {
    const path = join(dir.cwd, "alternate.yaml");
    const body = `version: 1\n${engine("python")}harnesses: {codex: {}}\n`;
    for (const [source, flags] of [
      [body, ["--assets", path]],
      [`---\n${body}`, [`--assets=${path}`, "--available", "@missing.json"]],
    ] as const) {
      writeFileSync(path, source);
      const result = viaCutover(["check", ...flags], dir);
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [
          1,
          "",
          "error: Python is unavailable in this release\naction: install the last Python release with npx skills add " +
            "swarm-ax/agent-orchestration@v0.0.0-fixture or see references/no-python.md\n",
        ],
      );
    }
  } finally {
    dir.done();
  }
});

await test("TypeScript-only Node checks the Python UTF-8 environment before reading assets", () => {
  const dir = sandbox("- not-a-mapping\n");
  try {
    const actual = viaCutover(["classify", ...rubric], dir, { PYTHONIOENCODING: "ascii" });
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [1, "", "error: Python output is not UTF-8\n"],
    );
  } finally {
    dir.done();
  }
});

await test("TypeScript-only check retains Python's numeric validation for alternate assets", () => {
  const dir = sandbox();
  try {
    const path = join(dir.cwd, "alternate.yaml");
    const args = ["check", "--assets", path];
    for (const [limit, status] of [
      ["1", 0],
      ["1.0", 1],
    ] as const) {
      writeFileSync(path, `version: 1\nproviders: [{id: a, max_concurrent: ${limit}}]\n`);
      const expected = run(orch.file, [...orch.lead, ...args], dir, {
        PATH: process.env.PATH ?? "",
        _AO_HANDED_OFF: "1",
      });
      assert.equal(expected.status, status, expected.stdout + expected.stderr);
      const actual = viaCutover(args, dir);
      assert.equal(actual.status, expected.status, limit);
      if (status === 0)
        assert.deepEqual([actual.stdout, actual.stderr], [expected.stdout, expected.stderr]);
      else {
        assert.equal(actual.stdout, "");
        assert.ok(actual.stderr.startsWith("error: YAML needs Python\naction: "), actual.stderr);
      }
    }
  } finally {
    dir.done();
  }
});
