import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runDiscover } from "../commands/ops/discover.ts";
import { prepareBridgeArgv } from "../slice-router/bridge-discovery.ts";
import {
  admitDiscovery,
  hookRejectionNote,
  missingCacheAction,
  staleAdvice,
} from "./discovery-guard.ts";
import { discoveryCachePath, readDiscoveryCache } from "./discovery.ts";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "live-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "providers: [{id: pool}]\n");
  const cache = join(cwd, "cache");
  const env = {
    HOME: cwd,
    XDG_STATE_HOME: cwd,
    AO_DISCOVERY_FILE: cache,
    T3CODE_THREAD_ID: "fixture",
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE: "ts",
  };
  return { cwd, env, cache, assets };
}
const response = {
  providers: [{ providerInstanceId: "pool", canRunChildTask: true, models: ["m"] }],
};
const data = JSON.stringify(response);
void test("native Antigravity hooks capture eager and lazy unfiltered capabilities", (t) => {
  const box = fixture(t);
  const env = { ...box.env, AO_DISCOVERY_FILE: undefined, T3CODE_THREAD_ID: undefined };
  const marker = "fixture-secret-do-not-retain";
  const args = { environmentId: "remote", search: " " };
  const toolCall = {
    id: "fixture-call",
    name: "call_mcp_tool",
    args: { ServerName: "fixture", ToolName: "orchestrator_capabilities", Arguments: args },
  };
  const event = {
    hookEventName: "PostToolUse",
    toolCall,
    result: JSON.stringify({ ...response, token: marker }),
    error: "",
  };
  const run = (payload: unknown) =>
    assert.deepEqual(runDiscover(["--hook"], { ...box, env, stdin: JSON.stringify(payload) }), {
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
  const cache = discoveryCachePath({ harness: "t3", env, environmentId: "remote" });
  const reason = cache + ".hook-rejection";
  for (const payload of [
    { ...event, hookEventName: "PreToolUse" },
    { ...event, error: marker },
    { ...event, toolCall: { ...toolCall, name: "unrelated" } },
    {
      ...event,
      toolCall: { ...toolCall, name: "mcp_fixture_orchestrator_capabilities\n", args },
    },
    { ...event, toolCall: { ...toolCall, args: { ...toolCall.args, ServerName: "" } } },
    {
      ...event,
      toolCall: {
        ...toolCall,
        args: { ...toolCall.args, ToolName: "not_orchestrator_capabilities" },
      },
    },
    {
      ...event,
      toolCall: { ...toolCall, args: { ...toolCall.args, Arguments: { ...args, search: "pool" } } },
    },
    { ...event, toolCall: { ...toolCall, args: { ...toolCall.args, Arguments: "invalid" } } },
  ]) {
    run(payload);
    assert.throws(() => statSync(cache), { code: "ENOENT" });
    assert.throws(() => statSync(reason), { code: "ENOENT" });
  }
  run({ ...event, result: marker });
  assert.equal(readFileSync(reason, "utf8"), "payload\n");
  assert.equal(
    hookRejectionNote({
      cwd: box.cwd,
      argv: [],
      env: { ...env, T3CODE_THREAD_ID: "fixture", T3_ENVIRONMENT_ID: "remote" },
    }),
    "note: discovery hook rejected capture: expected usable provider capabilities\n",
  );
  run(event);
  assert.deepEqual(readDiscoveryCache(cache)?.pairs, ["pool:m"]);
  assert.ok(!readFileSync(cache, "utf8").includes(marker));
  assert.throws(() => statSync(reason), { code: "ENOENT" });
  rmSync(cache);
  run({
    ...event,
    toolCall: { ...toolCall, name: "mcp_fixture_orchestrator_capabilities", args },
    result: JSON.stringify({ content: [{ type: "text", text: data }] }),
  });
  assert.deepEqual(readDiscoveryCache(cache)?.pairs, ["pool:m"]);
});
void test("hook defaults to T3 without a session signal and honors explicit harnesses", (t) => {
  const box = fixture(t);
  const env = { ...box.env, AO_DISCOVERY_FILE: undefined, T3CODE_THREAD_ID: undefined };
  const stdin = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "mcp__t3__orchestrator_capabilities",
    tool_input: { environmentId: "remote" },
    tool_response: response,
  });
  for (const harness of ["t3", "custom"]) {
    const hookEnv = { ...env, AGENT_ORCHESTRATION_HARNESS: harness === "t3" ? undefined : harness };
    assert.deepEqual(runDiscover(["--hook"], { ...box, env: hookEnv, stdin }), {
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    const cache = discoveryCachePath({ harness, env, environmentId: "remote" });
    assert.deepEqual(readDiscoveryCache(cache)?.pairs, ["pool:m"]);
  }
});
void test("a rejected capture records only a safe reason for select in its environment", (t) => {
  const box = fixture(t);
  const env = { ...box.env, AO_DISCOVERY_FILE: undefined, T3CODE_THREAD_ID: "fixture" };
  const hookEnv = { ...env, T3CODE_THREAD_ID: undefined };
  const marker = "private-fixture-capture-content";
  const event = {
    hook_event_name: "PostToolUse",
    tool_name: "mcp__t3__orchestrator_capabilities",
    tool_input: { environmentId: "remote" },
    tool_response: { content: [{ type: "text", text: marker }], token: marker },
  };
  const hook = (tool_response: unknown) => {
    assert.deepEqual(
      runDiscover(["--hook"], {
        ...box,
        env: hookEnv,
        stdin: JSON.stringify({ ...event, tool_response }),
      }),
      { exitCode: 0, stdout: "", stderr: "" },
    );
  };
  const select = (id: string) =>
    hookRejectionNote({ cwd: box.cwd, argv: [], env: { ...env, T3_ENVIRONMENT_ID: id } });
  const cache = discoveryCachePath({ harness: "t3", env, environmentId: "remote" });
  const reason = cache + ".hook-rejection";
  hook(event.tool_response);
  assert.equal(select("local"), "");
  const note = "note: discovery hook rejected capture: expected usable provider capabilities\n";
  assert.equal(select("remote"), note);
  assert.equal(statSync(reason).mode & 0o777, 0o600);
  assert.ok(!readFileSync(reason, "utf8").includes(marker));
  writeFileSync(reason, marker);
  assert.equal(select("remote"), "");
  hook(response);
  assert.deepEqual(readDiscoveryCache(cache)?.pairs, ["pool:m"]);
  assert.throws(() => statSync(reason), { code: "ENOENT" });
  assert.equal(select("remote"), "");
});
void test("successful discovery clears a rejection, and an older sidecar is ignored", (t) => {
  const box = fixture(t);
  const reason = box.cache + ".hook-rejection";
  writeFileSync(reason, "payload\n");
  assert.equal(runDiscover(["--from", "-"], { ...box, stdin: data }).exitCode, 0);
  assert.throws(() => statSync(reason), { code: "ENOENT" });
  writeFileSync(reason, "payload\n");
  utimesSync(reason, 0, 0);
  assert.equal(hookRejectionNote({ cwd: box.cwd, env: box.env, argv: [] }), "");
});
void test("a fresh discovery snapshot suppresses a newer rejection until it expires", (t) => {
  const box = fixture(t);
  const reason = box.cache + ".hook-rejection";
  const note = "note: discovery hook rejected capture: expected usable provider capabilities\n";
  assert.equal(
    runDiscover(["--from", "-", "--source", "hook"], { ...box, stdin: data }).exitCode,
    0,
  );
  utimesSync(box.cache, 0, 0);
  writeFileSync(reason, "payload\n");
  const saved = readDiscoveryCache(box.cache);
  assert.ok(saved);
  assert.equal(hookRejectionNote({ cwd: box.cwd, env: box.env, argv: [] }), "");
  writeFileSync(box.cache, JSON.stringify({ ...saved, captured_at: new Date(0).toISOString() }));
  utimesSync(box.cache, 0, 0);
  assert.equal(hookRejectionNote({ cwd: box.cwd, env: box.env, argv: [] }), note);
  writeFileSync(box.cache, "invalid");
  utimesSync(box.cache, 0, 0);
  assert.equal(hookRejectionNote({ cwd: box.cwd, env: box.env, argv: [] }), note);
});
void test("a shell with no harness does not see the T3 rejection", (t) => {
  const box = fixture(t);
  writeFileSync(box.cache + ".hook-rejection", "payload\n");
  assert.equal(
    hookRejectionNote({ cwd: box.cwd, argv: [], env: { ...box.env, T3CODE_THREAD_ID: undefined } }),
    "",
  );
});
void test("hook accepts only unfiltered PostToolUse and scopes the snapshot", (t) => {
  const box = fixture(t);
  for (const prefix of ["", "mcp__server__", "mcp_server_"]) {
    const event = {
      hook_event_name: "PostToolUse",
      tool_name: prefix + "orchestrator_capabilities",
      tool_input: { environmentId: "remote" },
      tool_response: response,
    };
    for (const stdin of [
      "{",
      JSON.stringify({ ...event, tool_input: { search: "x" } }),
      JSON.stringify({ ...event, tool_name: "other" }),
      JSON.stringify(event),
    ]) {
      assert.deepEqual(runDiscover(["--hook"], { ...box, stdin }), {
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
      if (stdin !== JSON.stringify(event)) assert.equal(readDiscoveryCache(box.cache), undefined);
    }
    assert.equal(statSync(box.cache).mode & 0o777, 0o600);
    assert.equal(readDiscoveryCache(box.cache)?.environment_id, "remote");
    rmSync(box.cache);
  }
});
void test("harness export is re-read and refuses links and oversized files", (t) => {
  const box = fixture(t);
  const path = join(box.cwd, "export");
  const opts = { ...box, env: { ...box.env, AO_HARNESS_DISCOVERY_FILE: path } };
  writeFileSync(path, data);
  assert.equal(runDiscover(["--capture"], opts).exitCode, 0);
  assert.equal(readDiscoveryCache(box.cache)?.source, "harness");
  assert.equal(readDiscoveryCache(box.cache)?.verified, true);
  writeFileSync(path, data.replace('"m"', '"next"'));
  prepareBridgeArgv(["select", "--complexity", "standard", "--risk", "low"], opts);
  assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["pool:next"]);
  writeFileSync(path, data + " ".repeat(1 << 20));
  assert.equal(runDiscover(["--capture"], opts).exitCode, 1);
  rmSync(path);
  symlinkSync(box.cache, path);
  assert.equal(runDiscover(["--capture"], opts).exitCode, 1);
});
for (const h of ["claude", "antigravity", "gemini"])
  void test("unambiguous declared " + h, (t) => {
    const box = fixture(t);
    const row = "{id: pool, probe: {kind: " + h + "}}";
    const args = ["--capture", "--harness", h];
    writeFileSync(box.assets, "providers: [" + row + "]\n");
    assert.equal(runDiscover(args, box).exitCode, 0);
    assert.equal(readDiscoveryCache(box.cache)?.source, "declared");
    writeFileSync(box.assets, "providers: [" + row + "," + row.replace("pool", "other") + "]\n");
    assert.equal(runDiscover(args, box).exitCode, 1);
  });
void test("verified stale reuse is bounded and manual never survives expiry", (t) => {
  const box = fixture(t);
  const now = new Date();
  const admit = (age: number) =>
    admitDiscovery({
      ...box,
      assetsFile: box.assets,
      assets: undefined,
      command: "select",
      argv: [],
      now: new Date(+now + age * 1000),
    });
  runDiscover(["--from", "-", "--source", "hook"], { ...box, stdin: data, now });
  assert.equal(admit(604800).kind, "admitted");
  assert.equal(admit(604801).kind, "held");
  rmSync(box.cache);
  runDiscover(["--from", "-"], { ...box, stdin: data, now });
  assert.equal(admit(1801).kind, "held");
});
for (const config of [".claude/settings.json", ".codex/hooks.json", "custom/hooks.json"])
  void test("check suggests registration only before PostToolUse is configured: " + config, (t) => {
    const box = fixture(t);
    const env = {
      ...box.env,
      CODEX_HOME: config.startsWith("custom/") ? join(box.cwd, "custom") : undefined,
    };
    const notes: string[] = [];
    const check = () => {
      const res = prepareBridgeArgv(["check"], { ...box, env, stderr: (s) => notes.push(s) });
      if (res.status === "run") res.afterSuccess?.();
    };
    check();
    assert.ok(notes.join("").includes('scripts/orch" discover --hook'));
    assert.ok(notes.join("").includes("AO_HARNESS_DISCOVERY_FILE"));
    check();
    assert.equal(notes.length, 1);
    const marker = join(box.cwd, "agent-orchestration", "discovery", ".setup-note.t3");
    utimesSync(marker, 0, 0);
    check();
    assert.equal(notes.length, 2);
    utimesSync(marker, 0, 0);
    mkdirSync(join(box.cwd, config.split("/")[0] ?? ""));
    writeFileSync(
      join(box.cwd, config),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ hooks: [{ type: "command", command: "scripts/orch discover --hook" }] }],
        },
      }),
    );
    check();
    assert.equal(notes.length, 2);
    const result = admitDiscovery({ ...box, env, assets: undefined, command: "select", argv: [] });
    assert.equal(result.kind, "held");
    assert.ok(result.stdout.includes("call orchestrator_capabilities"));
    assert.ok(!missingCacheAction("claude", box.env).includes("orchestrator_capabilities"));
  });

void test("stale advice is emitted once, never for a fresh snapshot or a filtered call", (t) => {
  const box = fixture(t);
  const notes: string[] = [];
  const opts = { ...box, stderr: (s: string) => notes.push(s) };
  const args = ["select", "--complexity", "standard", "--risk", "low"];
  writeFileSync(
    box.assets,
    "providers: [{id: pool}]\npreferences: {discovery: {ttl_seconds: 10, stale_max_seconds: {hook: 30}}}\n",
  );
  const save = (age: number) =>
    runDiscover(["--from", "-", "--source", "hook"], {
      ...box,
      stdin: data,
      now: new Date(Date.now() - age * 1000),
    });
  save(5);
  prepareBridgeArgv(args, opts);
  assert.equal(notes.length, 0);
  save(20);
  for (let i = 0; i < 2; i++) assert.equal(prepareBridgeArgv(args, opts).status, "run");
  assert.equal(notes.join(""), "note: using stale t3 discovery cache\n");
  save(40);
  assert.equal(prepareBridgeArgv(args, { ...opts, stdout: () => {} }).status, "exit");
});
void test("manual discovery cannot be extended offline", (t) => {
  const box = fixture(t);
  runDiscover(["--from", "-"], { ...box, stdin: data, now: new Date(0) });
  const res = admitDiscovery({
    ...box,
    assets: undefined,
    env: { ...box.env, AO_OFFLINE: "1" },
    command: "select",
    argv: [],
  });
  assert.equal(res.kind, "held");
});

void test("stale verified offers remain visible to the high-risk omission guard", (t) => {
  const box = fixture(t);
  runDiscover(["--from", "-", "--source", "hook"], {
    ...box,
    stdin: data,
    now: new Date(Date.now() - 90000000),
  });
  const admitted = admitDiscovery({
    ...box,
    assets: undefined,
    command: "select",
    argv: ["--role", "reviewer", "--implementer", "m", "--risk", "high", "--available", "other:n"],
  });
  assert.equal(admitted.kind, "admitted");
  assert.deepEqual(admitted.freshCache?.pairs, ["pool:m"]);
});

void test("hook accepts both assets forms and ignores extra flags", (t) => {
  const box = fixture(t);
  const stdin = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "orchestrator_capabilities",
    tool_response: response,
  });
  for (const args of [["--assets=" + box.assets], ["--extra", "--assets", box.assets]]) {
    assert.deepEqual(runDiscover(["--hook", ...args], { ...box, stdin }), {
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    assert.ok(readDiscoveryCache(box.cache));
    rmSync(box.cache);
  }
});
void test("declared profiles honor pay per use opt-in", (t) => {
  const box = fixture(t);
  const ppu = "{id: paid, probe: {kind: claude}, pay_per_use: true}";
  const capture = () => runDiscover(["--capture", "--harness", "claude"], box);
  writeFileSync(box.assets, "providers: [" + ppu + "]\n");
  assert.equal(capture().exitCode, 1);
  writeFileSync(box.assets, "providers: [" + ppu + ", {id: pool, probe: {kind: claude}}]\n");
  assert.equal(capture().exitCode, 0);
  rmSync(box.cache);
  writeFileSync(box.assets, "preferences: {pay_per_use: ask}\nproviders: [" + ppu + "]\n");
  assert.equal(capture().exitCode, 0);
});
void test("blank state roots fall back to HOME", (t) => {
  const box = fixture(t);
  const note = "note: using stale t3 discovery cache\n";
  const env = { ...box.env, XDG_STATE_HOME: " " };
  staleAdvice({ ...env, XDG_STATE_HOME: join(box.cwd, ".local", "state") }, note);
  assert.equal(staleAdvice(env, note), "");
});
