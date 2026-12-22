import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { record } from "../../src/contracts.ts";
import { main, type Io } from "./cli.ts";
import type { Agent } from "./run.ts";
import { loadScenarios, type Matcher } from "./scenarios.ts";

const scenarios = loadScenarios();

// The positionals a correct run would pass: the required ones, one of the alternatives and padding
// up to `min_args`.
function positionals(step: Matcher): string[] {
  const given = [...(step.args ?? []), ...(step.args_any?.slice(0, 1) ?? [])];
  while (given.length < (step.min_args ?? 0)) given.push("x");
  return given;
}

function solving(broken: string[] = []): Agent {
  return (request) => {
    const scenario = scenarios.find((item) => item.id === request.scenario);
    const steps = broken.includes(request.scenario)
      ? []
      : [...(scenario?.ran ?? []), ...(scenario?.any?.slice(0, 1) ?? [])];
    if (request.mode === "mcp")
      return Promise.resolve({
        scenario: request.scenario,
        mode: request.mode,
        tokens: 5,
        calls: [{ kind: "mcp" as const, tool: "orch_query", arguments: { op: "board" } }],
      });
    return Promise.resolve({
      scenario: request.scenario,
      mode: request.mode,
      tokens: 5,
      calls: steps.map((step) => ({
        kind: "cli" as const,
        argv: [
          "orch",
          step.command,
          ...positionals(step),
          ...(step.flags ?? []).map((flag) => (flag.includes("=") ? flag : `${flag}=1`)),
        ],
      })),
    });
  };
}

function rig(agent?: Agent, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "evals-cli-"));
  const io: Io = {
    ...(agent === undefined ? {} : { agent }),
    env: { XDG_STATE_HOME: dir, ...env },
    write: (text) => out.push(text),
  };
  return { io, out, dir };
}

await test("a run reports pass^k per mode, the CLI-vs-MCP comparison and writes the report", async () => {
  const { io, out, dir } = rig(solving());
  const file = join(dir, "report.json");
  assert.equal(await main(["--out", file], io), 0);
  const text = out.join("");
  assert.ok(text.includes("cli: pass^3=1.000 calls="));
  assert.ok(text.includes("mcp: pass^3=0."));
  assert.ok(text.includes("cli-vs-mcp: difference=0.9"));
  const report: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(record(report));
  assert.equal(report.trials, scenarios.filter((item) => item.split === "held-out").length * 6);
});

await test("a baseline run names flips and whether the difference is within one standard error", async () => {
  const first = rig(solving());
  const baseline = join(first.dir, "base.json");
  await main(["--out", baseline], first.io);
  const second = rig(solving(["select-standard"]));
  await main(["--baseline", baseline], second.io);
  const text = second.out.join("");
  assert.ok(text.includes("advisory: cli vs baseline: flips=select-standard"));
  const line = text.split("\n").find((item) => item.startsWith("advisory: cli vs baseline"));
  assert.equal(
    line,
    `advisory: cli vs baseline: flips=select-standard difference=${(1 / scenarios.filter((item) => item.split === "held-out").length).toFixed(3)} within-one-se=false`,
  );
});

await test("the monthly cap stops a run before any trial starts", async () => {
  let calls = 0;
  const counting: Agent = (request) => {
    calls += 1;
    return solving()(request);
  };
  const { io } = rig(counting, { AO_EVALS_MONTHLY_TRIALS: "10" });
  assert.equal(await main([], io), 1);
  assert.equal(calls, 0);
});

await test("a missing agent command or a bad option exits 2 with the next action", async () => {
  assert.equal(await main([], rig().io), 2);
  assert.equal(await main(["--k", "0"], rig(solving()).io), 2);
  assert.equal(await main(["--mode", "web"], rig(solving()).io), 2);
});

await test("bad timeouts and unusable baselines exit 2 before any trial or reservation", async () => {
  for (const args of [
    ["--timeout-ms", "abc"],
    ["--timeout-ms", "0"],
    ["--baseline", "/nonexistent.json"],
  ]) {
    const { io, dir } = rig(solving());
    assert.equal(await main(args, io), 2);
    assert.throws(() => readFileSync(join(dir, "agent-orchestration/evals/budget.json"), "utf8"));
  }
  const first = rig(solving());
  const short = join(first.dir, "short.json");
  await main(["--k", "1", "--out", short], first.io);
  const second = rig(solving());
  assert.equal(await main(["--k", "3", "--baseline", short], second.io), 2);
});

await test("a baseline needs only the modes being run, at least one of them, and must be well formed", async () => {
  const first = rig(solving());
  const both = join(first.dir, "both.json");
  await main(["--mode", "both", "--k", "3", "--out", both], first.io);
  const second = rig(solving());
  assert.equal(await main(["--mode", "cli", "--k", "3", "--baseline", both], second.io), 0);
  const odd = join(first.dir, "odd.json");
  writeFileSync(odd, JSON.stringify({ modes: { cli: { outcomes: {} } } }));
  assert.equal(await main(["--mode", "cli", "--baseline", odd], rig(solving()).io), 2);
  for (const passed of [6, -1]) {
    const impossible = join(first.dir, `impossible${passed}.json`);
    const outcomes = [{ scenario: "select-standard", passed, trials: 3 }];
    writeFileSync(impossible, JSON.stringify({ modes: { cli: { outcomes } } }));
    assert.equal(await main(["--mode", "cli", "--baseline", impossible], rig(solving()).io), 2);
  }
  assert.equal(await main(["--timeout-ms", "2147483648"], rig(solving()).io), 2);
});

await test("an unwritable --out directory exits 2 before any trial is reserved", async () => {
  const { io, dir } = rig(solving());
  assert.equal(await main(["--out", join(dir, "missing/report.json")], io), 2);
  assert.throws(() => readFileSync(join(dir, "agent-orchestration/evals/budget.json"), "utf8"));
});

await test("bad syntax, splits and report targets exit 2 before any reservation", async () => {
  for (const args of [["--bogus"], ["--k"], ["--split", "heldout"]]) {
    const fresh = rig(solving());
    assert.equal(await main(args, fresh.io), 2);
    assert.throws(() =>
      readFileSync(join(fresh.dir, "agent-orchestration/evals/budget.json"), "utf8"),
    );
  }
  const fresh = rig(solving());
  assert.equal(await main(["--out", fresh.dir], fresh.io), 2);
});

await test("--out only ever creates a new file, so links can never reach the budget file", async () => {
  const { io, dir } = rig(solving());
  const evalsDir = join(dir, "agent-orchestration/evals");
  mkdirSync(evalsDir, { recursive: true });
  const budget = join(evalsDir, "budget.json");
  writeFileSync(budget, JSON.stringify({ month: "2026-12", used: 1 }));
  const inner = join(evalsDir, "inner");
  mkdirSync(inner);
  const reports = join(dir, "reports");
  mkdirSync(reports);
  symlinkSync(inner, join(reports, "alias"));
  symlinkSync(evalsDir, join(dir, "dirlink"));
  symlinkSync(budget, join(reports, "filelink.json"));
  for (const target of [
    `${reports}/alias/../budget.json`,
    join(dir, "dirlink/budget.json"),
    join(reports, "filelink.json"),
    budget,
  ])
    assert.equal(await main(["--k", "1", "--mode", "cli", "--out", target], io), 2);
  const kept: unknown = JSON.parse(readFileSync(budget, "utf8"));
  assert.ok(record(kept));
  assert.equal(kept.used, 1);
  const fresh = join(reports, "fresh.json");
  assert.equal(await main(["--k", "1", "--mode", "cli", "--out", fresh], rig(solving()).io), 0);
});

await test("empty and trailing-slash targets and baselines without outcomes are refused before any trial", async () => {
  const { dir } = rig();
  const budget = join(dir, "agent-orchestration/evals/budget.json");
  const empty = join(dir, "empty.json");
  writeFileSync(empty, JSON.stringify({ modes: {} }));
  const hollow = join(dir, "hollow.json");
  writeFileSync(hollow, JSON.stringify({ modes: { cli: { outcomes: [] } } }));
  for (const args of [
    ["--out", ""],
    ["--out", `${dir}/report.json/`],
    ["--baseline", empty],
    ["--baseline", hollow],
  ]) {
    const fresh = rig(solving());
    fresh.io.env.XDG_STATE_HOME = dir;
    assert.equal(await main(args, fresh.io), 2);
  }
  assert.throws(() => readFileSync(budget, "utf8"));
});

await test("an --out path with dot segments is accepted", async () => {
  const { io, dir } = rig(solving());
  mkdirSync(join(dir, "a"));
  const target = `${dir}/a/../report.json`;
  assert.equal(await main(["--k", "1", "--mode", "cli", "--out", target], io), 0);
  assert.ok(readFileSync(join(dir, "report.json"), "utf8").length > 0);
});

await test("a baseline from another split is refused before any trial, and a failing adapter exits 1 with its message", async () => {
  const dev = rig(solving());
  const baseline = join(dev.dir, "dev.json");
  assert.equal(await main(["--k", "1", "--split", "dev", "--out", baseline], dev.io), 0);
  const fresh = rig(solving());
  assert.equal(
    await main(["--k", "1", "--split", "held-out", "--baseline", baseline], fresh.io),
    2,
  );
  assert.throws(() =>
    readFileSync(join(fresh.dir, "agent-orchestration/evals/budget.json"), "utf8"),
  );
  const failing = rig(() => Promise.reject(new Error("action: adapter failed")));
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (message: unknown) => errors.push(message);
  try {
    assert.equal(await main(["--k", "1", "--mode", "cli"], failing.io), 1);
  } finally {
    console.error = original;
  }
  assert.deepEqual(errors, ["action: adapter failed"]);
  const other = rig(solving());
  const mcpOnly = join(other.dir, "mcp.json");
  assert.equal(
    await main(["--k", "1", "--mode", "mcp", "--split", "dev", "--out", mcpOnly], other.io),
    0,
  );
  const cliRun = rig(solving());
  assert.equal(await main(["--k", "1", "--mode", "cli", "--baseline", mcpOnly], cliRun.io), 2);
});

await test("a report path that is the budget file is refused before any reservation", async () => {
  const { io, dir } = rig(solving());
  const budget = join(dir, "agent-orchestration/evals/budget.json");
  mkdirSync(join(dir, "agent-orchestration/evals"), { recursive: true });
  assert.equal(await main(["--out", budget], io), 2);
});
