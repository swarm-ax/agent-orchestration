import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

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
    timeout: 60_000,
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
  mkdirSync(home, { recursive: true });
  const loaderPath = join(scratch, "trace-loader.mjs");
  const hookPath = join(scratch, "trace-hook.mjs");
  const tracePath = join(scratch, "loaded.log");
  writeFileSync(
    hookPath,
    `import { appendFileSync } from "node:fs";
export async function load(url, context, nextLoad) {
  if (/\\/slice-[abc]\\.ts$/u.test(url)) appendFileSync(process.env.AO_SLICE_TRACE, url + "\\n");
  return nextLoad(url, context);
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
    const cases: readonly {
      label: string;
      args: readonly string[];
      mustLoad: string;
      mustSkip: readonly string[];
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
      },
      {
        label: "slice-b",
        args: ["scope", "--base", "HEAD"],
        mustLoad: "/slice-b.ts",
        mustSkip: ["/slice-a.ts", "/slice-c.ts"],
      },
      {
        label: "slice-c",
        args: ["check"],
        mustLoad: "/slice-c.ts",
        mustSkip: ["/slice-a.ts", "/slice-b.ts"],
      },
    ];
    for (const item of cases) {
      writeFileSync(tracePath, "");
      const done = runUnbundled(item.args, {
        env: { HOME: home, AO_ENGINE: "ts", AO_SLICE_TRACE: tracePath },
        nodeArgs: [`--import=${pathToFileURL(loaderPath).href}`],
      });
      assert.equal(done.signal, null, item.label);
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
