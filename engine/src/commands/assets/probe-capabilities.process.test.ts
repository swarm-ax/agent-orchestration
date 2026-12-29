import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../../parity/regex.ts";
import { runProbeCapabilities, runProbeCommand } from "./entry.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-25T12:00:00Z";
const CORRUPT = Buffer.from([0xff]);
const EMPTY_ASSETS = "version: 1\nproviders:\n";

function quarantine(provider = "pool-a", stamp = "2026-12-25T10:00:00Z"): object[] {
  return Array.from({ length: 12 }, (_, index) =>
    index % 3 === 0
      ? {
          event: "dispatch-check",
          ts: stamp,
          harness: "h",
          provider,
          result: "mismatch",
          mismatches: ["effort"],
        }
      : { event: "failure", ts: stamp, harness: "h", provider_instance: provider, field: "effort" },
  );
}

function checks(stamp: string, count: number): object[] {
  return Array.from({ length: count }, () => ({
    event: "dispatch-check",
    ts: stamp,
    harness: "h",
    provider: "pool-a",
    result: "ok",
  }));
}

function jsonl(rows: readonly object[]): string {
  return rows.map((row) => JSON.stringify(row) + "\n").join("");
}

type Fixture = {
  cwd: string;
  env: Record<string, string>;
};

function fixture(t: TestContext, assets?: string): Fixture {
  const cwd = mkdtempSync(join(tmpdir(), "ao-probe-cap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: "/usr/bin:/bin",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    TZ: "UTC",
    AO_NATIVE: "0",
    AO_LEDGER_CACHE: "0",
  };
  if (assets !== undefined) writeFileSync(join(cwd, "assets.yaml"), assets);
  return { cwd, env };
}

function snapshot(cwd: string): object {
  return readdirSync(cwd, { withFileTypes: true }).map((item) => [
    item.name,
    item.isFile()
      ? readFileSync(join(cwd, item.name))
      : item.isDirectory()
        ? snapshot(join(cwd, item.name))
        : "link",
  ]);
}

function python(argv: readonly string[], { cwd, env }: Fixture) {
  const result = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...argv], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return {
    status: "handled",
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function native(argv: readonly string[], input: Fixture) {
  const before = snapshot(input.cwd);
  const result = runProbeCapabilities(argv, input);
  assert.deepEqual(snapshot(input.cwd), before);
  return result;
}

function compare(
  t: TestContext,
  argv: readonly string[],
  setup: (input: Fixture) => void,
  match: RegExp,
): void {
  const oracle = fixture(t, EMPTY_ASSETS);
  const engine = fixture(t, EMPTY_ASSETS);
  setup(oracle);
  setup(engine);
  const args = ["--capabilities", "--assets", "assets.yaml", ...argv];
  const expected = python(args, oracle);
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.match(expected.stdout, match);
  assert.deepEqual(native(args, engine), expected);
}

void test("replays numbered archives before the active ledger beside relative assets", (t) => {
  compare(
    t,
    ["--now", NOW],
    ({ cwd }) => {
      const evidence = quarantine();
      writeFileSync(
        join(cwd, "ledger.jsonl.archive-0000000000000001"),
        jsonl(evidence.slice(0, 4)),
      );
      writeFileSync(
        join(cwd, "ledger.jsonl.archive-0000000000000002"),
        jsonl(evidence.slice(4, 8)),
      );
      writeFileSync(join(cwd, "ledger.jsonl"), jsonl([...evidence.slice(8), ...checks(NOW, 2)]));
    },
    pythonRegex(
      String.raw`h/pool-a effort quarantined.*\(2/5 consecutive verified checks\)\naction:`,
    ),
  );
});

void test("honors explicit ledger, offset and microsecond cutoff", (t) => {
  const setup = ({ cwd }: Fixture) => {
    mkdirSync(join(cwd, "evidence"));
    writeFileSync(join(cwd, "ledger.jsonl"), jsonl(quarantine("wrong-pool")));
    writeFileSync(
      join(cwd, "evidence/custom.jsonl"),
      jsonl([
        ...quarantine(),
        ...checks("2026-12-25T12:00:00.000001Z", 2),
        ...checks("2026-12-25T12:00:00.000002Z", 3),
      ]),
    );
  };
  compare(
    t,
    ["--ledger=./evidence/custom.jsonl", "--now=2026-12-25T07:00:00.000001-05:00"],
    setup,
    pythonRegex(String.raw`^advisory: h/pool-a .*\(2/5 consecutive verified checks\)\naction:`),
  );
  compare(
    t,
    ["--ledger", "evidence/custom.jsonl", "--now", "2026-12-25"],
    setup,
    pythonRegex(String.raw`^action:`),
  );
});

void test("caps output unless --full is supplied", (t) => {
  const setup = ({ cwd }: Fixture) => {
    const rows = Array.from({ length: 12 }, (_, index) =>
      quarantine("pool-" + String(index).padStart(2, "0")),
    ).flat();
    writeFileSync(join(cwd, "ledger.jsonl"), jsonl(rows.reverse()));
  };
  compare(
    t,
    ["--now", NOW],
    setup,
    pythonRegex(String.raw`… 2 more \(rerun with --full\)\naction:`),
  );
  compare(t, ["--full", "--now", NOW], setup, pythonRegex(String.raw`h/pool-11 .*\naction:`));
});

void test("uses default assets and wall clock when flags are absent", (t) => {
  for (const useEnv of [false, true]) {
    const oracle = fixture(t);
    const engine = fixture(t);
    for (const { cwd, env } of [oracle, engine]) {
      const folder = join(cwd, ".config/agent-orchestration");
      mkdirSync(folder, { recursive: true });
      const file = useEnv ? "other.yaml" : "assets.yaml";
      writeFileSync(join(folder, file), EMPTY_ASSETS);
      if (useEnv) Object.assign(env, { AGENT_ORCHESTRATION_ASSETS: join(folder, file) });
      writeFileSync(
        join(folder, "ledger.jsonl"),
        jsonl(quarantine("past", "2000-01-01T00:00:00Z")),
      );
    }
    const args = ["--capabilities"];
    const expected = python(args, oracle);
    assert.match(expected.stdout, pythonRegex(String.raw`h/past effort quarantined`));
    assert.deepEqual(native(args, engine), expected);
  }
});

void test("handles absent, unreadable, and invalid UTF-8 ledger evidence", (t) => {
  const args = ["--now", NOW];
  compare(t, args, () => {}, pythonRegex(String.raw`^action:`));
  compare(
    t,
    args,
    ({ cwd }) => mkdirSync(join(cwd, "ledger.jsonl")),
    pythonRegex(String.raw`^advisory: restore read access to the ledger`),
  );
  compare(
    t,
    args,
    ({ cwd }) => writeFileSync(join(cwd, "ledger.jsonl"), CORRUPT),
    pythonRegex(String.raw`^advisory: restore read access to the ledger`),
  );
});

const ARGUMENT_REFUSAL = {
  status: "handled",
  exitCode: 2,
  stdout: "",
  stderr:
    "error: invalid probe --capabilities arguments\naction: check the arguments and rerun probe --capabilities\n",
};

void test("refuses invalid flags before any writes while deferring supported options", (t) => {
  const input = fixture(t, EMPTY_ASSETS);
  for (const flag of ["--as-of", "--window"]) {
    const args = ["--capabilities", "--assets", "assets.yaml", flag, NOW];
    const expected = python(args, input);
    assert.equal(expected.exitCode, 2);
    assert.match(expected.stderr, pythonRegex(String.raw`unrecognized arguments`));
    assert.deepEqual(native(args, input), ARGUMENT_REFUSAL);
  }
  for (const flags of [
    ["--init"],
    ["--fresh"],
    ["--provider", "pool-a"],
    ["--avail", "pool-a:model"],
  ]) {
    assert.equal(
      native(["--capabilities", "--assets", "assets.yaml", ...flags], input).status,
      "defer",
    );
  }
  const before = snapshot(input.cwd);
  assert.deepEqual(runProbeCommand(["--capabilities", "--unknown"], input), ARGUMENT_REFUSAL);
  assert.deepEqual(snapshot(input.cwd), before);
});

void test("probe argument refusals agree with the isolated Python oracle", (t) => {
  const input = fixture(t, EMPTY_ASSETS);
  input.env.AGENT_ORCHESTRATION_ASSETS = join(input.cwd, "assets.yaml");
  for (const [flags, exit] of [
    [["--capabilities=true"], 2],
    [["--capabilities=false"], 2],
    [["--capabilities", "--full=true"], 2],
    [["--capabilities", "--unknown"], 2],
    [["--capabilities", "unexpected"], 2],
    [["--capabilities", "--now"], 2],
    [["--capabilities", "--assets="], 1],
    [["--capabilities", "--assets", " "], 1],
    [["--capabilities", "--ledger="], 1],
    [["--capabilities", "--ledger", " "], 1],
    [["--capabilities", "--available=true"], 0],
    [["--capabilities", "--idempotency-key", "abc123"], 0],
    [["--capabilities", "--idempotency-key=abc123"], 0],
    [["--capabilities", "--idempotency-k", "abc123"], 0],
    [["--cap", "--capabilities"], 0],
    [["--capabilities", "--full", "--full"], 0],
    [["--capabilities", "--capabilities"], 0],
    [["--capabilities", "--assets", "assets.yaml", "--assets", "assets.yaml"], 0],
    [["--capabilities", "--unknown", "--help"], 0],
    [["--capabilities", "unexpected", "--he"], 0],
    [["--capabilities", "--unknown", "-hh"], 0],
  ] as const) {
    const label = JSON.stringify(flags);
    const expected = python(flags, input);
    assert.equal(expected.exitCode, exit, label + expected.stdout + expected.stderr);
    const before = snapshot(input.cwd);
    const result = runProbeCommand(flags, input);
    assert.deepEqual(snapshot(input.cwd), before, label);
    if (exit === 2) {
      assert.ok(expected.stderr.includes("error:"), label);
      assert.deepEqual(result, ARGUMENT_REFUSAL, label);
    } else {
      assert.equal(result.status, "defer", label);
    }
  }
  assert.equal(python(["--cap"], input).exitCode, 0);
  assert.equal(runProbeCommand(["--cap"], input).status, "defer");
});

void test("defers unsupported state and ledger layouts before any writes", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  for (const assets of [
    undefined,
    "providers:\n  - id: codex\n",
    "providers:\n  - id: manual\n    status: exhausted\n    exhausted_until: 2025-12-25\n",
  ]) {
    assert.equal(native(args, fixture(t, assets)).status, "defer");
  }
  for (const suffix of [".order", ".usage.jsonl", ".rollup-0000000000000001"]) {
    const input = fixture(t, EMPTY_ASSETS);
    writeFileSync(join(input.cwd, "ledger.jsonl" + suffix), "");
    assert.equal(native(args, input).status, "defer");
  }
  const linked = fixture(t, EMPTY_ASSETS);
  writeFileSync(join(linked.cwd, "actual.jsonl"), jsonl(quarantine()));
  symlinkSync("actual.jsonl", join(linked.cwd, "ledger.jsonl"));
  assert.equal(native(args, linked).status, "defer");
});

void test("replays friction and same-time verified checks for a manual pool with caching enabled", (t) => {
  compare(
    t,
    ["--now", NOW],
    ({ cwd, env }) => {
      env.AO_LEDGER_CACHE = "1";
      writeFileSync(
        join(cwd, "assets.yaml"),
        [
          "providers:",
          "  - id: pool-a",
          "    status: ok",
          "preferences:",
          "  approved_emergency: []",
          "followups: []",
          "",
        ].join("\n"),
      );
      const friction = Array.from({ length: 12 }, () => ({
        event: "friction",
        harness: "h",
        provider: "pool-a",
        ts: NOW,
        failure_class: "tool",
        capability_field: "effort",
      }));
      writeFileSync(join(cwd, "ledger.jsonl"), jsonl([...checks(NOW, 2), ...friction]));
    },
    pythonRegex(String.raw`^advisory: h/pool-a .*\(2/5 consecutive verified checks\)\naction:`),
  );
});

void test("declines evidence outside the native reader's supported representations", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  for (const data of ["not JSON\n", jsonl(quarantine("pool-a", "2026-W54-5T10:00:00Z"))]) {
    const input = fixture(t, EMPTY_ASSETS);
    writeFileSync(join(input.cwd, "ledger.jsonl"), data);
    assert.equal(native(args, input).status, "defer");
  }
  const cached = fixture(t, EMPTY_ASSETS);
  cached.env.AO_LEDGER_CACHE = "1";
  writeFileSync(join(cached.cwd, "ledger.jsonl.selection-cache.json"), "{}");
  assert.equal(native(args, cached).status, "defer");
});

for (const [variable, defaultDir, file, content] of [
  ["CODEX_HOME", ".codex", "config.toml", 'service_tier = "fast"\n'],
  ["CLAUDE_CONFIG_DIR", ".claude", "settings.json", '{"fastMode":true}\n'],
] as const) {
  void test(`defers fast-tier advice from ${variable} or its default directory`, (t) => {
    const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
    for (const override of [false, true]) {
      const setup = (): Fixture => {
        const input = fixture(t, EMPTY_ASSETS);
        const dir = override ? "custom-config" : defaultDir;
        if (override) input.env[variable] = dir;
        mkdirSync(join(input.cwd, dir));
        writeFileSync(join(input.cwd, dir, file), content);
        return input;
      };
      const expected = python(args, setup());
      assert.equal(expected.exitCode, 0, expected.stderr);
      assert.ok(expected.stdout.includes("restore "));
      assert.ok(expected.stdout.includes(file));
      assert.equal(native(args, setup()).status, "defer");
    }
  });
}

for (const flag of ["--assets", "--ledger"]) {
  for (const value of ["", "   ", "\u0085"]) {
    void test(`defers ${flag} with blank value of length ${value.length} to Python`, (t) => {
      const input = fixture(t, EMPTY_ASSETS);
      input.env.AGENT_ORCHESTRATION_ASSETS = "assets.yaml";
      if (flag === "--assets" && value !== "") writeFileSync(join(input.cwd, value), EMPTY_ASSETS);
      const args = ["--capabilities", "--now", NOW, flag, value];
      const expected = python(args, input);
      assert.equal(expected.exitCode, 1, expected.stderr);
      assert.ok(expected.stdout.includes(`${flag} requires a non-empty path`));
      assert.equal(native(args, input).status, "defer");
    });
  }
}

void test("defers fast-tier lookup when Python normalizes parent components", (t) => {
  const setup = (): Fixture => {
    const input = fixture(t, EMPTY_ASSETS);
    input.env.CODEX_HOME = "nonexistent/..";
    writeFileSync(join(input.cwd, "config.toml"), 'service_tier = "fast"\n');
    return input;
  };
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  const expected = python(args, setup());
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.ok(expected.stdout.includes("config.toml service_tier to default"));
  assert.equal(native(args, setup()).status, "defer");
});

for (const aliases of ["[route]", "{t3: [Route]}"]) {
  void test(`capability evidence keeps dispatch identity with ${aliases}`, (t) => {
    compare(
      t,
      ["--now", NOW],
      ({ cwd, env }) => {
        env.AO_ENGINE = "python";
        env.T3CODE_THREAD_ID = "test";
        writeFileSync(
          join(cwd, "assets.yaml"),
          `providers:\n  - id: pool-a\n    aliases: ${aliases}\n`,
        );
        writeFileSync(
          join(cwd, "ledger.jsonl"),
          jsonl(["route", "ROUTE", "unknown", "pool-a"].flatMap((id) => quarantine(id))),
        );
      },
      pythonRegex("advisory:"),
    );
  });
}

void test("capabilities defer before writes on conflicting aliases or a configured account", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml"];
  const input = fixture(t, "providers:\n  - id: claude\n    aliases: {t3: [route]}\n");
  input.env.T3CODE_THREAD_ID = "test";
  mkdirSync(join(input.cwd, ".claude"));
  assert.equal(native(args, input).status, "defer");
  const conflict = fixture(t, "providers:\n  - id: one\n    aliases: [Two]\n  - id: two\n");
  assert.equal(native(args, conflict).status, "defer");
});

void test("expired individual lockout requires a probe write even in an ok group", (t) => {
  for (const id of ["manual", "codex"]) {
    const yaml = `providers:
  - id: ${id}
    aliases: {t3: route}
    groups:
      - name: primary
        status: ok
        models: [example]
        exhausted_models: {example: "2026-12-24T12:00:00+00:00"}
`;
    const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
    const oracle = fixture(t, yaml);
    oracle.env.AO_ENGINE = "python";
    if (id === "codex") oracle.env.T3CODE_THREAD_ID = "test";
    assert.ok(python(args, oracle).stdout.includes("expired individual lockout cleared"));
    assert.ok(!readFileSync(join(oracle.cwd, "assets.yaml"), "utf8").includes("exhausted_models"));
    const input = fixture(t, yaml);
    if (id === "codex") input.env.T3CODE_THREAD_ID = "test";
    assert.equal(native(args, input).status, "defer");
  }
});

for (const TZ of ["America/New_York", "Etc/GMT+7"])
  void test(`a naive --now and a new file's date use the caller's zone ${TZ || '""'}`, (t) => {
    const prior = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    t.after(() => {
      if (prior === undefined) delete process.env.TZ;
      else process.env.TZ = prior;
    });
    // One check sits just inside each side of the cutoff, for every offset under test.
    const checksAround = jsonl(
      [0, 4, 5, 7, 9].flatMap((hours) =>
        checks(`2026-12-25T${String(12 + hours).padStart(2, "0")}:00:00+00:00`, 1),
      ),
    );
    for (const argv of [
      ["--now", "2026-12-25T12:00:00"],
      ["--now", "2026-12-25"],
    ])
      for (const assets of [EMPTY_ASSETS, ""]) {
        const oracle = fixture(t, assets);
        const engine = fixture(t, assets);
        for (const box of [oracle, engine]) {
          box.env.TZ = TZ;
          writeFileSync(join(box.cwd, "ledger.jsonl"), jsonl(quarantine()) + checksAround);
        }
        const args = ["--capabilities", "--assets", "assets.yaml", ...argv];
        assert.deepEqual(runProbeCapabilities(args, engine), python(args, oracle));
        assert.deepEqual(
          readFileSync(join(engine.cwd, "assets.yaml"), "utf8"),
          readFileSync(join(oracle.cwd, "assets.yaml"), "utf8"),
        );
      }
  });

// Route | answered | deferred unchanged | never
// capability | week/basic, offset seconds, fallback | unsafe zone or date | round across cutoff
// live | exact reset/lock instant | uncertain clock | sample or lock on defer
// history | naive UTC, exact age and reset | UTC overflow | use display time for ordering
void test("probe cutoff keeps week evidence and the last admitted microsecond", (t) => {
  for (const value of ["2026-W52-5T12:00:30.000001+00:00:30", "20261225T070000,000001-05"]) {
    compare(
      t,
      ["--now", value],
      ({ cwd }) => {
        writeFileSync(
          join(cwd, "ledger.jsonl"),
          jsonl([
            ...checks("20261225T120000.000002Z", 3),
            ...quarantine("pool-a", "2026-W52-5T10Z"),
            ...checks("2026W525T120000.000001Z", 2),
          ]),
        );
      },
      pythonRegex(String.raw`2/5 consecutive verified checks`),
    );
  }
  compare(t, ["--now", "bogus"], () => {}, pythonRegex(String.raw`^action:`));
});

void test("unprovable probe clocks leave even missing assets untouched", (t) => {
  for (const [TZ, value] of [
    ["UTC", "2026-02-30"],
    ["UTC", "2026-12-25T12+25"],
    ["EST5EDT", NOW],
    ["Invalid/Zone", NOW],
    ["", NOW],
    [":/tmp/zone", NOW],
    ["right/UTC", NOW],
  ] as const) {
    const box = fixture(t);
    box.env.TZ = TZ;
    assert.equal(
      native(["--capabilities", "--assets", "assets.yaml", "--now", value], box).status,
      "defer",
    );
  }
});
