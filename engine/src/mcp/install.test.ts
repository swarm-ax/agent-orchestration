import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { GitProbe } from "./install-git.ts";
import { installMcp, tokenHelper, type InstallOptions } from "./install.ts";

const token = "f".repeat(64);
const url = "http://127.0.0.1:43210/mcp";
const clean: GitProbe = () => "none";

function sandbox(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-mcp-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const runtime = join(dir, "orchd.runtime.json");
  writeFileSync(runtime, JSON.stringify({ http_url: url, token }) + "\n", { mode: 0o600 });
  const run = (harness: string, extra: Partial<InstallOptions> = {}) =>
    installMcp({
      harness,
      env: { HOME: home },
      runtime,
      probe: clean,
      engineDir: "/opt/ao/engine",
      ...extra,
    });
  return {
    dir,
    home,
    runtime,
    run,
    claude: join(home, ".claude.json"),
    codex: join(home, ".codex", "config.toml"),
  };
}

await test("refuses a config path inside a git worktree", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".git"));
  for (const harness of ["claude", "codex"]) {
    const result = box.run(harness);
    assert.equal(result.status, "refused");
    assert.ok((result.reason ?? "").includes("inside the git worktree"), result.reason ?? "");
  }
  assert.equal(existsSync(box.claude), false);
  assert.equal(existsSync(box.codex), false);
});

await test("refuses a symlinked config whose target is in a worktree", (t) => {
  const box = sandbox(t);
  const repo = join(box.dir, "dotfiles");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, "claude.json"), "{}\n");
  symlinkSync(join(repo, "claude.json"), box.claude);
  const result = box.run("claude");
  assert.equal(result.status, "refused");
  assert.ok((result.reason ?? "").includes(repo));
  assert.equal(readFileSync(join(repo, "claude.json"), "utf8"), "{}\n");
});

await test("refuses a git-tracked config file", (t) => {
  const box = sandbox(t);
  writeFileSync(box.claude, "{}\n");
  const seen: string[] = [];
  const probe: GitProbe = (_dir, file) => (seen.push(file), "tracked");
  const result = box.run("claude", { probe });
  assert.equal(result.status, "refused");
  assert.ok((result.reason ?? "").includes("tracked by git"));
  assert.deepEqual(seen, [box.claude]);
  assert.equal(readFileSync(box.claude, "utf8"), "{}\n");
});

await test("never writes token bytes into either harness config", (t) => {
  const box = sandbox(t);
  for (const [harness, path] of [
    ["claude", box.claude],
    ["codex", box.codex],
  ] as const) {
    assert.equal(box.run(harness).status, "changed");
    const written = readFileSync(path);
    assert.equal(written.includes(token), false);
    assert.equal(written.includes(`Bearer ${token}`), false);
    assert.ok(written.includes(url));
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

await test("dry-run reports the diff and writes nothing", (t) => {
  const box = sandbox(t);
  for (const harness of ["claude", "codex"]) {
    const result = box.run(harness, { dryRun: true });
    assert.equal(result.status, "changed");
    assert.ok(result.diff.includes(url));
    assert.equal(result.diff.includes(token), false);
  }
  assert.equal(existsSync(box.claude), false);
  assert.equal(existsSync(join(box.home, ".codex")), false);
});

await test("writes a Claude Code user-level HTTP entry with a headers helper", (t) => {
  const box = sandbox(t);
  writeFileSync(
    box.claude,
    JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }, null, 2),
  );
  assert.equal(box.run("claude").status, "changed");
  const doc = JSON.parse(readFileSync(box.claude, "utf8")) as {
    theme: string;
    mcpServers: Record<string, Record<string, string>>;
  };
  assert.equal(doc.theme, "dark");
  assert.deepEqual(doc.mcpServers.other, { command: "x" });
  const entry = doc.mcpServers["agent-orchestration"];
  assert.equal(entry?.type, "http");
  assert.equal(entry.url, url);
  assert.ok(
    (entry.headersHelper ?? "").includes("'/opt/ao/engine/src/cli.ts' mcp --token-helper headers"),
  );
});

await test("writes a Codex user-level table with a bearer environment variable", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  writeFileSync(
    box.codex,
    'model = "m"\n\n[mcp_servers.agent-orchestration]\nurl = "http://127.0.0.1:1/mcp"\n\n[mcp_servers.agent-orchestration.env]\nA = "1"\n',
  );
  const result = box.run("codex");
  assert.equal(result.status, "changed");
  assert.ok((result.next ?? "").includes("export AO_MCP_BEARER="));
  assert.ok((result.next ?? "").includes("--token-helper token"));
  assert.equal(
    readFileSync(box.codex, "utf8"),
    [
      'model = "m"',
      "",
      "[mcp_servers.agent-orchestration]",
      "# ao-mcp-install: written by orch mcp --install; the bearer comes from $AO_MCP_BEARER",
      `url = "${url}"`,
      'bearer_token_env_var = "AO_MCP_BEARER"',
      "",
      "[mcp_servers.agent-orchestration.env]",
      'A = "1"',
      "",
    ].join("\n"),
  );
});

await test("a re-run is idempotent for each harness", (t) => {
  const box = sandbox(t);
  for (const [harness, path] of [
    ["claude", box.claude],
    ["codex", box.codex],
  ] as const) {
    assert.equal(box.run(harness).status, "changed");
    const first = readFileSync(path, "utf8");
    const again = box.run(harness);
    assert.equal(again.status, "unchanged");
    assert.equal(again.diff, "");
    assert.equal(readFileSync(path, "utf8"), first);
  }
});

await test("a stdio entry of the same name, a bad URL and the stdio kill switch are refused", (t) => {
  const box = sandbox(t);
  writeFileSync(
    box.claude,
    JSON.stringify({ mcpServers: { "agent-orchestration": { command: "orch" } } }),
  );
  assert.ok((box.run("claude").reason ?? "").includes("is not an HTTP entry"));
  mkdirSync(join(box.home, ".codex"));
  writeFileSync(box.codex, '[mcp_servers.agent-orchestration]\ncommand = "orch"\n');
  assert.ok((box.run("codex").reason ?? "").includes("is a stdio entry"));
  writeFileSync(box.codex, 'mcp_servers = { agent-orchestration = { command = "orch" } }\n');
  assert.ok((box.run("codex").reason ?? "").includes("inline"));
  const bad = box.run("codex", { name: "orch-http", url: "http://example.com:1/mcp" });
  assert.ok((bad.reason ?? "").includes("--url"));
  const off = box.run("codex", {
    name: "orch-http",
    env: { HOME: box.home, AO_MCP_TRANSPORT: "stdio" },
  });
  assert.ok((off.reason ?? "").includes("AO_MCP_TRANSPORT=stdio"));
  assert.equal(box.run("other").status, "refused");
  assert.equal(box.run("codex", { name: "a b" }).status, "refused");
});

await test("--url overrides the runtime file and a missing daemon names the next step", (t) => {
  const box = sandbox(t);
  rmSync(box.runtime);
  const missing = box.run("codex", { dryRun: true });
  assert.ok((missing.reason ?? "").includes("--http-port"));
  const given = box.run("codex", { dryRun: true, url: "http://localhost:9/mcp" });
  assert.ok(given.diff.includes("http://localhost:9/mcp"));
});

await test("the token helper prints the bearer only from a private runtime file", (t) => {
  const box = sandbox(t);
  assert.deepEqual(tokenHelper("headers", box.runtime), {
    code: 0,
    out: JSON.stringify({ Authorization: `Bearer ${token}` }) + "\n",
    err: "",
  });
  assert.equal(tokenHelper("token", box.runtime).out, token + "\n");
  assert.equal(tokenHelper("raw", box.runtime).code, 2);
  writeFileSync(box.runtime + ".open", "{}", { mode: 0o644 });
  const open = tokenHelper("token", box.runtime + ".open");
  assert.equal(open.code, 1);
  assert.ok(open.err.includes("unsafe runtime file"));
});

await test("an update keeps the user's own options and never prints a literal bearer", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  writeFileSync(
    box.codex,
    '[mcp_servers.agent-orchestration]\nurl = "http://127.0.0.1:1/mcp"\nenabled = false\ntool_timeout_sec = 30\n',
  );
  assert.equal(box.run("codex").status, "changed");
  const toml = readFileSync(box.codex, "utf8");
  assert.ok(toml.includes("enabled = false") && toml.includes("tool_timeout_sec = 30"), toml);
  assert.ok(toml.includes(`url = "${url}"`) && toml.includes("bearer_token_env_var"), toml);
  assert.equal(box.run("codex").status, "unchanged");
  const secret = "s3cret-bearer-value";
  writeFileSync(
    box.claude,
    JSON.stringify({
      mcpServers: {
        "agent-orchestration": {
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          headers: { Authorization: `Bearer ${secret}` },
        },
      },
    }),
  );
  const result = box.run("claude", { dryRun: true });
  assert.equal(result.status, "changed");
  assert.equal(result.diff.includes(secret), false, result.diff);
  assert.equal(box.run("claude").status, "changed");
  assert.ok(readFileSync(box.claude, "utf8").includes(secret));
});

await test("a quoted command key is a stdio entry, and the default port and an inherited harness name are refused", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  const stdio = '[mcp_servers.agent-orchestration]\n"command" = "orch"\nargs = ["mcp"]\n';
  writeFileSync(box.codex, stdio);
  assert.equal(box.run("codex").status, "refused");
  assert.equal(readFileSync(box.codex, "utf8"), stdio);
  // The daemon checks `Host: localhost:<port>`, which a URL with the default port never sends.
  assert.equal(box.run("claude", { url: "http://localhost:80/mcp" }).status, "refused");
  assert.equal(box.run("claude", { url: "http://localhost:81/mcp" }).status, "changed");
  assert.equal(box.run("constructor").status, "refused");
});

await test("a dry run without a daemon does not create the runtime directory", (t) => {
  const box = sandbox(t);
  const xdg = join(box.dir, "xdg");
  mkdirSync(xdg, { mode: 0o700 });
  const saved = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = xdg;
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = saved;
  });
  const result = installMcp({
    harness: "claude",
    env: { HOME: box.home },
    probe: clean,
    engineDir: "/opt/ao/engine",
    dryRun: true,
  });
  assert.equal(result.status, "refused");
  assert.equal(existsSync(join(xdg, "ao")), false);
});

await test("the printed entry never shows neighbouring servers, and CRLF or multi-line TOML is refused", (t) => {
  const box = sandbox(t);
  const secret = "other-server-bearer";
  const doc = {
    mcpServers: { other: { type: "http", headers: { Authorization: `Bearer ${secret}` } } },
  };
  writeFileSync(box.claude, JSON.stringify(doc));
  const shown = box.run("claude", { dryRun: true });
  assert.equal(shown.status, "changed");
  assert.equal(shown.diff.includes(secret), false, shown.diff);
  assert.ok(shown.diff.includes(url));
  mkdirSync(join(box.home, ".codex"));
  const crlf = '[mcp_servers.agent-orchestration]\r\nurl = "http://127.0.0.1:1/mcp"\r\n';
  writeFileSync(box.codex, crlf);
  assert.equal(box.run("codex").status, "refused");
  const multi = '[mcp_servers.agent-orchestration]\nurl = """\nhttp://127.0.0.1:1/mcp"""\n';
  writeFileSync(box.codex, multi);
  assert.equal(box.run("codex").status, "refused");
  assert.equal(readFileSync(box.codex, "utf8"), multi);
});

await test("an update keeps a comment on the table header", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  writeFileSync(
    box.codex,
    '[mcp_servers.agent-orchestration] # maintained by the platform team\nurl = "http://127.0.0.1:1/mcp"\n',
  );
  assert.equal(box.run("codex").status, "changed");
  assert.ok(
    readFileSync(box.codex, "utf8").startsWith(
      "[mcp_servers.agent-orchestration] # maintained by the platform team\n",
    ),
  );
  assert.equal(box.run("codex").status, "unchanged");
});

await test("an update drops only our generated comment, not a user line that mentions it", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  const mine = "enabled = false # ao-mcp-install registered this; leave disabled for now";
  writeFileSync(
    box.codex,
    `[mcp_servers.agent-orchestration]\nurl = "http://127.0.0.1:1/mcp"\n${mine}\n`,
  );
  assert.equal(box.run("codex").status, "changed");
  assert.ok(readFileSync(box.codex, "utf8").includes(mine));
  assert.equal(box.run("codex").status, "unchanged");
});

await test("a multi-line string elsewhere in the TOML file is refused, not parsed as tables", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".codex"));
  const text =
    'developer_instructions = """\n[Testing]\nRun unit tests.\n"""\nmcp_servers = { docs = { url = "https://example.org/mcp" } }\n';
  writeFileSync(box.codex, text);
  assert.equal(box.run("codex").status, "refused");
  assert.equal(readFileSync(box.codex, "utf8"), text);
});

await test("a server name that is an inherited property name registers normally", (t) => {
  const box = sandbox(t);
  assert.equal(box.run("claude", { name: "constructor" }).status, "changed");
  assert.equal(box.run("claude", { name: "constructor" }).status, "unchanged");
  const doc = JSON.parse(readFileSync(box.claude, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  assert.ok(Object.hasOwn(doc.mcpServers, "constructor"));
  assert.equal(box.run("claude", { name: "__proto__" }).status, "refused");
});

await test("helperFor emits sh <launcher> when a bundled launcher path is provided", async () => {
  const { helperFor } = await import("./install-config.ts");
  const helper = helperFor("/unused/engine", "/opt/skill's dir/scripts/orch");
  assert.equal(
    helper("headers"),
    "sh '/opt/skill'\\''s dir/scripts/orch' mcp --token-helper headers",
  );
  assert.equal(helper("token"), "sh '/opt/skill'\\''s dir/scripts/orch' mcp --token-helper token");
});
