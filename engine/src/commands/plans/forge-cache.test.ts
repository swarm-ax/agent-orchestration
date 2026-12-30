import assert from "node:assert/strict";
import test from "node:test";

import type { ExecOutcome, ExecRequest } from "../../core/git-exec.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { forgeStates } from "./forge-cache.ts";
import type { ForgeContext } from "./forge-gh.ts";

const NOW = { micros: Date.UTC(2026, 11, 28, 12) * 1000, iso: "2026-12-28T12:00:00+00:00" };
const OPTIONS = { ttlSeconds: 0, batchSize: 2, timeoutSeconds: 7 };

const exit = (body: string, status = 0): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: new TextEncoder().encode(body),
  stderr: new Uint8Array(),
});

function context(
  reply: (request: ExecRequest) => ExecOutcome,
  env = {},
): { ctx: ForgeContext; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const ctx: ForgeContext = {
    cwd: "/nowhere",
    env: { PATH: "/bin", ...env },
    assetsPath: "/nowhere/assets.yaml",
    exec: (request) => {
      calls.push(request);
      return reply(request);
    },
    probe: () => "runs",
  };
  return { ctx, calls };
}

const wanted = new Map([["o/r", new Set([3, 1, 2])]]);
const data = (repository: object) => JSON.stringify({ data: { repository } });

void test("batches refs and keeps known states from a partial response", () => {
  const { ctx, calls } = context((request) =>
    request.args.some((arg) => arg.includes("r3:"))
      ? exit(data({ r3: { pullState: "MERGED" } }), 1)
      : exit(data({ r1: { issueState: "CLOSED", createdAt: "x", body: "" }, r2: null })),
  );
  const states = forgeStates(ctx, wanted, OPTIONS, NOW);
  assert.deepEqual(
    [...states],
    [
      ["o/r#1", "closed"],
      ["o/r#3", "merged"],
    ],
  );
  assert.equal(calls.length, 2);
  const [first] = calls;
  assert.ok(first !== undefined);
  assert.deepEqual(first.args.slice(0, 4), ["api", "graphql", "--hostname", "github.com"]);
  assert.deepEqual(first.args.slice(6), ["-f", "owner=o", "-f", "name=r"]);
  assert.equal(first.env["GH_PROMPT_DISABLED"], "1");
  assert.equal(first.timeoutMs, 7000);
});

void test("an unavailable forge leaves refs unknown", () => {
  for (const outcome of [
    exit(""),
    exit("[]"),
    exit("not json"),
    { kind: "timeout" },
    { kind: "error", message: "spawn gh E2BIG" },
  ] satisfies ExecOutcome[])
    assert.equal(forgeStates(context(() => outcome).ctx, wanted, OPTIONS, NOW).size, 0);
  const missing = context(() => exit("{}"));
  const ctx = { ...missing.ctx, probe: () => "missing" as const };
  assert.equal(forgeStates(ctx, wanted, OPTIONS, NOW).size, 0);
  assert.equal(missing.calls.length, 0);
});

void test("output Python could read differently defers", () => {
  assert.throws(() =>
    forgeStates(context(() => exit('{"data": 9007199254740993}')).ctx, wanted, OPTIONS, NOW),
  );
  assert.equal(forgeStates(context(() => exit("{\0}")).ctx, wanted, OPTIONS, NOW).size, 0);
  const unicode = data({ r1: { issueState: "OPEN", body: "Prıority: p1" } });
  assert.throws(
    () => forgeStates(context(() => exit(unicode)).ctx, wanted, OPTIONS, NOW),
    pythonRegex("Unicode"),
  );
});

void test("an observer cache defers before any read", () => {
  const { ctx, calls } = context(() => exit("{}"), { AO_FORGE_OBSERVER_CACHE: "/tmp/x" });
  assert.throws(
    () => forgeStates(ctx, wanted, { ...OPTIONS, ttlSeconds: 60 }, NOW),
    pythonRegex("observer"),
  );
  assert.equal(calls.length, 0);
});
