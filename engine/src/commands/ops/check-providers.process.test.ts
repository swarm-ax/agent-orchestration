// Differential parity of a host's provider pools against the real Python `check`: an accepted pool
// prints Python's bytes, and one Python reports something about defers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runOpsCommand } from "./entry.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts", import.meta.url).pathname;

const BATCH = `
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch
out = []
for path in json.load(sys.stdin):
    sys.argv = ["orch.py", "check", "--assets", path]
    text, errors = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(text), contextlib.redirect_stderr(errors):
        try:
            code = orch.main()
        except SystemExit as exit:
            code = exit.code
        except Exception as error:
            code = type(error).__name__
    out.append([code or 0, text.getvalue(), errors.getvalue()])
print(json.dumps(out))
`;

type Case = { name: string; pools: string[]; accepted: boolean; reported?: boolean };

const ok = (name: string, ...pools: string[]): Case => ({ name, pools, accepted: true });
/** Python prints something for it, so a `handled` clean verdict would be wrong. */
const bad = (name: string, ...pools: string[]): Case => ({
  name,
  pools,
  accepted: false,
  reported: true,
});
/** Python may stay silent; the port does not model it. */
const left = (name: string, ...pools: string[]): Case => ({ name, pools, accepted: false });

const group = (body: string): string => `{id: a, groups: [{name: quota, ${body}}]}`;
const two = (first: string, second: string): string => `{id: a, groups: [${first}, ${second}]}`;
const windows = "[{window: 5h, status: ok, used_percent: 4, resets_at: '2030-01-01T00:00:00Z'}]";

const cases: Case[] = [
  ok("aliases", "{id: a, aliases: [b-account, c/x]}", "{id: d, aliases: [e]}"),
  ok("an alias that is the pool's own ID", "{id: a, aliases: [a, A]}"),
  bad("an alias two pools claim", "{id: a, aliases: [x]}", "{id: b, aliases: [X]}"),
  bad("an alias that is another pool's ID", "{id: a, aliases: [b]}", "{id: B}"),
  bad("aliases that are not a list", "{id: a, aliases: x}"),
  bad("an alias that is not a provider ID", "{id: a, aliases: ['x y']}"),
  ok("scoped aliases", "{id: a, aliases: {codex: [x]}}"),
  ok("windows", `{id: a, windows: ${windows}}`, "{id: b, windows: []}"),
  ok("a window's spend", "{id: a, windows: [{spent_usd: 2.5}]}"),
  bad("a negative window spend", "{id: a, windows: [{spent_usd: -1}]}"),
  left("an unknown window key", "{id: a, windows: [{nope: 1}]}"),
  left("windows that are not a list", "{id: a, windows: 1}"),
  ok("an exhaustion", "{id: a, status: exhausted, exhausted_until: '2030-01-01T00:00:00+00:00'}"),
  ok("an effort key", "{id: a, effort_key: reasoningEffort}"),
  bad("a blank effort key", "{id: a, effort_key: ' '}"),
  bad("an effort key that is not text", "{id: a, effort_key: 3}"),
  ok("fast tier when approved", "{id: a, service_tier: fast-when-approved}"),
  ok("fast tier", "{id: a, service_tier: fast}"),
  bad("an unknown tier", "{id: a, service_tier: turbo}"),
  ok("model efforts", "{id: a, model_efforts: {claude-opus-5-5: [low, high], gpt-6-2-sol: [max]}}"),
  ok("no model efforts", "{id: a, model_efforts: {}}"),
  bad("efforts of an uncataloged model", "{id: a, model_efforts: {nope-model: [low]}}"),
  bad(
    "two spellings of one model",
    "{id: a, model_efforts: {claude-opus-5-5: [low], 'Claude Opus 5.5': [high]}}",
  ),
  bad("a repeated effort", "{id: a, model_efforts: {claude-opus-5-5: [low, low]}}"),
  bad("an unknown effort", "{id: a, model_efforts: {claude-opus-5-5: [lowest]}}"),
  bad("model efforts that are not a map", "{id: a, model_efforts: [low]}"),
  ok("a group policy", group("policy: normal, models: [claude-opus-5-5]")),
  bad("an unknown group policy", group("policy: nope")),
  ok("group windows", group(`models: [claude-opus-5-5], windows: ${windows}`)),
  ok("an unprobed group", group("unprobed: true, models: [new-model]")),
  left("unprobed that is not a boolean", group("unprobed: 1")),
  ok(
    "model locks",
    group("exhausted_models: {claude-opus-5-5: '2030-01-01T00:00:00Z', x: 2030-01-02}"),
  ),
  bad("a lock that is not a time", group("exhausted_models: {x: soon}")),
  bad("a lock without a time", group("exhausted_models: {x: null}")),
  bad("locks that are not a map", group("exhausted_models: [x]")),
  ok(
    "separate policy and quota groups",
    two("{name: blocked, policy: avoid, models: [new-model]}", "{name: quota, used_percent: 1}"),
  ),
  ...["vendor/new-model", "new-model-2026-12-01"].map((spelling) =>
    bad(
      `a policy group overlapping ${spelling}`,
      two(
        `{name: blocked, policy: avoid, models: [${spelling}]}`,
        "{name: quota, used_percent: 1, models: [new-model]}",
      ),
    ),
  ),
  bad(
    "a policy group overlapping a group's name",
    two(
      "{name: blocked, policy: avoid, models: [new-model]}",
      "{name: new-model, used_percent: 1}",
    ),
  ),
  ok("an antigravity home", "{id: antigravity, probe: {kind: antigravity, home: '~/one'}}"),
  ok(
    "two antigravity accounts",
    "{id: a, probe: {kind: antigravity, home: '~/one'}}",
    "{id: b, probe: {kind: antigravity, home: '~/two'}}",
  ),
  bad(
    "one antigravity account twice",
    "{id: a, probe: {kind: antigravity, home: '~/one'}}",
    "{id: b, probe: {kind: antigravity, home: '~/one-link'}}",
  ),
  bad(
    "the default antigravity account twice",
    "{id: a, probe: {kind: antigravity}}",
    "{id: b, probe: {kind: antigravity, home: '~'}}",
  ),
  ok(
    "two missing accounts",
    "{id: a, probe: {kind: claude, config_dir: '~/gone'}}",
    "{id: b, probe: {kind: claude, config_dir: '~/one/gone'}}",
  ),
  left("a dangling account link", "{id: a, probe: {kind: claude, config_dir: '~/dangling'}}"),
  bad(
    "one missing account behind a link",
    "{id: a, probe: {kind: claude, config_dir: '~/one/missing'}}",
    "{id: b, probe: {kind: claude, config_dir: '~/one-link/missing'}}",
  ),
  bad(
    "one account spelled with `..` after a link",
    "{id: a, probe: {kind: antigravity, home: '~/current/..'}}",
    "{id: b, probe: {kind: antigravity, home: '~/accounts/demo'}}",
  ),
  bad(
    "a fast tier where `..` leads once normalised",
    "{id: a, probe: {kind: codex, codex_home: '~/current/..'}}",
  ),
  ...["~/dangling/", "~//dangling//"].map((spelling) =>
    bad(
      `one account behind a dangling link spelled ${spelling}`,
      `{id: a, probe: {kind: claude, config_dir: '${spelling}'}}`,
      "{id: b, probe: {kind: claude, config_dir: '~/nowhere'}}",
    ),
  ),
  bad(
    "one model under two spellings with different policies",
    two(
      "{name: blocked, policy: avoid, models: [anthropic/claude-opus-5-5]}",
      "{name: quota, policy: normal, models: [Anthropic Claude Opus 5.5]}",
    ),
  ),
  bad("a blank antigravity home", "{id: a, probe: {kind: antigravity, home: ' '}}"),
  bad("a claude home", "{id: a, probe: {kind: claude, home: '~/one'}}"),
  bad("a codex home", "{id: a, probe: {kind: codex, home: '~/one'}}"),
];

await test("a host's provider pools answer as Python or defer", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-providers-"));
  try {
    for (const path of ["work", "one", "two", "accounts/demo/profile"])
      mkdirSync(join(dir, path), { recursive: true });
    symlinkSync("accounts/demo/profile", join(dir, "current"));
    // Only a `..` collapsed before its link is followed leads here.
    writeFileSync(join(dir, "config.toml"), 'service_tier = "fast"\n');
    symlinkSync("one", join(dir, "one-link"));
    symlinkSync("nowhere", join(dir, "dangling"));
    const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const cwd = join(dir, "work");
    const paths = cases.map((spec, at) => {
      const path = join(dir, `${at}.yaml`);
      writeFileSync(path, `providers:\n${spec.pools.map((pool) => `  - ${pool}\n`).join("")}`);
      return path;
    });
    const python = spawnSync("python3", ["-I", "-c", BATCH, scripts], {
      cwd,
      env,
      input: JSON.stringify(paths),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(python.status, 0, python.stderr);
    const answers = JSON.parse(python.stdout) as [unknown, string, string][];
    for (const [at, spec] of cases.entries()) {
      const port = runOpsCommand("check", ["--assets", paths[at] ?? ""], { cwd, env });
      const [exitCode, stdout, stderr] = answers[at] ?? [-1, "", ""];
      const clean = exitCode === 0 && stdout === "ok: catalog and assets valid\n" && stderr === "";
      if (spec.accepted) {
        assert.ok(clean, `${spec.name}: Python ${String(exitCode)} ${stdout}${stderr}`);
        assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr }, spec.name);
      } else {
        if (port.status === "handled")
          assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr }, spec.name);
        assert.equal(clean, spec.reported !== true, `${spec.name}: Python ${stdout}${stderr}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
