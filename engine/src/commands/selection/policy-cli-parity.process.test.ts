// `policy` and `check` through the CLI with Python refused, against the real orch.py on the same
// files: exit code, stdout and stderr must match byte for byte, and neither may write anything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const root = new URL("../../../../", import.meta.url).pathname;
const cli = join(root, "engine/src/cli.ts");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Case = {
  name: string;
  policy: string[];
  args: string[];
  exits: number;
  /** Text Python must print, so a case cannot pass on an unrelated answer. */
  says: string;
  assets?: string;
  files?: Record<string, string>;
  env?: Record<string, string>;
};

const field = (name: string, line: string, exits: number, says: string): Case => ({
  name,
  policy: [line],
  args: ["policy", "--check"],
  exits,
  says,
});
const usage = (name: string, args: string[], exits: number, says: string): Case => ({
  name,
  policy: ["Implement: a"],
  args: ["policy", ...args],
  exits,
  says,
});
const host = (name: string, line: string, exits: number, says: string): Case => ({
  name: `check: ${name}`,
  policy: line.split("\n"),
  args: ["check"],
  exits,
  says,
});
const AUTO = "High risk: class:auto-activating";
const lock = '{"skills":{"agent-orchestration":{"updatedAt":"2026-01-01T00:00:00Z"}}}';
const many = Array.from({ length: 13 }, (_, at) => `./src${at}/**`).join("; ");

const CASES: Case[] = [
  usage("signed and grouped numbers", ["--context-tokens", "+1_0"], 0, "keep context"),
  usage("a number that is not one", ["--context-tokens", "1.5"], 2, "invalid int value"),
  usage("a number past double precision", ["--context-tokens", "9".repeat(30)], 0, "refresh"),
  usage("the most digits Python reads", ["--context-tokens", "9".repeat(4300)], 0, "refresh"),
  usage(
    "grouped digits up to the limit",
    ["--context-tokens", `+${"9_".repeat(4299)}9`],
    0,
    "keep",
  ),
  usage("an unknown flag", ["--bogus"], 2, "unrecognized arguments"),
  usage("exclusive modes", ["--check", "--review-required", "yes"], 2, "not allowed with"),
  usage("a bad choice", ["--review-required", "maybe"], 2, "invalid choice"),
  usage("a repeated flag", ["--full", "--full"], 0, "ok: policy valid"),
  field("letters and symbols", "Implement: привет 配置 🚀 → a\tb", 0, "🚀"),
  field("an unknown key outside ASCII", "Ключ: a", 1, "Ключ"),
  field("an unknown nested option", 'Board: {"zz":1}', 0, "unknown policy key 'Board.zz'"),
  field("time zones", 'Ledger: {"daily_timezone":"Europe/Madrid"}', 0, "ok: policy valid"),
  field("a bad time zone", 'Ledger: {"daily_timezone":"Nope/X"}', 1, "Ledger: invalid value"),
  field("a bad Retro cap", 'Retro: {"cap_exempt_severity":"x"}', 1, "expected off, critical"),
  field(
    "two bad Review-options",
    'Review-options: {"auto_activating_exclude":["/a"],"post_cap_fix_review":"x"}',
    1,
    "auto_activating_exclude to an array",
  ),
  field("a negated class in Prod", "Prod: deploy[!a]", 1, "in Prod 'deploy[!a]'"),
  field("a Retro lane glob", 'Retro lanes: {"a//b":"direct"}', 1, "Retro lanes: 'a//b'"),
  field("a failure regex", "Known failures: /(a|b){2,3}[x-z]+/ => rerun", 0, "=> rerun"),
  {
    ...field("automatic landing", AUTO, 0, "ok: policy valid"),
    policy: [AUTO, 'Review-options: {"cross_family_high_risk":true}'],
  },
  {
    ...field("automatic landing of a harness", AUTO, 0, "Review-options.by_harness.codex"),
    policy: [AUTO, 'Review-options: {"by_harness":{"codex":{"cross_family_high_risk":false}}}'],
    env: { AGENT_ORCHESTRATION_HARNESS: "codex" },
  },
  {
    ...usage("a bad publish mode", ["--review-required", "yes"], 1, "error: "),
    policy: ["Publish-mode: bad"],
  },
  host("unknown keys", 'Board: {"zz":1}', 0, "unknown policy key 'Board.zz'"),
  host("a wrong Retro cap", 'Retro: {"cap_exempt_severity":"x","zz":1}', 0, "fix Retro.cap"),
  host("an outdated skill", "Skill-version: >=999.0.0", 0, "requires Skill-version"),
  host("automatic landing", AUTO, 0, "class:auto-activating needs"),
  host("glob repairs", `High risk: ${many}`, 1, "action: repair policy globs in"),
  { ...host("every glob repair", `High risk: ${many}`, 1, "./src12"), args: ["check", "--full"] },
  {
    ...host("a stale install", "Implement: a", 0, "last updated 2026-01-01 (>7d ago)"),
    files: { ".agents/.skill-lock.json": lock },
  },
];

const snapshot = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
    .map((path) => `${path}:${readFileSync(path, "utf8")}`);

for (const spec of CASES)
  void test(`policy CLI parity: ${spec.name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-cli-"));
    try {
      const files = {
        "assets.yaml": spec.assets ?? "version: 1\n",
        ".agents/orchestration.md": spec.policy.map((line) => `- ${line}\n`).join(""),
        // The real gh keeps a device file in HOME.
        "bin/gh": "#!/bin/sh\necho 'gh version 2.90.0'\n",
        ...spec.files,
      };
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text, { mode: 0o755 });
      }
      const env = {
        PATH: `${dir}/bin:${process.env.PATH}`,
        HOME: dir,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        AO_LEDGER_CACHE: "0",
        AO_NO_DAEMON: "1",
        AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
        ...spec.env,
      };
      const run = (command: string, script: string, engine: Record<string, string>) => {
        const { status, stdout, stderr } = spawnSync(command, [script, ...spec.args], {
          cwd: dir,
          env: { ...env, ...engine },
          encoding: "utf8",
        });
        return { status, stdout, stderr };
      };
      const before = snapshot(dir);
      const python = run("python3", orch, { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" });
      assert.deepEqual(snapshot(dir), before, "Python writes nothing");
      const port = run(process.execPath, cli, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" });
      assert.deepEqual(snapshot(dir), before, "the engine writes nothing");
      assert.equal(python.status, spec.exits, python.stdout + python.stderr);
      assert.ok((python.stdout + python.stderr).includes(spec.says), python.stdout + python.stderr);
      assert.deepEqual(port, python);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

const refused: [name: string, args: string[]][] = [
  ["4301 digits", ["--context-tokens", "9".repeat(4301)]],
  ["4301 grouped digits", [`--context-tokens=${"9_".repeat(4300)}9`]],
  ["a window of 5000 digits", ["--context-tokens", "10", "--context-window", "9".repeat(5000)]],
  ["a window of 5000 digits alone", ["--context-window", "9".repeat(5000)]],
];
for (const [name, args] of refused)
  void test(`policy leaves to Python ${name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-digits-"));
    try {
      const env = { PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8", AO_NO_DAEMON: "1" };
      const run = (command: string, script: string, engine: Record<string, string>) => {
        const { status, stdout, stderr } = spawnSync(command, [script, "policy", ...args], {
          cwd: dir,
          env: { ...env, PYTHONDONTWRITEBYTECODE: "1", AO_LEDGER_CACHE: "0", ...engine },
          encoding: "utf8",
        });
        return { status, stdout, stderr };
      };
      const python = run("python3", orch, { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" });
      assert.equal(python.status, 2, python.stdout);
      assert.ok(python.stderr.includes("invalid int value"), python.stderr);
      const alone = run(process.execPath, cli, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" });
      assert.equal(alone.status, 1, alone.stderr);
      assert.ok(alone.stderr.includes("not ported to the engine"), alone.stderr);
      assert.deepEqual(run(process.execPath, cli, { AO_ENGINE: "ts" }), python);
      assert.deepEqual(snapshot(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
