import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { dispatchSliceC } from "../../slice-router/entry.ts";
import { probeCaller } from "./probe-paths.ts";
import { runProbeCommand } from "./probe.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-31T10:00:00+00:00";
const MANUAL = "version: 1\nproviders:\n  - id: manual\n";
const CODEX = "version: 1\nproviders:\n  - id: codex\n";
const SESSION = JSON.stringify({
  timestamp: NOW,
  payload: {
    type: "token_count",
    rate_limits: {
      primary: { used_percent: 92, window_minutes: 300, resets_at: "2026-12-31T13:00:00Z" },
    },
  },
});

// Route | Answer | Defer | Forbidden
// Untargeted | saved through caller cwd | relative cwd | inspect the daemon's checkout
// Live or --init | raw assets, lexical default sidecars | unsafe raw write target | edit the lexical twin
// Explicit ledger | raw parent and matching history lock | unsafe/raced target | append to the lexical twin
// --capabilities | evidence beside lexical assets | unsafe assets or ledger | sample live providers
// Account settings | resolved HOME or independent overrides | unknown required account | inspect another account
// Unsaved | genuinely absent raw path | init through missing parent traversal | create assets or a lock
// Help and syntax | parser result | existing unsupported argv | inspect any caller path

function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "ao-probe-caller-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["work", "home", "tmp", "remote/sub"])
    fs.mkdirSync(join(root, dir), { recursive: true });
  fs.symlinkSync("../remote/sub", join(root, "work/jump"));
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, body, { mode: 0o600 });
  }
  return {
    root,
    cwd: join(root, "work"),
    env: {
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      PATH: "/usr/bin:/bin",
      AO_ENGINE: "ts",
      AO_HOST_ID: "fixture",
      AO_LEDGER_CACHE: "0",
      AO_NATIVE: "0",
      AO_OFFLINE: "1",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
      T3CODE_THREAD_ID: "fixture",
    } as NodeJS.ProcessEnv,
  };
}

type Fixture = ReturnType<typeof fixture>;

const clean = (body: string, { root }: Fixture) => body.replaceAll(root, "<box>");

function tree(f: Fixture) {
  return fs
    .readdirSync(f.root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(f.root, name);
      const stat = fs.lstatSync(path);
      const content = stat.isSymbolicLink()
        ? fs.readlinkSync(path)
        : stat.isFile()
          ? name.endsWith(".sqlite")
            ? "<lock>"
            : fs
                .readFileSync(path, "utf8")
                .replace(/"idempotency_key":\s*"[a-f0-9]{32}"/gu, '"idempotency_key": "<key>"')
          : "<dir>";
      return [name, clean(content, f)];
    });
}

function native(input: Fixture, argv: string[]) {
  return dispatchSliceC("probe", [...argv, "--now", NOW], {
    cwd: input.cwd,
    route: { nativeAvailable: false, nodeAvailable: true, env: input.env, assets: {} },
  });
}

function compare(setup: () => Fixture, argv: string[], exitCode: number) {
  const py = setup();
  const ts = setup();
  const expected = spawnSync("python3", ["-B", ORCH, "probe", ...argv, "--now", NOW], {
    cwd: py.cwd,
    env: { ...py.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.ifError(expected.error);
  assert.equal(expected.status, exitCode, expected.stderr + expected.stdout);
  const actual = native(ts, argv);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, clean(actual.stdout, ts), clean(actual.stderr, ts)],
    [expected.status, clean(expected.stdout, py), clean(expected.stderr, py)],
  );
  assert.deepEqual(tree(ts), tree(py));
  return { ts, actual };
}

void test("untargeted probe uses the supplied absolute cwd", (t) => {
  compare(() => fixture(t, { "work/assets.yaml": MANUAL }), ["--assets", "assets.yaml"], 0);
});

void test("explicit assets and account homes can run when HOME is absent", (t) => {
  compare(
    () => {
      const f = fixture(t, { "work/assets.yaml": MANUAL });
      delete f.env.HOME;
      f.env.CODEX_HOME = "../fake-codex";
      f.env.CLAUDE_CONFIG_DIR = "../fake-claude";
      return f;
    },
    ["--assets", "assets.yaml"],
    0,
  );
});

for (const explicitLedger of [false, true]) {
  void test(`assets and sessions follow symlinks before parents with ${explicitLedger ? "an explicit" : "the default"} ledger`, (t) => {
    const path = "jump/../cfg/assets.yaml";
    const flags = ["--assets", path, "--provider", "codex"];
    if (explicitLedger) flags.push("--ledger", "jump/../cfg/ledger.jsonl");
    const { ts, actual } = compare(
      () => {
        const f = fixture(t, {
          "work/cfg/assets.yaml": MANUAL,
          "remote/cfg/assets.yaml": CODEX,
          "remote/account/sessions/2026/12/31/rollout-one.jsonl": SESSION + "\n",
        });
        f.env.CODEX_HOME = "jump/../account";
        return f;
      },
      flags,
      3,
    );
    assert.ok(actual.stdout.includes("codex"));
    assert.equal(fs.readFileSync(join(ts.cwd, "cfg/assets.yaml"), "utf8"), MANUAL);
    assert.ok(
      fs.existsSync(
        join(ts.root, explicitLedger ? "remote/cfg/ledger.jsonl" : "work/cfg/ledger.jsonl"),
      ),
    );
  });
}

void test("ordinary absence keeps the original spelling and leaves the lexical twin alone", (t) => {
  for (const path of ["missing/../assets.yaml", "assets.yaml/"]) {
    const { actual } = compare(
      () => fixture(t, { "work/assets.yaml": MANUAL }),
      ["--assets", path],
      0,
    );
    assert.ok(actual.stdout.includes(`no assets file at ${path}:`));
  }
});

void test("explicit account identity and HOME keep their separate meaning for tilde", (t) => {
  const f = fixture(t);
  const env: NodeJS.ProcessEnv = { HOME: "../home/", USER: "other" };
  const identity = { kind: "known", name: "test-account", home: join(f.root, "login") } as const;
  const caller = probeCaller(f.cwd, env, identity);
  env.HOME = "/changed";
  assert.deepEqual(caller.userPath("~/jump/../settings"), {
    shown: "../home/jump/../settings",
    raw: f.cwd + "/../home/jump/../settings",
    lexical: join(f.root, "home/settings"),
  });
  assert.equal(caller.userPath("~test-account/settings").raw, join(identity.home, "settings"));
  assert.throws(() => caller.userPath("~other/settings"), {
    message: "probe home needs caller account resolution",
  });
  assert.equal(probeCaller(f.cwd, {}, identity).userPath("~").raw, identity.home);
  assert.equal(probeCaller(f.cwd, { HOME: "" }, identity).userPath("~/settings").raw, "/settings");
});

void test("unknown home, a directory and a masked init defer before a lock or sample", (t) => {
  const f = fixture(t, { "work/assets.yaml": CODEX });
  const fakes = { codex: () => assert.fail("sampler ran before admission") };
  const before = tree(f);
  for (const [path, account] of [
    ["assets.yaml", "~ao-p3-unknown/account"],
    ["jump/..", "fake"],
    ["missing/../assets.yaml", "fake"],
  ] as const) {
    const env = { ...f.env, CODEX_HOME: account };
    const actual = runProbeCommand(["--assets", path, "--init", "--now", NOW], {
      cwd: f.cwd,
      env,
      samplers: fakes,
    });
    assert.equal(actual.status, "defer");
    assert.deepEqual(tree(f), before);
  }
});
