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

await test("remaining defers are grouped by (command, sub, defer) with total/p50 ms and ordered by remaining_defer_s", () => {
  const deferState = join(base, "defer-timings");
  const folder = join(deferState, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "engine-calls-2026-12-01.jsonl"),
    line("item", { sub: "ready", defer: "repeated flag", ms: 20, py_ms: 400 }) +
      line("item", { sub: "ready", defer: "repeated flag", ms: 40, py_ms: 600 }) +
      line("dispatch-check", { defer: "pool policy", ms: 50, py_ms: 20_000 }) +
      line("dispatch-check", { defer: "pool policy", ms: 70, py_ms: 30_000 }) +
      line("classify", { defer: "other", ms: 100 }),
  );
  const out = counts({ HOME: base, XDG_STATE_HOME: deferState });
  const lines = out.split("\n").filter((row) => row.startsWith("remaining defer "));
  assert.equal(lines.length, 3, out);
  assert.match(
    lines[0] ?? "",
    /^remaining defer dispatch-check \[pool policy\]: count=2 total_ms=120 p50_ms=70 remaining_defer_s=50\.0$/u,
  );
  assert.match(
    lines[1] ?? "",
    /^remaining defer item ready \[repeated flag\]: count=2 total_ms=60 p50_ms=40 remaining_defer_s=1\.0$/u,
  );
  assert.match(
    lines[2] ?? "",
    /^remaining defer classify \[other\]: count=1 total_ms=100 p50_ms=100 remaining_defer_s=unknown$/u,
  );
});

await test("missing py_ms prints remaining_defer_s=unknown and unknown commands print as other", () => {
  const unknownState = join(base, "defer-unknown");
  const folder = join(unknownState, "agent-orchestration/engine-calls");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "engine-calls-2026-12-01.jsonl"),
    line("item", { sub: "ready", defer: "repeated flag", ms: 450 }) +
      line("dispatch-check", { defer: "pool policy", ms: 54 }) +
      line("/home/x/SECRET-arg", { defer: "other", ms: 90 }),
  );
  const out = counts({ HOME: base, XDG_STATE_HOME: unknownState });
  assert.equal(out.includes("SECRET-arg"), false, "unknown command never printed raw");
  const lines = out.split("\n").filter((row) => row.startsWith("remaining defer "));
  assert.equal(lines.length, 3, out);
  assert.match(
    lines.join("\n"),
    /remaining defer other \[other\]: count=1 total_ms=90 p50_ms=90 remaining_defer_s=unknown/u,
  );
  assert.match(
    lines.join("\n"),
    /remaining defer dispatch-check \[pool policy\]: count=1 total_ms=54 p50_ms=54 remaining_defer_s=unknown/u,
  );
  assert.match(
    lines.join("\n"),
    /remaining defer item ready \[repeated flag\]: count=1 total_ms=450 p50_ms=450 remaining_defer_s=unknown/u,
  );
});
