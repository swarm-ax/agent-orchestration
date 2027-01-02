import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import {
  SLICE_A_COMMANDS,
  SLICE_B_COMMANDS,
  dispatchSliceA,
  dispatchSliceB,
  dispatchSliceC,
} from "./entry.ts";
import { tree } from "./host-shape/tree.ts";
import { due } from "./shadow.ts";

// Every listed form, on a host with assets, a ledger, a plan and a lease file: the engine and the
// real orch.py both answer, neither changes a byte of the host, and the hybrid CLI reaches no
// adapter but read-only git.
const cli = testCliEntry();
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : {
        file: "python3",
        lead: [
          new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url).pathname,
        ],
      };

const base = mkdtempSync(join(tmpdir(), "ao-shadow-process-"));
// Not a root `after` hook: it can run between the awaited tests below, while one still needs the folder.
process.on("exit", () => rmSync(base, { recursive: true, force: true }));
const host = join(base, "host");
const home = join(host, "home");
const work = join(host, "work");
const bin = join(base, "bin");
const adapters = join(base, "adapters.log");
const recorded = join(base, "recorded");
const config = join(home, ".config/agent-orchestration");
mkdirSync(join(config, "plans"), { recursive: true });
mkdirSync(work, { recursive: true });
mkdirSync(bin);
const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
for (const [name, real] of [
  ["git", git],
  ["gh", "false"],
] as const) {
  writeFileSync(
    join(bin, name),
    `#!/bin/sh\nprintf '%s %s\\n' ${name} "$*" >> ${adapters}\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, name), 0o755);
}
const gitSetupEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};
execFileSync(
  git,
  [
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    "init",
    "-q",
    "-b",
    "main",
    "--template=",
    work,
  ],
  { env: gitSetupEnv },
);
execFileSync(git, ["-C", work, "config", "--local", "maintenance.auto", "false"], {
  env: gitSetupEnv,
});
execFileSync(git, ["-C", work, "config", "--local", "gc.auto", "0"], { env: gitSetupEnv });
writeFileSync(join(work, "README.md"), "seed\n");
execFileSync(git, ["add", "README.md"], {
  cwd: work,
  env: gitSetupEnv,
});
execFileSync(
  git,
  ["-c", "user.name=fx", "-c", "user.email=fx@example.invalid", "commit", "-qm", "seed"],
  {
    cwd: work,
    env: {
      ...gitSetupEnv,
      GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
    },
  },
);
writeFileSync(join(work, "README.md"), "seed\nchanged\n");
writeFileSync(join(config, "assets.yaml"), "version: 1\n");
const row = (event: string, more: object) =>
  JSON.stringify({ event, ref: "item-7", role: "implementer", ...more });
writeFileSync(
  join(config, "ledger.jsonl"),
  `${row("select", { ts: "2026-12-01T10:00:00+00:00", model: "claude-opus-5-5", provider: "claude" })}\n` +
    `${row("complete", { ts: "2026-12-01T11:00:00+00:00", outcome: "success" })}\n`,
);
writeFileSync(
  join(config, "plans/pruning.md"),
  "# Pruning\n\n## Current state\n\nPhase: build\n\n## Items\n\n" +
    "| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |\n" +
    "| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
    "| i-00000001 | prune | pending | #1 | no | - | - | 2026-12-01 |\n",
);

const env = {
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
};

const rubric = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const forms = [
  ["classify", ...rubric.flatMap((key) => [`--${key}`, "1"])],
  ["classify", "--size", "9"],
  ["policy"],
  ["policy", "--repo", ".", "--full"],
  ["plan-check", "pruning"],
  ["plan-check", "missing.md"],
  ["operator-turn", "status"],
  ["operator-turn", "status", "--resource", "ci-runners"],
  ["item", "ready", "pruning"],
  ["history"],
  ["history", "--ref", "item-7"],
  ["history", "--last", "1", "--full"],
  ["history", "--role", "implementer"],
  ["scope", "--base", "main"],
  ["scope", "--base", "main", "--full", "--expect", "*.md"],
];

function run(file: string, args: string[], more: Record<string, string> = {}) {
  const done = spawnSync(file, args, {
    cwd: work,
    encoding: "utf8",
    input: "",
    timeout: 60_000,
    env: { ...env, ...more },
  });
  return [done.status, done.stdout, done.stderr];
}

await test("neither engine writes anything for a listed form", () => {
  const before = tree(host);
  for (const args of forms) {
    const label = args.join(" ");
    assert.equal(
      due({ ...env, AO_ENGINE_SHADOW: "1" }, args, work, () => 0),
      "compare",
      label,
    );
    const [command = "", ...argv] = args;
    const route = {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env,
      nativeAvailable: true,
      nodeAvailable: true,
    };
    const sliceA: readonly string[] = SLICE_A_COMMANDS;
    const sliceB: readonly string[] = SLICE_B_COMMANDS;
    const dispatch = sliceA.includes(command)
      ? dispatchSliceA
      : sliceB.includes(command)
        ? dispatchSliceB
        : dispatchSliceC;
    // A defer would make the proof empty: every form here must be decided.
    const result = dispatch(command, argv, { cwd: work, route });
    const reason = result.status === "defer" ? result.reason : "handled";
    assert.equal(reason, "handled", label);
    assert.deepEqual(tree(host), before, `engine: ${label}`);
    run(orch.file, [...orch.lead, ...args], { _AO_HANDED_OFF: "1" });
    assert.deepEqual(tree(host), before, `python: ${label}`);
  }
});

await test("the hybrid CLI prints Python's bytes, records same and reaches no writing adapter", async () => {
  const before = tree(host);
  rmSync(adapters, { force: true });
  for (const args of forms) {
    const python = run(orch.file, [...orch.lead, ...args], { _AO_HANDED_OFF: "1" });
    const hybrid = run(process.execPath, [cli, ...args], {
      AO_ENGINE: "hybrid",
      AO_ENGINE_SHADOW: "1",
      // The record is the one thing hybrid writes, so it goes outside the host.
      XDG_STATE_HOME: recorded,
    });
    assert.deepEqual(hybrid, python, args.join(" "));
  }
  assert.deepEqual(tree(host), before);
  const state = join(recorded, "agent-orchestration/engine-calls");
  const isDayFile = (name: string): boolean => {
    if (!name.startsWith("engine-calls-") || !name.endsWith(".jsonl") || name.length !== 29)
      return false;
    const day = name.slice(13, 23);
    const digits = [0, 1, 2, 3, 5, 6, 8, 9];
    const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";
    if (day[4] !== "-" || day[7] !== "-" || !digits.every((i) => isDigit(day[i]))) return false;
    const [year, month, date] = day.split("-").map(Number);
    if (year === undefined || month === undefined || date === undefined) return false;
    const parsed = new Date(0);
    parsed.setUTCFullYear(year, month - 1, date);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
  };
  assert.equal(isDayFile("engine-calls-2026-12-29.jsonl"), true);
  assert.equal(isDayFile("engine-calls-0099-12-29.jsonl"), true);
  assert.equal(isDayFile("engine-calls-2026-02-30.jsonl"), false);
  assert.equal(isDayFile("engine-calls-2026-13-01.jsonl"), false);
  assert.equal(isDayFile("engine-calls-2026--1-29.jsonl"), false);
  const entries = readdirSync(state).toSorted();
  const days = entries.filter(isDayFile);
  assert.deepEqual(
    entries.filter((name) => !isDayFile(name)),
    [],
  );
  assert.ok(days.length >= 1);
  const rows = days.flatMap((day) => {
    const content = readFileSync(join(state, day), "utf8");
    assert.ok(content.endsWith("\n") && content.length > 1, `empty or unterminated ${day}`);
    return content.slice(0, -1).split("\n");
  });
  assert.deepEqual(
    rows.map((line) => (JSON.parse(line) as { shadow?: string }).shadow),
    forms.map(() => "same"),
  );
  const used = existsSync(adapters) ? readFileSync(adapters, "utf8").trim().split("\n") : [];
  // `scope` uses read-only git.
  const readOnly = (line: string) =>
    line.startsWith("git rev-parse ") ||
    line.startsWith("git ls-files ") ||
    line.startsWith("git --no-replace-objects rev-parse ") ||
    line.startsWith("git --no-replace-objects merge-base ") ||
    line.startsWith("git --no-replace-objects diff ") ||
    line.startsWith("git --no-replace-objects ls-files ");
  assert.deepEqual(
    used.filter((line) => !readOnly(line)),
    [],
  );

  // A stdout that cannot be written fails as Python does, not as a Node stream.
  const full = openSync("/dev/full", "w");
  const onFull = (file: string, args: readonly string[], extra: Record<string, string> = {}) =>
    spawnSync(file, args, {
      cwd: work,
      encoding: "utf8",
      stdio: ["ignore", full, "pipe"],
      env: { ...env, ...extra },
    });
  const [first = []] = forms;
  const alone = onFull(orch.file, [...orch.lead, ...first], { _AO_HANDED_OFF: "1" });
  const compared = onFull(process.execPath, [cli, ...first], {
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "1",
    XDG_STATE_HOME: mkdtempSync(join(base, "full-")),
  });
  closeSync(full);
  assert.deepEqual([compared.status, compared.stderr], [alone.status, alone.stderr]);

  // A reader that closed stdout gets Python's own broken-pipe failure.
  const closed = (file: string, args: readonly string[], extra: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(file, args, { cwd: work, env: { ...env, ...extra } });
      let stderr = "";
      child.stdout.destroy();
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (code) => resolve({ code, stderr }));
    });
  const [args = []] = forms;
  const python = await closed(orch.file, [...orch.lead, ...args], { _AO_HANDED_OFF: "1" });
  assert.ok(python.stderr.includes("BrokenPipeError"), python.stderr);
  const hybrid = await closed(process.execPath, [cli, ...args], {
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "1",
    XDG_STATE_HOME: mkdtempSync(join(base, "closed-")),
  });
  assert.deepEqual(hybrid, python);
});

await test("an argument naming a pipe, a device or stdin is never compared", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-shadow-pipe-"));
  assert.equal(spawnSync("mkfifo", [join(dir, "pipe")]).status, 0);
  writeFileSync(join(dir, "plain"), "");
  const rate = { ...env, AO_ENGINE_SHADOW: "1" };
  const compared = (value: string): boolean =>
    due(rate, ["plan-check", value], dir, () => 0) === "compare";
  for (const value of ["/dev/stdin", "/proc/self/status", "-", "pipe", "--assets=pipe"])
    assert.equal(compared(value), false, value);
  assert.equal(compared("plain"), true);
  rmSync(dir, { recursive: true, force: true });
});

await test("shadow fixture repo persists maintenance.auto=false and gc.auto=0", () => {
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  for (const [key, expected] of [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ] as const) {
    const res = spawnSync(git, ["-C", work, "config", "--local", "--get", key], {
      env: cleanEnv,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `${key}: ${res.stderr}`);
    assert.equal(res.stdout.trim(), expected, key);
  }
});
