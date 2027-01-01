import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { fakeZig, ENGINE_INPUT_FILES, resolveBuildStamp } from "./engine-inputs.fixture.ts";
import { computeSourceHash, snapshotAtCommit } from "./engine-source-hash.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const engineRoot = join(repoRoot, "engine");
const buildScript = join(engineRoot, "tooling", "build-node-bundle.ts");
const zigDir = mkdtempSync(join(tmpdir(), "fake-zig-"));
process.on("exit", () => rmSync(zigDir, { recursive: true, force: true }));
const zigPath = fakeZig(zigDir);

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function runBuild(output: string, envOverride: NodeJS.ProcessEnv = {}, cwd = engineRoot) {
  return spawnSync(process.execPath, [buildScript, output], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: zigPath, ...envOverride },
  });
}

await test("build-node-bundle.ts is byte-reproducible, free of build paths/env, and matches --self-check", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-node-bundle-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const version = "0.144.6";
  const tree = "a".repeat(40);
  const outA = join(scratch, "run-a", "agent-orchestration-node.mjs");
  const outB = join(scratch, "run-b", "agent-orchestration-node.mjs");
  const canary = "AO_BUNDLE_CANARY_VALUE_987654321";

  const homeA = join(scratch, "home-a");
  const homeB = join(scratch, "home-b");
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  const buildA = runBuild(outA, {
    AO_BUILD_ENGINE_VERSION: version,
    AO_BUILD_SOURCE_TREE: tree,
    HOME: homeA,
    USER: "builder-a",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    AO_BUNDLE_CANARY: canary,
  });
  assert.equal(buildA.status, 0, buildA.stderr);

  const buildB = runBuild(
    outB,
    {
      AO_BUILD_ENGINE_VERSION: version,
      AO_BUILD_SOURCE_TREE: tree,
      HOME: homeB,
      USER: "builder-b",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "America/New_York",
      AO_BUNDLE_CANARY: "DIFFERENT_CANARY",
    },
    repoRoot,
  );
  assert.equal(buildB.status, 0, buildB.stderr);

  const bytesA = readFileSync(outA);
  const bytesB = readFileSync(outB);
  assert.ok(bytesA.length > 1024, "bundle unexpectedly small");
  assert.equal(sha256(bytesA), sha256(bytesB));
  assert.ok(bytesA.equals(bytesB), "two builds with identical inputs differed");

  const text = bytesA.toString("utf8");
  assert.equal(text.includes(`${engineRoot}/`), false, "bundle must not contain engineRoot path");
  assert.equal(text.includes(`${repoRoot}/`), false, "bundle must not contain repoRoot path");
  assert.equal(text.includes(canary), false, "bundle must not contain caller env values");
  assert.equal(text.includes(homeA), false, "bundle must not contain HOME path");
  assert.equal(text.includes("builder-a"), false, "bundle must not contain USER value");
  assert.equal(text.includes(scratch), false, "bundle must not contain output path");
  const lines = text.split("\n");
  assert.ok(lines.length > 500, "bundle must not be minified");

  const clean = spawnSync(process.execPath, [outA, "--self-check"], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stderr, "");

  const spoofed = spawnSync(process.execPath, [outA, "--self-check"], {
    encoding: "utf8",
    env: {
      AO_BUILD_ENGINE_VERSION: "9.9.9",
      AO_BUILD_SOURCE_TREE: "f".repeat(40),
    },
  });
  assert.equal(spoofed.status, 0, spoofed.stderr);
  assert.equal(spoofed.stdout, clean.stdout);

  const parsed = JSON.parse(clean.stdout) as Record<string, unknown>;
  assert.deepEqual(parsed, {
    schema: 1,
    engine_version: version,
    source_tree: tree,
    platform: process.platform,
    arch: process.arch,
  });

  const standalone = join(scratch, "skills", "renamed");
  mkdirSync(join(standalone, "scripts"), { recursive: true });
  const catalogPath = join(standalone, "catalog.yaml");
  cpSync(join(repoRoot, "skills", "agent-orchestration", "catalog.yaml"), catalogPath);
  cpSync(join(repoRoot, "skills", "agent-orchestration", "SKILL.md"), join(standalone, "SKILL.md"));
  const stubPy = join(standalone, "scripts", "orch.py");
  writeFileSync(stubPy, "import sys\nsys.exit(97)\n");
  chmodSync(stubPy, 0o755);
  const movedBundle = join(standalone, "scripts", "engine.mjs");
  cpSync(outA, movedBundle);

  const standaloneEnv = {
    PATH: process.env.PATH ?? "",
    HOME: homeA,
    AO_ENGINE: "ts",
    AO_PYTHON_CLI: stubPy,
  };
  const classified = spawnSync(
    process.execPath,
    [
      movedBundle,
      "classify",
      "--size",
      "1",
      "--uncertainty",
      "1",
      "--deps",
      "1",
      "--consequences",
      "1",
      "--verification",
      "1",
      "--coordination",
      "1",
    ],
    { cwd: scratch, encoding: "utf8", env: standaloneEnv },
  );
  assert.equal(classified.status, 0, classified.stderr);
  assert.equal(classified.stderr, "");
  assert.match(classified.stdout, /^complexity: hard /u);

  const catalogModel = /-\s+id:\s+([^\s#]+)/u.exec(readFileSync(catalogPath, "utf8"))?.[1] ?? "";
  assert.ok(catalogModel !== "", "expected at least one model id in catalog.yaml");
  const policy = spawnSync(
    process.execPath,
    [movedBundle, "policy", "--context-tokens", "1000", "--context-model", catalogModel],
    { cwd: scratch, encoding: "utf8", env: standaloneEnv },
  );
  assert.equal(policy.status, 0, policy.stderr);
  assert.equal(policy.stderr, "");
  assert.match(policy.stdout, /^action: keep context /mu);

  // A deferred command reaches the Python CLI named by the launcher, or the checkout's bridge.
  const deferred = spawnSync(process.execPath, [movedBundle, "plan", "--help"], {
    cwd: scratch,
    encoding: "utf8",
    env: standaloneEnv,
  });
  assert.equal(deferred.status, 97, deferred.stderr);
  const bridged = spawnSync(process.execPath, [movedBundle, "plan", "--help"], {
    cwd: scratch,
    encoding: "utf8",
    env: { PATH: standaloneEnv.PATH, HOME: homeA, AO_ENGINE: "ts", AO_ENGINE_DIR: engineRoot },
  });
  assert.equal(bridged.status, 0, bridged.stderr);
  assert.match(bridged.stdout, /^usage: orch\.py plan /u);

  // F1: daemon-pool respawns with selfEntry() rather than a hardcoded ./cli.ts URL.
  assert.equal(text.includes('new URL("./cli.ts", import.meta.url)'), false);
  assert.match(text, /\bworkerCli = selfEntry\(\);/u);
});

await test("bundled engine with AO_ENGINE_DIR reuses checkout daemon identity and owner (F4)", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-b-f4-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const bundle = join(scratch, "agent-orchestration-node.mjs");
  const built = runBuild(bundle, {
    AO_BUILD_ENGINE_VERSION: "0.144.6",
    AO_BUILD_SOURCE_TREE: "a".repeat(40),
  });
  assert.equal(built.status, 0, built.stderr);

  const { spawn } = await import("node:child_process");
  const { createConnection } = await import("node:net");
  const { once } = await import("node:events");
  const { checkoutIdentity } = await import("../src/daemon-client.ts");
  const { interpreter, interpreterId } = await import("../src/daemon-path.ts");
  const xdg = join(scratch, "xdg");
  const home = join(scratch, "home");
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
  const assets = join(home, ".config", "agent-orchestration", "assets.yaml");
  writeFileSync(assets, "version: 1\npreferences:\n  daemon:\n    mode: on\n");

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_RUNTIME_DIR: xdg,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE_DIR: engineRoot,
    AO_ENGINE: "ts",
    AO_NO_DAEMON: "0",
  };
  const daemon = spawn(
    process.execPath,
    [bundle, "daemon", "--foreground", "--idle-seconds", "30"],
    {
      cwd: scratch,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  daemon.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  daemon.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill("SIGTERM");
      await once(daemon, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    }
  });
  const sockPath = join(xdg, "ao", "d.sock");
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`daemon not ready: ${stdout}${stderr}`)),
      10_000,
    );
    daemon.stdout.on("data", () => {
      if (stdout.includes("listening ")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    daemon.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`daemon exited ${String(code)}: ${stderr}`));
    });
  });

  const expected = checkoutIdentity(engineRoot, false);
  const replyLines = await new Promise<string[]>((resolveLines, rejectLines) => {
    const client = createConnection(sockPath);
    let buf = "";
    const timer = setTimeout(() => {
      client.destroy();
      rejectLines(
        new Error(
          `timeout waiting for daemon replies (got=${JSON.stringify(buf)}; stderr=${stderr})`,
        ),
      );
    }, 5_000);
    client.on("error", (error) => {
      clearTimeout(timer);
      rejectLines(error);
    });
    client.on("close", () => {
      clearTimeout(timer);
      const lines = buf.split("\n").filter((line) => line !== "");
      if (lines.length >= 2) resolveLines(lines);
      else
        rejectLines(
          new Error(`daemon closed early (got=${JSON.stringify(buf)}; stderr=${stderr})`),
        );
    });
    client.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n").filter((line) => line !== "");
      if (lines.length >= 2) {
        clearTimeout(timer);
        client.end();
        resolveLines(lines);
      }
    });
    client.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "daemon.hello",
        ...expected,
        cwd: scratch,
        python: interpreterId(interpreter()),
        context: { env: {}, umask: 0o022 },
        assets,
      }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.fleet.doctor", params: {} }) +
        "\n",
    );
  });
  const hello = JSON.parse(replyLines[0] ?? "") as { result?: Record<string, unknown> };
  assert.ok(hello.result !== undefined, JSON.stringify(hello));
  assert.equal(hello.result.engine_root, expected.engine_root);
  assert.equal(hello.result.engine_id, expected.engine_id);
  assert.equal(hello.result.scripts_id, expected.scripts_id);
  assert.equal(hello.result.engine_version, expected.engine_version);
  const doctor = JSON.parse(replyLines[1] ?? "") as {
    result?: { services?: Array<{ ownerWorktree?: string }> };
  };
  const owners = (doctor.result?.services ?? [])
    .map((entry) => entry.ownerWorktree)
    .filter(Boolean);
  assert.ok(
    owners.length > 0 && owners.every((owner) => owner === repoRoot),
    JSON.stringify(doctor),
  );
});

await test("a failed rename removes the temporary bundle", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-node-bundle-rename-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, "output"));
  const result = runBuild(join(scratch, "output"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /rename/u);
  assert.deepEqual(readdirSync(scratch), ["output"]);
});

await test("the Node seal follows selected sources across commits and rejects dirty inputs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "build-seal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "engine");
  const skill = join(root, "skills/agent-orchestration");
  mkdirSync(skill, { recursive: true });
  cpSync(engineRoot, engine, {
    recursive: true,
    filter: (path) => !path.endsWith("/node_modules") && !path.endsWith(".test.ts"),
  });
  symlinkSync(join(engineRoot, "node_modules"), join(engine, "node_modules"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  git("init", "-q");
  const commit = (version: string) => {
    writeFileSync(join(skill, "SKILL.md"), `---\nmetadata:\n  version: "${version}"\n---\n`);
    writeFileSync(join(root, "README.md"), version);
    git("add", "-f", ".");
    git("commit", "-qm", version);
    return computeSourceHash(snapshotAtCommit(root, "HEAD", new Map(), ["engine"], new Set()))
      .fullHash;
  };
  const hash = commit("1.0.0");
  const output = join(root, "bundle.mjs");
  const build = (expected: string) =>
    spawnSync(process.execPath, ["tooling/build-node-bundle.ts", output], {
      cwd: engine,
      encoding: "utf8",
      env: { ...process.env, PATH: zigPath, AO_BUILD_SOURCE_HASH: expected },
    });
  const first = build(hash);
  assert.equal(first.status, 0, first.stderr);
  const bytes = readFileSync(output);
  rmSync(output);
  assert.equal(commit("1.0.1"), hash);
  const second = build(hash);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(sha256(readFileSync(output)), sha256(bytes));
  for (const env of [
    {},
    {
      AO_BUILD_SOURCE_HASH: "spoof",
      COMPILED_ENGINE_SOURCE_HASH: "spoof",
      AO_BUILD_ENGINE_VERSION: "spoof",
      AO_BUILD_SOURCE_TREE: "spoof",
    },
  ]) {
    const reported = execFileSync(process.execPath, [output, "--self-check"], {
      env,
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(reported), {
      schema: 2,
      source_hash: hash,
      platform: process.platform,
      arch: process.arch,
    });
  }
  rmSync(output);
  for (const bad of [hash.slice(0, 16), "0".repeat(64)]) assert.notEqual(build(bad).status, 0);
  writeFileSync(join(engine, "src/native.ts"), "\n", { flag: "a" });
  assert.notEqual(build(hash).status, 0);
  assert.notEqual(commit("1.0.2"), hash);
  assert.notEqual(build(hash).status, 0);
  assert.throws(() => readFileSync(output), /ENOENT/u);
});

await test("content seal requires engine sources in the current Git checkout", (t) => {
  const outer = mkdtempSync(join(tmpdir(), "ao-outer-checkout-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = mkdtempSync(join(outer, "ao-bundle-identity-"));
  const engine = join(root, "engine");
  const skill = join(root, "skills", "agent-orchestration");
  mkdirSync(join(engine, "src"), { recursive: true });
  mkdirSync(join(engine, "contracts"), { recursive: true });
  mkdirSync(join(engine, "tooling", "guard"), { recursive: true });
  mkdirSync(join(engine, "tooling", "cross"), { recursive: true });
  mkdirSync(join(engine, "tooling", "parity"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(engine, "src", "native.ts"), "export const ok = 1;\n");
  writeFileSync(join(engine, "tooling", "guard", "hook.ts"), "export const guard = 1;\n");
  for (const file of ENGINE_INPUT_FILES) {
    writeFileSync(join(engine, file), `fixture:${file}\n`);
  }
  writeFileSync(join(skill, "SKILL.md"), '---\nname: x\nmetadata:\n  version: "1.2.3"\n---\n');

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd });
  git(outer, "init", "-q");
  writeFileSync(join(outer, ".gitignore"), "*\n!.gitignore\n");
  git(outer, "add", ".gitignore");
  git(outer, "commit", "-qm", "outer repository");

  const sourceHash = computeSourceHash({ files: new Map() }).fullHash;
  const stamp = () => resolveBuildStamp("", engine, { AO_BUILD_SOURCE_HASH: sourceHash });
  assert.throws(stamp, /Cannot seal engine sources/u);
  symlinkSync("missing-gitdir", join(root, ".git"));
  assert.throws(stamp, /Cannot seal engine sources/u);
  rmSync(join(root, ".git"));

  git(root, "init", "-q");
  git(root, "commit", "--allow-empty", "-qm", "no engine sources");
  assert.throws(stamp, /Missing required engine source/u);
});
