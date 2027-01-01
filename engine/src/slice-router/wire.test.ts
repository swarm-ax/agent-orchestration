import assert from "node:assert/strict";
import test from "node:test";

import { prepareBridgeArgv } from "./bridge-discovery.ts";
import { PORTED_COMMANDS } from "./router.ts";
import { SLICE_A_COMMANDS, SLICE_B_COMMANDS, SLICE_C_COMMANDS } from "./slice-commands.ts";
import { runNodePorted } from "./wire-node.ts";
import { runPorted, type Dispatch, type Follow, type WireOptions } from "./wire.ts";

const enc = new TextEncoder();
const assets = (text: string) => () => enc.encode(text);
const engine = (name: string) => assets(`preferences:\n  runtime:\n    engine: ${name}\n`);
const env = { HOME: "/home/x", PATH: "" };

function harness(over: Partial<WireOptions> = {}) {
  const log = { loads: 0, reads: 0, ctx: [] as unknown[], out: "", err: "" };
  const dispatch: Dispatch = (command, argv, ctx) => {
    log.ctx.push([command, argv, ctx]);
    return command === "classify"
      ? { status: "handled", exitCode: 3, stdout: "out\n", stderr: "err\n" }
      : { status: "defer", reason: "test" };
  };
  const base = engine("ts");
  const options: WireOptions = {
    native: true,
    node: false,
    env,
    cwd: "/work",
    read: () => {
      log.reads++;
      return base();
    },
    load: () => {
      log.loads++;
      return Promise.resolve(dispatch);
    },
    stdout: (text) => (log.out += text),
    stderr: (text) => (log.err += text),
    ...over,
  };
  return { log, options };
}

await test("a handled command writes its output and returns its exit code", async () => {
  const { log, options } = harness();
  assert.equal(await runPorted(["classify", "--size", "1"], options), 3);
  assert.deepEqual([log.out, log.err, log.loads], ["out\n", "err\n", 1]);
  const [command, argv, ctx] = log.ctx[0] as [string, string[], Record<string, unknown>];
  assert.deepEqual([command, argv, ctx.cwd], ["classify", ["--size", "1"], "/work"]);
  assert.deepEqual(ctx.route, {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env,
    nativeAvailable: true,
    nodeAvailable: false,
    nodeSlices: [],
  });
});

await test("a deferred command, or one that is not ported, leaves the work to Python", async () => {
  const deferred = harness();
  assert.equal(await runPorted(["select"], deferred.options), undefined);
  assert.deepEqual([deferred.log.loads, deferred.log.out], [1, ""]);
  for (const argv of [[], ["mcp"], ["hook", "probe"], ["constructor"], ["__proto__"]]) {
    const { log, options } = harness();
    assert.equal(await runPorted(argv, options), undefined, argv.join(" "));
    assert.deepEqual([log.reads, log.loads], [0, 0]);
  }
});

await test("valid prefixed commands outside the allowlist defer before config reads", async () => {
  for (const args of [
    "classify --size 1 --uncertainty 1 --deps 1 --consequences 1 --verification 1 --coordination 1 --idempotency-key k".split(
      " ",
    ),
    ...["surface", "severity", "policy"].map((name) => [name, "--idempotency-key", "k"]),
    ["select", "--implementer", "m", "--ref", "#7"],
    ["select", "--implementer", "m", "--ref", "other/x#7", "--idempotency-key", "k"],
    ["log", "--event", "friction"],
    ["followups"],
    ["board", "--nudge"],
  ]) {
    const argv = ["--harness=demo", ...args];
    for (const allowPython of [true, false]) {
      const { log, options } = harness({ allowPython });
      assert.equal(await runPorted(argv, options), allowPython ? undefined : 1);
      assert.deepEqual([log.reads, log.loads, log.out], [0, 0, ""]);
    }
  }
});

await test("the default engine, a python pin and bad settings never load a handler", async () => {
  const cases: Record<string, Partial<WireOptions>> = {
    "no assets file": { read: () => undefined },
    "empty assets file": { read: assets("") },
    "engine python": { read: engine("python") },
    "python pin beats AO_ENGINE=ts": { read: engine("python"), env: { ...env, AO_ENGINE: "ts" } },
    "unknown engine": { read: engine("turbo") },
    "bad AO_ENGINE": { env: { ...env, AO_ENGINE: "turbo" } },
    "unreadable assets": {
      read: () => {
        throw new Error("denied");
      },
    },
    "assets nested too deeply to parse": { read: assets("[".repeat(6000)) },
    "assets nested as mappings 2,500 levels deep": {
      read: assets(Array.from({ length: 2500 }, (_, level) => `${" ".repeat(level)}k:\n`).join("")),
    },
    "assets that are not a mapping": { read: assets("- a\n- b\n") },
    "no home and no assets path": { env: { PATH: "" } },
  };
  for (const [name, over] of Object.entries(cases)) {
    const { log, options } = harness(over);
    assert.equal(await runPorted(["classify"], options), undefined, name);
    assert.equal(log.loads, 0, name);
  }
});

await test("probe requires the caller assets path before selecting an engine", async (t) => {
  for (const allowPython of [true, false]) {
    await t.test(allowPython ? "Python fallback" : "TypeScript-only", async () => {
      const { log, options } = harness({ allowPython, defaultEngine: "ts", env: { PATH: "" } });
      const result = await runPorted(["probe", "--capabilities"], options);
      assert.equal(result, allowPython ? undefined : 1);
      assert.deepEqual([log.reads, log.loads, log.out], [0, 0, ""]);
    });
  }
});

await test("TypeScript-only probe checks the pins in its explicit assets when HOME is missing", async () => {
  const reads: string[] = [];
  const { log, options } = harness({
    allowPython: false,
    defaultEngine: "ts",
    env: { PATH: "" },
    read: (path) => {
      reads.push(path);
      return engine("python")();
    },
  });
  const argv = ["probe", "--capabilities", "--assets", "other.yaml", "--ass=pinned.yaml"];
  assert.equal(await runPorted(argv, options), 1);
  assert.deepEqual(reads, ["/work/pinned.yaml"]);
  assert.equal(log.loads, 0);
});

await test("AO_ENGINE opts in without an assets file, and a lossy argument is left to the bridge", async () => {
  const optIn = harness({
    read: () => undefined,
    env: { ...env, AO_ENGINE: "hybrid", AO_ENGINE_RECORD: "0" },
  });
  const proven = new Set(["classify"]);
  assert.equal(await runPorted(["classify"], { ...optIn.options, proven }), 3);
  const lossy = harness();
  assert.equal(await runPorted(["classify", "\uFFFD"], lossy.options), undefined);
  assert.equal(lossy.log.loads, 0);
});

await test("the assets reach the router as plain objects that keep every key, __proto__ included", async () => {
  const { log, options } = harness({
    read: assets(
      "preferences:\n  runtime:\n    engine: ts\n    __proto__: x\n    list:\n      - a\n",
    ),
  });
  assert.equal(await runPorted(["classify"], options), 3);
  const [, , ctx] = log.ctx[0] as [string, string[], { route: { assets: unknown } }];
  const value = ctx.route.assets as { preferences: { runtime: Record<string, unknown> } };
  const runtime = value.preferences.runtime;
  assert.deepEqual(Object.keys(runtime), ["engine", "__proto__", "list"]);
  assert.equal(Object.hasOwn(runtime, "__proto__"), true);
  assert.deepEqual(runtime.list, ["a"]);
  assert.ok(Object.getPrototypeOf(runtime) === Object.prototype);
});

await test("a followed command runs its hook under an opted-in engine; unported skips handlers, ported falls back on defer (L3, #617)", async () => {
  const calls: unknown[] = [];
  const hook: Follow = (argv, ctx) => {
    calls.push([argv, ctx.env, ctx.cwd, ctx.read("x")]);
    ctx.stderr("note\n");
    return Promise.resolve(argv.includes("--python-alone") ? undefined : 4);
  };
  const follow = new Map([
    ["review-follow", hook],
    ["review-round", hook],
  ]);
  // Unported followed command runs hook directly without loading handlers.
  const opted = harness({ follow });
  assert.equal(await runPorted(["review-follow", "--ref", "v1"], opted.options), 4);
  assert.equal(await runPorted(["review-follow", "--python-alone"], opted.options), undefined);
  const settings = enc.encode("preferences:\n  runtime:\n    engine: ts\n");
  assert.deepEqual(calls, [
    [["--ref", "v1"], env, "/work", settings],
    [["--python-alone"], env, "/work", settings],
  ]);
  assert.deepEqual([opted.log.loads, opted.log.out, opted.log.err], [0, "", "note\nnote\n"]);
  // Ported followed command (`review-round`) tries handler first and falls back to hook on defer.
  const portedDefer = harness({ follow });
  assert.equal(await runPorted(["review-round", "--ref", "v1"], portedDefer.options), 4);
  assert.deepEqual([portedDefer.log.loads, calls.length], [1, 3]);
  // When the ported handler answers, follow is never called.
  const portedHandled = harness({
    follow,
    load: () =>
      Promise.resolve(() => ({ status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" })),
  });
  assert.equal(await runPorted(["review-round", "--ref", "v1"], portedHandled.options), 0);
  assert.deepEqual([portedHandled.log.out, calls.length], ["ok\n", 3]);
  // Check #67 (#1996 merge): beforeRun's rewritten runArgv and pythonPrefix reach deferred follow.
  const bridgedFollow: [readonly string[], readonly string[] | undefined][] = [];
  const portedBridged = harness({
    follow: new Map([
      [
        "review-round",
        (argv, _ctx, py) => {
          bridgedFollow.push([argv, py]);
          return Promise.resolve(5);
        },
      ],
    ]),
    beforeRun: () => ({
      status: "run",
      argv: ["review-round", "--ref", "v2"],
      pythonPrefix: ["--bridge-flag"],
    }),
  });
  assert.equal(await runPorted(["review-round", "--ref", "v1"], portedBridged.options), 5);
  assert.deepEqual(bridgedFollow, [[["--ref", "v2"], ["--bridge-flag"]]]);
  // The default engine, a lossy argument and another command never reach the hook.
  for (const [argv, over] of [
    [["review-follow"], { read: () => undefined }],
    [["review-follow", "\uFFFD"], {}],
    [["review-cap"], {}],
  ] as const) {
    const { log, options } = harness({ ...over, follow });
    assert.equal(await runPorted(argv, options), undefined, argv.join(" "));
    assert.deepEqual([log.loads, calls.length], [0, 3], argv.join(" "));
  }
  // Without the hook (the native binary), an unported followed command stays Python's without reading assets.
  const native = harness();
  assert.equal(await runPorted(["review-follow", "--ref", "v1"], native.options), undefined);
  assert.equal(native.log.reads, 0);
});

await test("hybrid leaves a form of a later stage, followed commands included, to Python", async () => {
  const hybrid = { ...env, AO_ENGINE: "hybrid", AO_ENGINE_RECORD: "0" };
  const follow = new Map([["review-round", () => Promise.resolve(4)]]);
  for (const argv of [["operator-turn", "acquire"], ["review-round"]]) {
    const { log, options } = harness({ env: hybrid, read: () => undefined, follow });
    assert.equal(await runPorted(argv, options), undefined, argv.join(" "));
    assert.equal(log.loads, 0, argv.join(" "));
  }
});

await test("_AO_RELEASED=1 answers proven check without comparison, while explicit hybrid keeps comparison", async () => {
  const checkDispatch: Dispatch = () => ({
    status: "handled",
    exitCode: 0,
    stdout: "ok: engine\n",
    stderr: "",
  });
  let pythonRuns = 0;
  const python = () => {
    pythonRuns += 1;
    return { code: 0, stdout: Buffer.from("ok: engine\n"), stderr: Buffer.from("") };
  };
  const stateEnv = { ...env, XDG_STATE_HOME: "/nonexistent" };

  const ordinary = harness({
    read: () => undefined,
    env: { ...stateEnv, _AO_RELEASED: "1" },
    load: () => Promise.resolve(checkDispatch),
    python,
    random: () => 0,
  });
  for (const argv of [
    ["check"],
    ["item", "p.md", "a"],
    ["log", "--event", "select"],
    ["dispatch-check", "--help"],
  ]) {
    assert.equal(await runPorted(argv, ordinary.options), 0, argv.join(" "));
  }
  assert.deepEqual([ordinary.log.out, pythonRuns], ["ok: engine\n".repeat(4), 0]);

  const older = harness({
    read: () => undefined,
    env: { ...stateEnv, _AO_RELEASED: "1" },
    load: () => Promise.resolve(checkDispatch),
    proven: new Set(),
    python,
    random: () => 0,
  });
  assert.equal(await runPorted(["check"], older.options), undefined);
  assert.deepEqual([older.log.loads, pythonRuns], [0, 0]);

  const pinnedHybrid = harness({
    read: engine("hybrid"),
    env: { ...stateEnv, _AO_RELEASED: "1", AO_ENGINE_SHADOW: "1" },
    load: () => Promise.resolve(checkDispatch),
    python,
    random: () => 0,
  });
  assert.equal(await runPorted(["check"], pinnedHybrid.options), 0);
  // `check` is not compared: TypeScript adds retirement warnings Python lacks.
  assert.deepEqual([pinnedHybrid.log.out, pythonRuns], ["ok: engine\n", 0]);

  const envHybrid = harness({
    read: () => undefined,
    env: { ...stateEnv, AO_ENGINE: "hybrid", _AO_RELEASED: "1", AO_ENGINE_SHADOW: "1" },
    load: () => Promise.resolve(checkDispatch),
    python,
    random: () => 0,
  });
  assert.equal(await runPorted(["check"], envHybrid.options), 0);
  assert.deepEqual([envHybrid.log.out, pythonRuns], ["ok: engine\n", 0]);

  for (const over of [
    { read: engine("python"), env: { ...stateEnv, _AO_RELEASED: "1" } },
    { read: () => undefined, env: { ...stateEnv, AO_ENGINE: "python", _AO_RELEASED: "1" } },
  ]) {
    const blocked = harness({ ...over, load: () => Promise.resolve(checkDispatch), python });
    assert.equal(await runPorted(["check"], blocked.options), undefined);
    assert.equal(blocked.log.loads, 0);
  }
});

const cutover = {
  defaultEngine: "ts",
  allowPython: false,
  lastPython: { tag: "v0.0.0-fixture", migrationReference: "references/no-python.md" },
} as const;

await test("router encoding admission precedes asset reads, handlers, shadow sampling and hooks", async () => {
  const follow: Follow = () => assert.fail("follow hook ran");
  for (const vars of [
    { LANG: "en_US.ISO-8859-1" },
    { LANG: "C", PYTHONUTF8: "0" },
    { LANG: "C.UTF-8", PYTHONIOENCODING: "latin-1" },
  ]) {
    for (const [AO_ENGINE, over] of [
      [undefined, {}],
      ["ts", {}],
      ["hybrid", {}],
      [undefined, cutover],
    ] as const) {
      for (const argv of [
        ["severity", "--help"],
        ["policy", "--help"],
        ["classify"],
        ["review-round"],
      ]) {
        const { log, options } = harness({
          ...over,
          env: { ...env, AO_ENGINE, ...vars },
          follow: new Map([["review-round", follow]]),
          beforeRun: () => assert.fail("bridge hook ran"),
          python: () => assert.fail("shadow comparison ran"),
          random: () => assert.fail("shadow sampling ran"),
        });
        const standalone = options.allowPython === false;
        assert.equal(await runPorted(argv, options), standalone ? 1 : undefined);
        assert.deepEqual(
          [log.reads, log.loads, log.out, log.err],
          [0, 0, "", standalone ? "error: Python output is not UTF-8\n" : ""],
        );
      }
    }
  }
});

await test("Python bridge preparation leaves non-UTF-8 commands untouched", () => {
  const argv = ["select", "--role", "reviewer"];
  let reads = 0;
  const read = () => {
    reads++;
    return engine("hybrid")();
  };
  for (const vars of [{ AO_ENGINE: "hybrid", PYTHONUTF8: "0" }, { AO_ENGINE: "python" }]) {
    assert.deepEqual(prepareBridgeArgv(argv, { env: { ...env, LANG: "C", ...vars }, read }), {
      status: "run",
      argv,
    });
  }
  assert.equal(reads, 0);
});

await test("ordinary locales still read assets and answer through either router path", async () => {
  for (const LANG of ["C.UTF-8", "C", "POSIX"]) {
    for (const over of [{}, cutover]) {
      const { log, options } = harness({ ...over, env: { ...env, LANG } });
      assert.equal(await runPorted(["classify"], options), 3);
      assert.deepEqual([log.reads, log.loads, log.out, log.err], [1, 1, "out\n", "err\n"]);
    }
  }
});

await test("AO_ENGINE=python bypasses the slice router even with TypeScript assets", async () => {
  for (const LANG of ["C.UTF-8", "en_US.ISO-8859-1"]) {
    const { log, options } = harness({ env: { ...env, LANG, AO_ENGINE: "python" } });
    assert.equal(await runPorted(["classify"], options), undefined);
    assert.deepEqual([log.reads, log.loads, log.out, log.err], [0, 0, "", ""]);
  }
});

await test("TypeScript-only wiring handles absent assets and missing HOME", async () => {
  for (const over of [
    { read: () => undefined },
    { env: {}, read: () => assert.fail("no assets path") },
    { env: { AGENT_ORCHESTRATION_ASSETS: "/explicit" }, read: assets("") },
    { env: { ...env, AO_ENGINE: "hybrid" }, read: assets("") },
  ]) {
    const { log, options } = harness({ ...cutover, ...over });
    options.beforeRun = () => assert.fail("bridge hook ran");
    options.python = () => assert.fail("shadow ran");
    options.random = () => assert.fail("sampling ran");
    assert.equal(await runPorted(["classify"], options), 3);
    assert.equal(log.loads, 1);
  }
});

await test("the Node dispatcher can classify from empty assets with HOME unset", async () => {
  let stdout = "";
  const argv = [
    "size",
    "uncertainty",
    "deps",
    "consequences",
    "verification",
    "coordination",
  ].flatMap((key) => [`--${key}`, "0"]);
  const code = await runNodePorted(["classify", ...argv], {
    ...cutover,
    env: {},
    read: () => assert.fail("no assets path"),
    stdout: (text) => (stdout += text),
    stderr: (text) => assert.fail(text),
  });
  assert.equal(code, 0);
  assert.ok(stdout.includes("action:"));
});

await test("TypeScript-only wiring prints the asset error directly", async () => {
  const cases = [
    { read: assets("- a\n"), expected: "expected a top-level mapping" },
    { read: assets("{a: 1\n"), expected: "expected a top-level mapping" },
    {
      read: () => {
        throw new Error("denied");
      },
      expected: "restore read access",
    },
  ];
  for (const { read, expected } of cases) {
    const { log, options } = harness({ ...cutover, read });
    assert.equal(await runPorted(["classify"], options), 1);
    assert.ok(log.err.includes(expected), log.err);
    assert.equal(log.loads, 0);
  }
});

await test("TypeScript-only wiring refuses each explicit Python pin with one migration action", async () => {
  const cases = [
    { env: { AO_ENGINE: "python" }, read: () => assert.fail("read despite env pin") },
    { read: engine("python"), env: { ...env, AO_ENGINE: "ts" } },
    { read: assets("preferences: {runtime: {slice_overrides: {classify: python}}}") },
  ];
  for (const over of cases) {
    const { log, options } = harness({ ...cutover, ...over });
    assert.equal(await runPorted(["classify"], options), 1);
    assert.equal(log.loads, 0);
    const actions = log.err.split("\n").filter((line) => line.startsWith("action:"));
    assert.equal(actions.length, 1);
    assert.equal(
      actions[0],
      "action: install the last Python release with npx skills add " +
        "swarm-ax/agent-orchestration@v0.0.0-fixture or see references/no-python.md",
    );
  }
});

await test("TypeScript-only wiring refuses unavailable forms without following Python", async () => {
  const follow: Follow = () => assert.fail("Python follow ran");
  const { log, options } = harness({
    ...cutover,
    read: assets(""),
    follow: new Map([["select", follow]]),
  });
  assert.equal(await runPorted(["select"], options), 1);
  assert.ok(log.err.includes("test"), log.err);
  assert.equal(await runPorted(["unknown"], options), 1);
  assert.equal(await runPorted([], options), 1);
  assert.equal(await runPorted(["classify", "\uFFFD"], options), 1);
  assert.equal(await runPorted(["classify"], { ...options, native: false }), 1);
  assert.equal(log.loads, 1);
});

await test("runPorted passes the invoked command to load() and slice lists partition ported commands", async () => {
  const loaded: (string | undefined)[] = [];
  const { options } = harness({
    load: (command) => {
      loaded.push(command);
      return Promise.resolve(() => ({ status: "handled", exitCode: 0, stdout: "", stderr: "" }));
    },
  });
  assert.equal(await runPorted(["classify"], options), 0);
  assert.equal(await runPorted(["scope"], options), 0);
  assert.equal(await runPorted(["check"], options), 0);
  assert.deepEqual(loaded, ["classify", "scope", "check"]);

  const slices = [SLICE_A_COMMANDS, SLICE_B_COMMANDS, SLICE_C_COMMANDS];
  const combined = slices.flat();
  assert.equal(new Set(combined).size, combined.length, "slice command sets must be disjoint");
  const expected = PORTED_COMMANDS.filter((name) => name !== "hook probe").toSorted();
  assert.deepEqual([...combined].toSorted(), expected);
});

await test("an override left for the removed worktrees command is warned about once", async () => {
  const text =
    "preferences:\n  runtime:\n    engine: ts\n    slice_overrides:\n      worktrees: node\n";
  const { log, options } = harness({ read: assets(text) });
  assert.equal(await runPorted(["classify", "--size", "1"], options), 3);
  const warning =
    "warning: remove preferences.runtime.slice_overrides['worktrees'] (invalid entry)\n";
  assert.equal(log.err, warning + "err\n");
});
