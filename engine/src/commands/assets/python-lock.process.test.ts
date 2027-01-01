import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  PROCESS_HANG_TIMEOUT_MS,
  spawn,
  spawnSync,
} from "../../../tooling/process-timeout.fixture.ts";
import { parseYaml } from "../../core/yaml.ts";
import { assetsLockPath, AssetsContentionError, withAssetsLock } from "./lock.ts";
import { resolveAssetsTarget } from "./transaction.ts";

const scripts = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
);
const pythonImports = `import os, sys
sys.path.insert(0, sys.argv[1])
import orch
from orch_assets_edit import _assets_edit, edit_provider
`;
const pythonWriter =
  pythonImports +
  `path, mode, *providers = sys.argv[2:]
if mode == "hold":
    with _assets_edit(orch, path, orch.get_now()) as lines:
        print("ready", flush=True)
        sys.stdin.read()
        lines.extend(["  - id: python-holder", "    status: low"])
else:
    print("ready", flush=True)
    if mode == "batch":
        sys.stdin.read()
    for provider in providers:
        edit_provider(orch, path, provider, {"status": "low"})
`;
const nodeWriter = `import { readFileSync, readSync, writeFileSync } from "node:fs";
import { withAssetsLock } from ${JSON.stringify(new URL("./lock.ts", import.meta.url).href)};
import { runStatusCommand } from ${JSON.stringify(new URL("./status.ts", import.meta.url).href)};
import { resolveAssetsTarget } from ${JSON.stringify(new URL("./transaction.ts", import.meta.url).href)};
const [path, mode, ...providers] = process.argv.slice(1);
if (mode === "hold") {
  const target = resolveAssetsTarget(path);
  withAssetsLock(target, () => {
    console.log("ready");
    readSync(0, Buffer.alloc(1), 0, 1);
    writeFileSync(target, readFileSync(target, "utf8") + "  - id: node-holder\\n    status: low\\n");
  });
} else {
  console.log("ready");
  if (mode === "batch") readSync(0, Buffer.alloc(1), 0, 1);
  for (const provider of providers) {
    const result = runStatusCommand([provider, "low", "--assets", path]);
    if (result.status !== "handled" || result.exitCode !== 0) throw new Error(JSON.stringify(result));
  }
}
`;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "assets-python-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "assets.yaml");
  const alias = join(home, "alias.yaml");
  writeFileSync(path, "version: 1\nproviders:\n  - id: seed\n    status: ok\n", { mode: 0o600 });
  symlinkSync(path, alias);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    AO_REQUIRE_ENGINE_SANDBOX: "1",
  };
  return { home, path, alias, env };
}

function worker(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  language: "python" | "node",
  path: string,
  mode: "hold" | "edit" | "batch",
  ...providers: string[]
) {
  const command = language === "python" ? "python3" : process.execPath;
  const args =
    language === "python"
      ? ["-I", "-B", "-c", pythonWriter, scripts]
      : ["--input-type=module", "-e", nodeWriter];
  const child = spawn(command, [...args, path, mode, ...providers], {
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.once("data", (output: Buffer) => {
      if (output.toString("utf8") === "ready\n") resolve();
      else reject(new Error(`unexpected worker output: ${output.toString("utf8")}`));
    });
    child.once("close", () => reject(new Error(`${language} worker closed before ready`)));
    child.once("error", reject);
  });
  const done = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  return { child, ready, done };
}

function assertProviders(path: string, ids: string[]) {
  const yaml = parseYaml(readFileSync(path, "utf8"));
  assert.ok(yaml instanceof Map);
  const providers = yaml.get("providers");
  assert.ok(Array.isArray(providers));
  const edits = providers.map((entry) => {
    assert.ok(entry instanceof Map);
    const id = entry.get("id");
    const status = entry.get("status");
    assert.ok(typeof id === "string" && typeof status === "string");
    return `${id}:${status}`;
  });
  assert.deepEqual(edits.sort(), ["seed:ok", ...ids.map((id) => `${id}:low`)].sort());
}

await test("Python and engine agree on canonical, symlinked and over-limit SQLite paths", (t) => {
  const { home, path, alias, env } = fixture(t);
  const deep = join(home, ...Array<string>(4).fill("d".repeat(140)));
  mkdirSync(deep, { recursive: true });
  const targets = [path, alias, join(deep, "assets.yaml"), join(home, "é".repeat(119) + ".yaml")];
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      pythonImports +
        `from orch_landing_base import sqlite_lock_path
for target in sys.argv[2:]:
    print(sqlite_lock_path(os.path.realpath(target), "assets"))
`,
      scripts,
      ...targets,
    ],
    { env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.status, 0, result.stderr);
  const paths = targets.map((target) => assetsLockPath(resolveAssetsTarget(target)));
  assert.deepEqual(result.stdout.trimEnd().split("\n"), paths);
  assert.deepEqual(paths.slice(0, 2), [
    resolveAssetsTarget(path) + ".lock.sqlite",
    resolveAssetsTarget(path) + ".lock.sqlite",
  ]);
  for (const lock of paths.slice(2)) {
    assert.ok(lock.split("/").at(-1)?.startsWith("assets.") === true);
    assert.ok(lock.endsWith(".lock.sqlite"));
    assert.ok(Buffer.byteLength(lock) <= 504);
  }
});

for (const [holderLanguage, writerLanguage] of [
  ["python", "node"],
  ["node", "python"],
] as const) {
  await test(
    `${holderLanguage} holds lock K while ${writerLanguage} waits, preserving both writes`,
    { timeout: PROCESS_HANG_TIMEOUT_MS },
    async (t) => {
      const { path, alias, env } = fixture(t);
      const holder = worker(t, env, holderLanguage, alias, "hold");
      await holder.ready;
      if (holderLanguage === "python") {
        assert.throws(
          () =>
            withAssetsLock(resolveAssetsTarget(path), () => assert.fail("entered lock K"), {
              wait: { timeout: 75, min: 1_000, max: 5_000 },
            }),
          (error: unknown) =>
            error instanceof AssetsContentionError && error.reason === "lock-timeout",
        );
      }
      const writer = worker(t, env, writerLanguage, path, "edit", "contender");
      await writer.ready;
      assert.equal(await Promise.race([writer.done, delay(150, "waiting")]), "waiting");
      assertProviders(path, []);
      holder.child.stdin.end();
      assert.deepEqual(await holder.done, { code: 0, signal: null });
      assert.deepEqual(await writer.done, { code: 0, signal: null });
      assertProviders(path, [`${holderLanguage}-holder`, "contender"]);
    },
  );

  await test(
    `SIGKILL of a ${holderLanguage} holder lets ${writerLanguage} edit within 1 s`,
    { timeout: 5_000 }, // timeout-contract: keep the recovery bound with startup margin
    async (t) => {
      const { path, alias, env } = fixture(t);
      const holder = worker(t, env, holderLanguage, alias, "hold");
      await holder.ready;
      const writer = worker(t, env, writerLanguage, path, "edit", "recovered");
      await writer.ready;
      assert.equal(await Promise.race([writer.done, delay(150, "waiting")]), "waiting");
      assert.ok(holder.child.kill("SIGKILL"));
      assert.deepEqual(await holder.done, { code: null, signal: "SIGKILL" });
      assert.deepEqual(await writer.done, { code: 0, signal: null });
      assertProviders(path, ["recovered"]);
    },
  );
}

await test(
  "mixed Node and Python batches preserve every provider in valid YAML",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const { path, env } = fixture(t);
    const ids = Array.from({ length: 4 }, (_, group) =>
      Array.from({ length: 10 }, (_unused, index) => `provider-${group}-${index}`),
    );
    const workers = ids.map((batch, index) =>
      worker(t, env, index % 2 === 0 ? "python" : "node", path, "batch", ...batch),
    );
    await Promise.all(workers.map(({ ready }) => ready));
    for (const { child } of workers) child.stdin.end();
    for (const { done } of workers) assert.deepEqual(await done, { code: 0, signal: null });
    assertProviders(path, ids.flat());
  },
);
