import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { tree } from "../src/slice-router/host-shape/tree.ts";

const script = new URL("shadow-counts.ts", import.meta.url).pathname;

const base = mkdtempSync(join(tmpdir(), "ao-counts-process-"));
after(() => rmSync(base, { recursive: true, force: true }));

function counts(env: Record<string, string>, args: string[] = []) {
  const done = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    input: "",
    timeout: 120_000,
    env,
  });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout;
}

const line = (command: string, more: object) =>
  JSON.stringify({ v: 1, at: "2026-12-01T00:00:00.000Z", command, flags: [], ms: 1, ...more }) +
  "\n";

await test("live rows are counted per form, from every day file", () => {
  const state = join(base, "live");
  const folder = join(state, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "engine-calls-2026-11-30.jsonl"),
    line("classify", { shadow: "same" }) + line("history", { shadow: "same" }),
  );
  writeFileSync(
    join(folder, "engine-calls-2026-12-01.jsonl"),
    line("classify", { shadow: "same" }) +
      line("classify", { shadow: "different" }) +
      line("classify", { shadow: "unstable" }) +
      line("classify", { shadow: "paused" }) +
      line("classify", { shadow: "sampled-out", defer: "form not proven" }) +
      line("policy", { defer: "form not proven" }) +
      line("item", { sub: "ready", shadow: "same" }) +
      line("item", { sub: "handoff", defer: "repeated flag" }) +
      line("item", { shadow: "same" }) +
      line("policy", { defer: "stage not approved" }) +
      line("classify", { defer: "handler failed" }) +
      line("item", { defer: "handler failed" }).repeat(2) +
      "not json\nnull\n",
  );
  writeFileSync(
    join(folder, "engine-shadow-replays.jsonl"),
    line("classify", { shadow: "same" }) +
      line("history", { shadow: "same" }) +
      line("history", { shadow: "same" }),
  );
  const out = counts({ HOME: base, XDG_STATE_HOME: state });
  const rows = out.split("\n");
  const of = (name: string) => rows.find((row) => row.startsWith(`${name} `)) ?? "";
  assert.match(
    of("classify"),
    /stage 1 +live same=2 different=1 unstable=1 failed=1 defer=0 paused=1 sampled-out=1 \| replay same=1 different=0 unstable=0 failed=0 defer=0 \| blocked by 1 different$/u,
  );
  assert.match(
    of("history"),
    /stage 2 +live same=1 .*\| met: all 2 argument sets replay saw matched$/u,
  );
  assert.match(of("item ready"), /live same=1 /u);
  assert.equal(of("item handoff"), "");
  assert.match(of("policy"), /live same=0 different=0 unstable=0 failed=0 defer=0 paused=0 /u);
  assert.equal(of("stage 2 total"), "");
  assert.match(of("item ready"), /\| not met: 1 of 50 matching, no argument set replayed$/u);
  assert.match(out, /^argument sets: only those --replay saw/mu);
  assert.match(out, /^must-answer rows: not counted here/mu);
  assert.match(out, /^skipped record lines: live 2, replay 0$/mu);
  assert.match(out, /^handler failed: live classify=1 item=2 \| replay none$/mu);
});

await test("a threshold is 50 matching runs, or every argument set replay saw", () => {
  const state = join(base, "threshold");
  const folder = join(state, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "engine-calls-2026-12-01.jsonl"),
    line("classify", { shadow: "same" }).repeat(49) + line("policy", { shadow: "same" }).repeat(3),
  );
  writeFileSync(
    join(folder, "engine-shadow-replays.jsonl"),
    line("classify", { shadow: "same" }) +
      // One argument set replayed without a match keeps the fallback unmet.
      line("policy", { shadow: "same" }) +
      line("policy", {}),
  );
  const out = counts({ HOME: base, XDG_STATE_HOME: state });
  const of = (name: string) => out.split("\n").find((row) => row.startsWith(`${name} `)) ?? "";
  assert.match(of("classify"), /\| met: 50 matching runs \(live 49 \+ replay 1\)$/u);
  assert.match(of("policy"), /\| not met: 4 of 50 matching, 1 of 2 argument sets replay saw$/u);
});

await test("--since drops older records, so they neither count nor block", () => {
  const state = join(base, "since");
  const folder = join(state, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  const old = { at: "2026-12-01T00:00:00.000Z" };
  const fresh = { at: "2026-12-03T00:00:00.000Z" };
  writeFileSync(
    join(folder, "engine-calls-2026-12-01.jsonl"),
    line("classify", { shadow: "different", ...old }) +
      line("classify", { shadow: "same", ...fresh }),
  );
  writeFileSync(
    join(folder, "engine-shadow-replays.jsonl"),
    line("classify", { shadow: "different", ...old }),
  );
  const env = { HOME: base, XDG_STATE_HOME: state };
  const of = (out: string) => out.split("\n").find((row) => row.startsWith("classify ")) ?? "";
  assert.match(of(counts(env)), /blocked by 2 different$/u);
  const out = counts(env, ["--since", "2026-12-02T00:00:00Z"]);
  assert.match(
    of(out),
    /live same=1 different=0 .*replay same=0 different=0 .*\| not met: 1 of 50/u,
  );
  assert.match(out, /^records older than 2026-12-02T00:00:00.000Z are ignored$/mu);
  for (const bad of [["--since"], ["--since", "soon"], ["--since", "1"], ["--other"]]) {
    const done = spawnSync(process.execPath, [script, ...bad], { encoding: "utf8", env });
    assert.notEqual(done.status, 0, bad.join(" "));
  }
});

await test("--released reports handler failures independently of the rate threshold", async (t) => {
  for (const scenario of [
    { name: "one handler failure", answered: 0, defers: 0, failures: 1, status: 1 },
    { name: "one answer", answered: 1, defers: 0, failures: 0, status: 0 },
    { name: "low native rate at 19 calls", answered: 15, defers: 4, failures: 0, status: 0 },
  ]) {
    await t.test(scenario.name, () => {
      const state = mkdtempSync(join(base, "released-"));
      const folder = join(state, "agent-orchestration/engine-calls");
      mkdirSync(folder, { recursive: true });
      const at = new Date().toISOString();
      writeFileSync(
        join(folder, `engine-calls-${at.slice(0, 10)}.jsonl`),
        line("check", { at, exit: 0 }).repeat(scenario.answered) +
          line("check", { at, defer: "repeated flag" }).repeat(scenario.defers) +
          line("check", { at, defer: "handler failed" }).repeat(scenario.failures),
      );
      const done = spawnSync(process.execPath, [script, "--released"], {
        encoding: "utf8",
        env: { HOME: base, XDG_STATE_HOME: state },
        timeout: 120_000,
      });
      assert.equal(done.status, scenario.status, done.stderr);
      const row = done.stdout.split("\n").find((entry) => entry.startsWith("check "));
      assert.ok(row !== undefined);
      const total = scenario.answered + scenario.defers + scenario.failures;
      assert.ok(row.includes(`native=${scenario.answered}/${total} `));
      assert.ok(row.includes(`total=${total} `));
      assert.equal(row.includes("informational"), total < 5);
      assert.ok(row.includes(`failed=${scenario.failures} `));
      assert.equal(row.includes("HANDLER_FAILED"), scenario.failures > 0);
    });
  }
});

const host = join(base, "host");
const home = join(host, "home");
const work = join(host, "work");
const bin = join(base, "bin");
const python = join(base, "python.log");
const state = join(base, "replayed");
const scratch = join(base, "scratch");
const config = join(home, ".config/agent-orchestration");
for (const dir of [join(config, "plans"), work, bin, scratch]) mkdirSync(dir, { recursive: true });

const found = (name: string) =>
  execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
// Logs the command orch.py was asked for, and makes one marked call answer differently.
writeFileSync(
  join(bin, "python3"),
  `#!/bin/sh\nshift 3\nprintf '%s\\n' "$*" >> ${python}\n` +
    `case "$*" in *differ-me*) echo extra;; esac\n` +
    `exec ${found("python3")} -I ${new URL("../bridge.py", import.meta.url).pathname} --cli "$@"\n`,
);
chmodSync(join(bin, "python3"), 0o755);
execFileSync(found("git"), ["init", "-q", "-b", "main", work], {
  env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
});
writeFileSync(join(config, "assets.yaml"), "version: 1\n");
writeFileSync(
  join(config, "ledger.jsonl"),
  `{"event":"select","ref":"item-7","role":"implementer","ts":"2026-12-01T10:00:00+00:00",` +
    `"model":"claude-opus-5-5","provider":"claude"}\n`,
);
mkdirSync(join(work, "differ-me"));
const plan =
  "# Secretplan\n\n## Current state\n\nPhase: build\n\n## Items\n\n" +
  "| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |\n" +
  "| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
  "| i-00000001 | prune | pending | #1 | no | - | - | 2026-12-01 |\n";
writeFileSync(join(config, "plans/pruning.md"), plan);
// An open dispatch request: orch.py's `item handoff` records a gate hold for it, so it writes.
writeFileSync(join(config, "plans/open.md"), plan);
writeFileSync(
  join(config, "plans/open.md.dispatch.json"),
  `{"launch-${"0".repeat(32)}": {"item": "i-00000001", "step": "review", "state": "x"}}`,
);

const compared = [
  ["classify", "--size", "1", "--uncertainty", "1", "--deps", "1"],
  ["classify", "--size", "9"],
  ["policy"],
  ["policy", "--repo", "differ-me"],
  ["plan-check", "pruning"],
  ["operator-turn", "status"],
  ["item", "ready", "pruning"],
  ["history", "--ref", "item-7"],
];
const never = [
  ["item", "handoff", "open"],
  ["item", "pruning", "i-00000001", "--note", "s3cret-note"],
  ["plan", "close", "pruning", "--note", "s3cret-note"],
  ["log", "--event", "select", "--ref", "s3cret-ref"],
  ["operator-turn", "acquire", "--owner", "s3cret-owner"],
  ["policy", "--check"],
  ["history", "--gates"],
  ["review-round", "--ref", "s3cret-ref"],
  ["plan-check", "/dev/stdin"],
];

await test("a replay compares only write-free calls with Python and keeps names only", () => {
  const input = join(base, "input.jsonl");
  const calls = [...compared, ...never, compared[0] ?? []];
  writeFileSync(input, calls.map((argv) => JSON.stringify({ argv, cwd: work })).join("\n") + "\n");
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_STATE_HOME: state,
    TMPDIR: scratch,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const before = tree(host);
  const out = counts(env, ["--replay", input]);
  assert.deepEqual(tree(host), before);
  const asked = readFileSync(python, "utf8").trim().split("\n");
  // Python runs once for each compared call, and twice more to judge the difference.
  assert.deepEqual([...new Set(asked)].sort(), compared.map((argv) => argv.join(" ")).sort());
  assert.equal(asked.length, compared.length + 1);
  const rows = out.split("\n");
  const of = (name: string) => rows.find((row) => row.startsWith(`${name} `)) ?? "";
  assert.match(of("classify"), /replay same=2 different=0 unstable=0 failed=0 defer=0 /u);
  assert.match(of("policy"), /replay same=1 different=1 unstable=0 failed=0 defer=0 /u);
  for (const name of ["plan-check", "operator-turn status", "item ready", "history"])
    assert.match(
      of(name),
      /live same=0 .*replay same=1 different=0 unstable=0 failed=0 defer=0 /u,
      name,
    );
  assert.equal(of("item handoff"), "");
  assert.match(out, /^replayed 8 calls, skipped 9 not comparable and 1 repeated$/mu);
  assert.match(of("classify"), /\| met: all 2 argument sets replay saw matched$/u);
  assert.match(of("policy"), /\| blocked by 1 different$/u);
  assert.match(out, /^different: input lines 4$/mu);
  const folder = join(state, "agent-orchestration/engine-calls");
  assert.deepEqual(readdirSync(folder), ["engine-shadow-replays.jsonl"]);
  const kept = readFileSync(join(folder, "engine-shadow-replays.jsonl"), "utf8");
  for (const value of ["s3cret", "differ-me", "pruning", "item-7", work])
    assert.equal((out + kept).includes(value), false, value);
  assert.equal(kept.trim().split("\n").length, 8);
  assert.deepEqual(readdirSync(scratch), []);
  // A second replay replaces the kept rows rather than adding to them.
  assert.equal(counts(env, ["--replay", input]), out);
  // A later count reads the kept rows; live stays at none.
  const later = counts({ HOME: home, XDG_STATE_HOME: state });
  assert.match(later, /^classify +stage 1 +live same=0 .*replay same=2 different=0 /mu);
  assert.deepEqual(readdirSync(folder), ["engine-shadow-replays.jsonl"]);
});

await test("lock waits are reported per command, apart from the engine's own time", () => {
  const waited = join(base, "lock-wait");
  const folder = join(waited, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    join(folder, `engine-calls-${at.slice(0, 10)}.jsonl`),
    line("select", { at, ms: 100, lock_wait_ms: 40, exit: 0 }) +
      line("select", { at, ms: 9000, lock_wait_ms: 8000, exit: 0 }) +
      line("select", { at, ms: 500, exit: 0 }),
  );
  const env = { HOME: base, XDG_STATE_HOME: waited };
  const expected =
    /^lock wait select: calls=2 lock_wait_ms p50=40 p95=8000 max=8000 work_ms p95=1000 {2}CONTENDED/mu;
  assert.match(counts(env), expected);
  assert.match(counts(env, ["--released"]), expected);
});
