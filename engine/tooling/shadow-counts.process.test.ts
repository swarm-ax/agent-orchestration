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
    /stage 1 +live same=2 different=1 unstable=1 defer=0 paused=1 sampled-out=1 \| replay same=1 different=0 unstable=0 defer=0 \| toward 50: 3 \(live 2 \+ replay 1\)$/u,
  );
  assert.match(
    of("history"),
    /stage 2 +live same=1 .*\| toward 300: live 1; replay 2, not summed$/u,
  );
  assert.match(of("item ready"), /live same=1 /u);
  assert.match(of("item handoff"), /live same=0 different=0 unstable=0 defer=1 /u);
  assert.match(of("policy"), /live same=0 different=0 unstable=0 defer=0 paused=0 /u);
  assert.match(of("stage 2 total"), /toward 300: live 2; replay 2, not summed$/u);
  assert.match(out, /^skipped record lines: live 2, replay 0$/mu);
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
  assert.match(of("classify"), /replay same=2 different=0 unstable=0 defer=0 /u);
  assert.match(of("policy"), /replay same=1 different=1 unstable=0 defer=0 /u);
  for (const name of ["plan-check", "operator-turn status", "item ready", "history"])
    assert.match(of(name), /live same=0 .*replay same=1 different=0 unstable=0 defer=0 /u, name);
  assert.match(of("item handoff"), /replay same=0 different=0 unstable=0 defer=1 /u);
  assert.match(out, /^replayed 9 calls, skipped 8 not comparable and 1 repeated$/mu);
  assert.match(out, /^different: input lines 4$/mu);
  const folder = join(state, "agent-orchestration/engine-calls");
  assert.deepEqual(readdirSync(folder), ["engine-shadow-replays.jsonl"]);
  const kept = readFileSync(join(folder, "engine-shadow-replays.jsonl"), "utf8");
  for (const value of ["s3cret", "differ-me", "pruning", "item-7", work])
    assert.equal((out + kept).includes(value), false, value);
  assert.equal(kept.trim().split("\n").length, 9);
  assert.deepEqual(readdirSync(scratch), []);
  // A second replay replaces the kept rows rather than adding to them.
  assert.equal(counts(env, ["--replay", input]), out);
  // A later count reads the kept rows; live stays at none.
  const later = counts({ HOME: home, XDG_STATE_HOME: state });
  assert.match(later, /^classify +stage 1 +live same=0 .*replay same=2 different=0 /mu);
  assert.deepEqual(readdirSync(folder), ["engine-shadow-replays.jsonl"]);
});
