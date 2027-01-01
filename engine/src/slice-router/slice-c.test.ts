import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runSnapshot } from "../commands/board/entry.ts";
import { runOpsCommand } from "../commands/ops/entry.ts";
import { runPlansReopen, runPlansResume } from "../commands/plans/entry.ts";
import { runRetroUpstream } from "../commands/retro/entry.ts";
import {
  PORTED_COMMANDS,
  SLICE_A_COMMANDS,
  SLICE_C_COMMANDS,
  dispatchSliceC,
  routeCommands,
  type RouteContext,
  type SliceCCommand,
  type SliceCContext,
} from "./entry.ts";

const settings = (runtime: Record<string, unknown>): unknown => ({ preferences: { runtime } });
const route = (over: Partial<RouteContext> = {}): RouteContext => ({
  assets: settings({ engine: "ts" }),
  env: { HOME: "/nonexistent-home", PATH: process.env.PATH },
  nativeAvailable: true,
  nodeAvailable: true,
  ...over,
});
const PLANS = ["plan", "item", "decide", "pause", "resume"];
const MORE = ["plan-check", "ledger-check", "history", "board", "retro-check", "usage", "check"];
const ARGV: Record<SliceCCommand, string[]> = {
  plan: ["reopen", "gone"],
  item: ["gone", "a"],
  decide: ["gone", "a", "--reject"],
  pause: ["--plan", "gone.md", "--reason", "x"],
  resume: ["--plan", "gone.md"],
  "plan-check": ["gone.md"],
  log: ["--event", "friction"],
  history: [],
  report: [],
  "ledger-check": [],
  handback: ["--ref", "x", "--query", "summary"],
  digest: ["--from", "t3"],
  board: [],
  tick: ["none.json"],
  snapshot: [],
  "retro-check": [],
  backlog: [],
  usage: ["--from", "manual"],
  check: ["--available", "@missing.json"],
  "prod-check": ["--target", "host-a"],
  "operator-turn": ["status", "--resource", "ci"],
  status: ["alpha", "low", "--now", "2026-01-02T01:02:03+00:00"],
  exhaust: ["alpha", "limit"],
  failure: ["boom", "--ref", "x"],
  followups: [],
  probe: ["--capabilities"],
  "land-check": ["--ref", "item-7", "--risk", "low"],
};

type Ctx = (over?: Partial<SliceCContext>) => SliceCContext;

/** A throwaway working directory that also serves as HOME and assets directory. */
function withSandbox(run: (dir: string, ctx: Ctx) => void) {
  const dir = mkdtempSync(join(tmpdir(), "slice-c-"));
  try {
    const env = { HOME: dir, PATH: process.env.PATH, AGENT_ORCHESTRATION_ASSETS: `${dir}/a.yaml` };
    run(dir, (over = {}) => ({ route: route({ env }), cwd: dir, ...over }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Exec = NonNullable<SliceCContext["exec"]>;
const exits =
  (code: number, stdout = "", seen?: string[]): Exec =>
  (): ReturnType<Exec> => {
    seen?.push("git");
    return { kind: "exit", status: code, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
  };

/** A context whose `skillVersion` records every read: the ledger wrapper reads it once per run. */
function counted(base: SliceCContext, reads: string[], version = "1.2.3"): SliceCContext {
  return {
    ...base,
    get skillVersion(): string {
      reads.push("read");
      return version;
    },
  };
}

void test("the 28 Slice C commands are unique, ported and disjoint from Slice A", () => {
  assert.equal(SLICE_C_COMMANDS.length, 27);
  assert.equal(new Set(SLICE_C_COMMANDS).size, 27);
  for (const command of SLICE_C_COMMANDS) {
    assert.ok(PORTED_COMMANDS.includes(command), command);
    assert.ok(!(SLICE_A_COMMANDS as readonly string[]).includes(command), command);
  }
});

const landArgs = ["--ref", "item-7", "--risk", "low"];
const invalidAssets = { status: "defer", reason: "assets could not be parsed" };

void test("land-check rejects a repeated command name like argparse", () => {
  withSandbox((_, ctx) => {
    assert.deepEqual(dispatchSliceC("land-check", ["land-check", ...landArgs], ctx()), {
      status: "handled",
      exitCode: 2,
      stdout: "",
      stderr:
        "usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: land-check\n",
    });
  });
});

void test("land-check uses the context assets path over the environment", () => {
  withSandbox((dir, ctx) => {
    const assetsPath = join(dir, "bad.yaml");
    writeFileSync(assetsPath, "[]");
    const context = ctx({ assetsPath });
    assert.deepEqual(dispatchSliceC("land-check", landArgs, context), invalidAssets);
    assert.equal(context.route.env.AGENT_ORCHESTRATION_ASSETS, join(dir, "a.yaml"));
  });
});

void test("land-check --assets takes priority over the context path", () => {
  withSandbox((dir, ctx) => {
    writeFileSync(join(dir, "bad.yaml"), "[]");
    const args = [...landArgs, "--assets", "bad.yaml"];
    assert.deepEqual(
      dispatchSliceC("land-check", args, ctx({ assetsPath: join(dir, "other.yaml") })),
      invalidAssets,
    );
  });
});

void test("land-check resolves default assets under the context home", () => {
  withSandbox((dir, ctx) => {
    const home = join(dir, "home");
    const config = join(home, ".config/agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "[]");
    const context = ctx({ home, route: route({ env: { HOME: dir, PATH: "" } }) });
    assert.deepEqual(dispatchSliceC("land-check", landArgs, context), invalidAssets);
    assert.equal(context.route.env.HOME, dir);
  });
});

void test("land-check defers tilde paths when the dispatch context has no home", () => {
  withSandbox((dir, ctx) => {
    const env = { AGENT_ORCHESTRATION_ASSETS: join(dir, "a.yaml"), PATH: "" };
    const context = ctx({ route: route({ env }) });
    assert.deepEqual(dispatchSliceC("land-check", [...landArgs, "--repo", "~/work"], context), {
      status: "defer",
      reason: "expanduser needs argparse",
    });
  });
});

void test("status resolves a relative --assets path from the dispatch cwd", () => {
  withSandbox((dir, ctx) => {
    const working = join(dir, "work");
    mkdirSync(working);
    const previous = process.cwd();
    try {
      process.chdir(dir);
      const result = dispatchSliceC(
        "status",
        [...ARGV.status, "--assets", "status.yaml"],
        ctx({ cwd: working }),
      );
      assert.equal(result.status, "handled");
      assert.equal(existsSync(join(dir, "status.yaml")), false, "wrote into the process cwd");
      assert.ok(readFileSync(join(working, "status.yaml"), "utf8").includes("status: low"));
    } finally {
      process.chdir(previous);
    }
  });
});

void test("the default python engine routes every command to the bridge and runs no handler", () => {
  const names = [...SLICE_C_COMMANDS];
  const bridged = routeCommands(names, route({ assets: {} })).routes;
  assert.deepEqual(
    names.map((name) => bridged[name]?.runtime),
    names.map(() => "python-bridge"),
  );
  withSandbox((_, ctx) => {
    for (const command of SLICE_C_COMMANDS) {
      const seen: string[] = [];
      const poisoned = counted(
        ctx({ route: route({ assets: {} }), exec: exits(0, "", seen) }),
        seen,
      );
      const result = dispatchSliceC(command, ARGV[command], poisoned);
      assert.deepEqual(result, { status: "defer", reason: "runtime engine python" }, command);
      assert.deepEqual(seen, [], `${command} ran a handler or git`);
    }
  });
});

void test("engine ts and hybrid route all commands native, node without native", () => {
  const names = [...SLICE_C_COMMANDS];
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

void test("prototype keys, unknown and foreign commands defer", () => {
  const keys = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];
  withSandbox((_, ctx) => {
    for (const key of keys) {
      const unported = { status: "defer", reason: "command not ported" };
      assert.deepEqual(dispatchSliceC(key, [], ctx()), unported, key);
      // Even a registry that lists the name never reaches an inherited property.
      const listed = ctx({ route: route({ registry: keys }) });
      const foreign = { status: "defer", reason: "not a Slice C command" };
      assert.deepEqual(dispatchSliceC(key, [], listed), foreign, key);
    }
    assert.deepEqual(dispatchSliceC("unknown", [], ctx()), {
      status: "defer",
      reason: "command not ported",
    });
    assert.deepEqual(dispatchSliceC("classify", ["--help"], ctx()), {
      status: "defer",
      reason: "not a Slice C command",
    });
  });
});

void test("an unresolved home defers commands that need it without running git", () => {
  withSandbox((dir) => {
    for (const command of SLICE_C_COMMANDS) {
      const seen: string[] = [];
      const bare: SliceCContext = { route: route({ env: {} }), cwd: dir, exec: exits(0, "", seen) };
      const result = dispatchSliceC(command, ARGV[command], counted(bare, seen));
      const reason =
        command === "probe"
          ? "probe home needs caller account resolution"
          : "home directory unknown";
      assert.deepEqual(result, { status: "defer", reason }, command);
      assert.deepEqual(seen, [], command);
    }
  });
});

void test("the checkout root is resolved for the plan commands only, and fails closed", () => {
  withSandbox((dir, ctx) => {
    for (const command of PLANS) {
      for (const code of [127, 124]) {
        const result = dispatchSliceC(
          command,
          ARGV[command as SliceCCommand],
          ctx({ exec: exits(code) }),
        );
        assert.deepEqual(result, {
          status: "defer",
          reason: "git unavailable for the checkout root",
        });
      }
      const given = ctx({ repoRoot: dir, exec: exits(127) });
      assert.equal(
        dispatchSliceC(command, ARGV[command as SliceCCommand], given).status,
        "handled",
      );
    }
    const spawned: string[] = [];
    for (const command of MORE)
      dispatchSliceC(
        command,
        ARGV[command as SliceCCommand],
        ctx({ exec: exits(127, "", spawned) }),
      );
    assert.deepEqual(spawned, [], "only the plan commands ask git for the checkout root");
    const outside = ctx({ exec: exits(128, "", spawned) });
    assert.equal(dispatchSliceC("pause", ARGV.pause, outside).status, "handled");
    assert.deepEqual(spawned, ["git"], "one git call per dispatch");
  });
});

void test("a throwing handler or context defers and is never turned into a result", () => {
  withSandbox((_, ctx) => {
    const boom = new Error("boom");
    const throwing = ctx({
      exec: () => {
        throw boom;
      },
    });
    assert.deepEqual(dispatchSliceC("pause", ARGV.pause, throwing), {
      status: "defer",
      reason: "handler failed: boom",
    });
    const version = {
      ...ctx(),
      get skillVersion(): string {
        throw boom;
      },
    };
    assert.deepEqual(dispatchSliceC("history", [], version), {
      status: "defer",
      reason: "handler failed: boom",
    });
  });
});

void test("a handled exit code passes through intact and runs exactly one handler", () => {
  withSandbox((dir, ctx) => {
    const env = ctx().route.env;
    const assetsPath = `${dir}/a.yaml`;
    const plans = { cwd: dir, assetsPath, home: dir, repoRoot: dir, env };
    const direct = {
      plan: runPlansReopen(ARGV.plan, plans),
      resume: runPlansResume(ARGV.resume, plans),
      snapshot: runSnapshot([], { cwd: dir, assetsPath, home: dir }),
      retro: runRetroUpstream("retro-check", [], { cwd: dir, assetsPath, env }),
      check: runOpsCommand("check", ARGV.check, { cwd: dir, env }),
    };
    const reads: string[] = [];
    const logged = {
      status: "handled",
      exitCode: 1,
      stdout:
        "error: friction requires --ref, --note\naction: rerun log --event friction with --ref, --note\n",
      stderr: "",
    };
    const got = {
      plan: dispatchSliceC("plan", ARGV.plan, ctx()),
      resume: dispatchSliceC("resume", ARGV.resume, ctx()),
      snapshot: dispatchSliceC("snapshot", [], ctx()),
      retro: dispatchSliceC("retro-check", [], ctx()),
      check: dispatchSliceC("check", ARGV.check, ctx()),
      log: dispatchSliceC("log", ARGV.log, counted(ctx(), reads)),
    };
    assert.deepEqual({ ...got, log: undefined }, { ...direct, log: undefined });
    assert.deepEqual(got.log, logged);
    assert.deepEqual(reads, ["read"], "the ledger handler ran once");
    const codes = Object.values(got).map((one) => (one.status === "handled" ? one.exitCode : -1));
    assert.deepEqual(codes, [1, 1, 2, 2, 1, 1]);
  });
});

void test("the home override reaches the plan output; HOME is the default", () => {
  withSandbox((_, ctx) => {
    const shown = (home: string | undefined) => {
      const over = home === undefined ? {} : { home };
      const result = dispatchSliceC("plan-check", ["gone.md"], ctx(over));
      return result.status === "handled" ? result.stdout.split("\n")[0] : result;
    };
    assert.equal(shown(undefined), "error: plan file ~/gone.md is not readable");
    assert.equal(shown("/elsewhere"), "error: plan file gone.md is not readable");
  });
});

void test("ledger rows carry the given skill version, else the checkout's SKILL.md version", () => {
  withSandbox((dir, ctx) => {
    const state = join(dir, ".local/state/agent-orchestration");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n");
    const row = "--event select --repo r --complexity trivial --risk low --provider p --model m"
      .concat(" --effort low --role reviewer")
      .split(" ");
    const skill = new URL("../../../skills/agent-orchestration/SKILL.md", import.meta.url);
    const installed = readFileSync(skill, "utf8").split('\n  version: "')[1]?.split('"')[0];
    assert.equal(installed?.split(".").length, 3);
    for (const [given, version] of [
      ["9.8.7", "9.8.7"],
      [undefined, installed],
    ] as const) {
      rmSync(join(dir, "ledger.jsonl"), { force: true });
      const over = given === undefined ? {} : { skillVersion: given };
      const result = dispatchSliceC("log", row, ctx(over));
      assert.equal(result.status === "handled" ? result.exitCode : result, 0);
      const written = readFileSync(join(dir, "ledger.jsonl"), "utf8");
      assert.ok(written.includes(`"skill_version":"${version}"`), written);
    }
  });
});

void test("an explicit assets path reaches the ops handlers; a --assets flag still wins", () => {
  withSandbox((dir, ctx) => {
    const on = join(dir, "on.yaml");
    writeFileSync(on, "preferences:\n  ledger:\n    usage_enabled: true\n");
    writeFileSync(join(dir, "a.yaml"), "preferences:\n  ledger:\n    usage_enabled: false\n");
    const usage = (argv: string[], over: Partial<SliceCContext>) =>
      dispatchSliceC("usage", ["--from", "manual", ...argv], ctx(over));
    // route.env points at a.yaml (telemetry off); the explicit path says on, so the handler gets past
    // the telemetry check and handles the missing run identity.
    assert.deepEqual(usage([], { assetsPath: on }), {
      status: "handled",
      exitCode: 1,
      stdout:
        "action: pass --run-id and --role for a single run, --sessions for bulk Claude or Codex, or --input without --run-id for bulk T3\n",
      stderr: "",
    });
    assert.equal(usage([], {}).status, "handled");
    assert.equal(usage(["--assets", join(dir, "a.yaml")], { assetsPath: on }).status, "handled");
    // The caller's other variables survive, `TZ` unset stays unset.
    const env = {
      HOME: dir,
      PATH: process.env.PATH,
      TZ: undefined,
      AGENT_ORCHESTRATION_ASSETS: "",
    };
    const kept = dispatchSliceC("usage", ["--from", "manual"], {
      route: route({ env }),
      cwd: dir,
      assetsPath: on,
    });
    assert.equal(kept.status, "handled");
    assert.equal(kept.exitCode, 1);
  });
});

void test("operator-turn keeps its lease beside the explicit assets path", () => {
  withSandbox((dir, ctx) => {
    const other = join(dir, "other");
    mkdirSync(other);
    const argv = ["acquire", "--resource", "ci", "--owner", "o", "--operation", "x"];
    const result = dispatchSliceC(
      "operator-turn",
      argv,
      ctx({ assetsPath: join(other, "x.yaml") }),
    );
    assert.equal(result.status === "handled" ? result.exitCode : result, 0);
    assert.ok(readdirSync(join(other, "operator-turns")).some((name) => name.endsWith(".json")));
    assert.equal(existsSync(join(dir, "operator-turns")), false);
  });
});

const words = (text: string): string[] => text.split(" ");
const UPSTREAM = words(
  "--repo demo-app --claim c1 --target-repo maintainers/sample-skill " +
    "--upstream https://github.com/team/demo-app/issues/12",
);
const BOUND = [
  { event: "retro", phase: "start" },
  { event: "filing", ref: "group", issue: "#12" },
]
  .map((one) =>
    JSON.stringify({ repo: "demo-app", ts: "2026-12-21T10:00:00+00:00", claim: "c1", ...one }),
  )
  .join("\n")
  .concat("\n");

void test("retro-check --upstream gets TZ as given, unset and empty apart, and needs no PATH", () => {
  withSandbox((dir, ctx) => {
    writeFileSync(join(dir, "ledger.jsonl"), BOUND);
    const lock = join(dir, "ledger.jsonl.retro.lock.sqlite");
    const run = (over: Record<string, string | undefined>) => {
      const env = { ...ctx().route.env, ...over };
      return dispatchSliceC("retro-check", UPSTREAM, { route: route({ env }), cwd: dir });
    };
    const saved = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      const differs = { status: "defer", reason: "TZ differs" };
      assert.deepEqual(run({ TZ: "" }), differs);
      assert.deepEqual(run({ TZ: undefined }), differs);
      assert.equal(existsSync(lock), false, "a deferral writes nothing");
      assert.equal(run({ TZ: "UTC" }).status, "handled");
      delete process.env.TZ;
      assert.deepEqual(run({ TZ: "" }), differs);
      assert.equal(run({ TZ: undefined }).status, "handled");
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
    rmSync(lock);
    assert.equal(run({ TZ: undefined, PATH: undefined }).status, "handled");
    assert.equal(existsSync(lock), true, "the lock needs no helper on PATH");
  });
});

void test(
  "retro-check --upstream: a refusal after the first write is final, never a defer",
  {
    skip: process.getuid?.() === 0,
  },
  () => {
    withSandbox((dir, ctx) => {
      writeFileSync(join(dir, "ledger.jsonl"), BOUND);
      chmodSync(dir, 0o500);
      try {
        const result = dispatchSliceC(
          "retro-check",
          [...UPSTREAM, "--now", "2026-12-21T11:00:00+00:00"],
          ctx(),
        );
        assert.deepEqual(result, {
          status: "handled",
          exitCode: 1,
          stdout: "action: restore access to the retro ledger and rerun retro-check\n",
          stderr: "",
        });
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.equal(existsSync(join(dir, "ledger.jsonl.retro.lock.sqlite")), false);
      assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), BOUND);
    });
  },
);

void test("Slice C defers an unavailable route before writing a ledger row", () => {
  withSandbox((dir, ctx) => {
    const state = join(dir, ".local/state/agent-orchestration");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n");
    const row = (
      "--event select --repo r --complexity trivial --risk low --provider p --model m" +
      " --effort low --role reviewer"
    ).split(" ");
    const base = ctx({ skillVersion: "1.2.3" });
    const blocked = route({
      env: { ...base.route.env, AO_ENGINE: "python" },
      allowPython: false,
    });
    const result = dispatchSliceC("log", row, { ...base, route: blocked });
    const touched = existsSync(join(dir, "ledger.jsonl"));
    assert.deepEqual(
      [result, touched],
      [{ status: "defer", reason: "Python is unavailable in this release" }, false],
    );
    assert.equal(dispatchSliceC("log", row, base).status, "handled");
    assert.ok(existsSync(join(dir, "ledger.jsonl")));
  });
});
