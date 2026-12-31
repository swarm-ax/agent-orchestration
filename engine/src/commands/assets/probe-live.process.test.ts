// Real-Python differentials for AC-16d3a (`probe --init` + live `probe` runner, #618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runLiveProbeCommand, type ProbeSamplers } from "./entry-probe-live.ts";
import type { ProbeRecord } from "./entry-probe-sample.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SCRIPTS_DIR = resolve(REPO_ROOT, "skills/agent-orchestration/scripts");
const ORCH_PY = join(SCRIPTS_DIR, "orch.py");
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-live-diff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

function makeEnv(home: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    AO_NATIVE: "0",
    _AO_HANDED_OFF: "1",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    ...extra,
  };
}

function runPythonCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [ORCH_PY, "probe", ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(res.error, undefined, `python3 failed: ${String(res.error)}`);
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

type StubSpec = Readonly<
  Record<string, { readonly result: ProbeRecord | null; readonly error: string | null }>
>;

const PY_STUB_DRIVER = String.raw`
import io, json, os, shutil, sys
from contextlib import redirect_stdout
sys.path.insert(0, sys.argv[1])
spec = json.loads(sys.stdin.read())
import orch

stubs = spec["stubs"]
def make_stub(kind):
    def _fn(cfg, now, catalog=None):
        entry = stubs.get(kind)
        if entry is None:
            return None, f"unverified (unexpected stub {kind})"
        return entry["result"], entry["error"]
    return _fn

orch.probe_codex = make_stub("codex")
orch.probe_claude = make_stub("claude")
orch.probe_antigravity = make_stub("antigravity")
if spec.get("hasAgy"):
    shutil.which = lambda cmd, *a, **kw: "/fake/bin/agy" if cmd == "agy" else None
else:
    shutil.which = lambda cmd, *a, **kw: None

recorded_samples = []
orig_append = orch._ledger.append_quota_samples
def capture_samples(core, path, samples, now, min_minutes):
    recorded_samples.append({"path": path, "samples": list(samples), "min_minutes": min_minutes})
orch._ledger.append_quota_samples = capture_samples

buf = io.StringIO()
with redirect_stdout(buf):
    code = orch.main(["probe", *spec["argv"]])
print(json.dumps({"exitCode": code, "stdout": buf.getvalue(), "samples": recorded_samples}))
`;

function toTsSamplers(stubs: StubSpec): ProbeSamplers {
  const out: Record<string, NonNullable<ProbeSamplers[string]>> = {};
  for (const [kind, entry] of Object.entries(stubs)) {
    out[kind] = () =>
      entry.error !== null
        ? { ok: false, error: entry.error }
        : { ok: true, result: structuredClone(entry.result ?? {}) };
  }
  return out;
}

function assertStubbedMatchesPython(
  t: TestContext,
  opts: {
    readonly label: string;
    readonly initial?: string;
    readonly setupHome?: (home: string) => void;
    readonly argvFor: (ap: string) => string[];
    readonly stubs: StubSpec;
    readonly hasAgy?: boolean;
    readonly expectCreated?: boolean;
  },
): void {
  const pyHome = sandbox(t);
  const tsHome = sandbox(t);
  opts.setupHome?.(pyHome);
  opts.setupHome?.(tsHome);
  const pyFile = join(pyHome, "cfg", "assets.yaml");
  const tsFile = join(tsHome, "cfg", "assets.yaml");
  if (opts.initial !== undefined) {
    mkdirSync(join(pyHome, "cfg"), { recursive: true });
    mkdirSync(join(tsHome, "cfg"), { recursive: true });
    writeFileSync(pyFile, opts.initial, { mode: 0o600 });
    writeFileSync(tsFile, opts.initial, { mode: 0o600 });
  }

  const pyRes = spawnSync("python3", ["-c", PY_STUB_DRIVER, SCRIPTS_DIR], {
    input: JSON.stringify({
      argv: opts.argvFor(pyFile),
      stubs: opts.stubs,
      hasAgy: opts.hasAgy === true,
    }),
    cwd: REPO_ROOT,
    env: makeEnv(pyHome),
    encoding: "utf8",
  });
  assert.equal(pyRes.status, 0, `${opts.label} py driver stderr: ${pyRes.stderr}`);
  const pyOut = JSON.parse(pyRes.stdout) as {
    exitCode: number;
    stdout: string;
    samples: { path: string; samples: unknown[]; min_minutes: number }[];
  };

  const tsSamples: { path: string; samples: unknown[]; min_minutes: number }[] = [];
  const tsRes = runLiveProbeCommand(opts.argvFor(tsFile), {
    env: makeEnv(tsHome),
    home: tsHome,
    samplers: toTsSamplers(opts.stubs),
    hasAgy: () => opts.hasAgy === true,
    onQuotaSamples: (path, samples, _nowIso, minMinutes) => {
      tsSamples.push({ path, samples: [...samples], min_minutes: minMinutes });
    },
  });

  assert.equal(tsRes.status, "handled", `${opts.label}: expected handled`);
  assert.equal(tsRes.exitCode, pyOut.exitCode, `${opts.label}: exitCode`);
  assert.equal(
    tsRes.stdout.replaceAll(tsHome, "<HOME>"),
    pyOut.stdout.replaceAll(pyHome, "<HOME>"),
    `${opts.label}: stdout`,
  );
  assert.equal(existsSync(tsFile), existsSync(pyFile), `${opts.label}: file existence`);
  if (opts.expectCreated !== undefined) assert.equal(existsSync(tsFile), opts.expectCreated);
  if (existsSync(pyFile)) {
    assert.equal(
      readFileSync(tsFile, "utf8"),
      readFileSync(pyFile, "utf8"),
      `${opts.label}: assets.yaml bytes`,
    );
    assert.equal(modeOf(tsFile), modeOf(pyFile), `${opts.label}: mode`);
  }
  assert.deepEqual(
    tsSamples.map((s) => ({ ...s, path: s.path.replaceAll(tsHome, "<HOME>") })),
    pyOut.samples.map((s) => ({ ...s, path: s.path.replaceAll(pyHome, "<HOME>") })),
    `${opts.label}: quota samples`,
  );
}

void test("CLI differential: probe --init creates assets.yaml and unsaved probe creates nothing", (t) => {
  for (const init of [false, true]) {
    const pyHome = sandbox(t);
    const tsHome = sandbox(t);
    const pyFile = join(pyHome, "nested", "assets.yaml");
    const tsFile = join(tsHome, "nested", "assets.yaml");
    const flags = init ? ["--init", "--now", NOW] : ["--now", NOW];
    const pyRes = runPythonCli(["--assets", pyFile, ...flags], makeEnv(pyHome));
    const tsRes = runLiveProbeCommand(["--assets", tsFile, ...flags], {
      env: makeEnv(tsHome),
      home: tsHome,
      hasAgy: () => false,
    });
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, pyRes.exitCode);
    assert.equal(
      tsRes.stdout.replaceAll(tsHome, "<HOME>"),
      pyRes.stdout.replaceAll(pyHome, "<HOME>"),
    );
    assert.equal(existsSync(tsFile), init);
    assert.equal(existsSync(pyFile), init);
    if (init) {
      assert.equal(readFileSync(tsFile, "utf8"), readFileSync(pyFile, "utf8"));
      assert.equal(modeOf(tsFile), modeOf(pyFile));
    } else {
      assert.equal(existsSync(join(tsHome, "nested")), false);
    }
  }
});

void test("CLI differential: unknown kind and --provider match Python; invalid groups report repairs", (t) => {
  const badHome = sandbox(t);
  const badFile = join(badHome, "assets.yaml");
  const badYaml = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: ag",
    "    groups:",
    "      - name: g1",
    "        used_percent: bad",
    "",
  ].join("\n");
  writeFileSync(badFile, badYaml, { mode: 0o600 });
  const badRes = runLiveProbeCommand(["--assets", badFile, "--now", NOW], {
    env: makeEnv(badHome),
    home: badHome,
    hasAgy: () => false,
  });
  assert.equal(badRes.status, "handled");
  assert.equal(badRes.exitCode, 1);
  assert.equal(readFileSync(badFile, "utf8"), badYaml);

  const cases: { label: string; yaml: string; extra: string[] }[] = [
    {
      label: "unknown probe kind",
      yaml: [
        "version: 1",
        "updated: 2026-12-24T00:00:00+00:00",
        "providers:",
        "  - id: exotic",
        "    probe:",
        "      kind: future-api",
        "",
      ].join("\n"),
      extra: [],
    },
    {
      label: "provider filter targets only requested provider alias",
      yaml: [
        "version: 1",
        "updated: 2026-12-24T00:00:00+00:00",
        "providers:",
        "  - id: exotic",
        "    aliases: [ex]",
        "    probe:",
        "      kind: future-api",
        "  - id: other",
        "    probe:",
        "      kind: other-api",
        "",
      ].join("\n"),
      extra: ["--provider", "ex"],
    },
  ];

  for (const c of cases) {
    const pyHome = sandbox(t);
    const tsHome = sandbox(t);
    const pyFile = join(pyHome, "assets.yaml");
    const tsFile = join(tsHome, "assets.yaml");
    writeFileSync(pyFile, c.yaml, { mode: 0o600 });
    writeFileSync(tsFile, c.yaml, { mode: 0o600 });
    const pyRes = runPythonCli(["--assets", pyFile, "--now", NOW, ...c.extra], makeEnv(pyHome));
    const tsRes = runLiveProbeCommand(["--assets", tsFile, "--now", NOW, ...c.extra], {
      env: makeEnv(tsHome),
      home: tsHome,
      hasAgy: () => false,
    });
    assert.equal(tsRes.status, "handled", c.label);
    assert.equal(tsRes.exitCode, pyRes.exitCode, c.label);
    assert.equal(
      tsRes.stdout.replaceAll(tsHome, "<HOME>"),
      pyRes.stdout.replaceAll(pyHome, "<HOME>"),
      c.label,
    );
    assert.equal(readFileSync(tsFile, "utf8"), readFileSync(pyFile, "utf8"), c.label);
  }
});

void test("live differential: probe --init seeds codex, claude, antigravity and persists all", (t) => {
  const stubs: StubSpec = {
    codex: {
      result: {
        used_percent: 42,
        window: "5h",
        resets_at: "2026-12-25T16:00:00+00:00",
        windows: [
          {
            used_percent: 42,
            window: "5h",
            resets_at: "2026-12-25T16:00:00+00:00",
            observed_at: NOW,
          },
          {
            used_percent: 15,
            window: "7d",
            resets_at: "2026-12-30T00:00:00+00:00",
            observed_at: NOW,
          },
        ],
      },
      error: null,
    },
    claude: {
      result: {
        used_percent: 90,
        window: "5h",
        resets_at: "2026-12-25T15:00:00+00:00",
        spend_observed: true,
        status_note: "USD: used 4.25, limit 20.50",
        windows: [
          {
            used_percent: 90,
            window: "5h",
            resets_at: "2026-12-25T15:00:00+00:00",
            observed_at: NOW,
          },
        ],
      },
      error: null,
    },
    antigravity: {
      result: {
        groups: [
          {
            name: "Gemini",
            models: ["gemini-3"],
            used_percent: 10,
            window: "5h",
            resets_at: "2026-12-25T17:00:00+00:00",
          },
          {
            name: "Claude",
            models: ["claude-sonnet"],
            used_percent: 100,
            window: "5h",
            resets_at: "2026-12-25T18:00:00+00:00",
          },
        ],
        unmatched: ["mystery-model"],
      },
      error: null,
    },
  };

  const setupHome = (home: string) => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
  };

  assertStubbedMatchesPython(t, {
    label: "init seeded all three (--full)",
    setupHome,
    argvFor: (ap) => ["--init", "--assets", ap, "--now", NOW, "--full"],
    stubs,
    hasAgy: true,
    expectCreated: true,
  });

  assertStubbedMatchesPython(t, {
    label: "unsaved seeded all three (compact)",
    setupHome,
    argvFor: (ap) => ["--assets", ap, "--now", NOW],
    stubs,
    hasAgy: true,
    expectCreated: false,
  });
});

void test("live differential: expired lockout clear + sample merge + policy notice + preferences thresholds", (t) => {
  const initial = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "preferences:",
    "  low_threshold: 60",
    "  exhausted_threshold: 95",
    "providers:",
    "  - id: codex",
    "    status: exhausted",
    "    exhausted_until: 2026-12-25T10:00:00+00:00",
    "    status_note: old limit",
    "    resets_at: 2026-12-25T10:00:00+00:00",
    "    resets_day: 5",
    "  - id: antigravity",
    "    status: ok",
    "    groups:",
    "      - name: PoolA",
    "        models: [m1, m2]",
    "        status: ok",
    "        policy: normal",
    "      - name: Extra",
    "        models: [m2]",
    "        policy: preserve",
    "  - id: claude",
    "    status: ok",
    "    manual_reset: true",
    "",
  ].join("\n");

  const stubs: StubSpec = {
    codex: {
      result: {
        used_percent: 65,
        window: "5h",
        resets_at: "2026-12-25T17:00:00+00:00",
        spend_observed: true,
        status_note: "USD: used 1.00",
      },
      error: null,
    },
    antigravity: {
      result: {
        groups: [
          {
            name: "PoolA",
            models: ["m1", "m2"],
            used_percent: 20,
            window: "5h",
            resets_at: "2026-12-25T17:00:00+00:00",
          },
        ],
      },
      error: null,
    },
    claude: {
      result: {
        used_percent: 99,
        window: "5h",
        resets_at: "2026-12-25T16:00:00+00:00",
      },
      error: null,
    },
  };

  assertStubbedMatchesPython(t, {
    label: "clear + merge + policy notice + preference thresholds",
    initial,
    argvFor: (ap) => ["--assets", ap, "--now", NOW],
    stubs,
    expectCreated: true,
  });

  assertStubbedMatchesPython(t, {
    label: "unverified sampler error on configured provider",
    initial:
      "version: 1\nupdated: 2026-12-24T00:00:00+00:00\nproviders:\n  - id: codex\n    status: ok\n",
    argvFor: (ap) => ["--assets", ap, "--now", NOW, "--provider", "codex"],
    stubs: {
      codex: { result: null, error: "unverified (no rollout logs for today/yesterday)" },
    },
    expectCreated: true,
  });
});

void test("P5: append a sampled pool to an empty flow list with its comment and BOM", (t) => {
  assertStubbedMatchesPython(t, {
    label: "empty flow list",
    initial: "\ufeffversion: 1\r\nproviders: [ ]  # keep []\r\n",
    argvFor: (file) => ["--assets", file, "--now", NOW, "--provider", "codex"],
    stubs: {
      codex: {
        error: null,
        result: { used_percent: 42, window: "5h", resets_at: "2026-12-25T16:00:00+00:00" },
      },
    },
  });
});
