import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  NOW,
  EMPTY_ASSETS,
  fixture,
  compare,
  snapshot,
  native,
  python,
  quarantine,
  jsonl,
  checks,
  type Fixture,
} from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { beforeEffects } from "../../slice-router/wrote.ts";
import { runProbeCapabilities, runProbeCommand } from "./entry.ts";
const CORRUPT = Buffer.from([0xff]);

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
    [
      "--ledger=ledger.jsonl",
      "--led=./evidence/custom.jsonl",
      "--now=2026-12-25",
      "--n=2026-12-25T07:00:00.000001-05:00",
    ],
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

void test("refuses invalid flags before any writes while admitting probe options and deferring keyed runs", (t) => {
  const input = fixture(t, EMPTY_ASSETS);
  for (const flag of ["--as-of", "--window"]) {
    const args = ["--capabilities", "--assets", "assets.yaml", flag, NOW];
    const expected = python(args, input);
    assert.equal(expected.exitCode, 2);
    assert.match(expected.stderr, pythonRegex(String.raw`unrecognized arguments`));
    assert.deepEqual(native(args, input), expected);
  }
  for (const flags of [["--init"], ["--fresh"], ["--provider", "pool-a"]]) {
    const oracle = fixture(t, EMPTY_ASSETS);
    const engine = fixture(t, EMPTY_ASSETS);
    const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW, ...flags];
    assert.deepEqual(runProbeCapabilities(args, engine), python(args, oracle));
  }
  assert.equal(
    native(["--capabilities", "--assets", "assets.yaml", "--idempotency-key", "k"], input).status,
    "defer",
  );
  const before = snapshot(input.cwd);
  const unknown = ["--capabilities", "--unknown"];
  assert.deepEqual(runProbeCommand(unknown, input), python(unknown, input));
  assert.deepEqual(snapshot(input.cwd), before);
});

void test("a fresh capability probe invokes the supplied sampler and defers only when keyed", (t) => {
  const input = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
  input.env.AGENT_ORCHESTRATION_ASSETS = join(input.cwd, "assets.yaml");
  writeFileSync(join(input.cwd, "ledger.jsonl"), "{}\n");
  const before = snapshot(input.cwd);
  const blocked = t.mock.fn(() => assert.fail("keyed capability preflight invoked a sampler"));
  const keyed = beforeEffects(() =>
    runProbeCommand(["--capabilities", "--fr", "--idempotency-key=test"], {
      ...input,
      samplers: { claude: blocked },
    }),
  );
  assert.deepEqual(keyed, { status: "defer", reason: "probe --idempotency-key needs Python" });
  assert.equal(blocked.mock.callCount(), 0);
  assert.deepEqual(snapshot(input.cwd), before);

  const sampled = t.mock.fn(() => ({
    ok: true as const,
    result: { used_percent: 42, window: "5h", resets_at: "2026-12-25T16:00:00+00:00" },
  }));
  const res = runProbeCommand(["--capabilities", "--fr", "--now", NOW], {
    ...input,
    samplers: { claude: sampled },
  });
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0, res.stdout + res.stderr);
  assert.equal(sampled.mock.callCount(), 1);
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
    const keyed = flags.some((flag) => flag.startsWith("--idempotency"));
    if (keyed) assert.equal(result.status, "defer", label);
    else assert.deepEqual(result, expected, label);
  }
  assert.deepEqual(runProbeCommand(["--cap"], input), python(["--cap"], input));
});

void test("an unscoped and scoped capability probe handle harness overlays matching Python", (t) => {
  const yaml = EMPTY_ASSETS + "  - id: manual\nharnesses: {t3: {providers: {manual: {}}}}\n";
  for (const extra of [[], ["--available", "manual:m"]]) {
    const oracle = fixture(t, yaml);
    const engine = fixture(t, yaml);
    oracle.env.AGENT_ORCHESTRATION_HARNESS = "t3";
    engine.env.AGENT_ORCHESTRATION_HARNESS = "t3";
    const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW, ...extra];
    const expected = python(args, oracle);
    assert.equal(expected.exitCode, 0, expected.stderr);
    assert.deepEqual(native(args, engine), expected);
  }
});

void test("handles missing assets, codex, and expired manual pools while deferring unsafe ledger layouts", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  for (const assets of [
    undefined,
    "providers:\n  - id: codex\n",
    "providers:\n  - id: manual\n    status: exhausted\n    exhausted_until: 2025-12-25\n",
  ]) {
    const oracle = fixture(t, assets);
    const engine = fixture(t, assets);
    const expected = python(args, oracle);
    assert.equal(expected.exitCode, 0, expected.stderr);
    assert.deepEqual(runProbeCapabilities(args, engine), {
      ...expected,
      stdout: expected.stdout.replaceAll(oracle.cwd, engine.cwd),
    });
  }
  for (const suffix of [".rollup-0000000000000001"]) {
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
  for (const data of [jsonl(quarantine("pool-a", "2026-W54-5T10:00:00Z"))]) {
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
  void test(`matches Python fast-tier advice from ${variable} or its default directory`, (t) => {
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
      const oracle = setup();
      const engine = setup();
      const expected = python(args, oracle);
      assert.equal(expected.exitCode, 0, expected.stderr);
      assert.ok(expected.stdout.includes("restore "));
      assert.ok(expected.stdout.includes(file));
      assert.deepEqual(native(args, engine), {
        ...expected,
        stdout: expected.stdout.replaceAll(oracle.cwd, engine.cwd),
      });
    }
  });
}

for (const flag of ["--assets", "--ledger"]) {
  for (const value of ["", "   ", "\u0085"]) {
    void test(`rejects ${flag} with blank value of length ${value.length} before I/O`, (t) => {
      const input = fixture(t, EMPTY_ASSETS);
      input.env.AGENT_ORCHESTRATION_ASSETS = "assets.yaml";
      if (flag === "--assets" && value !== "") writeFileSync(join(input.cwd, value), EMPTY_ASSETS);
      const args = ["--capabilities", "--now", NOW, flag, value];
      const expected = python(args, input);
      assert.equal(expected.exitCode, 1, expected.stderr);
      assert.ok(expected.stdout.includes(`${flag} requires a non-empty path`));
      assert.deepEqual(native(args, input), expected);
    });
  }
}

void test("handles fast-tier lookup when parent components normalize matching Python", (t) => {
  const setup = (): Fixture => {
    const input = fixture(t, EMPTY_ASSETS);
    input.env.CODEX_HOME = "nonexistent/..";
    writeFileSync(join(input.cwd, "config.toml"), 'service_tier = "fast"\n');
    return input;
  };
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  const oracle = setup();
  const engine = setup();
  const expected = python(args, oracle);
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.ok(expected.stdout.includes("config.toml service_tier to default"));
  assert.deepEqual(native(args, engine), {
    ...expected,
    stdout: expected.stdout.replaceAll(oracle.cwd, engine.cwd),
  });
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

void test("capabilities defer on conflicting aliases and report unverified for credential-less .claude", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  const yaml = "providers:\n  - id: claude\n    aliases: {t3: [route]}\n";
  const oracle = fixture(t, yaml);
  const engine = fixture(t, yaml);
  for (const box of [oracle, engine]) {
    box.env.T3CODE_THREAD_ID = "test";
    mkdirSync(join(box.cwd, ".claude"));
  }
  const expected = python(args, oracle);
  assert.deepEqual(runProbeCapabilities(args, engine), {
    ...expected,
    stdout: expected.stdout.replaceAll(oracle.cwd, engine.cwd),
  });
  const conflict = fixture(t, "providers:\n  - id: one\n    aliases: [Two]\n  - id: two\n");
  assert.equal(native(args, conflict).status, "defer");
});

void test("expired individual lockout clears natively in --capabilities matching Python", (t) => {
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
    const engine = fixture(t, yaml);
    oracle.env.AO_ENGINE = "python";
    if (id === "codex") {
      oracle.env.T3CODE_THREAD_ID = "test";
      engine.env.T3CODE_THREAD_ID = "test";
    }
    const expected = python(args, oracle);
    assert.ok(expected.stdout.includes("expired individual lockout cleared"));
    assert.ok(!readFileSync(join(oracle.cwd, "assets.yaml"), "utf8").includes("exhausted_models"));
    assert.deepEqual(runProbeCapabilities(args, engine), {
      ...expected,
      stdout: expected.stdout.replaceAll(oracle.cwd, engine.cwd),
    });
    assert.equal(
      readFileSync(join(engine.cwd, "assets.yaml"), "utf8"),
      readFileSync(join(oracle.cwd, "assets.yaml"), "utf8"),
    );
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
