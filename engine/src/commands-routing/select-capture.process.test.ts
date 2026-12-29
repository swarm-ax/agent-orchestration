import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { missingCacheAction } from "../host/discovery-guard.ts";
import { buildDiscoveryCache, readDiscoveryCache, writeDiscoveryCache } from "../host/discovery.ts";
import { runSelect } from "./select.ts";

const wire = new URL("../slice-router/wire-native.ts", import.meta.url);
const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const args = ["select", "--complexity", "standard", "--risk", "low"];

function sandbox(t: TestContext, adapterBody: string) {
  const cwd = mkdtempSync(join(tmpdir(), "ao-select-capture-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cache = join(cwd, "discovery.json");
  const assets = join(cwd, "assets.yaml");
  const adapter = join(cwd, "codex");
  writeFileSync(adapter, "#!/bin/sh\n" + adapterBody + "\n", { mode: 0o700 });
  const yaml = "version: 1\nproviders: [{id: codex, status: ok}]\n";
  writeFileSync(assets, yaml);
  return {
    cache,
    assetsFile: assets,
    assets: parseYaml(yaml) as YamlMap,
    options: {
      cwd,
      encoding: "utf8" as const,
      env: {
        PATH: cwd + ":/usr/bin:/bin",
        HOME: cwd,
        XDG_CONFIG_HOME: cwd,
        XDG_STATE_HOME: cwd,
        AO_ENGINE: "ts",
        AO_DISCOVERY_FILE: cache,
        AGENT_ORCHESTRATION_HARNESS: "codex",
        AGENT_ORCHESTRATION_ASSETS: assets,
      },
    },
  };
}

const adapter = `[ "$*" = 'debug models' ] || exit 1
printf '%s' '{"models":[{"slug":"gpt-6-2-sol","visibility":"list"}]}'`;

function runNative(
  argv: string[],
  options: Omit<ReturnType<typeof sandbox>["options"], "env"> & { env: NodeJS.ProcessEnv },
) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runNativePorted } from ${JSON.stringify(wire.href)};
process.exitCode = (await runNativePorted(${JSON.stringify(argv)})) ?? 97;`,
    ],
    options,
  );
}

function seedStale(box: ReturnType<typeof sandbox>) {
  writeDiscoveryCache(
    box.cache,
    buildDiscoveryCache({
      harness: "codex",
      source: "cli",
      assets: box.assets,
      now: new Date("2000-01-01T00:00:00Z"),
      providers: [{ id: "codex", can_run_child: true, models: ["old-model"] }],
    }),
  );
}

for (const initial of ["missing", "stale"]) {
  void test(`native select refreshes a ${initial} discovery snapshot`, (t) => {
    const box = sandbox(t, adapter);
    if (initial === "stale") seedStale(box);
    const actual = runNative(args, box.options);
    assert.equal(actual.status, 0, actual.stdout + actual.stderr);
    assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex:gpt-6-2-sol"]);
    assert.equal(readDiscoveryCache(box.cache)?.source, "cli");
    const expected = spawnSync(
      "python3",
      ["-I", oracle.pathname, ...args, "--available", `@${box.cache}`],
      { ...box.options, env: { ...box.options.env, _AO_HANDED_OFF: "1" } },
    );
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
  });
}

void test("a refused rubric publishes the snapshot and answers as Python", (t) => {
  const box = sandbox(t, adapter);
  const refused = [...args, "--rubric", "size=1"];
  const actual = runNative(refused, box.options);
  assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex:gpt-6-2-sol"]);
  const expected = spawnSync(
    "python3",
    ["-I", oracle.pathname, ...refused, "--available", `@${box.cache}`],
    { ...box.options, env: { ...box.options.env, _AO_HANDED_OFF: "1" } },
  );
  assert.equal(expected.status, 1);
  assert.deepEqual(
    [actual.status, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
});

void test("failed capture preserves the missing-cache hold and the stale snapshot", (t) => {
  const box = sandbox(t, "printf '%s' 'diagnostic' >&2; exit 1");
  seedStale(box);
  const before = readFileSync(box.cache);
  const actual = runNative(args, box.options);
  assert.deepEqual(
    [actual.status, actual.stdout, actual.stderr],
    [1, missingCacheAction("codex") + "\n", ""],
  );
  assert.deepEqual(readFileSync(box.cache), before);
});

for (const flags of [["--ui"], ["--ref", "item", "--implementer", "gpt-6-2-sol"]]) {
  void test(`raw select with ${flags[0]} defers without publishing a snapshot`, (t) => {
    const box = sandbox(t, adapter);
    const actual = runNative([...args, ...flags], box.options);
    assert.deepEqual([actual.status, actual.stdout, actual.stderr], [97, "", ""]);
    assert.equal(existsSync(box.cache), false);
  });
}

for (const [label, slug] of [
  ["comma", "bad,pair"],
  ["escape", "bad\u001bpair"],
  ["non-ASCII", "badépair"],
] as const) {
  void test(`native select defers captured offers containing ${label}`, (t) => {
    const payload = JSON.stringify({ models: [{ slug, visibility: "list" }] });
    const box = sandbox(t, `printf '%s' '${payload}'`);
    const actual = runNative(["select"], box.options);
    assert.deepEqual([actual.status, actual.stdout, actual.stderr], [97, "", ""]);
    assert.equal(existsSync(box.cache), false);
  });
}

for (const flags of [
  ["--ui"],
  ["--ref", "item", "--implementer", "gpt-6-2-sol"],
  ["--rubric", "fixture", "--base", "main"],
  ["--phase", "review"],
  [],
]) {
  const shape = flags[0] ?? "unsupported assets";
  void test(`select captures once when ${shape} defers to Python`, (t) => {
    const box = sandbox(
      t,
      `printf 'attempt\\n' >> attempts
[ "$(wc -l < attempts)" -eq 1 ] || exit 1
${adapter}`,
    );
    if (flags.length === 0)
      writeFileSync(
        box.assetsFile,
        readFileSync(box.assetsFile, "utf8") + "harnesses: {codex: {}}\n",
      );
    const { cwd } = box.options;
    writeFileSync(
      join(cwd, "python3"),
      '#!/bin/sh\nfor arg do\n  if [ "$arg" = "@$AO_DISCOVERY_FILE" ]; then exit 73; fi\ndone\nexit 74\n',
      { mode: 0o700 },
    );
    const entry = new URL("../native.ts", import.meta.url);
    const actual = spawnSync(process.execPath, [entry.pathname, ...args, ...flags], box.options);
    assert.deepEqual([actual.status, actual.stdout, actual.stderr], [73, "", ""]);
    assert.equal(readFileSync(join(cwd, "attempts"), "utf8"), "attempt\n");
    assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex:gpt-6-2-sol"]);
  });
}

for (const location of ["default path", "environment override"]) {
  void test(`native select captures once with no assets file at the ${location}`, (t) => {
    const box = sandbox(
      t,
      `printf 'attempt\\n' >> attempts
${adapter}`,
    );
    rmSync(box.assetsFile);
    const options = {
      ...box.options,
      env: {
        ...box.options.env,
        AGENT_ORCHESTRATION_ASSETS: location === "default path" ? "" : box.assetsFile,
      },
    };
    const selectArgs = ["select", "--role", "reviewer"];
    const actual = runNative(selectArgs, options);
    assert.equal(readFileSync(join(options.cwd, "attempts"), "utf8"), "attempt\n");
    assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex:gpt-6-2-sol"]);
    const expected = spawnSync(
      "python3",
      ["-I", oracle.pathname, ...selectArgs, "--available", `@${box.cache}`],
      { ...options, env: { ...options.env, _AO_HANDED_OFF: "1" } },
    );
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
  });
}

for (const kind of ["oversized", "unreadable", "directory", "dangling symlink"]) {
  void test(`direct select defers with ${kind} assets without capturing discovery`, (t) => {
    if (kind === "unreadable" && process.getuid?.() === 0) {
      t.skip("root can read files with mode 000");
      return;
    }
    const box = sandbox(
      t,
      `printf 'attempt\n' >> attempts
${adapter}`,
    );
    if (kind === "oversized") {
      const original = readFileSync(box.assetsFile, "utf8");
      writeFileSync(box.assetsFile, original + "#" + " ".repeat(1024 * 1024) + "\n");
    } else if (kind === "unreadable") {
      chmodSync(box.assetsFile, 0o000);
    } else {
      rmSync(box.assetsFile);
      if (kind === "directory") mkdirSync(box.assetsFile);
      else symlinkSync("missing-assets.yaml", box.assetsFile);
    }
    const { cwd, env } = box.options;
    const result = runSelect(["--role", "reviewer"], {
      cwd,
      repoRoot: cwd,
      env,
      assetsPath: box.assetsFile,
    });
    assert.deepEqual(result, { kind: "defer", reason: "assets cannot be read" });
    assert.equal(existsSync(join(cwd, "attempts")), false);
    assert.equal(existsSync(box.cache), false);
  });
}

void test("failed CLI refresh uses a verified snapshot once per hour without publishing on defer", (t) => {
  const box = sandbox(t, "exit 1");
  const cache = buildDiscoveryCache({
    harness: "codex",
    source: "cli",
    assets: box.assets,
    now: new Date(Date.now() - 600000),
    providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
  });
  writeDiscoveryCache(box.cache, cache);
  const deferred = runNative([...args, "--ui"], box.options);
  assert.deepEqual([deferred.status, deferred.stdout, deferred.stderr], [97, "", ""]);
  const first = runNative(args, box.options);
  assert.deepEqual([first.status, first.stderr], [0, "note: using stale codex discovery cache\n"]);
  assert.equal(runNative(args, box.options).stderr, "");
  assert.equal(readDiscoveryCache(box.cache)?.captured_at, cache.captured_at);
});

void test("native select refreshes a fresh T3 ACP capture when its export changes", (t) => {
  const box = sandbox(t, adapter);
  const file = join(box.options.cwd, "export.json");
  const env = {
    ...box.options.env,
    AGENT_ORCHESTRATION_HARNESS: undefined,
    T3_ACP_MCP_ENDPOINT: "http://localhost",
    T3_ACP_MCP_NODE: "fixture",
    AO_HARNESS_DISCOVERY_FILE: file,
  };
  for (const model of ["gpt-6-2-sol", "gpt-6-1-terra"]) {
    writeFileSync(
      file,
      JSON.stringify({ providers: [{ id: "codex", canRunChildTask: true, models: [model] }] }),
    );
    const actual = runNative(args, { ...box.options, env });
    assert.equal(actual.status, 0, actual.stdout + actual.stderr);
    assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, [`codex:${model}`]);
  }
});

void test("a refused cooldown group publishes no captured snapshot", (t) => {
  const box = sandbox(t, adapter);
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const row = {
    event: "capacity",
    ts: new Date(Date.now() - 60_000).toISOString(),
    provider: "codex",
    model: "gpt-6-2-sol",
    until: later,
  };
  writeFileSync(join(box.options.cwd, "ledger.jsonl"), JSON.stringify(row) + "\n");
  const yaml = "version: 1\nproviders: [{id: codex, status: ok, groups: broken}]\n";
  writeFileSync(box.assetsFile, yaml);
  const actual = runNative(args, box.options);
  assert.deepEqual(
    [actual.status, actual.stdout, actual.stderr],
    [1, "error: groups must be a list\naction: make groups a list in assets.yaml and rerun\n", ""],
  );
  assert.equal(existsSync(box.cache), false);
  const expected = spawnSync(
    "python3",
    ["-I", oracle.pathname, ...args, "--available", "codex:gpt-6-2-sol"],
    { ...box.options, env: { ...box.options.env, _AO_HANDED_OFF: "1" } },
  );
  assert.equal(expected.status, 1, expected.stdout + expected.stderr);
  assert.equal(expected.stdout, "");
});

for (const [name, until, capture] of [
  ["compact offset", "2030-01-01T00:00:00+0000", false],
  ["extended offset", "2030-01-01T00:00:00+00:00", true],
  ["short fraction", "2030-01-01T00:00:00.1Z", false],
] as const) {
  void test(`select discovery with approval using ${name}`, (t) => {
    const box = sandbox(t, `touch attempts\n${adapter}`);
    const { cwd, env } = box.options;
    const yaml = readFileSync(box.assetsFile, "utf8");
    writeFileSync(
      box.assetsFile,
      yaml +
        `preferences:
  approved_fast:
    - target: codex
      until: "${until}"
`,
    );
    const result = runSelect(args.slice(1), {
      cwd,
      repoRoot: cwd,
      env,
      assetsPath: box.assetsFile,
    });
    assert.equal(existsSync(join(cwd, "attempts")), capture);
    if (!capture) {
      assert.deepEqual(result, { kind: "defer", reason: "approval deadline needs Python" });
      assert.equal(existsSync(box.cache), false);
    }
  });
}
