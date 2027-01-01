import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { jsonl, quarantine } from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/entry.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import { runProbeCommand } from "./probe.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const CLI = join(import.meta.dirname, "../../cli.ts");
const PYTHON = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
const SAMPLE_KEY = pythonRegex('"idempotency_key":\\s*"[a-f0-9]{32}"', "g");
const NOW = "2026-12-31T10:00:00+00:00";
const MANUAL = "version: 1\nproviders:\n  - id: manual\n";
const CODEX = "version: 1\nproviders:\n  - id: codex\n";
const SESSION = `{"timestamp":"${NOW}","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":92,"window_minutes":300,"resets_at":"2026-12-31T13:00:00Z"}}}}`;

function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-probe-caller-paths-"));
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
function walk(dir: string, prefix = "", out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
    out.push(name);
    if (ent.isDirectory() && !ent.isSymbolicLink()) walk(join(dir, ent.name), name, out);
  }
  return out;
}
function tree(f: Fixture) {
  return walk(f.root)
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

function compare(
  setup: () => Fixture,
  argv: string[],
  exitCode: number,
  useCli = false,
  /** Runs after each probe, before the trees are read. */
  settle: (f: Fixture) => void = () => {},
) {
  const py = setup();
  const ts = setup();
  const expected = oracle(py, argv, exitCode);
  settle(py);
  const actual = useCli ? cli(ts, argv) : native(ts, argv);
  settle(ts);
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

void test("capabilities do not read a ledger file through a directory spelling", (t) => {
  const f = fixture(t, {
    "work/assets.yaml": MANUAL,
    "work/ledger.jsonl": jsonl(quarantine("manual")),
  });
  const before = tree(f);
  for (const suffix of ["/", "/.", "/.."]) {
    const argv = ["--capabilities", "--assets", "assets.yaml", "--ledger", `ledger.jsonl${suffix}`];
    assert.equal(native(f, argv).status, "defer", suffix);
  }
  assert.deepEqual(tree(f), before);
});

void test("explicit assets and account homes run in-process when HOME is absent (row 2)", (t) => {
  const f = fixture(t, { "work/assets.yaml": MANUAL });
  const env = { ...f.env };
  delete env.HOME;
  env.CODEX_HOME = "../fake-codex";
  env.CLAUDE_CONFIG_DIR = "../fake-claude";
  const actual = dispatchSliceC("probe", ["--assets", "assets.yaml", "--now", NOW], {
    cwd: f.cwd,
    route: { nativeAvailable: false, nodeAvailable: true, env, assets: {} },
  });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.equal(actual.exitCode, 0);
  assert.equal(actual.stdout, "action: no provider was probed; run select to apply them\n");
  assert.equal(actual.stderr, "");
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

void test("capabilities keep distinct default and explicit ledger destinations", (t) => {
  const assets = ["--assets", "jump/../cfg/assets.yaml"];
  const setup = () => {
    const f = fixture(t, {
      "remote/cfg/assets.yaml": MANUAL,
      "work/cfg/assets.yaml": CODEX,
      "work/cfg/ledger.jsonl": jsonl(quarantine("lexical-pool")),
      "remote/cfg/ledger.jsonl": jsonl(quarantine("raw-pool")),
    });
    oracle(f, assets, 0);
    return f;
  };
  const flags = [...assets, "--capabilities"];
  const implicit = compare(setup, flags, 0).actual.stdout;
  assert.ok(implicit.includes("lexical-pool") && !implicit.includes("raw-pool"));
  const explicit = compare(setup, [...flags, "--ledger", "jump/../cfg/ledger.jsonl"], 0).actual
    .stdout;
  assert.ok(explicit.includes("raw-pool") && !explicit.includes("lexical-pool"));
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
  const { actual } = compare(
    () => fixture(t, { "work/absent.yaml": MANUAL }),
    ["--assets", "jump/../absent.yaml"],
    0,
  );
  assert.ok(actual.stdout.includes("no assets file at jump/../absent.yaml:"));
});

void test("retargeting a link after staging leaves both assets and quota history untouched", async (t) => {
  for (const target of ["../remote/assets.yaml", "assets.yaml/blocked.yaml"]) {
    await t.test(target, (caseContext) => {
      const f = fixture(caseContext, { "work/assets.yaml": CODEX, "remote/assets.yaml": CODEX });
      const link = join(f.cwd, "linked.yaml");
      fs.symlinkSync("assets.yaml", link);
      const sample = caseContext.mock.fn(
        () => ({ ok: true, result: { used_percent: 92, window: "5h" } }) as const,
      );
      const args = ["--assets", "linked.yaml", "--now", NOW, "--provider", "codex"];
      const out = runProbeCommand(args, {
        cwd: f.cwd,
        env: f.env,
        samplers: { codex: sample },
        hooks: {
          afterCheck: () => {
            fs.unlinkSync(link);
            fs.symlinkSync(target, link);
          },
        },
      });
      assert.equal(sample.mock.callCount(), 1);
      assert.deepEqual(out, {
        status: "handled",
        exitCode: 1,
        stdout: `action: assets changed during write; rerun orch.py probe ${args.join(" ")}\n`,
        stderr: "",
      });
      assert.equal(fs.readFileSync(join(f.cwd, "assets.yaml"), "utf8"), CODEX);
      assert.equal(fs.readFileSync(join(f.root, "remote/assets.yaml"), "utf8"), CODEX);
      assert.ok(
        !tree(f).some(([name = ""]) => name.includes("ledger.jsonl") || name.includes(".orch-")),
      );
    });
  }
});

void test("the agy child sees the admitted caller home once", (t) => {
  const assets =
    "version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity, home: ~/provider}\n";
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
  assert.equal(fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"), `${ts.env.HOME}/provider\n`);

  for (const extra of [
    "  - id: second\n    probe: {kind: antigravity, home: ~other/provider}\n",
    "  - id: second\n    probe: {kind: antigravity, home: ~/step/../provider}\n",
  ]) {
    const bad = setup(assets + extra);
    const before = tree(bad);
    assert.equal(native(bad, ["--assets", "assets.yaml"]).status, "defer");
    assert.deepEqual(tree(bad), before);
  }
});

void test("a live sample cannot turn the next account alias into a different request", async (t) => {
  for (const target of ["swapped", "blocker"]) {
    await t.test(target, (caseContext) => {
      const f = fixture(caseContext, {
        "work/assets.yaml":
          "version: 1\nproviders:\n" +
          "  - id: first\n    probe: {kind: claude, config_dir: first}\n" +
          "  - id: second\n    probe: {kind: claude, config_dir: alias/account}\n",
        "work/blocker": "unchanged\n",
      });
      for (const dir of ["first", "second/account", "swapped/account"])
        fs.mkdirSync(join(f.cwd, dir), { recursive: true });
      const alias = join(f.cwd, "alias");
      fs.symlinkSync("second", alias);
      const calls: unknown[] = [];
      const out = runProbeCommand(["--assets", "assets.yaml", "--now", NOW], {
        cwd: f.cwd,
        env: f.env,
        samplers: {
          claude: (cfg) => {
            calls.push(cfg.config_dir);
            fs.unlinkSync(alias);
            fs.symlinkSync(target, alias);
            return { ok: false, error: "fake response" };
          },
        },
      });
      assert.deepEqual(calls, ["first"]);
      assert.equal(out.status, "handled");
      assert.equal(out.exitCode, 1);
      assert.ok(out.stdout.includes("probe stopped while sampling providers"));
      assert.deepEqual(
        fs.readdirSync(f.cwd).sort(),
        "alias assets.yaml blocker first jump second swapped".split(" "),
      );
    });
  }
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

async function assertUnwrittenDeferral(f: Fixture, argv: string[]) {
  const before = tree(f);
  const output: string[] = [];
  const result = await runNodePorted(["probe", ...argv, "--now", NOW], {
    cwd: f.cwd,
    env: { ...f.env, AGENT_ORCHESTRATION_ASSETS: "a.yaml" },
    stdout: (text) => output.push(text),
    stderr: (text) => output.push(text),
  });
  assert.equal(result, undefined);
  assert.deepEqual(tree(f), before);
  assert.deepEqual(output, []);
}

void test("unresolved probe write targets and agy homes defer without marker or writes (rows 1, 3, 8)", async (t) => {
  for (const argv of [
    ["--assets", "a.yaml", "--ledger", "a.yaml/l.jsonl", "--provider", "codex"],
    ["--assets", "a.yaml", "--ledger", "nope/../l.jsonl", "--provider", "codex"],
    ["--assets", "a.yaml", "--ledger", "l.jsonl/.", "--provider", "codex"],
    ["--init", "--assets", "nope/../n.yaml"],
    ["--init", "--assets", "a.yaml/n.yaml"],
  ]) {
    await t.test(argv.join(" "), async (caseContext) => {
      const f = fixture(caseContext, {
        "work/a.yaml": CODEX,
        "home/.codex/sessions/2026/12/31/rollout-one.jsonl": SESSION + "\n",
      });
      await assertUnwrittenDeferral(f, argv);
    });
  }
  for (const assets of ["nope/../x.yaml", "a.yaml/x.yaml"]) {
    await t.test(`unresolvable assets ${assets} defers before agy (F1)`, async (caseContext) => {
      const f = fixture(caseContext, {
        "work/a.yaml": MANUAL,
        "bin/agy": '#!/bin/sh\nprintf "called\\n" > "$PWD/agy-calls"\nprintf "{}\\n"\n',
      });
      fs.chmodSync(join(f.root, "bin/agy"), 0o700);
      await assertUnwrittenDeferral(f, ["--assets", assets]);
      const before = tree(f);
      const noPy = cli(f, ["--assets", assets]);
      assert.equal(noPy.exitCode, 1, noPy.stdout + noPy.stderr);
      assert.equal(noPy.stdout, "");
      assert.deepEqual(tree(f), before);
    });
  }
  for (const home of "nope/../h a.yaml/h sub/.. sub/../home sub/../home/. sub/ ~/".split(" ")) {
    await t.test(`agy with ${home}`, async (caseContext) => {
      const f = fixture(caseContext, {
        "work/a.yaml": `version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity, home: ${JSON.stringify(home)}}\n`,
        "bin/agy": '#!/bin/sh\nprintf "called\\n" > "$PWD/agy-calls"\n',
      });
      fs.chmodSync(join(f.root, "bin/agy"), 0o700);
      fs.mkdirSync(join(f.cwd, "sub"));
      fs.mkdirSync(join(f.cwd, "home"));
      await assertUnwrittenDeferral(f, ["--assets", "a.yaml", "--provider", "antigravity"]);
    });
  }
});

void test("antigravity home admission matches base and Python (row 3, F2, R2-F2)", async (t) => {
  const cases: readonly [string, string | undefined, (f: Fixture) => string][] = [
    ["sub/.", "sub/.", () => "sub/."],
    ["HOME ending in /.", undefined, (f) => `${join(f.root, "home")}/.`],
    [".", ".", () => "."],
    ["acct/.", "acct/.", () => "acct/."],
    ["linkparent -> sub/..", "linkparent", () => "linkparent"],
    ["file/.", "file/.", () => "file/."],
  ];
  for (const [label, home, expectedHome] of cases) {
    await t.test(label, (caseContext) => {
      const settings = home === undefined ? "" : `, home: ${JSON.stringify(home)}`;
      const setup = () => {
        const f = fixture(caseContext, {
          "work/a.yaml": `version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity${settings}}\n`,
          "work/file": "regular\n",
          "bin/agy": '#!/bin/sh\nprintf "%s\\n" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n',
        });
        fs.chmodSync(join(f.root, "bin/agy"), 0o700);
        for (const d of ["sub", "acct"]) fs.mkdirSync(join(f.cwd, d));
        fs.symlinkSync("sub/..", join(f.cwd, "linkparent"));
        if (home === undefined) f.env.HOME = `${join(f.root, "home")}/.`;
        return f;
      };
      for (const useCli of [false, true]) {
        const { ts } = compare(
          setup,
          ["--assets", "a.yaml", "--provider", "antigravity"],
          0,
          useCli,
        );
        assert.equal(fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"), `${expectedHome(ts)}\n`);
      }
    });
  }
});

void test("creating a second account directory during the first agy call still probes both", (t) => {
  const mkdir = execFileSync("which", ["mkdir"], { encoding: "utf8" }).trim();
  const setup = () => {
    const f = fixture(t, {
      "work/a.yaml":
        "version: 1\nproviders:\n" +
        "  - id: first\n    probe: {kind: antigravity, home: acct1}\n" +
        "  - id: second\n    probe: {kind: antigravity, home: acct2}\n",
      "bin/agy": `#!/bin/sh\n${mkdir} -p "$PWD/acct2"\nprintf "%s\\n" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n`,
    });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    fs.mkdirSync(join(f.cwd, "acct1"));
    return f;
  };
  const { ts } = compare(setup, ["--assets", "a.yaml"], 0);
  assert.equal(fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"), "acct1\nacct2\n");
  assert.equal(fs.statSync(join(ts.cwd, "acct2")).isDirectory(), true);
});

void test("a blocked ledger path after staging reports that only the assets were saved", (t) => {
  const f = fixture(t, { "work/a.yaml": CODEX, "work/blocker": "unchanged\n" });
  const link = join(f.cwd, "current");
  fs.mkdirSync(join(f.cwd, "old"));
  fs.symlinkSync("old", link);
  const sample = t.mock.fn(
    () => ({ ok: true, result: { used_percent: 20, window: "5h" } }) as const,
  );
  const args = "--assets a.yaml --ledger current/history --provider codex --now".split(" ");
  args.push(NOW);
  const out = runProbeCommand(args, {
    cwd: f.cwd,
    env: f.env,
    samplers: { codex: sample },
    hooks: { afterCheck: () => (fs.unlinkSync(link), fs.symlinkSync("blocker", link)) },
  });
  assert.equal(sample.mock.callCount(), 1);
  assert.notEqual(fs.readFileSync(join(f.cwd, "a.yaml"), "utf8"), CODEX);
  assert.equal(fs.readFileSync(join(f.cwd, "blocker"), "utf8"), "unchanged\n");
  assert.deepEqual(fs.readdirSync(join(f.cwd, "old")), []);
  assert.deepEqual(out, {
    status: "handled",
    exitCode: 1,
    stdout: `action: assets saved but quota history changed; rerun orch.py probe ${args.join(" ")}\n`,
    stderr: "",
  });
});

void test("permission loss between quota-history preflight and publication keeps the advisory (row 9)", (t) => {
  const f = fixture(t, { "work/a.yaml": CODEX });
  const dir = join(f.cwd, "hist");
  fs.mkdirSync(dir);
  const sample = t.mock.fn(
    () => ({ ok: true, result: { used_percent: 20, window: "5h" } }) as const,
  );
  try {
    const out = runProbeCommand(
      ["--assets", "a.yaml", "--ledger", "hist/ledger.jsonl", "--provider", "codex", "--now", NOW],
      {
        cwd: f.cwd,
        env: f.env,
        samplers: { codex: sample },
        hooks: { afterCheck: () => fs.chmodSync(dir, 0) },
      },
    );
    assert.equal(sample.mock.callCount(), 1);
    assert.equal(out.status, "handled");
    assert.equal(out.exitCode, 0, JSON.stringify(out));
    assert.ok(
      out.stdout.includes("advisory: quota history could not be saved; restore ledger access"),
      out.stdout,
    );
  } finally {
    fs.chmodSync(dir, 0o700);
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

void test("an unreadable account tier setting is skipped as Python skips it (row 4)", async (t) => {
  const config = "home/.codex/config.toml";
  const states: [string, (f: Fixture) => void, (f: Fixture) => void][] = [
    [
      "config.toml with mode 000",
      (f) => fs.chmodSync(join(f.root, config), 0),
      (f) => fs.chmodSync(join(f.root, config), 0o600),
    ],
    [
      "account home with mode 000",
      (f) => fs.chmodSync(dirname(join(f.root, config)), 0),
      (f) => fs.chmodSync(dirname(join(f.root, config)), 0o700),
    ],
    [
      "account home as a symlink loop",
      (f) => (
        fs.rmSync(dirname(join(f.root, config)), { recursive: true }),
        fs.symlinkSync(".codex", dirname(join(f.root, config)))
      ),
      () => {},
    ],
  ];
  for (const [name, block, restore] of states) {
    await t.test(name, (caseContext) => {
      for (const useCli of [false, true]) {
        const setup = () => {
          const f = fixture(caseContext, {
            "work/assets.yaml": CODEX,
            [config]: 'service_tier = "fast"\n',
          });
          block(f);
          return f;
        };
        compare(setup, ["--assets", "assets.yaml"], 0, useCli, restore);
      }
    });
  }
});
