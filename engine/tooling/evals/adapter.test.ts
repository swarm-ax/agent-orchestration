import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { expand, parseRequest, readCalls, tokensFrom } from "./adapter.ts";
import { recordedCalls } from "./mcp-record.ts";
import {
  childEnv,
  orchEnv,
  collectFiles,
  fixtures,
  makeSandbox,
  orchCommand,
  readConfig,
  removeSandbox,
  shimScript,
} from "./sandbox.ts";
import { loadScenarios } from "./scenarios.ts";
import { shimCall } from "./shim.ts";

await test("a request needs a scenario, a mode and a prompt; the model is optional", () => {
  assert.deepEqual(parseRequest('{"scenario":"a","mode":"cli","prompt":"p","trial":1}'), {
    scenario: "a",
    mode: "cli",
    prompt: "p",
  });
  assert.deepEqual(
    parseRequest('{"scenario":"a","mode":"mcp","prompt":"p","trial":2,"model":"m"}'),
    { scenario: "a", mode: "mcp", prompt: "p", model: "m" },
  );
  for (const bad of ["", "[]", '{"scenario":"a","mode":"shell","prompt":"p"}', '{"mode":"cli"}'])
    assert.ok(JSON.stringify(parseRequest(bad)).startsWith('"action: '));
});

await test("the harness template is split on spaces and filled inside each token", () => {
  const values = { prompt_file: "/s/prompt.md", sandbox: "/s/work", mcp_config: "/s/mcp.json" };
  assert.deepEqual(expand("run  --cwd {sandbox} --mcp={mcp_config} {prompt_file}", values), [
    "run",
    "--cwd",
    "/s/work",
    "--mcp=/s/mcp.json",
    "/s/prompt.md",
  ]);
  assert.ok(String(expand("run --model {model}", values)).includes("pass --model"));
  assert.deepEqual(expand("run --model {model}", { ...values, model: "m" }), [
    "run",
    "--model",
    "m",
  ]);
  assert.ok(String(expand("  ", values)).startsWith("action: set AO_EVALS_HARNESS"));
  // An unknown brace word is not a placeholder and stays as written.
  assert.deepEqual(expand("run {other}", values), ["run", "{other}"]);
});

await test("tokens come from the last JSON line with a numeric tokens field", () => {
  assert.equal(tokensFrom('{"tokens":3}\nnoise\n{"tokens":9}\n{"other":1}\n'), 9);
  assert.equal(tokensFrom('{"tokens":"9"}\nplain text'), undefined);
  assert.equal(tokensFrom(""), undefined);
});

await test("the call log is one JSON call per line", () => {
  const cli = shimCall("orch.py", ["select", "--available", "a:b"]);
  assert.deepEqual(cli, { kind: "cli", argv: ["orch.py", "select", "--available", "a:b"] });
  assert.deepEqual(readCalls(`${JSON.stringify(cli)}\n\n`), [cli]);
});

await test("the proxy records tools/call requests only, batches included", () => {
  const call = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "orch_query", arguments: { op: "board" } },
  };
  assert.deepEqual(recordedCalls(JSON.stringify(call)), [
    { kind: "mcp", tool: "orch_query", arguments: { op: "board" } },
  ]);
  const bare = { ...call, params: { name: "orch_step" } };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  assert.deepEqual(recordedCalls(JSON.stringify([list, bare])), [
    { kind: "mcp", tool: "orch_step", arguments: {} },
  ]);
  assert.deepEqual(recordedCalls("not json"), []);
  assert.deepEqual(
    recordedCalls(JSON.stringify({ method: "tools/call", params: { name: 3 } })),
    [],
  );
});

await test("a shim runs under sh and under python3 and quotes awkward paths", () => {
  const script = shimScript(["/n o/node", "/it's/shim.ts", "cfg", "orch.py"]);
  const [shebang, sh, , py] = script.split("\n");
  assert.equal(shebang, "#!/bin/sh");
  assert.ok(
    String(sh).startsWith("''''exec '/n o/node' '/it'\\''s/shim.ts' 'cfg' 'orch.py' \"$@\""),
  );
  assert.ok(String(sh).endsWith(" #'''"));
  assert.ok(String(py).startsWith('os.execv("/n o/node", ["/n o/node", "/it\'s/shim.ts"'));
});

await test("trial children never see the owner's orchestration settings", () => {
  const env = childEnv(
    {
      PATH: "/usr/bin",
      AO_EVALS_HARNESS: "x",
      AGENT_ORCHESTRATION_ASSETS: "/home/me/a.yaml",
      KEEP: "1",
    },
    { HOME: "/s/home" },
  );
  assert.deepEqual(env, { PATH: "/usr/bin", KEEP: "1", HOME: "/s/home" });
  assert.deepEqual(orchCommand({ ORCH_REAL: "node  /x/orch.ts" }), ["node", "/x/orch.ts"]);
  assert.ok(String(orchCommand({}).at(-1)).endsWith("skills/agent-orchestration/scripts/orch.py"));
});

await test("a cli sandbox records through bin and the skill copy; an mcp sandbox has no orch shim", () => {
  const base = { PATH: "/usr/bin", AO_MCP: "0", AGENT_ORCHESTRATION_ASSETS: "/a.yaml" };
  const cli = makeSandbox("cli", "Check the plan file queue.md.", base);
  const mcp = makeSandbox("mcp", "Show the board.", base);
  try {
    const at = (box: typeof cli, path: string) => join(box.root, path);
    for (const name of ["bin/orch", "bin/orch.py", "bin/gh", "skill/scripts/orch.py", "inner/gh"])
      assert.equal(statSync(at(cli, name)).mode & 0o111, 0o111, name);
    assert.ok(existsSync(at(cli, "skill/SKILL.md")));
    assert.equal(readFileSync(join(cli.work, "queue.md"), "utf8"), fixtures["queue.md"]);
    assert.equal(existsSync(join(cli.work, "report.md")), false);
    assert.ok(String(cli.env.PATH).startsWith(`${at(cli, "bin")}:${at(cli, "inner")}:`));
    assert.equal(cli.env.HOME, at(cli, "home"));
    assert.equal(cli.env.AO_NO_DAEMON, "1");
    assert.equal(cli.env.AO_OFFLINE, "1");
    assert.equal(readConfig(at(cli, "record.json")).env.AO_OFFLINE, "1");
    assert.equal(cli.env.GIT_CEILING_DIRECTORIES, dirname(cli.root));
    assert.equal(cli.env.AO_MCP, undefined);
    assert.equal(cli.env.AGENT_ORCHESTRATION_ASSETS, undefined);
    assert.deepEqual(JSON.parse(readFileSync(at(cli, "mcp.json"), "utf8")), { mcpServers: {} });
    assert.equal(readConfig(at(cli, "inner.json")).log, "");
    assert.equal(readConfig(at(cli, "record.json")).log, cli.log);

    assert.equal(existsSync(at(mcp, "bin/orch.py")), false);
    assert.equal(existsSync(at(mcp, "skill/scripts/orch.py")), false);
    assert.ok(String(mcp.env.PATH).startsWith(`${at(mcp, "inner")}:`));
    const servers = JSON.parse(readFileSync(mcp.values.mcp_config ?? "", "utf8")) as {
      mcpServers: { orch: { args: string[] } };
    };
    assert.ok(String(servers.mcpServers.orch.args[0]).endsWith("mcp-record.ts"));
    assert.ok(readConfig(at(mcp, "record.json")).server.at(-1) === "mcp");
    assert.equal(readFileSync(mcp.values.prompt_file ?? "", "utf8"), "Show the board.");
  } finally {
    removeSandbox(cli.root);
    removeSandbox(mcp.root);
  }
  assert.equal(existsSync(cli.root), false);
  assert.ok(
    existsSync(join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py")),
  );
});

await test("only files inside the working directory are reported", () => {
  const root = mkdtempSync(join(tmpdir(), "evals-files-"));
  const work = join(root, "work");
  mkdirSync(join(work, "plans"), { recursive: true });
  writeFileSync(join(work, "plans/queue.md"), "hecho");
  writeFileSync(join(root, "secret.md"), "outside");
  assert.deepEqual(
    collectFiles(work, ["plans/queue.md", "../secret.md", "/etc/hostname", "missing.md"]),
    {
      "plans/queue.md": "hecho",
    },
  );
});

await test("every fixture is named by a scenario prompt", () => {
  const prompts = loadScenarios().map((item) => item.prompt);
  for (const name of Object.keys(fixtures))
    assert.ok(
      prompts.some((prompt) => prompt.includes(name)),
      name,
    );
});

await test("the trial environment drops AO_*, AGENT_ORCHESTRATION_* and every GIT_* variable", () => {
  const env = childEnv(
    {
      KEEP: "1",
      AO_X: "1",
      AGENT_ORCHESTRATION_Y: "1",
      GIT_DIR: "/real/.git",
      GIT_WORK_TREE: "/real",
    },
    { EXTRA: "2" },
  );
  assert.deepEqual(env, { KEEP: "1", EXTRA: "2" });
});

await test("the real CLI behind the shims sees only the sandbox settings and locale variables", () => {
  const env = orchEnv(
    {
      LANG: "C",
      AO_OFFLINE: "1",
      API_KEY: "k",
      CODEX_HOME: "/real/codex",
      CLAUDE_CONFIG_DIR: "/real/claude",
    },
    { HOME: "/sandbox/home" },
  );
  assert.deepEqual(env, { LANG: "C", AO_OFFLINE: "1", HOME: "/sandbox/home" });
});
