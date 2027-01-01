import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { jsonl, quarantine } from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/entry.ts";
import { probeCaller } from "./probe-paths.ts";
import { runProbeCommand } from "./probe.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const PYTHON = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
const SAMPLE_KEY = pythonRegex('"idempotency_key":\\s*"[a-f0-9]{32}"', "g");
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
  for (const dir of ["work", "home", "tmp", "bin", "remote/sub"])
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
      PATH: join(root, "bin"),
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
            : fs.readFileSync(path, "utf8").replace(SAMPLE_KEY, '"idempotency_key": "<key>"')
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

function oracle(f: Fixture, argv: string[], exitCode: number) {
  const result = spawnSync(PYTHON, ["-I", "-B", ORCH, "probe", ...argv, "--now", NOW], {
    cwd: f.cwd,
    env: { ...f.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, exitCode, result.stderr + result.stdout);
  return result;
}

function compare(setup: () => Fixture, argv: string[], exitCode: number, useCli = false) {
  const py = setup();
  const ts = setup();
  const expected = oracle(py, argv, exitCode);
  const actual = useCli ? cli(ts, argv) : native(ts, argv);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, clean(actual.stdout, ts), clean(actual.stderr, ts)],
    [expected.status, clean(expected.stdout, py), clean(expected.stderr, py)],
  );
  assert.deepEqual(tree(ts), tree(py));
  return { ts, actual };
}

function cli(f: Fixture, argv: string[]) {
  const got = spawnSync(process.execPath, [CLI, "probe", ...argv, "--now", NOW], {
    cwd: f.cwd,
    env: { ...f.env, AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
  });
  assert.ifError(got.error);
  return {
    status: "handled" as const,
    exitCode: got.status,
    stdout: got.stdout,
    stderr: got.stderr,
  };
}

void test("untargeted probe uses the supplied absolute cwd", (t) => {
  compare(() => fixture(t, { "work/assets.yaml": MANUAL }), ["--assets", "assets.yaml"], 0);
});

void test("explicit assets and account homes can run when HOME is absent", (t) => {
  const setup = () => {
    const f = fixture(t, { "work/assets.yaml": MANUAL });
    delete f.env.HOME;
    f.env.CODEX_HOME = "../fake-codex";
    f.env.CLAUDE_CONFIG_DIR = "../fake-claude";
    return f;
  };
  compare(setup, ["--assets", "assets.yaml"], 0);
  compare(setup, ["--assets", "assets.yaml"], 0, true);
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
          "work/account/config.toml": 'service_tier = "fast"\n',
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
    assert.ok(actual.stdout.includes("work/account/config.toml"));
    assert.equal(fs.readFileSync(join(ts.cwd, "cfg/assets.yaml"), "utf8"), MANUAL);
    assert.ok(
      fs.existsSync(
        join(ts.root, explicitLedger ? "remote/cfg/ledger.jsonl" : "work/cfg/ledger.jsonl"),
      ),
    );
  });
}

void test("capabilities read the lexical default ledger beside raw assets", (t) => {
  const assets = ["--assets", "jump/../cfg/assets.yaml"];
  const { actual } = compare(
    () => {
      const f = fixture(t, {
        "remote/cfg/assets.yaml": MANUAL,
        "work/cfg/assets.yaml": CODEX,
        "work/cfg/ledger.jsonl": jsonl(quarantine("lexical-pool")),
        "remote/cfg/ledger.jsonl": jsonl(quarantine("raw-pool")),
      });
      oracle(f, assets, 0); // Prepare the same permanent assets lock in both copies.
      return f;
    },
    [...assets, "--capabilities"],
    0,
  );
  assert.ok(actual.stdout.includes("lexical-pool"));
  assert.ok(!actual.stdout.includes("raw-pool"));
});

void test("a relative HOME and a literal tilde in an assets flag have distinct meanings", (t) => {
  const setup = () => {
    const f = fixture(t, {
      "home/.config/agent-orchestration/assets.yaml": MANUAL,
      "work/~other/assets.yaml": MANUAL,
    });
    f.env.HOME = "../home/";
    return f;
  };
  compare(setup, [], 0);
  compare(setup, ["--assets", "~other/assets.yaml"], 0);
});

void test("init resolves a dangling assets link that will be openable after creation", (t) => {
  compare(
    () => {
      const f = fixture(t);
      fs.symlinkSync("../remote/cfg/assets.yaml", join(f.cwd, "assets.yaml"));
      return f;
    },
    ["--assets", "assets.yaml", "--init"],
    0,
  );
});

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
  let lookups = 0;
  const caller = probeCaller(f.cwd, env, () => {
    lookups++;
    return identity;
  });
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
  assert.equal(lookups, 1);
});

void test("retargeting a link after staging leaves both assets and quota history untouched", (t) => {
  const f = fixture(t, { "work/assets.yaml": CODEX, "remote/assets.yaml": CODEX });
  const link = join(f.cwd, "linked.yaml");
  fs.symlinkSync("assets.yaml", link);
  let calls = 0;
  const out = runProbeCommand(["--assets", "linked.yaml", "--now", NOW, "--provider", "codex"], {
    cwd: f.cwd,
    env: f.env,
    samplers: {
      codex: () => {
        calls++;
        return { ok: true, result: { used_percent: 92, window: "5h" } };
      },
    },
    hooks: {
      afterCheck: () => {
        fs.unlinkSync(link);
        fs.symlinkSync("../remote/assets.yaml", link);
      },
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(out, {
    status: "handled",
    exitCode: 1,
    stdout: `action: assets changed during write; rerun orch.py probe --assets linked.yaml --now ${NOW} --provider codex\n`,
    stderr: "",
  });
  assert.equal(fs.readFileSync(join(f.cwd, "assets.yaml"), "utf8"), CODEX);
  assert.equal(fs.readFileSync(join(f.root, "remote/assets.yaml"), "utf8"), CODEX);
  assert.ok(!tree(f).some(([name]) => name?.includes("ledger.jsonl") || name?.includes(".orch-")));
});

void test("the agy child sees the admitted caller home once", (t) => {
  const assets =
    "version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity, home: ~/step/../provider}\n";
  const setup = (body: string) => {
    const f = fixture(t, {
      "work/assets.yaml": body,
      "bin/agy": '#!/bin/sh\nprintf "%s\\n" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n',
    });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    fs.mkdirSync(join(f.root, "home/step"));
    return f;
  };
  const { ts } = compare(() => setup(assets), ["--assets", "assets.yaml"], 0);
  assert.equal(
    fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"),
    `${ts.env.HOME}/step/../provider\n`,
  );

  const unknown = setup(
    assets + "  - id: second\n    probe: {kind: antigravity, home: ~other/provider}\n",
  );
  const before = tree(unknown);
  assert.equal(native(unknown, ["--assets", "assets.yaml"]).status, "defer");
  assert.deepEqual(tree(unknown), before);
});

void test("a live sample cannot turn the next account alias into a different request", (t) => {
  const f = fixture(t, {
    "work/assets.yaml":
      "version: 1\nproviders:\n" +
      "  - id: first\n    probe: {kind: claude, config_dir: ../home/first}\n" +
      "  - id: second\n    probe: {kind: claude, config_dir: ../home/alias}\n",
  });
  for (const dir of ["first", "second", "swapped"]) fs.mkdirSync(join(f.root, "home", dir));
  const alias = join(f.root, "home/alias");
  fs.symlinkSync("second", alias);
  const calls: unknown[] = [];
  const out = runProbeCommand(["--assets", "assets.yaml", "--now", NOW], {
    cwd: f.cwd,
    env: f.env,
    samplers: {
      claude: (cfg) => {
        calls.push(cfg.config_dir);
        fs.unlinkSync(alias);
        fs.symlinkSync("swapped", alias);
        return { ok: false, error: "fake response" };
      },
    },
  });
  assert.deepEqual(calls, ["../home/first"]);
  assert.equal(out.status, "handled");
  assert.equal(out.exitCode, 1);
  assert.ok(out.stdout.includes("probe stopped while sampling providers"));
  assert.deepEqual(fs.readdirSync(f.cwd).sort(), ["assets.yaml", "jump"]);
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

void test("oversized lexical settings defer before a raw account is sampled", (t) => {
  const f = fixture(t, {
    "work/assets.yaml": CODEX,
    "work/account/config.toml": " ".repeat((1 << 20) + 1),
    "remote/account/config.toml": 'service_tier = "default"\n',
  });
  const before = tree(f);
  const out = runProbeCommand(["--assets", "assets.yaml", "--now", NOW, "--provider", "codex"], {
    cwd: f.cwd,
    env: { ...f.env, CODEX_HOME: "jump/../account" },
    samplers: { codex: () => assert.fail("sampler ran before settings admission") },
  });
  assert.equal(out.status, "defer");
  assert.deepEqual(tree(f), before);
});
