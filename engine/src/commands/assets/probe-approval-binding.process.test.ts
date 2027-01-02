import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runProbeCommand } from "./probe.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const SOON = "2026-12-25T08:00:00.123456-05:00";
const LATER = "2026-12-25T16:00:00+00:00";
const HEADER = "version: 1\nproviders:\n";

function fixture(t: TestContext, assets: string, files: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "probe-binding-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries({ "assets.yaml": assets, ...files })) {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return {
    cwd,
    env: {
      HOME: cwd,
      TMPDIR: cwd,
      PATH: "/usr/bin:/bin",
      TZ: "UTC",
      AGENT_ORCHESTRATION_HARNESS: "t3",
      AO_ENGINE: "python",
      AO_NATIVE: "0",
      AO_HOST_ID: "probe-binding-test",
      AO_LEDGER_CACHE: "0",
    },
  };
}

function argv(cwd: string, flags: string[]) {
  return ["--assets", join(cwd, "assets.yaml"), "--now", NOW, ...flags];
}

function oracle(f: ReturnType<typeof fixture>, flags: string[]) {
  const out = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...argv(f.cwd, flags)], {
    ...f,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(out.error);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  return { status: "handled", exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
}

const saved = (f: ReturnType<typeof fixture>) => readFileSync(join(f.cwd, "assets.yaml"), "utf8");

function parity(
  t: TestContext,
  assets: string,
  flags: string[],
  files: Record<string, string> = {},
  verify?: (text: string, stdout: string) => void,
) {
  const py = fixture(t, assets, files);
  const ts = fixture(t, assets, files);
  const expected = oracle(py, flags);
  const ops = nodeAssetsFileOps();
  const staged: string[] = [];
  const got = runProbeCommand(argv(ts.cwd, flags), {
    ...ts,
    ops: {
      ...ops,
      writeStaged(dir, bytes, durable) {
        staged.push(bytes.toString("utf8"));
        return ops.writeStaged(dir, bytes, durable);
      },
    },
  });
  verify?.(saved(py), expected.stdout);
  const localize = (text: string) => text.replaceAll(py.cwd, ts.cwd);
  assert.deepEqual(got, {
    ...expected,
    stdout: localize(expected.stdout),
    stderr: localize(expected.stderr),
  });
  assert.equal(saved(ts), saved(py));
  if (staged.length === 2) {
    assert.ok((staged[0] ?? "").includes("used_percent: 21"));
    assert.ok((staged[0] ?? "").endsWith(assets.slice(assets.indexOf("preferences:"))));
    assert.equal(staged[1], saved(ts));
  } else assert.deepEqual(staged, saved(py) === assets ? [] : [saved(ts)]);
  if (readdirSync(py.cwd).includes("ledger.jsonl")) {
    const history = ({ cwd }: typeof ts) => {
      const bytes = readFileSync(join(cwd, "ledger.jsonl"), "utf8");
      const key = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
      assert.match(bytes, key);
      return bytes.replaceAll(key, '"idempotency_key":"normalized"');
    };
    assert.equal(history(ts), history(py));
  } else assert.ok(!readdirSync(ts.cwd).includes("ledger.jsonl"));
}

void test("P20 binds manual resets by exact pool and normalized window", (t) => {
  const assets =
    HEADER +
    `  - id: other
    resets_at: 2026-12-25T12:01:00+00:00
  - id: work
    window: 5h
    resets_at: ${SOON}
    windows: [{window: weekly, resets_at: "${LATER}"}]
preferences:
  approved_emergency: [{target: "work:*", until: reset}]
  approved_fast: [{target: work, until: "reset:7d"}]
`;
  parity(t, assets, ["--provider", "work"], {}, (text) => {
    assert.ok(text.includes(`"target": "work:*", "until": "${SOON}"`));
    assert.ok(text.includes(`"target": "work", "until": "${LATER}"`));
  });
});

function codex(reset: string, used: number) {
  return (
    JSON.stringify({
      timestamp: NOW,
      payload: {
        type: "token_count",
        rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: reset } },
      },
    }) + "\n"
  );
}

const rollout = ".codex/sessions/2026/12/25/rollout-binding.jsonl";

void test("P20 publishes fresh quota before binding the grant", (t) => {
  const assets =
    HEADER +
    `  - id: codex
    status: ok
    window: 5h
    resets_at: ${SOON}
    used_percent: 90
preferences:
  approved_emergency: [{target: "codex:*", until: next-reset}]
  approved_fast: [{target: codex, until: "reset:session"}]
`;
  parity(t, assets, ["--provider", "codex"], { [rollout]: codex(LATER, 21) }, (text) => {
    assert.ok(
      text.includes(
        `"scope": "('codex', None, 18000)", "resets_at": "${LATER}", "used_percent": 21`,
      ),
    );
    assert.ok(text.includes(`"target": "codex", "until": "${LATER}"`));
  });
});

void test("P20 excludes a failed sampler and a pool outside --provider from a binding", (t) => {
  const assets =
    HEADER +
    `  - id: codex
    used_percent: 75
    resets_at: ${LATER}
  - id: work
    used_percent: 70
    resets_at: ${SOON}
preferences:
  approved_fast: [{target: codex, until: next-reset}, {target: work, until: next-reset}]
`;
  parity(t, assets, ["--provider", "codex"], {}, (text) => assert.equal(text, assets));
});

void test("P20 keeps a dated fast grant with an expired deadline when fast is configured", (t) => {
  const expired = "2026-12-24T22:00:00+00:00";
  const assets =
    HEADER +
    `  - id: codex
preferences:
  approved_fast: [{target: codex, until: "${expired}"}]
  approved_emergency: [{target: "codex:*", until: reset}]
`;
  const files = {
    ".codex/config.toml": 'service_tier = "priority"\n',
    [rollout]: codex(LATER, 21),
  };
  parity(t, assets, ["--provider", "codex"], files, (text, stdout) => {
    assert.ok(text.includes(`approved_fast: [{target: codex, until: "${expired}"}]`));
    assert.ok(text.includes(`"target": "codex:*", "until": "${LATER}"`));
    assert.ok(stdout.includes(`approval for codex expired at ${expired}`));
    assert.ok(!stdout.includes("expired approval: approved_fast codex"));
  });
});

const BOUND =
  HEADER +
  `  - id: work
    windows: [{window: five_hour, used_percent: 59, resets_at: "${LATER}"}]
  - id: other
    windows: [{window: 5h, used_percent: 0, resets_at: "${LATER}"}]
preferences:
  approved_fast:
    - {target: work, until: next-reset, bound: [{scope: "('work', None, 18000)", used_percent: 80}]}
`;
void test("P20 ignores another pool when checking a bound approval", (t) => {
  parity(t, BOUND, ["--provider", "other"], {}, (text) => assert.equal(text, BOUND));
});

void test("P20 compares a bound scope by canonical window when its pool is observed", (t) => {
  parity(t, BOUND, ["--provider", "work"], {}, (text, stdout) => {
    assert.ok(text.includes("approved_fast: []"));
    assert.equal(
      stdout,
      `advisory: grant work ended at observed reset ${NOW}\naction: no provider was probed; run select to apply them\n`,
    );
  });
});

void test("P20 leaves the file alone where the oracle would bind an unobserved absolute reset", (t) => {
  const assets =
    HEADER +
    `  - id: work
    resets_at: ${LATER}
  - id: selected
preferences:
  approved_fast: [{target: work, until: reset}]
`;
  const py = fixture(t, assets);
  const ts = fixture(t, assets);
  const flags = ["--provider", "selected"];
  assert.equal(
    oracle(py, flags).stdout,
    "action: no provider was probed; run select to apply them\n",
  );
  assert.equal(
    saved(py),
    `version: 1
updated: ${NOW}
providers:
  - id: work
    resets_at: ${LATER}
  - id: selected
preferences:
  approved_fast:
    - {"target": "work", "until": "${LATER}"}
`,
  );
  assert.equal(runProbeCommand(argv(ts.cwd, flags), ts).status, "defer");
  assert.equal(saved(ts), assets);
  assert.deepEqual(readdirSync(ts.cwd), ["assets.yaml"]);
});

void test("P20 preserves a conflicting writer after an atomic plan is staged", (t) => {
  const assets =
    HEADER +
    `  - id: codex
    used_percent: 80
    resets_at: ${SOON}
preferences:
  approved_fast: [{target: codex, until: next-reset}]
`;
  const f = fixture(t, assets);
  const competing = assets.replace("used_percent: 80", "used_percent: 75");
  const args = argv(f.cwd, ["--provider", "codex"]);
  let samples = 0;
  let staged = 0;
  const result = runProbeCommand(args, {
    ...f,
    samplers: {
      codex() {
        samples += 1;
        return { ok: true, result: { window: "5h", used_percent: 21, resets_at: LATER } };
      },
    },
    hooks: {
      afterStage({ targetPath, stagedPath }) {
        staged += 1;
        const bytes = readFileSync(stagedPath ?? assert.fail("expected staged file"), "utf8");
        assert.ok(bytes.includes("used_percent: 21"));
        assert.ok(bytes.includes("until: next-reset"));
        assert.ok(!bytes.includes("bound:"));
        writeFileSync(targetPath, competing);
      },
    },
  });
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stdout: `action: assets changed during write; rerun orch.py probe ${args.join(" ")}\n`,
    stderr: "",
  });
  assert.equal(samples, 1);
  assert.equal(staged, 1);
  assert.equal(saved(f), competing);
  assert.ok(
    !readdirSync(f.cwd).some((name) => name.startsWith("ledger") || name.startsWith(".orch-")),
  );
});

void test("P20 binds only eligible group windows and respects simultaneous aliases", (t) => {
  const assets =
    HEADER +
    `  - id: work
    used_percent: 91
    groups:
      - name: live
        windows: [{window: 5h, used_percent: 10}, {window: session, used_percent: 12}, {window: 7d, informational: true, used_percent: 99}]
      - name: omitted
        unprobed: true
        window: 5h
        used_percent: 88
preferences:
  approved_fast: [{target: work, until: next-reset}]
`;
  parity(t, assets, ["--provider", "work"], {}, (text) => {
    const savedGrant = text.slice(text.indexOf("approved_fast"));
    assert.ok(savedGrant.includes("('work', 'live', '5h')"));
    assert.ok(savedGrant.includes("('work', 'live', 'session')"));
    assert.equal(savedGrant.split('"scope"').length, 3);
  });
});

void test("P20 respects a configured drop margin and expires backstops before sampling", (t) => {
  const assets =
    BOUND.replace("preferences:", "preferences:\n  approvals: {reset_drop_margin: 22}") +
    `    - {target: other, until: next-reset, backstop: "${NOW}"}\n`;
  parity(t, assets, ["--provider", "work"], {}, (text, stdout) => {
    assert.ok(text.includes("('work', None, 18000)"));
    assert.ok(stdout.startsWith(`advisory: grant other ended at backstop ${NOW}`));
  });
});

void test("P20 rechecks grant inputs before staging a sampled result", (t) => {
  const assets =
    HEADER + "  - id: codex\npreferences:\n  approved_fast: [{target: codex, until: next-reset}]\n";
  for (const conflict of [true, false]) {
    const f = fixture(t, assets);
    const competing = conflict ? assets.replace("next-reset", "reset") : assets + "# writer\n";
    let samples = 0;
    const result = runProbeCommand(argv(f.cwd, ["--provider", "codex"]), {
      ...f,
      samplers: {
        codex() {
          samples++;
          writeFileSync(join(f.cwd, "assets.yaml"), competing);
          return { ok: true, result: { window: "5h", used_percent: 21, resets_at: LATER } };
        },
      },
    });
    assert.equal(samples, 1);
    assert.ok(result.status === "handled");
    assert.equal(result.exitCode, conflict ? 1 : 0);
    if (conflict) assert.equal(saved(f), competing);
    else {
      assert.ok(saved(f).includes("# writer"));
      assert.ok(saved(f).includes("('codex', None, 18000)"));
    }
  }
});

void test("P20 fast defaults see a fresh next-reset grant and ignore an unbound one", (t) => {
  const assets =
    HEADER + "  - id: codex\npreferences:\n  approved_fast: [{target: codex, until: next-reset}]\n";
  const config = { ".codex/config.toml": 'service_tier = "priority"\n' };
  parity(
    t,
    assets,
    ["--provider", "codex"],
    { ...config, [rollout]: codex(LATER, 21) },
    (_, stdout) => {
      assert.ok(stdout.includes("sets priority globally"));
    },
  );
  parity(t, assets, ["--provider", "codex"], config, (_, stdout) => {
    assert.ok(stdout.includes("unapproved fast tier"));
  });
});

void test("P20 compares reset jitter at the exact microsecond boundary", (t) => {
  for (const fraction of ["000000", "000001"]) {
    const assets = BOUND.replace("used_percent: 80", 'resets_at: "2026-12-25T15:59:00Z"').replace(
      LATER,
      `2026-12-25T16:00:00.${fraction}Z`,
    );
    parity(t, assets, ["--provider", "work"], {}, (text) => {
      assert.equal(text.includes("approved_fast: []"), fraction === "000001");
    });
  }
});

for (const target of ["w", "Work", "work"]) {
  void test(`P20 resolves reset grants only against the raw provider id: ${target}`, (t) => {
    const assets =
      HEADER +
      `  - id: work
    aliases: [w]
    window: 5h
    used_percent: 40
    resets_at: ${LATER}
preferences:
  approved_emergency: [{target: "${target}:*", until: reset}]
  approved_fast: [{target: ${target}, until: next-reset}]
`;
    parity(t, assets, ["--provider", "work"], {}, (text) => {
      if (target === "work") assert.ok(text.includes("('work', None, 18000)"));
      else assert.equal(text, assets);
    });
  });
  void test(`P20 checks bound grants against the raw provider id: ${target}`, (t) => {
    const assets = BOUND.replace("id: work", "id: work\n    aliases: [w]")
      .replace("target: work", `target: ${target}`)
      .replace("used_percent: 80", "used_percent: 60");
    parity(t, assets, ["--provider", "work"], {}, (text, stdout) => {
      if (target === "work") assert.equal(text, assets);
      else assert.ok(stdout.includes(`grant ${target} ended at observed reset`));
    });
  });
}
