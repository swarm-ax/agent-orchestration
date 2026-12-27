import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAP_WARNING,
  PORTED_COMMANDS,
  SLICE_A_COMMANDS,
  SLICE_B_COMMANDS,
  SLICE_C_COMMANDS,
  overrideWarning,
  pyRepr,
  routeCommand,
  routeCommands,
  runtimeSettings,
  type RouteContext,
  type Runtime,
} from "./entry.ts";

const HOOK = "hook probe";

function assets(runtime: Record<string, unknown>): unknown {
  return { preferences: { runtime } };
}

function ctx(overrides: Partial<RouteContext> = {}): RouteContext {
  return {
    assets: assets({ engine: "ts" }),
    env: {},
    nativeAvailable: true,
    nodeAvailable: true,
    ...overrides,
  };
}

void test("registry records land-check alongside the dispatched commands", () => {
  assert.deepEqual(
    [...PORTED_COMMANDS],
    [HOOK, ...SLICE_A_COMMANDS, ...SLICE_B_COMMANDS, ...SLICE_C_COMMANDS, "land-check"],
  );
});

void test("land-check stays on the bridge even with a native override", () => {
  const settings = assets({ engine: "ts", slice_overrides: { "land-check": "native" } });
  const route = routeCommand("land-check", ctx({ assets: settings }));
  assert.equal(route.runtime, "python-bridge");
  assert.equal(route.reason, "command not ported");
});

void test("precedence table", () => {
  const ts = (runtime: Record<string, unknown>) => assets({ engine: "ts", ...runtime });
  const cases: [string, Partial<RouteContext>, Runtime, string][] = [
    ["default engine is python", { assets: {} }, "python-bridge", "runtime engine python"],
    ["hybrid prefers native", { assets: assets({ engine: "hybrid" }) }, "native", "default native"],
    ["ts prefers native", {}, "native", "default native preference"],
    ["node override", { assets: ts({ slice_overrides: { [HOOK]: "node" } }) }, "node", "explicit"],
    [
      "native override",
      { assets: ts({ slice_overrides: { [HOOK]: "native" } }) },
      "native",
      "explicit",
    ],
    [
      "python override",
      { assets: ts({ slice_overrides: { [HOOK]: "python" } }) },
      "python-bridge",
      "explicit",
    ],
    [
      "invalid override",
      { assets: ts({ slice_overrides: { [HOOK]: "bad" } }) },
      "python-bridge",
      "invalid override",
    ],
    [
      "invalid map",
      { assets: ts({ slice_overrides: ["node"] }) },
      "python-bridge",
      "invalid override",
    ],
    ["release exclusion", { nodeSlices: [HOOK] }, "node", "node_slices"],
    [
      "exclusion beats override",
      { assets: ts({ slice_overrides: { [HOOK]: "native" } }), nodeSlices: [HOOK] },
      "node",
      "node_slices",
    ],
    ["native target unavailable", { nativeAvailable: false }, "node", "unavailable"],
    ["AO_NATIVE=0 kill switch", { env: { AO_NATIVE: "0" } }, "node", "native disabled"],
    ["runtime.native false", { assets: ts({ native: false }) }, "node", "native disabled"],
    [
      "stale AO_NATIVE=1 cannot undo a false pin",
      { assets: ts({ native: false }), env: { AO_NATIVE: "1" } },
      "node",
      "native disabled",
    ],
    [
      "node unavailable falls back",
      { nativeAvailable: false, nodeAvailable: false },
      "python-bridge",
      "Node 26",
    ],
    [
      "AO_ENGINE=python kill switch",
      { env: { AO_ENGINE: "python" } },
      "python-bridge",
      "engine python",
    ],
    [
      "python pin beats AO_ENGINE=ts",
      { assets: assets({ engine: "python" }), env: { AO_ENGINE: "ts" } },
      "python-bridge",
      "engine python",
    ],
    [
      "AO_ENGINE=ts enables an unpinned engine",
      { assets: {}, env: { AO_ENGINE: "ts" } },
      "native",
      "default native",
    ],
    [
      "_AO_RELEASED=1 selects hybrid when neither pin nor AO_ENGINE is set",
      { assets: {}, env: { _AO_RELEASED: "1" } },
      "native",
      "default native",
    ],
    [
      "python pin beats _AO_RELEASED=1",
      { assets: assets({ engine: "python" }), env: { _AO_RELEASED: "1" } },
      "python-bridge",
      "engine python",
    ],
    [
      "AO_ENGINE=python beats _AO_RELEASED=1",
      { assets: {}, env: { AO_ENGINE: "python", _AO_RELEASED: "1" } },
      "python-bridge",
      "engine python",
    ],
    [
      "slice override python beats _AO_RELEASED=1",
      { assets: assets({ slice_overrides: { [HOOK]: "python" } }), env: { _AO_RELEASED: "1" } },
      "python-bridge",
      "explicit override",
    ],
    ["empty AO_ENGINE inherits assets", { env: { AO_ENGINE: "" } }, "native", "default native"],
    [
      "invalid AO_ENGINE fails open",
      { env: { AO_ENGINE: "rust" } },
      "python-bridge",
      "invalid runtime settings",
    ],
    [
      "invalid engine pin fails open",
      { assets: assets({ engine: "fast" }) },
      "python-bridge",
      "invalid runtime settings",
    ],
  ];
  for (const [name, overrides, runtime, reason] of cases) {
    const route = routeCommand(HOOK, ctx(overrides));
    assert.equal(route.runtime, runtime, name);
    assert.ok(route.reason.includes(reason), `${name}: ${route.reason}`);
  }
});

void test("unknown commands always use the Python bridge", () => {
  const { routes, warnings } = routeCommands(["unknown", HOOK], ctx());
  assert.deepEqual(routes.unknown, {
    runtime: "python-bridge",
    reason: "command not ported",
    daemonAllowed: true,
  });
  assert.equal(routes[HOOK]?.runtime, "native");
  assert.deepEqual(warnings, []);
});

void test("AO_NO_DAEMON=1 forces direct execution without changing the runtime", () => {
  const route = routeCommand(HOOK, ctx({ env: { AO_NO_DAEMON: "1" } }));
  assert.equal(route.runtime, "native");
  assert.equal(route.daemonAllowed, false);
  assert.equal(routeCommand(HOOK, ctx()).daemonAllowed, true);
});

void test("a gap in one slice leaves its siblings native", () => {
  const registry = ["a", "b", "c"];
  const { routes } = routeCommands(registry, ctx({ registry, nodeSlices: ["b"] }));
  assert.deepEqual(
    registry.map((name) => routes[name]?.runtime),
    ["native", "node", "native"],
  );
});

void test("invalid entries warn and keep valid siblings effective", () => {
  const registry = ["a", "b", "c"];
  const slice_overrides = { a: "node", b: "python", c: "bad", unknown: "node" };
  const { routes, warnings } = routeCommands(
    registry,
    ctx({ registry, assets: assets({ engine: "ts", slice_overrides }) }),
  );
  assert.deepEqual(
    registry.map((name) => routes[name]?.runtime),
    ["node", "python-bridge", "python-bridge"],
  );
  assert.deepEqual(warnings, [overrideWarning("c"), overrideWarning("unknown")]);
  const listed = routeCommands(
    registry,
    ctx({ registry, assets: assets({ engine: "ts", slice_overrides: 7 }) }),
  );
  assert.deepEqual(listed.warnings, [MAP_WARNING]);
});

void test("runtime settings mirror the Python check", () => {
  assert.deepEqual(runtimeSettings({}, {}), { engine: "python", native: true, error: null });
  assert.deepEqual(runtimeSettings(assets({ native: null }), { AO_NATIVE: "2" }), {
    engine: "python",
    native: false,
    error:
      "set preferences.runtime.native to true or false; unset AO_NATIVE or use 0 or 1 and rerun orch.py check",
  });
  const invalid = routeCommand(HOOK, ctx({ env: { AO_ENGINE: "rust" } }));
  assert.deepEqual(invalid.warnings, [
    "unset AO_ENGINE or use python, hybrid or ts and rerun orch.py check",
  ]);
});

void test("warning keys use Python repr quoting", () => {
  assert.equal(pyRepr("C"), "'C'");
  assert.equal(pyRepr("it's"), `"it's"`);
  assert.equal(pyRepr(`a'"b`), `'a\\'"b'`);
  assert.equal(pyRepr("a\\b\n\u0001"), "'a\\\\b\\n\\x01'");
});

void test("the caller can select TypeScript and disallow bridge routes", () => {
  const strict = ctx({ assets: {}, defaultEngine: "ts", allowPython: false });
  assert.equal(routeCommand(HOOK, strict).runtime, "native");
  assert.equal(routeCommand(HOOK, { ...strict, env: { _AO_RELEASED: "1" } }).runtime, "native");
  for (const over of [
    { env: { AO_ENGINE: "python" } },
    { env: { AO_NATIVE: "invalid" } },
    { assets: assets({ engine: "python" }) },
    { assets: assets({ slice_overrides: { [HOOK]: "python" } }) },
    { nativeAvailable: false, nodeAvailable: false },
  ]) {
    assert.equal(routeCommand(HOOK, { ...strict, ...over }).runtime, "unavailable");
  }
  assert.equal(routeCommand("unknown", strict).runtime, "unavailable");
});
