import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { testCliEntry, UNBUNDLED_CLI_ENTRY } from "../test-cli-entry.ts";

function runUnbundled(
  args: readonly string[],
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    input?: string;
    nodeArgs?: readonly string[];
  } = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_TEST_CLI_ENTRY: "",
    TEST_CLI_ENTRY: "",
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    ...options.env,
  };
  assert.equal(testCliEntry(env), UNBUNDLED_CLI_ENTRY);
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), UNBUNDLED_CLI_ENTRY, ...args], {
    env,
    input: options.input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

void test("unbundled src/cli.ts smoke covers cli, routes, ctx, daemon, pipe, rpc, and plan-catalog", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-unbundled-smoke-"));
  const home = join(scratch, "home");
  mkdirSync(home, { recursive: true });
  const baseEnv = { HOME: home, AO_ENGINE: "ts" };
  try {
    const probe = runUnbundled(["hook", "probe"], { env: baseEnv, input: '{"event":"probe"}' });
    assert.deepEqual([probe.status, probe.stdout, probe.stderr], [0, "", ""]);

    const discover = runUnbundled(["discover", "--help"], { env: baseEnv });
    assert.equal(discover.status, 0, discover.stderr);
    assert.match(discover.stdout, /discover/iu);

    const schema = runUnbundled(["schema", "ctx-show"], { env: baseEnv });
    assert.equal(schema.status, 0, schema.stderr);
    assert.match(schema.stdout, /--session/u);

    const daemonDisabled = runUnbundled(["daemon"], { env: baseEnv });
    assert.equal(daemonDisabled.status, 0, daemonDisabled.stderr);
    const daemonNeedFg = runUnbundled(["daemon"], { env: { ...baseEnv, AO_NO_DAEMON: "0" } });
    assert.equal(daemonNeedFg.status, 1);
    assert.match(daemonNeedFg.stderr, /action:.*--foreground/u);

    const pipe = runUnbundled(["pipe", "--help"], { env: baseEnv });
    assert.equal(pipe.status, 0, pipe.stderr);
    assert.match(pipe.stdout, /pipe/iu);

    const rpc = runUnbundled(["--rpc"], {
      env: baseEnv,
      input: '{"jsonrpc":"2.0","id":1,"method":"unknown"}\n',
    });
    assert.equal(rpc.status, 0, rpc.stderr);
    const parsed = JSON.parse(rpc.stdout.trim()) as {
      jsonrpc: string;
      id: number;
      error?: { code: number };
    };
    assert.equal(parsed.jsonrpc, "2.0");
    assert.equal(parsed.id, 1);
    assert.equal(typeof parsed.error?.code, "number");

    const planFile = join(scratch, "smoke.md");
    const planBase = [
      "# Plan",
      "## Current state",
      "| ID | Item | State | Needs owner | After |",
      "| --- | --- | --- | --- | --- |",
      "| a | first | pending | no | |",
      "",
    ].join("\n");
    writeFileSync(planFile, planBase, "utf8");
    const synced = runUnbundled(["plan", "sync", "--file", planFile], { env: baseEnv });
    assert.equal(synced.status, 0, synced.stderr);
    assert.match(synced.stdout, /^sync: synced [0-9a-f]+\s*$/u);
    const currentText = readFileSync(planFile, "utf8");
    const baseSha = createHash("sha256").update(currentText).digest("hex");
    const updatedText = currentText.replace("| pending |", "| done |");
    const catalog = runUnbundled([], {
      env: { ...baseEnv, AO_INTERNAL_STREAM: "plan-catalog" },
      input: JSON.stringify({ op: "commit", file: planFile, base: baseSha, text: updatedText }),
    });
    assert.equal(catalog.status, 0, catalog.stderr);
    const committed = JSON.parse(catalog.stdout.trim()) as { status: string; digest?: string };
    assert.equal(committed.status, "synced", catalog.stdout);
    assert.match(committed.digest ?? "", /^[0-9a-f]+$/u);
    assert.equal(readFileSync(planFile, "utf8"), updatedText);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

void test("unbundled wire-node.ts lazy-loads only the requested slice module", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-lazy-slice-"));
  const home = join(scratch, "home");
  const shims = join(scratch, "shims");
  const repo = join(scratch, "repo");
  mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
  mkdirSync(shims, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(home, ".config/agent-orchestration/assets.yaml"),
    "providers:\n  antigravity:\n    status: ok\n",
  );
  const pyStub = join(shims, "python3");
  writeFileSync(pyStub, "#!/bin/sh\nexit 99\n");
  chmodSync(pyStub, 0o755);
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  assert.equal(spawnSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv }).status, 0);
  writeFileSync(join(repo, "a.txt"), "hi\n");
  assert.equal(spawnSync("git", ["add", "."], { cwd: repo, env: gitEnv }).status, 0);
  assert.equal(spawnSync("git", ["commit", "-m", "init"], { cwd: repo, env: gitEnv }).status, 0);
  const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    env: gitEnv,
    encoding: "utf8",
  }).stdout.trim();
  const loaderPath = join(scratch, "trace-loader.mjs");
  const hookPath = join(scratch, "trace-hook.mjs");
  const tracePath = join(scratch, "loaded.log");
  writeFileSync(
    hookPath,
    `import { appendFileSync } from "node:fs";
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (/\\/slice-[abc]\\.ts$/u.test(url)) appendFileSync(process.env.AO_SLICE_TRACE, url + "\\n");
  return loaded;
}
`,
  );
  writeFileSync(
    loaderPath,
    `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(hookPath).href)});
`,
  );
  try {
    const cleanPath = `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`;
    const cases: readonly {
      label: string;
      args: readonly string[];
      mustLoad: string;
      mustSkip: readonly string[];
      expectStdout: RegExp;
    }[] = [
      {
        label: "slice-a",
        args: [
          "classify",
          "--size",
          "0",
          "--uncertainty",
          "0",
          "--deps",
          "0",
          "--consequences",
          "0",
          "--verification",
          "0",
          "--coordination",
          "0",
        ],
        mustLoad: "/slice-a.ts",
        mustSkip: ["/slice-b.ts", "/slice-c.ts"],
        expectStdout: /complexity: trivial/u,
      },
      {
        label: "slice-b",
        args: ["scope", "--base", headSha, "--head", headSha, "--repo-dir", repo],
        mustLoad: "/slice-b.ts",
        mustSkip: ["/slice-a.ts", "/slice-c.ts"],
        expectStdout: /^action: ok/mu,
      },
      {
        label: "slice-c",
        args: ["followups"],
        mustLoad: "/slice-c.ts",
        mustSkip: ["/slice-a.ts", "/slice-b.ts"],
        expectStdout: /no followups/u,
      },
    ];
    for (const item of cases) {
      writeFileSync(tracePath, "");
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        PATH: cleanPath,
        LANG: "C.UTF-8",
        AO_ENGINE: "ts",
        AO_SLICE_TRACE: tracePath,
      };
      assert.equal(testCliEntry(env), UNBUNDLED_CLI_ENTRY);
      const done = spawnSync(
        process.execPath,
        [`--import=${pathToFileURL(loaderPath).href}`, UNBUNDLED_CLI_ENTRY, ...item.args],
        { cwd: home, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
      );
      assert.equal(done.signal, null, item.label);
      assert.equal(done.status, 0, `${item.label} failed (${done.status}): ${done.stderr}`);
      assert.match(done.stdout, item.expectStdout, item.label);
      const loaded = readFileSync(tracePath, "utf8");
      assert.ok(loaded.includes(item.mustLoad), `${item.label} did not load ${item.mustLoad}`);
      for (const skipped of item.mustSkip) {
        assert.equal(
          loaded.includes(skipped),
          false,
          `${item.label} unexpectedly loaded ${skipped}:\n${loaded}`,
        );
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
