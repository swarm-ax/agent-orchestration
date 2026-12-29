// Differential parity and zero-write tests for `launch --ledger` and gate resolution at `--now`
// against `orch.py launch` (P-Select-Now+Tel 1b-B, #2966, Part of #618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { gateDigest, gateLabel } from "../commands/ledger/gate-rows.ts";
import { skillFile } from "../skill-dir.ts";
import { createReadJournal, loadDispatchLedger } from "./dispatch-ledger.ts";
import { runLaunch } from "./launch.ts";

const HAND_BRIEF =
  "GOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.\n";
const HAND_SPEC = `role: implementer
title: prune cherry
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol]
workspace: { strategy: root }
`;
const COMPILED_SPEC = HAND_SPEC.replace("brief: brief.txt", "brief_inputs: brief.txt");
const NOW = "2026-11-26T12:34:56+02:00";

type Box = ReturnType<typeof box>;

function fill(cwd: string, spec: string) {
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  writeFileSync(
    join(state, "assets.yaml"),
    `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`,
  );
  writeFileSync(join(cwd, "brief.txt"), HAND_BRIEF);
  writeFileSync(join(cwd, "task.launch.yaml"), spec);
}

function box(t: test.TestContext, spec: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "launch-ledger-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  fill(cwd, spec);
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    AO_HOST_ID: "host-a",
    AO_ENGINE: "python",
  };
  const state = join(cwd, ".config/agent-orchestration");
  return {
    cwd,
    env,
    assetsPath: join(state, "assets.yaml"),
    repoRoot: cwd,
    defaultLedger: join(state, "ledger.jsonl"),
    payload: join(cwd, "task.payload.json"),
  };
}

void test("dispatch skips a blank first ledger row and preserves row positions", (t) => {
  const ctx = box(t, HAND_SPEC);
  writeFileSync(ctx.defaultLedger, '\n{"event":"select"}\r\n');
  const view = loadDispatchLedger(createReadJournal(), ctx.defaultLedger, ctx.env);
  assert.equal(view.lineCount, 2);
  assert.equal(view.malformed, 0);
  assert.deepEqual(
    view.entries.map(({ pos }) => pos),
    [1],
  );
});

const text = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

function rows(path: string): unknown[] | undefined {
  return text(path)
    ?.split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      for (const key of ["run_id", "idempotency_key"]) if (key in row) row[key] = "<random>";
      return row;
    });
}

/** The compiled launch's selection id is random on both sides. */
function maskSelection(stdout: string): string {
  const id = stdout
    .split("\n")
    .find((line) => line.startsWith("selection: "))
    ?.slice("selection: ".length);
  return id === undefined ? stdout : stdout.replaceAll(id, "<id>");
}

/** Everything a launch may leave behind, for one ledger path. */
function outcome(ctx: Box, ledger: string) {
  return {
    payload: text(ctx.payload),
    ledger: rows(ledger),
    archive: text(`${ledger}.archive-0000000000000001`),
    gates: text(`${ledger}.gates.json`),
    defaultLedger: rows(ctx.defaultLedger),
    defaultGates: text(`${ctx.defaultLedger}.gates.json`),
  };
}

function gateIndex(ctx: Box): string {
  const spec = realpathSync(join(ctx.cwd, "task.launch.yaml"));
  const ref = `orchard/${gateLabel(`spec-${gateDigest(spec).slice(0, 20)}`)}`;
  const entry = { gate: "launch", ref, reason: "no-offers", inputs: null };
  return `${JSON.stringify({ [`launch:${ref}`]: { ...entry, grants: {}, followups: [] } })}\n`;
}

/** Run `orch.py launch`, rebuild the same sandbox path, run the port and compare. */
function differential(
  t: test.TestContext,
  spec: string,
  args: readonly string[],
  ledger: string,
  setup: (ctx: Box) => void = () => {},
) {
  const ctx = box(t, spec);
  const path = join(ctx.cwd, ledger);
  setup(ctx);
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  const expected = outcome(ctx, path);
  for (const name of readdirSync(ctx.cwd))
    rmSync(join(ctx.cwd, name), { recursive: true, force: true });
  fill(ctx.cwd, spec);
  setup(ctx);
  const ts = runLaunch(args, { ...ctx, env: { ...ctx.env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.deepEqual(
    [ts.exitCode, maskSelection(ts.stdout), ts.stderr],
    [py.status, maskSelection(py.stdout), py.stderr],
  );
  assert.deepEqual(outcome(ctx, path), expected);
  return { ctx, ts, expected };
}

for (const [kind, spec] of [
  ["manual", HAND_SPEC],
  ["compiled", COMPILED_SPEC],
] as const) {
  await test(`parity: ${kind} launch with a repeated --ledger`, (t) => {
    const args = ["task.launch.yaml", "--ledger=~/old.jsonl", "--ledger", "custom.jsonl"];
    const { expected } = differential(t, spec, [...args, "--now", NOW], "custom.jsonl");
    assert.equal(expected.defaultLedger, undefined);
    assert.equal(expected.ledger?.length, kind === "compiled" ? 1 : undefined);
  });

  await test(`parity: ${kind} launch resolves its gate in --ledger at --now`, (t) => {
    const { expected } = differential(
      t,
      spec,
      ["task.launch.yaml", `--ledger=custom.jsonl`, "--now", NOW],
      "custom.jsonl",
      (ctx) => {
        for (const ledger of [ctx.defaultLedger, join(ctx.cwd, "custom.jsonl")]) {
          writeFileSync(ledger, "");
          writeFileSync(`${ledger}.gates.json`, gateIndex(ctx));
        }
      },
    );
    assert.equal(expected.gates, undefined);
    assert.notEqual(expected.defaultGates, undefined);
    const gate = expected.ledger?.at(-1) as { reason: string; ts: string };
    assert.deepEqual([gate.reason, gate.ts], ["resolved-unclassified", NOW]);
  });

  await test(`parity: ${kind} launch resolves the default gate at --now`, (t) => {
    const { expected } = differential(
      t,
      spec,
      ["task.launch.yaml", "--now", NOW],
      "unused.jsonl",
      (ctx) => writeFileSync(`${ctx.defaultLedger}.gates.json`, gateIndex(ctx)),
    );
    const gate = expected.defaultLedger?.at(-1) as { event: string; ts: string };
    assert.deepEqual([gate.event, gate.ts], ["gate", NOW]);
  });
}

await test("parity: dispatch-check quotes a --ledger with spaces", (t) => {
  const args = ["task.launch.yaml", "--ledger", "my ledger.jsonl", "--now", NOW];
  const { ts } = differential(t, COMPILED_SPEC, args, "my ledger.jsonl");
  assert.ok(ts.stdout.includes("--ledger 'my ledger.jsonl' --harness t3"), ts.stdout);
});

await test("--ledger reaches ranking: a cooldown only there holds the launch", (t) => {
  const ctx = box(t, HAND_SPEC);
  const row = {
    event: "capacity",
    provider: "codex",
    model: "gpt-6-2-sol",
    ts: "2026-11-26T11:55:00+00:00",
    until: "2026-11-26T12:10:00+00:00",
    step: 0,
  };
  writeFileSync(join(ctx.cwd, "cool.jsonl"), `${JSON.stringify(row)}\n`);
  const args = ["task.launch.yaml", "--now", "2026-11-26T12:00:00Z", "--ledger", "cool.jsonl"];
  const res = runLaunch(args, ctx);
  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 3, res.stdout);
  assert.equal(existsSync(ctx.payload), false);
  // Python agrees on the exit; its backoff note and gate row are not ported yet (#2966 R2).
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  assert.equal(py.status, 3, py.stdout + py.stderr);
});

await test("an unusable ledger lock keeps an earlier payload", (t) => {
  const ctx = box(t, COMPILED_SPEC);
  writeFileSync(ctx.payload, "sentinel");
  writeFileSync(join(ctx.cwd, "custom.jsonl.write.lock.sqlite"), "not a sqlite database");
  const res = runLaunch(["task.launch.yaml", "--ledger=custom.jsonl"], ctx);
  assert.deepEqual(res, { status: "defer", reason: "ledger lock is unusable or busy" });
  assert.equal(readFileSync(ctx.payload, "utf8"), "sentinel");
});

await test("parity: launch rotates the active ledger at the configured limit", (t) => {
  for (const spec of [HAND_SPEC, COMPILED_SPEC]) {
    for (const limit of [undefined, 200, 0]) {
      const pad = `${JSON.stringify({ event: "note", note: "x".repeat(200) })}\n`;
      const original = pad.repeat(limit === undefined ? 11_000 : 2);
      const { expected } = differential(
        t,
        spec,
        ["task.launch.yaml", "--ledger", "big.jsonl", "--now", NOW],
        "big.jsonl",
        (ctx) => {
          if (limit !== undefined)
            writeFileSync(
              ctx.assetsPath,
              text(ctx.assetsPath) + `preferences:\n  ledger:\n    rotate_bytes: ${limit}\n`,
            );
          const ledger = join(ctx.cwd, "big.jsonl");
          writeFileSync(ledger, original);
          writeFileSync(`${ledger}.gates.json`, gateIndex(ctx));
        },
      );
      assert.equal(expected.archive, limit === 0 ? undefined : original);
      assert.equal(expected.gates, undefined);
    }
  }
});

await test("a symlinked payload is refused before the ledger or its lock exist", (t) => {
  const ctx = box(t, COMPILED_SPEC);
  const target = join(ctx.cwd, "outside.json");
  writeFileSync(target, "keep");
  symlinkSync(target, ctx.payload);
  const res = runLaunch(["task.launch.yaml", "--ledger", "custom.jsonl"], ctx);
  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.ok(res.stdout.includes("cannot write payload"), res.stdout);
  assert.equal(existsSync(join(ctx.cwd, "custom.jsonl")), false);
  assert.equal(existsSync(join(ctx.cwd, "custom.jsonl.write.lock.sqlite")), false);
  assert.equal(readFileSync(target, "utf8"), "keep");
});

for (const [kind, spec, gated] of [
  ["compiled", COMPILED_SPEC, false],
  ["manual gated", HAND_SPEC, true],
] as const) {
  await test(`${kind}: --ledger naming the payload defers with zero writes`, (t) => {
    const ctx = box(t, spec);
    if (gated) {
      writeFileSync(ctx.payload, "");
      writeFileSync(`${ctx.payload}.gates.json`, gateIndex(ctx));
    }
    const res = runLaunch(["task.launch.yaml", "--ledger=task.payload.json"], ctx);
    assert.deepEqual(res, { status: "defer", reason: "ledger path matches payload path" });
    assert.equal(text(ctx.payload), gated ? "" : undefined);
    assert.equal(existsSync(`${ctx.payload}.write.lock.sqlite`), false);
  });
}

await test("a reviewer's admission reads --ledger, not the default ledger", (t) => {
  const spec = `${COMPILED_SPEC.replace("role: implementer", "role: reviewer")}implementer: gpt-6-1-terra\n`;
  differential(
    t,
    spec,
    ["task.launch.yaml", "--ref", "fix-parser", "--ledger=custom.jsonl", "--now", NOW],
    "custom.jsonl",
    (ctx) => {
      const git = (...args: string[]) => {
        const done = spawnSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          {
            cwd: ctx.cwd,
            env: {
              ...ctx.env,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_AUTHOR_DATE: NOW,
              GIT_COMMITTER_DATE: NOW,
            },
          },
        );
        assert.equal(done.status, 0, String(done.stderr));
      };
      git("init", "-q");
      git("commit", "-qm", "base", "--allow-empty");
      writeFileSync(join(ctx.cwd, "custom.jsonl"), '{"event":"note"}\r\n');
    },
  );
});

await test("the CLI answers launch --ledger with no Python", (t) => {
  const ctx = box(t, HAND_SPEC);
  const bin = join(ctx.cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(bin, "python3"), 0o755);
  const cli = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "..", "cli.ts"), "launch", "task.launch.yaml", "--ledger=l.jsonl"],
    {
      cwd: ctx.cwd,
      env: { ...ctx.env, PATH: `${bin}:${ctx.env.PATH}`, AO_ALLOW_PYTHON: "0", AO_ENGINE: "ts" },
      encoding: "utf8",
    },
  );
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(existsSync(ctx.payload), true);
});

for (const path of ["~/l.jsonl", "../l.jsonl", "dir/", "dir/.", "dir/..", ""]) {
  await test(`--ledger=${path} defers with zero writes`, (t) => {
    const ctx = box(t, HAND_SPEC);
    const res = runLaunch(["task.launch.yaml", `--ledger=${path}`], ctx);
    assert.deepEqual(res, { status: "defer", reason: "flag value needs argparse" });
    assert.equal(existsSync(ctx.payload), false);
    assert.equal(existsSync(ctx.defaultLedger), false);
  });
}
