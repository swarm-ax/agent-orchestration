import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { takeHandlerError } from "../shared/handler-error.ts";
import { resolveAgy } from "./probe-agy.ts";
import { effectTrace, scenarios } from "./probe-barrier.fixture.ts";
import { collectProbeResults, readyProbe, type ProbeSample } from "./probe-barrier.ts";

const cfg = { kind: "antigravity" };
const result = { groups: [{ name: "fast", used_percent: 20, window: "5h" }] };
const first = { kind: "verified", pid: "alpha", cfg, result } as const;

void test("mixed results retain order, manual observations and separate accounts", () => {
  const inputs: readonly ProbeSample[] = Object.freeze([
    first,
    { kind: "manual", pid: "manual" },
    { kind: "unverified", pid: "bad", text: "unverified (timeout)" },
    { ...first, pid: "beta" },
    { ...first, pid: "empty", result: {} },
  ]);
  const out = collectProbeResults(inputs);
  assert.deepEqual([...out.observed], ["alpha", "manual", "beta", "empty"]);
  assert.deepEqual(out.acts, [
    { ok: true, pid: "alpha", cfg, res: result },
    { ok: false, text: "bad: unverified (timeout)" },
    { ok: true, pid: "beta", cfg, res: result },
    { ok: true, pid: "empty", cfg, res: {} },
  ]);
  assert.deepEqual(
    out.rows,
    ["alpha", "beta"].map((provider) => ({
      provider,
      group: "fast",
      used_percent: 20,
      window: "5h",
      resets_at: null,
    })),
  );
  assert.deepEqual(collectProbeResults([]), { acts: [], rows: [], observed: new Set() });
});

const cwd = "/caller";
for (const [path, expected] of [
  [undefined, ["/bin/agy", "/usr/bin/agy"]],
  ["", []],
  [":bin:/unused", ["/caller/agy", "/caller/bin/agy"]],
  ["bin:", ["/caller/bin/agy", "/caller/agy"]],
  ["link/../bin", ["/caller/link/../bin/agy"]],
] as const) {
  void test("caller PATH " + String(path) + " selects one agy without spawning", () => {
    const seen: string[] = [];
    const env = Object.freeze({ PATH: path, HOME: "/caller/home" });
    const plan = resolveAgy({ cwd, env, home: "~/other" }, (p) => {
      seen.push(p);
      return p === expected.at(-1);
    });
    assert.deepEqual(seen, expected);
    if (path === "") {
      assert.equal(plan, undefined);
      return;
    }
    assert.deepEqual(plan, {
      command: expected.at(-1),
      args: ["-p", "/usage", "--output-format", "json"],
      options: {
        cwd,
        env: { ...env, HOME: "/caller/home/other" },
        timeout: 20000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    });
  });
}
void test("missing executable is local, uncertain caller context defers", () => {
  const env = { HOME: "/caller/home", PATH: "bin" };
  assert.equal(
    resolveAgy({ cwd, env, home: undefined }, () => false),
    undefined,
  );
  const plan = resolveAgy({ cwd, env, home: undefined }, () => true);
  assert.deepEqual(plan?.options.env, env);
  assert.notEqual(plan.options.env, env);
  assert.throws(
    () => resolveAgy({ cwd: ".", env, home: undefined }, () => true),
    pythonRegex("cwd"),
  );
  assert.throws(() => resolveAgy({ cwd, env, home: "~someone" }, () => true), pythonRegex("home"));
});
void test("trace counts a failed second spawn and the retained publisher", () => {
  const trace = effectTrace("A+secondSpawnENOENT", [
    "prepare",
    ["A", 0, "one", "fast"],
    ["A", 1, "two", "fast"],
    "K",
    "a",
    "releaseK",
    "publish",
    "L",
    "h",
    "releaseL",
  ]);
  const history = trace.prepare((rows: readonly unknown[]) => {
    assert.equal(rows.length, 1);
    trace.record("L");
    trace.record("h");
    trace.record("releaseL");
  });
  const good = trace.attempt(["A", 0, "one", "fast"], () => first);
  assert.throws(
    () =>
      trace.attempt(["A", 1, "two", "fast"], () => {
        throw new Error("ENOENT");
      }),
    pythonRegex("ENOENT"),
  );
  const out = collectProbeResults([
    good,
    { kind: "unverified", pid: "beta", text: "unverified (agy invocation failed)" },
  ]);
  assert.deepEqual([...out.observed], ["alpha"]);
  trace.record("K");
  trace.record("a");
  trace.record("releaseK");
  history.publish(out.rows);
  trace.check("U");
});
void test("trace rejects extra effects, identity changes and incomplete runs", () => {
  assert.ok(scenarios.has("Aexplicit") && scenarios.has("Aimplicit"));
  assert.throws(() => effectTrace("help", []).record("python"));
  assert.throws(() =>
    effectTrace("Aunsaved", [["A", 0, "one", ""]]).attempt(["A", 0, "two", ""], () => first),
  );
  assert.throws(() => effectTrace("Aunsaved", []).check("OK"));
});

void test("a simulated 429 records one request and backoff without a child or publication", () => {
  const trace = effectTrace("C429Cold", [
    "prepare",
    ["C", 0, "cold", ""],
    "cacheAttempt",
    "b",
    "K",
    "releaseK",
  ]);
  trace.prepare(() => assert.fail("no quota rows"));
  const response = trace.attempt(["C", 0, "cold", ""], () => ({ status: 429 }));
  assert.equal(response.status, 429);
  trace.record("cacheAttempt");
  trace.record("b");
  const out = collectProbeResults([
    { kind: "unverified", pid: "cold", text: "unverified (rate limited)" },
  ]);
  assert.equal(out.rows.length, 0);
  assert.equal(out.observed.size, 0);
  trace.record("K");
  trace.record("releaseK");
  trace.check("U");
});

void test("a deferred handler never invokes fallback even when a trace allows it", () => {
  const trace = effectTrace("unknownCaller", ["python"]);
  trace.record("python");
  assert.throws(() => trace.check("D"));
  effectTrace("unknownCaller", []).check("D");
});

for (const mode of ["success", "throw", "defer"]) {
  void test("consume available then consumed after " + mode, () => {
    let calls = 0;
    const plan = readyProbe("fixture", false, () => {
      calls++;
      if (mode === "throw") throw Object.assign(new Error("private"), { code: "ENOSPC" });
      if (mode === "defer") return { status: "defer", reason: "private" };
      return { status: "handled", stdout: "", stderr: "", exitCode: 0 };
    });
    const reply = plan.execute();
    if (mode === "throw")
      assert.deepEqual(takeHandlerError(), { errClass: "Error", errCode: "ENOSPC" });
    assert.equal(reply.exitCode, mode === "success" ? 0 : 1);
    assert.ok(!reply.stdout.includes("private"));
    for (let i = 0; i < 2; i++)
      assert.throws(() => plan.execute(), {
        code: "illegal-transition",
        state: "consumed",
        event: "consume",
      });
    assert.equal(calls, 1);
  });
}
