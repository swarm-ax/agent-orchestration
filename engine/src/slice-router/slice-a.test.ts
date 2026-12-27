import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Exec, ExecOutcome } from "../core/entry.ts";
import {
  MAP_WARNING,
  SLICE_A_COMMANDS,
  dispatchSliceA,
  overrideWarning,
  routeCommands,
  type RouteContext,
  type SliceAContext,
  type SliceAResult,
} from "./entry.ts";

const rubric = [
  "size",
  "uncertainty",
  "deps",
  "consequences",
  "verification",
  "coordination",
].flatMap((key) => [`--${key}`, "1"]);
const ARGV: Record<string, string[]> = {
  classify: rubric,
  surface: ["--phases", "3", "--approved"],
  policy: ["--repo", "."],
  select: [],
  defer: [],
  escalate: [],
  "dispatch-check": ["--ref", " ", "--expected", "p:m@high"],
  launch: [],
};

const settings = (runtime: Record<string, unknown>): unknown => ({ preferences: { runtime } });
const route = (over: Partial<RouteContext> = {}): RouteContext => ({
  assets: settings({ engine: "ts" }),
  env: { HOME: "/nonexistent-home" },
  nativeAvailable: true,
  nodeAvailable: true,
  ...over,
});

type Unset = readonly ("repoRoot" | "assetsPath")[];
type Ctx = (over?: Partial<SliceAContext>, unset?: Unset) => SliceAContext;

function withSandbox(run: (dir: string, ctx: Ctx) => void) {
  const dir = mkdtempSync(join(tmpdir(), "slice-a-"));
  try {
    run(dir, (over = {}, unset = []) => {
      const base: SliceAContext = {
        route: route(),
        cwd: dir,
        assetsPath: join(dir, "assets.yaml"),
        repoRoot: dir,
        ...over,
      };
      for (const key of unset) delete base[key];
      return base;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const exits =
  (code: number, stdout = ""): Exec =>
  (): ExecOutcome => ({
    kind: "exit",
    status: code,
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
  });

void test("the default python engine defers every command without running a handler", () => {
  withSandbox((_, ctx) => {
    for (const command of SLICE_A_COMMANDS) {
      const poisoned = ctx({ route: route({ assets: {} }), exec: () => assert.fail("ran") });
      const result = dispatchSliceA(command, ARGV[command] ?? [], poisoned);
      assert.deepEqual(result, { status: "defer", reason: "runtime engine python" }, command);
    }
  });
});

void test("engine ts and hybrid route all commands native, node without native", () => {
  const names = [...SLICE_A_COMMANDS];
  const runtimes = (over: Partial<RouteContext>) =>
    Object.values(routeCommands(names, route(over)).routes).map((r) => r.runtime);
  const all = (runtime: string) => names.map(() => runtime);
  assert.deepEqual(runtimes({}), all("native"));
  assert.deepEqual(runtimes({ assets: settings({ engine: "hybrid" }) }), all("native"));
  assert.deepEqual(runtimes({ env: { AO_NATIVE: "0" } }), all("node"));
  assert.deepEqual(
    runtimes({ env: { AO_NATIVE: "0" }, nodeAvailable: false }),
    all("python-bridge"),
  );
});

void test("a per-command python override defers only that command", () => {
  withSandbox((_, ctx) => {
    const pinned = route({
      assets: settings({ engine: "ts", slice_overrides: { classify: "python" } }),
    });
    const classify = dispatchSliceA("classify", rubric, ctx({ route: pinned }));
    assert.deepEqual(classify, { status: "defer", reason: "explicit override" });
    assert.equal(
      dispatchSliceA("surface", ARGV.surface ?? [], ctx({ route: pinned })).status,
      "handled",
    );
  });
});

void test("invalid settings and overrides defer with the exact warnings", () => {
  withSandbox((_, ctx) => {
    const bad = route({
      assets: settings({ engine: "ts", slice_overrides: { classify: "bad", nope: "node" } }),
    });
    assert.deepEqual(dispatchSliceA("classify", rubric, ctx({ route: bad })), {
      status: "defer",
      reason: "invalid override",
    });
    assert.deepEqual(routeCommands(["classify"], bad).warnings, [
      overrideWarning("classify"),
      overrideWarning("nope"),
    ]);
    const map = route({ assets: settings({ engine: "ts", slice_overrides: 7 }) });
    assert.deepEqual(routeCommands(["classify"], map).warnings, [MAP_WARNING]);
    assert.equal(dispatchSliceA("classify", rubric, ctx({ route: map })).status, "defer");
    const env = route({ env: { AO_ENGINE: "rust" } });
    const invalid = dispatchSliceA("classify", rubric, ctx({ route: env }));
    assert.deepEqual(invalid, { status: "defer", reason: "invalid runtime settings" });
    assert.deepEqual(routeCommands(["classify"], env).warnings, [
      "unset AO_ENGINE or use python, hybrid or ts and rerun orch.py check",
    ]);
  });
});

void test("kind (A1) and status (A4) results normalize to the same handled shape", () => {
  withSandbox((_, ctx) => {
    const kind = dispatchSliceA("classify", rubric, ctx());
    assert.ok(kind.status === "handled" && kind.stdout.includes("action:"));
    const status = dispatchSliceA("dispatch-check", ARGV["dispatch-check"] ?? [], ctx());
    assert.ok(
      status.status === "handled" && status.exitCode === 1 && status.stdout.startsWith("action:"),
    );
    const routing = dispatchSliceA("select", [], ctx());
    assert.ok(routing.status === "handled" && routing.exitCode !== 0);
    assert.deepEqual(Object.keys(routing).sort(), ["exitCode", "status", "stderr", "stdout"]);
  });
});

void test("handler deferrals, unknown commands and throwing handlers all defer", () => {
  withSandbox((_, ctx) => {
    const help = dispatchSliceA("classify", ["--help"], ctx());
    assert.deepEqual(help, { status: "defer", reason: "flag needs argparse" });
    assert.deepEqual(dispatchSliceA("unknown", [], ctx()), {
      status: "defer",
      reason: "command not ported",
    });
    const listed = ctx({ route: route({ registry: ["board"] }) });
    assert.deepEqual(dispatchSliceA("board", [], listed), {
      status: "defer",
      reason: "not a Slice A command",
    });
    const thrown: SliceAResult = dispatchSliceA(
      "launch",
      ["--help"],
      ctx(
        {
          exec: () => {
            throw new Error("boom");
          },
        },
        ["repoRoot"],
      ),
    );
    assert.deepEqual(thrown, { status: "defer", reason: "handler failed: boom" });
  });
});

void test("the checkout root comes from git, falls back to cwd, and fails closed", () => {
  withSandbox((dir, ctx) => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    writeFileSync(join(dir, "AGENTS.md"), "# agents\n");
    const args = ["--ref", "x", "--expected", "nothing"];
    const check = (over: Partial<SliceAContext>, unset: Unset = ["repoRoot"]) =>
      dispatchSliceA("dispatch-check", args, ctx({ cwd: sub, ...over }, unset));
    // Inside a checkout the policy file at its root is seen (Python defers on it).
    assert.equal(check({ exec: exits(0, dir + "\n") }).status, "defer");
    // Outside one, the root is the working directory itself.
    assert.equal(check({ exec: exits(128) }).status, "handled");
    assert.equal(check({ exec: exits(0, join(dir, "gone") + "\n") }).status, "handled");
    // git missing or timed out is ambiguous: defer rather than guess.
    for (const code of [127, 124])
      assert.deepEqual(check({ exec: exits(code) }), {
        status: "defer",
        reason: "git unavailable for the checkout root",
      });
    // A caller-provided root skips git entirely.
    const given = check({ repoRoot: sub, exec: () => assert.fail("ran git") }, []);
    assert.equal(given.status, "handled");
  });
});

void test("the assets path honors the override, then HOME, and defers when neither exists", () => {
  withSandbox((dir, ctx) => {
    const bare = ctx({ route: route({ env: {} }) }, ["assetsPath"]);
    assert.deepEqual(dispatchSliceA("classify", rubric, bare), {
      status: "defer",
      reason: "home directory unknown",
    });
    const viaEnv = ctx(
      { route: route({ env: { AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml") } }) },
      ["assetsPath"],
    );
    assert.equal(dispatchSliceA("classify", rubric, viaEnv).status, "handled");
    const viaHome = ctx({ home: dir, route: route({ env: {} }) }, ["assetsPath"]);
    assert.equal(dispatchSliceA("classify", rubric, viaHome).status, "handled");
  });
});

void test("Slice A defers an unavailable route before classifying", () => {
  withSandbox((_, ctx) => {
    const blocked = route({ assets: settings({ engine: "python" }), allowPython: false });
    assert.deepEqual(dispatchSliceA("classify", rubric, ctx({ route: blocked })), {
      status: "defer",
      reason: "Python is unavailable in this release",
    });
    assert.equal(dispatchSliceA("classify", rubric, ctx()).status, "handled");
  });
});
