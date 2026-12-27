import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { install } from "./install.ts";
import { hostInfo, detectTarget } from "./manifest.ts";

const launcher = new URL("../../../bin/orch", import.meta.url).pathname;
const TREE = "c".repeat(40);

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
function sandbox(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-launcher-")));
  const cache = join(root, "cache");
  t.after(() => {
    if (existsSync(cache)) chmodSync(cache, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const shims = join(root, "shims");
  const orch = join(root, "repo with space", "bin", "orch");
  const engine = join(root, "repo with space", "engine", "src");
  const python = join(root, "repo with space", "skills", "agent-orchestration", "scripts");
  for (const dir of [shims, join(orch, ".."), engine, python]) mkdirSync(dir, { recursive: true });
  copyFileSync(launcher, orch);
  writeFileSync(
    join(engine, "cli.ts"),
    'console.log(["node", process.env.AO_ENGINE ?? "", ...process.argv.slice(2)].join("|"));',
  );
  writeFileSync(join(python, "orch.py"), "");
  symlinkSync(process.execPath, join(shims, "node"));
  script(join(shims, "python3"), 'shift; printf "python|%s\\n" "$*"');
  const run = (env: Record<string, string> = {}, args = ["a b", ""], path = orch, cwd = root) => {
    const result = spawnSync(path, args, {
      cwd,
      encoding: "utf8",
      env: { PATH: `${shims}:/usr/bin:/bin`, HOME: root, AO_BIN_CACHE_DIR: cache, ...env },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const native = (dir = cache) => {
    const entry = join(dir, "1.0.0", "linux-x64-gnu-aaaaaaaaaaaa");
    mkdirSync(entry, { recursive: true });
    script(join(entry, "orch"), 'printf "native|%s|%s\\n" "$1" "$#"; exit 7');
    writeFileSync(join(entry, "orch.verified"), "digest\n");
    symlinkSync("1.0.0/linux-x64-gnu-aaaaaaaaaaaa", join(dir, "current"));
    return entry;
  };
  return { root, cache, shims, orch, run, native };
}

function fellBack(result: { status: number | null; stdout: string; stderr: string }, why: string) {
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith("node|"), result.stdout);
  assert.ok(result.stderr.includes(`not used (${why}`), result.stderr);
}

await test("bin/orch is an executable POSIX script and runs the real engine", (t) => {
  assert.equal(lstatSync(launcher).mode & 0o111, 0o111);
  assert.equal(spawnSync("sh", ["-n", launcher]).status, 0);
  const { shims, cache } = sandbox(t);
  const env = { PATH: `${shims}:/usr/bin:/bin`, AO_BIN_CACHE_DIR: cache };
  const run = spawnSync(launcher, ["hook", "probe"], { input: "{}", encoding: "utf8", env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
});

await test("dispatches current/orch with its arguments and exit status", (t) => {
  const box = sandbox(t);
  box.native();
  const expected = { status: 7, stdout: "native|a b|2\n", stderr: "" };
  assert.deepEqual(box.run(), expected);
  assert.deepEqual(box.run({ PATH: "/usr/bin:/bin" }), expected);
  const pinned = join(box.root, "pinned");
  script(pinned, "echo pinned");
  assert.equal(box.run({ AO_BIN_PATH: pinned }).stdout, "pinned\n");
  for (const [env, dir] of [
    [{ XDG_CACHE_HOME: join(box.root, "xdg") }, "xdg"],
    [{}, process.platform === "darwin" ? "Library/Caches" : ".cache"],
  ] as const) {
    box.native(join(box.root, dir, "agent-orchestration", "bin"));
    assert.deepEqual(box.run({ AO_BIN_CACHE_DIR: "", ...env }), expected);
  }
});

await test("every reason to skip the native binary is reported before Node runs", (t) => {
  const box = sandbox(t);
  fellBack(box.run(), "absent: ");
  fellBack(box.run({ AO_OFFLINE: "1" }), "offline: ");
  mkdirSync(box.cache);
  chmodSync(box.cache, 0o555);
  fellBack(box.run(), "sandbox: ");
  chmodSync(box.cache, 0o700);
  const entry = box.native();
  const binary = join(entry, "orch");
  fellBack(box.run({ AO_NATIVE: "0" }), "disabled: ");
  fellBack(box.run({ AO_BIN_PATH: entry }), "invalid: AO_BIN_PATH=");
  assert.equal(box.run({ AO_ENGINE: "node" }).stdout, "node|ts|a b|\n");
  fellBack(box.run({ AO_ENGINE: "node" }), "override: AO_ENGINE=node");
  assert.equal(box.run({ AO_ENGINE: "python" }).stdout, "node|python|a b|\n");
  chmodSync(binary, 0o644);
  fellBack(box.run(), "invalid: ");
  chmodSync(binary, 0o755);
  rmSync(join(entry, "orch.verified"));
  fellBack(box.run(), "invalid: ");
  writeFileSync(join(entry, "orch.verified"), "digest\n");
  writeFileSync(binary, "");
  fellBack(box.run(), "invalid: ");
  for (const path of [binary, `${binary}.verified`]) {
    script(binary, "echo unverified");
    writeFileSync(`${binary}.verified`, "digest\n");
    renameSync(path, join(box.root, "moved"));
    symlinkSync(join(box.root, "moved"), path);
    fellBack(box.run(), "invalid: ");
    rmSync(path);
    mkdirSync(path);
    fellBack(box.run(), "invalid: ");
    rmSync(path, { recursive: true });
  }
  fellBack(box.run(), "invalid: ");
  rmSync(join(box.cache, "1.0.0"), { recursive: true });
  fellBack(box.run(), "invalid: ");
  rmSync(join(box.cache, "current"));
  mkdirSync(join(box.cache, "current"));
  fellBack(box.run(), "invalid: ");
  renameSync(join(box.cache, "current"), join(box.root, "directory"));
  symlinkSync("1.0.0/gone", join(box.cache, "current.blocked"));
  fellBack(box.run(), "blocked: ");
});

await test("engine.txt beside the launcher must pin the digest in the marker", (t) => {
  const box = sandbox(t);
  const marker = join(box.native(), "orch.verified");
  const pins = join(box.orch, "..", "engine.txt");
  const digest = "b".repeat(64);
  const line = `1.0.0 linux-x64-gnu ${digest}\n`;
  writeFileSync(marker, `${digest}\n`);
  symlinkSync(box.orch, join(box.root, "link"));
  const outcomes = (expected: number) => {
    for (const path of [box.orch, join(box.root, "link")]) {
      const result = box.run({}, [], path);
      assert.equal(result.status, expected, result.stderr);
      if (expected === 0) fellBack(result, "skew: ");
    }
  };
  for (const text of [line, `1.0.0 linux-x64-musl ${"c".repeat(64)}\n${line}`]) {
    writeFileSync(pins, text);
    outcomes(7);
  }
  for (const text of ["", line.replace(digest, "c".repeat(64)), "1.0.0 linux-x64-gnu\n"]) {
    writeFileSync(pins, text);
    outcomes(0);
  }
  writeFileSync(marker, "\n");
  outcomes(0);
  rmSync(pins);
  mkdirSync(pins);
  outcomes(0);
  rmSync(pins, { recursive: true });
  symlinkSync("missing", pins);
  writeFileSync(marker, `${digest}\n`);
  outcomes(0);
  rmSync(pins);
  writeFileSync(pins, line);
  const source = `IFS=:\n${readFileSync(launcher, "utf8")}`;
  const env = { PATH: "/usr/bin:/bin", AO_BIN_CACHE_DIR: box.cache, AO_NATIVE: "require" };
  const run = spawnSync("sh", ["-c", source, box.orch], { encoding: "utf8", env });
  assert.equal(run.status, 7, run.stderr);
});

await test("AO_NATIVE=require refuses every fallback except install and gc", (t) => {
  const box = sandbox(t);
  const env = { AO_NATIVE: "require" };
  for (const extra of [{}, { AO_OFFLINE: "1" }, { AO_ENGINE: "node" }]) {
    const result = box.run({ ...env, ...extra });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("AO_NATIVE=require, but"), result.stderr);
  }
  const entry = box.native();
  assert.equal(box.run(env).status, 7);
  for (const command of ["install", "gc"]) fellBack(box.run(env, [command]), "node-only: ");
  rmSync(join(entry, "orch.verified"));
  assert.equal(box.run(env).status, 1);
});

await test("a loop of launcher links ends with an error", (t) => {
  const box = sandbox(t);
  symlinkSync("b", join(box.root, "a"));
  symlinkSync("a", join(box.root, "b"));
  const source = readFileSync(launcher, "utf8");
  const loop = join(box.root, "a");
  const env = { PATH: "/usr/bin:/bin", HOME: box.root };
  const run = spawnSync("sh", ["-c", source, loop], { encoding: "utf8", env });
  assert.equal(run.status, 1);
  assert.equal(run.stderr, `orch: cannot resolve ${loop}: more than 40 links\n`);
});

await test("the launcher finds its checkout through relative links", (t) => {
  const box = sandbox(t);
  symlinkSync("repo with space/bin/orch", join(box.root, "first"));
  symlinkSync("first", join(box.root, "second"));
  fellBack(box.run({}, [], join(box.root, "second")), "absent: ");
  symlinkSync("repo with space/bin", join(box.root, "linked"));
  fellBack(box.run({}, [], join(box.root, "linked", "orch")), "absent: ");
});

await test("without HOME no cache path is probed, and AO_BIN_PATH still works", (t) => {
  const box = sandbox(t);
  for (const HOME of ["", undefined]) {
    const env = { AO_BIN_CACHE_DIR: "", HOME } as Record<string, string>;
    const result = box.run(env);
    fellBack(result, "absent: HOME is unset");
    assert.ok(!result.stderr.includes("/.cache"), result.stderr);
  }
  for (const name of ["-dash", "orch"]) script(join(box.shims, name), "echo dash");
  assert.equal(box.run({ HOME: "", AO_BIN_PATH: join(box.shims, "-dash") }).stdout, "dash\n");
  mkdirSync(join(box.shims, "-dashdir"));
  script(join(box.shims, "-dashdir", "bin"), "echo dash");
  for (const AO_BIN_PATH of ["-dash", "orch", "-dashdir/bin"])
    fellBack(box.run({ AO_BIN_PATH }, [], undefined, box.shims), "invalid: AO_BIN_PATH=");
});

await test("without Node 26 it names the fix, and only an explicit override runs Python", (t) => {
  const box = sandbox(t);
  rmSync(join(box.shims, "node"));
  for (const [body, found] of [
    ["echo v24.17.0", "v24.17.0"],
    ["exit 127", "none"],
  ] as const) {
    script(join(box.shims, "node"), body);
    const result = box.run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`(found: ${found}); action: install Node 26`), result.stderr);
  }
  const python = box.run({ AO_ENGINE: "python" });
  assert.equal(python.stdout, "python|a b \n");
  assert.ok(python.stderr.includes("running on Python"), python.stderr);
});

await test("installer commands accept Node 24 but reject Node 22", (t) => {
  const box = sandbox(t);
  rmSync(join(box.shims, "node"));
  for (const major of [22, 24]) {
    script(
      join(box.shims, "node"),
      `if [ "$1" = --version ]; then echo v${major}.0.0; else echo launched; fi`,
    );
    for (const command of ["install", "gc"]) {
      const result = box.run({}, [command]);
      assert.equal(result.status, major === 24 ? 0 : 1, result.stderr);
      if (major === 24) assert.equal(result.stdout, "launched\n");
      else assert.ok(result.stderr.includes("Node 24+"));
    }
    assert.equal(box.run({}, ["board"]).status, 1);
  }
});

await test("native launcher passes only its checkout engine directory", (t) => {
  const box = sandbox(t);
  const entry = box.native();
  const engine = join(box.root, "repo with space", "engine");
  script(join(entry, "orch"), 'printf "%s\\n" "${AO_ENGINE_DIR-unset}"');
  const env = { AO_ENGINE_DIR: "/untrusted" };
  const checkout = { status: 0, stdout: `${engine}\n`, stderr: "" };
  assert.deepEqual(box.run(env), checkout, "cli.ts only");
  rmSync(join(engine, "src", "cli.ts"));
  assert.deepEqual(box.run(env), { status: 0, stdout: "unset\n", stderr: "" }, "neither marker");
  writeFileSync(join(engine, "bridge.py"), "");
  assert.deepEqual(box.run(env), checkout, "bridge.py only");
});

await test("Windows and other non-POSIX hosts fail before anything runs", (t) => {
  const box = sandbox(t);
  box.native();
  for (const [name, message] of [
    ["MINGW64_NT-10.0", "Windows is not supported; supported platforms are Linux and macOS"],
    ["MSYS_NT-10.0", "Windows is not supported; supported platforms are Linux and macOS"],
    ["CYGWIN_NT-10.0", "Windows is not supported; supported platforms are Linux and macOS"],
    ["Plan9", "unsupported platform Plan9; supported platforms are Linux and macOS"],
  ] as const) {
    script(join(box.shims, "busybox"), 'exec "$@"');
    script(join(box.shims, "uname"), `echo ${name}`);
    assert.deepEqual(box.run(), { status: 2, stdout: "", stderr: `orch: ${message}\n` });
  }
});

function release(cache: string, body: string) {
  const sha256 = createHash("sha256").update(body).digest("hex");
  const asset = { url: "https://example.test/orch", sha256, bytes: Buffer.byteLength(body) };
  const manifest = {
    engine_version: "1.0.0",
    release_tag: "engine-v1.0.0",
    source_tree: TREE,
    assets: { [detectTarget(hostInfo())]: asset },
  };
  const options = {
    env: { AO_BIN_CACHE_DIR: cache },
    fetch: () => Promise.resolve(new Response(body)),
  };
  return { manifest, options };
}

await test("an installed binary passes its own self-check, runs from bin/orch and is demoted when blocked", async (t) => {
  const box = sandbox(t);
  const build = JSON.stringify({ engine_version: "1.0.0", source_tree: TREE });
  const good = release(
    box.cache,
    `#!/bin/sh\nif [ "$1" = --self-check ]; then echo '${build}'; else echo real; fi\n`,
  );
  const result = await install(good.manifest, good.options);
  assert.equal(result.status, "installed", JSON.stringify(result));
  assert.deepEqual(box.run(), { status: 0, stdout: "real\n", stderr: "" });

  const before = readlinkSync(join(box.cache, "current"));
  const reasons = { "exit 3": "skew", "echo text": "skew", "kill -9 $$": "blocked" };
  for (const [body, reason] of Object.entries(reasons)) {
    const bad = release(box.cache, `#!/bin/sh\n${body}\n`);
    const failed = await install(bad.manifest, bad.options);
    assert.equal(failed.status === "fallback" && failed.reason, reason, JSON.stringify(failed));
    assert.equal(readlinkSync(join(box.cache, "current")), before);
  }

  const { InstallError } = await import("./manifest.ts");
  const refuse = () => {
    throw new InstallError("blocked", "refused");
  };
  await install(good.manifest, { ...good.options, selfCheck: refuse });
  fellBack(box.run(), "blocked: ");
  assert.equal((await install(good.manifest, good.options)).status, "cached");
  assert.equal(box.run().stdout, "real\n");
});

await test("racing processes download once and none reports a half-installed binary", async (t) => {
  const { cache, root } = sandbox(t);
  const { manifest } = release(cache, "binary");
  const log = join(root, "downloads");
  writeFileSync(log, "");
  mkdirSync(cache, { mode: 0o700 });
  tryLockDb(join(cache, "install.lock.sqlite"))?.release();
  const code = `import { appendFileSync } from "node:fs";
import { install } from ${JSON.stringify(new URL("./install.ts", import.meta.url).href)};
process.stdout.write("ready\\n");
process.stdin.once("data", async () => {
  const result = await install(${JSON.stringify(manifest)}, {
    env: { AO_BIN_CACHE_DIR: ${JSON.stringify(cache)} },
    fetch: async () => { appendFileSync(${JSON.stringify(log)}, "x"); return new Response("binary"); },
    selfCheck: () => ({ engine_version: "1.0.0", source_tree: "${TREE}" }),
  });
  process.stdout.write(result.reason ?? result.status);
  process.stdin.destroy();
});`;
  const racers = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let output = "";
    const ready = Promise.withResolvers<void>();
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("ready\n")) ready.resolve();
    });
    const done = new Promise<string>((resolve, reject) =>
      child.once("error", reject).once("close", () => {
        ready.resolve();
        resolve(output.replace("ready\n", ""));
      }),
    );
    return { child, ready: ready.promise, done };
  });
  await Promise.all(racers.map(({ ready }) => ready));
  for (const { child } of racers) child.stdin.write("go");
  const outcomes = await Promise.all(racers.map(({ done }) => done));
  assert.equal(outcomes.filter((outcome) => outcome === "installed").length, 1, outcomes.join());
  assert.ok(
    outcomes.every((outcome) => ["installed", "cached", "lock_busy"].includes(outcome)),
    outcomes.join(),
  );
  assert.equal(readFileSync(log, "utf8"), "x");
  assert.equal(readFileSync(join(cache, "current", "orch"), "utf8"), "binary");
});

await test("a content seal is verified before activating or reusing an executable", async (t) => {
  const { cache } = sandbox(t);
  const source_hash = "a".repeat(64);
  const body = `#!/bin/sh\necho '${JSON.stringify({ schema: 2, source_hash })}'\n`;
  const { manifest, options } = release(cache, body);
  const sealed = { ...manifest, source_tree: undefined, schema: 2, source_hash };
  const first = await install(sealed, options);
  assert.equal(first.status, "installed", JSON.stringify(first));
  const current = join(cache, "current");
  const before = readlinkSync(current);
  for (const expected of ["b".repeat(64), source_hash.slice(0, 16), source_hash + "\n", null]) {
    const result = await install({ ...sealed, source_hash: expected }, options);
    assert.equal(result.reason, expected === "b".repeat(64) ? "skew" : "error");
    assert.equal(readlinkSync(current), before);
  }
  const other = release(cache, body + "# other\n");
  const candidate = { ...sealed, assets: other.manifest.assets };
  assert.equal((await install(candidate, options)).reason, "sha_mismatch");
  assert.equal(
    (await install({ ...candidate, source_hash: "b".repeat(64) }, other.options)).reason,
    "skew",
  );
  assert.equal((await install({ ...manifest, source_hash }, options)).reason, "error");
  assert.equal(readlinkSync(current), before);
  assert.equal(readFileSync(first.path, "utf8"), body);

  writeFileSync(first.path, "corrupted bytes");
  const offline = { ...options, fetch: () => Promise.reject(new Error("offline")) };
  assert.equal((await install(sealed, offline)).reason, "offline");
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(first.path + ".verified"), false);
  assert.equal((await install(sealed, options)).status, "installed");
});
