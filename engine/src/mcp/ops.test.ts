import assert from "node:assert/strict";
import test from "node:test";

import { buildParams, findOp, ToolInputError, type ToolName } from "./ops.ts";

function argvFor(tool: ToolName, args: Record<string, unknown>): string[] {
  const { name, op } = findOp(tool, args);
  return buildParams(name, op, args).argv;
}

function rejects(tool: ToolName, args: Record<string, unknown>, message: RegExp | string): void {
  assert.throws(
    () => argvFor(tool, args),
    (error) =>
      error instanceof ToolInputError &&
      (typeof message === "string" ? error.message.includes(message) : message.test(error.message)),
  );
}

await test("hot-path parameters become joined flags in table order", () => {
  assert.deepEqual(
    argvFor("orch_query", { op: "board", repo: "o/r", limit: 4096, exceptions: true, mine: "t" }),
    ["--json", "--repo=o/r", "--mine=t", "--limit=4096", "--exceptions"],
  );
  assert.deepEqual(argvFor("orch_query", { op: "board", exceptions: false }), ["--json"]);
  assert.deepEqual(argvFor("orch_query", { op: "history", ref: "PR-1", limit: 5 }), [
    "--ref=PR-1",
    "--last=5",
  ]);
  assert.deepEqual(
    argvFor("orch_step", { op: "select", ref: "PR-1", risk: "low", repo: "/work", phase: "plan" }),
    ["--ref=PR-1", "--risk=low", "--phase=plan", "--repo-dir=/work"],
  );
  assert.deepEqual(
    argvFor("orch_mutate", {
      op: "review_round",
      ref: "PR-1",
      verdict: "clean",
      idempotency_key: "k1",
    }),
    ["--ref=PR-1", "--result=clean", "--idempotency-key=k1"],
  );
});

await test("positional parameters lead and cannot smuggle flags", () => {
  assert.deepEqual(
    argvFor("orch_mutate", {
      op: "item",
      plan: "queue",
      item: "A1",
      state: "done",
      idempotency_key: "k",
    }),
    ["queue", "A1", "--state=done", "--idempotency-key=k"],
  );
  assert.deepEqual(argvFor("orch_query", { op: "tick", plan: "p.threads.json" }), [
    "p.threads.json",
  ]);
  rejects("orch_query", { op: "plan_check", plan: "--full" }, 'must not start with "-"');
  assert.deepEqual(argvFor("orch_query", { op: "policy", repo: "--assets=/x" }), [
    "--repo=--assets=/x",
  ]);
});

await test("extra passes rare flags verbatim after the inline ones", () => {
  assert.deepEqual(
    argvFor("orch_query", {
      op: "check",
      available: "claude:m",
      extra: ["--full", "--now=2026-01-01"],
    }),
    ["--available=claude:m", "--full", "--now=2026-01-01"],
  );
  rejects("orch_query", { op: "check", extra: "--full" }, "extra as an array");
  rejects(
    "orch_query",
    { op: "check", extra: Array.from({ length: 65 }, () => "x") },
    "at most 64",
  );
  rejects("orch_query", { op: "check", extra: [""] }, "extra item");
});

await test("invalid input names the next action", () => {
  rejects("orch_query", { op: "nope" }, "pass op as one of board");
  rejects("orch_query", { op: "select" }, "pass op as one of board");
  rejects("orch_query", { op: "land_check", ref: "PR-1" }, "requires risk");
  rejects("orch_query", { op: "policy", ref: "PR-1" }, "does not take ref");
  rejects("orch_query", { op: "policy", idempotency_key: "k" }, "does not take idempotency_key");
  rejects("orch_mutate", { op: "log", event: "select" }, "needs idempotency_key");
  rejects("orch_query", { op: "board", limit: -1 }, "limit as integer");
  rejects("orch_query", { op: "board", limit: "5" }, "limit as integer");
  rejects("orch_query", { op: "board", exceptions: "yes" }, "exceptions as boolean");
  rejects("orch_query", { op: "policy", repo: "a\0b" }, "repo as string");
  rejects("orch_query", { op: "policy", repo: "x".repeat(4097) }, "repo as string");
  rejects("orch_query", { op: "policy", repo: "\ud800" }, "repo as string");
  assert.throws(() => findOp("orch_query", "board"), ToolInputError);
});
