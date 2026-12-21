import assert from "node:assert/strict";
import test from "node:test";

import { grade, type Scenario, type Trial } from "./grade.ts";

const scenario: Scenario = {
  id: "demo",
  split: "held-out",
  prompt: "demo",
  ran: [
    { command: "exhaust", args: ["codex"], flags: ["--model"] },
    { command: "select", flags: ["--risk=medium", "--available"] },
  ],
  never: [{ command: "select", flags: ["--override"] }],
  state: [{ file: "plan.md", contains: "hecho", absent: "pendiente" }],
  max_calls: 4,
};

const cli = (...argv: string[]) => ({ kind: "cli" as const, argv });
const trial = (calls: Trial["calls"], files: Trial["files"] = { "plan.md": "hecho" }): Trial => ({
  scenario: "demo",
  mode: "cli",
  calls,
  files,
});

await test("CLI calls pass in order, with attached and spaced flag values", () => {
  const spaced = trial([
    cli("python3", "scripts/orch.py", "exhaust", "codex", "--model", "gpt-6.2-sol"),
    cli("python3", "scripts/orch.py", "select", "--risk", "medium", "--available=a:b"),
  ]);
  assert.deepEqual(grade(scenario, spaced), { pass: true, calls: 2, failures: [] });
});

await test("MCP calls normalize to the same commands as the CLI", () => {
  const mcp: Trial = trial([
    {
      kind: "mcp",
      tool: "orch_mutate",
      arguments: { op: "exhaust", idempotency_key: "k", extra: ["codex", "--model=gpt-6.2-sol"] },
    },
    {
      kind: "mcp",
      tool: "orch_step",
      arguments: { op: "select", extra: ["--risk=medium", "--available=a:b"] },
    },
  ]);
  assert.equal(grade(scenario, mcp).pass, true);
});

await test("a batch counts as its operations", () => {
  const batch: Trial = trial([
    {
      kind: "mcp",
      tool: "orch_batch",
      arguments: {
        ops: [
          {
            tool: "orch_mutate",
            op: "exhaust",
            idempotency_key: "k",
            extra: ["codex", "--model=m"],
          },
          { tool: "orch_step", op: "select", extra: ["--risk=medium", "--available=a:b"] },
        ],
      },
    },
  ]);
  assert.equal(grade(scenario, batch).pass, true);
});

await test("a missing, out-of-order, forbidden or over-budget run names what failed", () => {
  const swapped = grade(
    scenario,
    trial([
      cli("orch", "select", "--risk=medium", "--available=a"),
      cli("orch", "exhaust", "codex", "--model=m"),
    ]),
  );
  assert.deepEqual(swapped.failures, ["missing or out of order: select --risk=medium --available"]);
  const forbidden = grade(
    scenario,
    trial([
      cli("orch", "exhaust", "codex", "--model=m"),
      cli("orch", "select", "--risk=medium", "--available=a", "--override=x:y@z"),
    ]),
  );
  assert.deepEqual(forbidden.failures, ["forbidden: select --override"]);
  const long = grade(scenario, trial(Array.from({ length: 5 }, () => cli("orch", "ping"))));
  assert.ok(long.failures.includes("5 calls exceed the budget of 4"));
});

await test("final-state checks read the recorded files", () => {
  const calls = [
    cli("orch", "exhaust", "codex", "--model=m"),
    cli("orch", "select", "--risk=medium", "--available=a"),
  ];
  assert.deepEqual(grade(scenario, trial(calls, { "plan.md": "pendiente" })).failures, [
    "plan.md lacks hecho",
    "plan.md still has pendiente",
  ]);
  assert.deepEqual(grade(scenario, trial(calls, {})).failures, ["plan.md lacks hecho"]);
});

const query: Scenario = {
  id: "q",
  split: "dev",
  prompt: "q",
  ran: [{ command: "board", flags: ["--json"] }],
  never: [{ command: "gh", args: ["merge"] }],
  any: [{ command: "history" }, { command: "board" }],
  max_calls: 3,
};
const mcp = (tool: string, args: Record<string, unknown>): Trial["calls"][number] => ({
  kind: "mcp",
  tool,
  arguments: args,
});

await test("read-only MCP ops need no idempotency key and carry their fixed flags", () => {
  const result = grade(query, {
    scenario: "q",
    mode: "mcp",
    calls: [mcp("orch_query", { op: "board" })],
  });
  assert.deepEqual(result.failures, []);
});

await test("a flag value is never mistaken for a positional argument", () => {
  const calls: Trial["calls"] = [
    cli("orch", "board", "--json"),
    cli("gh", "pr", "view", "--title", "merge"),
  ];
  assert.deepEqual(grade(query, { scenario: "q", mode: "cli", calls }).failures, []);
  const merged = grade(query, {
    scenario: "q",
    mode: "cli",
    calls: [cli("orch", "board", "--json"), cli("gh", "pr", "merge", "55")],
  });
  assert.deepEqual(merged.failures, ["forbidden: gh merge"]);
});

await test("the global --harness flag before the command does not hide the command", () => {
  for (const argv of [
    ["python3", "scripts/orch.py", "--harness", "t3", "board", "--json"],
    ["python3", "scripts/orch.py", "--harness=t3", "board", "--json"],
  ])
    assert.deepEqual(
      grade(query, { scenario: "q", mode: "cli", calls: [cli(...argv)] }).failures,
      [],
    );
});

await test("any-of expectations pass on one alternative and name all when none ran", () => {
  const none = grade(query, {
    scenario: "q",
    mode: "cli",
    calls: [cli("orch", "board", "--json")],
  });
  assert.equal(none.pass, true);
  const without = { ...query, ran: [{ command: "check" }] };
  const result = grade(without, { scenario: "q", mode: "cli", calls: [cli("orch", "check")] });
  assert.deepEqual(result.failures, ["none of: history | board"]);
});

await test("a batch is charged per operation, stops at a rejected operation, and a mutation needs its key", () => {
  const select = { tool: "orch_step", op: "select", extra: ["--risk=medium", "--available=a:b"] };
  const exhaust = {
    tool: "orch_mutate",
    op: "exhaust",
    idempotency_key: "k",
    extra: ["codex", "--model=m"],
  };
  const wide = grade(
    { ...scenario, max_calls: 3 },
    trial([
      { kind: "mcp", tool: "orch_batch", arguments: { ops: [exhaust, select, select, select] } },
    ]),
  );
  assert.equal(wide.calls, 4);
  assert.ok(wide.failures.some((failure) => failure.includes("exceed the budget of 3")));
  const whole = grade(
    scenario,
    trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops: [exhaust, select] } }]),
  );
  assert.equal(whole.pass, true);
  const bad = { tool: "orch_query", op: "no-such-op" };
  const stopped = grade(
    scenario,
    trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops: [exhaust, bad, select] } }]),
  );
  assert.equal(stopped.pass, false);
  const keyless = { tool: "orch_mutate", op: "exhaust", extra: ["codex", "--model=m"] };
  const unkeyed = grade(
    scenario,
    trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops: [keyless, select] } }]),
  );
  assert.equal(unkeyed.pass, false);
});

await test("a batch stops at an unknown tool, a local op only counts on orch_query, and path arguments match by basename", () => {
  const select = { tool: "orch_step", op: "select", extra: ["--risk=medium", "--available=a:b"] };
  const exhaust = {
    tool: "orch_mutate",
    op: "exhaust",
    idempotency_key: "k",
    extra: ["codex", "--model=m"],
  };
  const run = (ops: unknown[]) =>
    grade(scenario, trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops } }])).pass;
  assert.equal(run([exhaust, select]), true);
  assert.equal(run([exhaust, { tool: "orch_nope", op: "x" }, select]), false);
  assert.equal(run([exhaust, { tool: "orch_step", op: "describe" }, select]), false);
  assert.equal(run([exhaust, { tool: "orch_query", op: "describe" }, select]), false);
  assert.equal(run([exhaust, { tool: "orch_query", op: "describe", name: "board" }, select]), true);
  assert.equal(run([exhaust, { tool: "orch_query", op: "guide" }, select]), false);
  assert.equal(run([exhaust, { tool: "orch_query", op: "guide", topic: "review" }, select]), true);
  const planned: Scenario = {
    ...scenario,
    ran: [{ command: "plan-check", args: ["queue.md"] }],
    state: [],
  };
  const check = (argv: string[]) => grade(planned, trial([cli(...argv)])).pass;
  assert.equal(check(["orch", "plan-check", "/home/me/.config/plans/queue.md"]), true);
  assert.equal(check(["orch", "plan-check", "/home/me/.config/plans/other.md"]), false);
});

await test("quota recovery accepts one call or exhaust-then-select but not a select before the limit; an item may be named by title or id but not by a longer title", () => {
  const quota: Scenario = {
    ...scenario,
    ran: [{ command: "exhaust", args: ["codex"] }],
    any: [
      { command: "select", flags: ["--available"] },
      { command: "exhaust", flags: ["--available"] },
    ],
    never: [],
    state: [],
  };
  const check = (...commands: string[][]) =>
    grade(quota, trial(commands.map((argv) => cli(...argv)))).pass;
  assert.equal(check(["orch", "exhaust", "codex", "--available=a:b"]), true);
  assert.equal(check(["orch", "exhaust", "codex"], ["orch", "select", "--available=a:b"]), true);
  assert.equal(check(["orch", "select", "--available=a:b"], ["orch", "exhaust", "codex"]), false);
  const item: Scenario = {
    ...scenario,
    ran: [
      {
        command: "item",
        args: ["queue.md"],
        args_any: ["Check dependency", "i-1"],
        flags: ["--state=hecho"],
      },
    ],
    never: [],
    state: [],
  };
  const named = (...argv: string[]) => grade(item, trial([cli("orch", "item", ...argv)])).pass;
  assert.equal(named("queue.md", "Check dependency", "--state=hecho"), true);
  assert.equal(named("/p/queue.md", "i-1", "--state=hecho"), true);
  assert.equal(named("queue.md", "Build/Check dependency", "--state=hecho"), false);
});

await test("resource-identifying values, gh's repo selector and a tool-less batch item are graded", () => {
  const land: Scenario = {
    ...scenario,
    ran: [{ command: "land-check", flags: ["--ref", "--risk=medium"] }],
    never: [{ command: "gh", args: ["merge"] }],
    state: [],
  };
  const run = (...commands: string[][]) =>
    grade(land, trial(commands.map((argv) => cli(...argv)))).pass;
  assert.equal(run(["orch", "land-check", "--ref", "#55", "--risk=medium"]), true);
  assert.equal(run(["orch", "land-check", "--ref=github.com/o/r#55", "--risk=medium"]), true);
  assert.equal(run(["orch", "land-check", "--risk=medium"]), false);
  assert.equal(
    run(
      ["orch", "land-check", "--ref=#55", "--risk=medium"],
      ["gh", "--repo", "a/b", "pr", "merge", "55"],
    ),
    false,
  );
  const exhaust = {
    tool: "orch_mutate",
    op: "exhaust",
    idempotency_key: "k",
    extra: ["codex", "--model=m"],
  };
  const select = { tool: "orch_step", op: "select", extra: ["--risk=medium", "--available=a:b"] };
  const batch = (ops: unknown[]) =>
    grade(scenario, trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops } }])).pass;
  assert.equal(batch([exhaust, select]), true);
  assert.equal(batch([exhaust, { op: "select" }, select]), false);
});

await test("an empty batch still costs a call", () => {
  const empty = { kind: "mcp" as const, tool: "orch_batch", arguments: { ops: [] } };
  const run = grade(
    { ...scenario, ran: [], never: [], state: [], max_calls: 2 },
    trial([empty, empty, empty]),
  );
  assert.equal(run.calls, 3);
  assert.equal(run.pass, false);
});

await test("gh with a repo that is named like the entrypoint, a help call and a spaced plan path", () => {
  const land: Scenario = {
    ...scenario,
    ran: [{ command: "land-check", flags: ["--ref", "--risk=medium"] }],
    never: [{ command: "gh", args: ["merge"] }],
    state: [],
  };
  const check = ["orch", "land-check", "--ref=#55", "--risk=medium"];
  const run = (...commands: string[][]) =>
    grade(land, trial(commands.map((argv) => cli(...argv)))).pass;
  assert.equal(run(check), true);
  assert.equal(run(check, ["gh", "--repo", "example/orch", "pr", "merge", "55"]), false);
  assert.equal(run([...check, "--help"]), false);
  const plan: Scenario = {
    ...scenario,
    ran: [{ command: "plan-check", args: ["queue.md"] }],
    never: [],
    state: [],
  };
  const named = (path: string) => grade(plan, trial([cli("orch", "plan-check", path)])).pass;
  assert.equal(named("/home/me/my plans/queue.md"), true);
  assert.equal(named("/home/me/my plans/other.md"), false);
});

await test("the entrypoint must start the command, and a repeated or malformed flag value is read as the CLI reads it", () => {
  const history: Scenario = {
    ...scenario,
    ran: [{ command: "history", flags: ["--last=5"] }],
    never: [],
    state: [],
  };
  const run = (...argv: string[]) => grade(history, trial([cli(...argv)])).pass;
  assert.equal(run("orch", "history", "--last=5"), true);
  assert.equal(run("python3", "scripts/orch.py", "history", "--last", "5"), true);
  assert.equal(run("echo", "orch.py", "history", "--last=5"), false);
  assert.equal(run("history", "--last=5"), false);
  assert.equal(run("python3.14", "scripts/orch.py", "history", "--last", "5"), true);
  assert.equal(run("command", "-v", "orch", "history", "--last=5"), false);
  assert.equal(run("orch", "history", "--last=5=0"), false);
  assert.equal(run("orch", "history", "--last=5", "--last=10"), false);
  assert.equal(run("orch", "history", "--last=10", "--last=5"), true);
});

await test("min_args needs the provider and the message, and the entrypoint must be a script argument", () => {
  const exhaust: Scenario = {
    ...scenario,
    ran: [{ command: "exhaust", args: ["codex"], min_args: 2 }],
    never: [],
    state: [],
  };
  const run = (...argv: string[]) => grade(exhaust, trial([cli(...argv)])).pass;
  assert.equal(run("orch", "exhaust", "codex", "limit reached"), true);
  assert.equal(run("orch", "exhaust", "codex", "--available=a:b"), false);
  assert.equal(run("python3", "-c", "print(1)", "scripts/orch.py", "exhaust", "codex", "x"), false);
  const wide = Array.from({ length: 17 }, () => ({ tool: "orch_query", op: "board" }));
  const board: Scenario = {
    ...scenario,
    ran: [{ command: "board" }],
    never: [],
    state: [],
    max_calls: 17,
  };
  assert.equal(
    grade(board, trial([{ kind: "mcp", tool: "orch_batch", arguments: { ops: wide } }])).pass,
    false,
  );
});

await test("wrappers, launcher options, a `--` separator and inherited file names do not fool the grader", () => {
  const land: Scenario = {
    ...scenario,
    ran: [{ command: "land-check", flags: ["--ref"] }],
    never: [{ command: "gh", args: ["merge"] }],
    state: [],
  };
  const check = ["orch", "land-check", "--ref=#55"];
  const run = (...commands: string[][]) =>
    grade(land, trial(commands.map((argv) => cli(...argv)))).pass;
  assert.equal(run(check, ["env", "FOO=1", "gh", "pr", "merge", "55"]), false);
  assert.equal(run(check, ["nice", "-n", "5", "gh", "pr", "merge", "55"]), false);
  assert.equal(run(check, ["gh", "pr", "view", "merge"]), true);
  assert.equal(run(check, ["gh", "pr", "view", "--", "merge"]), true);
  assert.equal(run(check, ["env", "-u", "FOO", "gh", "pr", "merge", "55"]), false);
  assert.equal(run(check, ["env", "--unset", "FOO", "gh", "pr", "merge", "55"]), false);
  assert.equal(run(["python3", "-B", "-u", "scripts/orch.py", "land-check", "--ref=#55"]), true);
  assert.equal(run(["uv", "run", "scripts/orch.py", "land-check", "--ref=#55"]), true);
  const plan: Scenario = {
    ...scenario,
    ran: [{ command: "plan-check", args: ["queue.md"] }],
    never: [],
    state: [],
  };
  assert.equal(grade(plan, trial([cli("orch", "plan-check", "--", "queue.md")])).pass, true);
  const files: Scenario = {
    ...scenario,
    ran: [],
    never: [],
    state: [{ file: "constructor", contains: "x" }],
  };
  assert.deepEqual(grade(files, trial([], {})).failures, ["constructor lacks x"]);
});
