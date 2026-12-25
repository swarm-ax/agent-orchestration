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
import process from "node:process";
import test from "node:test";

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
const cli = new URL("../cli.ts", import.meta.url).pathname;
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
execFileSync(git, ["init", "-q", "-b", "main", work], {
  env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
});
writeFileSync(join(work, "README.md"), "seed\n");
execFileSync(git, ["add", "README.md"], {
  cwd: work,
  env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
});
execFileSync(
  git,
  ["-c", "user.name=fx", "-c", "user.email=fx@example.invalid", "commit", "-qm", "seed"],
  {
    cwd: work,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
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
  ["check"],
  ["check", "--full"],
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

const STALE = "a catalog index is stale";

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
    // A defer would make the proof empty: every form here must be decided. `check` defers by
    // design once the shipped catalog indexes are stale.
    const result = dispatch(command, argv, { cwd: work, route });
    const reason = result.status === "defer" ? result.reason : "handled";
    assert.ok(reason === "handled" || (command === "check" && reason === STALE), label);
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
  // One day file of rows and no file of differences.
  const [day = "", ...more] = readdirSync(state).toSorted();
  assert.deepEqual(more, []);
  const rows = readFileSync(join(state, day), "utf8").trim().split("\n");
  assert.deepEqual(
    rows.map((line) => {
      const { command, shadow } = JSON.parse(line) as { command: string; shadow?: string };
      // A stale `check` defers before the comparison.
      return command === "check" && shadow === undefined ? "same" : shadow;
    }),
    forms.map(() => "same"),
  );
  const used = existsSync(adapters) ? readFileSync(adapters, "utf8").trim().split("\n") : [];
  // `check` also asks `gh` for its version; `scope` uses read-only git.
  const readOnly = (line: string) =>
    line === "gh --version" ||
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
  // `check` reads the file named after `@`, so a pipe there is Python's alone.
  assert.equal(compared("@pipe"), false);
  assert.equal(compared("--available=@pipe"), false);
  rmSync(dir, { recursive: true, force: true });
});
