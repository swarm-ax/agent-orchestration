import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { runDiscover } from "../commands/ops/discover.ts";
import { prepareBridgeArgv } from "../slice-router/bridge-discovery.ts";
import { readDiscoveryCache } from "./discovery.ts";

function sandbox(t: { after: (fn: () => void) => void }) {
  const cwd = mkdtempSync(join(tmpdir(), "ao-discovery-capture-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cache = join(cwd, "discovery.json");
  const assets = join(cwd, "assets.yaml");
  return {
    cwd,
    cache,
    assets,
    env: {
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      XDG_STATE_HOME: cwd,
      PATH: cwd + ":/bin:/usr/bin",
      AO_ENGINE: "ts",
      AO_DISCOVERY_FILE: cache,
      AGENT_ORCHESTRATION_ASSETS: assets,
    },
  };
}

void test("Codex capture reads fixed argv and stores only visible model IDs", (t) => {
  const box = sandbox(t);
  writeFileSync(
    join(box.cwd, "codex"),
    `#!/bin/sh
[ "$*" = 'debug models' ] || exit 1
printf '%s' '{"models":[{"slug":"m1","visibility":"list","ignored":"discard-me"},{"slug":"hidden","visibility":"hide"}]}'
`,
    { mode: 0o700 },
  );
  const env = { ...box.env, CODEX_THREAD_ID: "fixture" };
  const result = runDiscover(["--capture"], { ...box, env });
  assert.equal(result.exitCode, 0, result.stdout);
  const cache = readDiscoveryCache(box.cache);
  assert.equal(cache?.source, "cli");
  assert.equal(cache.ttl_seconds, 300);
  assert.deepEqual(cache.pairs, ["codex:m1"]);
  assert.equal(readFileSync(box.cache, "utf8").includes("discard-me"), false);
  writeFileSync(box.assets, "providers: [{id: codex_work, probe: {kind: codex}}]\n");
  assert.equal(runDiscover(["--capture"], { ...box, env }).exitCode, 0);
  assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex_work:m1"]);
  writeFileSync(box.assets, "providers: [{id: codex_work, probe: {kind: codex}}, {id: codex}]\n");
  assert.equal(runDiscover(["--capture"], { ...box, env }).exitCode, 0);
  assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["codex:m1"]);
});

void test("omitted bridge input captures configured argv literally and reuses the fresh cache", (t) => {
  const box = sandbox(t);
  const adapter = join(box.cwd, "adapter");
  writeFileSync(
    adapter,
    `#!/bin/sh
[ "$1" = '$(exit 1); literal' ] || exit 1
printf '%s' '{"providers":[{"providerInstanceId":"pool","canRunChildTask":true,"models":["m1"]},{"providerInstanceId":"disabled","canRunChildTask":false,"models":["m2"]}]}'
`,
    { mode: 0o700 },
  );
  writeFileSync(
    box.assets,
    `providers: [{id: pool}]
harnesses:
  test-harness:
    discovery_command: [${JSON.stringify(adapter)}, '$(exit 1); literal']
`,
  );
  const opts = { ...box, env: { ...box.env, AGENT_ORCHESTRATION_HARNESS: "test-harness" } };
  const argv = ["select", "--role", "implementer"];
  const expected = { status: "run", argv: [...argv, "--available", `@${box.cache}`] };
  assert.deepEqual(prepareBridgeArgv(argv, opts), expected);
  assert.equal(readDiscoveryCache(box.cache)?.providers.length, 2);
  rmSync(box.cache);
  const escalate = [
    "escalate",
    "--role",
    "implementer",
    "--ref",
    "item",
    "--current",
    "pool:m1",
    "--cause",
    "rework",
  ];
  assert.deepEqual(
    prepareBridgeArgv(escalate, {
      ...opts,
      env: { ...opts.env, AO_ENGINE: "hybrid" },
    }),
    { status: "run", argv: [...escalate, "--available", `@${box.cache}`] },
  );
  rmSync(adapter);
  assert.deepEqual(prepareBridgeArgv(argv, opts), expected);
});

void test("hook forwards only the matching response and exits silently for a Python pin", (t) => {
  const box = sandbox(t);
  const hook = new URL("../../tooling/discovery-post-tool-use.ts", import.meta.url);
  const launcher = join(box.cwd, "orch");
  const recorded = join(box.cwd, "input");
  writeFileSync(
    launcher,
    `#!/bin/sh
[ "$*" = 'discover --from - --source hook' ] || exit 1
/bin/cat > ${JSON.stringify(recorded)}
exit 1
`,
  );
  const response = {
    content: [{ type: "text", text: JSON.stringify({ providers: [{ id: "pool" }] }) }],
  };
  const invoke = (engine: string, tool: string) =>
    spawnSync(process.execPath, [hook.pathname, launcher], {
      encoding: "utf8",
      env: { ...box.env, AO_ENGINE: engine },
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: tool,
        tool_response: response,
      }),
    });
  for (const result of [
    invoke("python", "mcp__test__orchestrator_capabilities"),
    invoke("ts", "mcp__test__other"),
  ]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.throws(() => readFileSync(recorded), { code: "ENOENT" });
  }
  const result = invoke("ts", "mcp__test__orchestrator_capabilities");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(readFileSync(recorded, "utf8")), response);
});

void test("declared profile only exposes the configured pool's catalog family", (t) => {
  const box = sandbox(t);
  writeFileSync(
    join(box.cwd, "catalog.local.yaml"),
    "models:\n  - {id: dialect-one, family: fixture-family}\n  - {id: other, family: different}\n",
  );
  const setup = (pools: string) =>
    writeFileSync(
      box.assets,
      `providers: [{id: pool}, {id: other}]
harnesses:
  declared-harness:
    providers: {${pools}}
    discovery_profile: fixture-family
`,
    );
  const args = ["--capture", "--harness", "declared-harness"];
  setup("pool: {}");
  assert.equal(runDiscover(args, box).exitCode, 0);
  const cache = readDiscoveryCache(box.cache);
  assert.equal(cache?.source, "declared");
  assert.equal(cache.verified, true);
  assert.deepEqual(cache.pairs, ["pool:dialect-one"]);
  setup("pool: {}, other: {}");
  assert.equal(runDiscover(args, box).exitCode, 1);
  assert.deepEqual(readDiscoveryCache(box.cache), cache);
});

void test("hook normalizes a structured MCP result and discards malformed or failed captures", (t) => {
  const box = sandbox(t);
  const argv = ["--harness", "fixture", "--from", "-", "--source", "hook"];
  const providers = [{ providerInstanceId: "pool", canRunChildTask: true, models: ["m1"] }];
  const response = { content: [{ type: "text", text: JSON.stringify({ providers }) }] };
  assert.equal(runDiscover(argv, { ...box, stdin: JSON.stringify(response) }).exitCode, 0);
  const cache = readDiscoveryCache(box.cache);
  assert.equal(cache?.source, "hook");
  assert.equal(cache.ttl_seconds, 86400);
  assert.deepEqual(cache.pairs, ["pool:m1"]);
  const failed = [
    "{",
    JSON.stringify({ ...response, isError: true }),
    JSON.stringify({ ...response, content: [...response.content, ...response.content] }),
  ];
  for (const stdin of failed) {
    assert.equal(runDiscover(argv, { ...box, stdin }).exitCode, 1);
    assert.deepEqual(readDiscoveryCache(box.cache), cache);
  }
});

void test("an overlong, failing, or stalled command leaves the established cache and stderr alone", (t) => {
  const box = sandbox(t);
  const adapter = join(box.cwd, "adapter");
  writeFileSync(
    box.assets,
    `harnesses: {fixture: {discovery_command: [${JSON.stringify(adapter)}]}}\n`,
  );
  const options = ["--harness", "fixture"];
  const stdin = JSON.stringify({
    providers: [{ providerInstanceId: "pool", canRunChildTask: true, models: ["m1"] }],
  });
  assert.equal(runDiscover([...options, "--from", "-"], { ...box, stdin }).exitCode, 0);
  const cache = readDiscoveryCache(box.cache);
  for (const command of [
    "/bin/head -c 1048577 /dev/zero",
    "echo ignored >&2; exit 1",
    "while :; do :; done",
  ]) {
    writeFileSync(adapter, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
    const result = runDiscover([...options, "--capture"], box);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.includes("ignored"), false);
    assert.deepEqual(readDiscoveryCache(box.cache), cache);
  }
});

void test("discovery hook installation is opt-in", () => {
  for (const config of [".claude/settings.json", ".codex/config.toml"]) {
    const file = new URL(`../../../${config}`, import.meta.url);
    assert.equal(readFileSync(file, "utf8").includes("discovery-post-tool-use"), false);
  }
});

void test("check accepts discovery overlay keys", (t) => {
  const box = sandbox(t);
  writeFileSync(
    box.assets,
    "providers: [{id: codex}]\nharnesses: {codex: {providers: {codex: {}}, discovery_command: [adapter], discovery_profile: openai}}\n",
  );
  const script = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
  const checked = spawnSync("python3", [script.pathname, "check", "--assets", box.assets], {
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

void test("timed-out adapter and hook reap their descendant processes", (t) => {
  const box = sandbox(t);
  const fake = join(box.cwd, "adapter");
  const pidFile = join(box.cwd, "child");
  writeFileSync(
    fake,
    `#!/bin/sh\n/bin/sleep 8 </dev/null >/dev/null 2>&1 &\necho "$!" > ${JSON.stringify(pidFile)}\nwait\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    box.assets,
    `harnesses: {fixture: {discovery_command: [${JSON.stringify(fake)}]}}\n`,
  );
  const check = () => {
    const child = readFileSync(pidFile, "utf8").trim();
    const state = spawnSync("ps", ["-o", "stat=", "-p", child], { encoding: "utf8" }).stdout.trim();
    if (state !== "" && !state.startsWith("Z")) process.kill(Number(child), "SIGKILL");
    assert.ok(state === "" || state.startsWith("Z"), "descendant still running");
  };
  const captured = runDiscover(["--capture", "--harness", "fixture"], box);
  assert.equal(captured.exitCode, 1);
  check();
  rmSync(pidFile);
  const result = spawnSync(
    process.execPath,
    [new URL("../../tooling/discovery-post-tool-use.ts", import.meta.url).pathname, fake],
    {
      env: box.env,
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "orchestrator_capabilities",
        tool_response: {},
      }),
    },
  );
  assert.equal(result.status, 0);
  check();
});

void test("launcher silently skips hooks without an enabled engine", (t) => {
  const box = sandbox(t);
  const script = new URL("../../../skills/agent-orchestration/scripts/orch", import.meta.url)
    .pathname;
  for (const options of [{ AO_ENGINE: "python" }, { AO_NATIVE: "0" }, {}, { AO_ENGINE: "" }]) {
    writeFileSync(
      box.assets,
      options.AO_ENGINE === "" ? "preferences:\n  runtime:\n    engine: python\n" : "{}\n",
    );
    const result = spawnSync("/bin/sh", [script, "discover", "--hook"], {
      cwd: box.cwd,
      env: { ...box.env, AO_ENGINE_INSTALL: "off", ...options },
      input: "{",
      encoding: "utf8",
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  }
});
