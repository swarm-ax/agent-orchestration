import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { superviseCommand } from "../lifecycle-supervisor.ts";
import { detectTarget, hostInfo } from "./host-info.ts";
import { install } from "./install.ts";

const launcher = new URL("../../../bin/orch", import.meta.url).pathname;
const shipped = new URL("../../../skills/agent-orchestration/scripts/", import.meta.url).pathname;
const TREE = "c".repeat(40);
const HOUR = 3_600_000;

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** `tmpdir()`, or `/tmp` when one of its folders is shared writable, which the launcher refuses. */
function privateTmp(): string {
  const shared = (dir: string): boolean => {
    const { mode } = statSync(dir);
    return (mode & 0o022) !== 0 && (mode & 0o1000) === 0;
  };
  for (let dir = realpathSync(tmpdir()); dir !== "/"; dir = dirname(dir))
    if (shared(dir)) return "/tmp";
  return tmpdir();
}

function sandbox(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(privateTmp(), "orch-gc-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shims = join(root, "shims");
  mkdirSync(shims);
  symlinkSync(process.execPath, join(shims, "node"));
  const cache = join(root, "cache");
  const env = { PATH: `${shims}:/usr/bin:/bin`, HOME: root, AO_BIN_CACHE_DIR: cache };
  const gc = () => {
    const run = spawnSync(launcher, ["gc", "--cache-dir", cache], {
      encoding: "utf8",
      env,
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as { kept: string[]; removed: string[]; ignored: string[] };
  };
  return { root, shims, cache, env, gc };
}

function age(path: string, hours: number): void {
  const at = (Date.now() - hours * HOUR) / 1000;
  utimesSync(path, at, at);
}

/** Ages a release and everything in it, deepest first. */
function ageRelease(dir: string, hours: number): void {
  for (const entry of readdirSync(dir)) {
    for (const file of readdirSync(join(dir, entry))) age(join(dir, entry, file), hours);
    age(join(dir, entry), hours);
  }
  age(dir, hours);
}

await test("orch gc keeps a release while the skill folder the launcher recorded still pins it", (t) => {
  const { root, shims, cache, env, gc } = sandbox(t);
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const target = process.platform === "darwin" ? "darwin-arm64" : `linux-${arch}-musl`;
  const scripts = join(root, "skill one", "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const name of ["orch", "orch-launcher.sh"])
    copyFileSync(join(shipped, name), join(scripts, name));
  const payload = '#!/bin/sh\n[ "$1" = --self-check ] || echo native\n';
  writeFileSync(join(root, "payload"), payload);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  writeFileSync(join(scripts, "engine.txt"), `1.2.3 ${target} ${sha256}\n`);
  script(join(shims, "curl"), `cat "${join(root, "payload")}"`);
  const installed = spawnSync("/bin/sh", [join(scripts, "orch"), "install"], {
    encoding: "utf8",
    env: { ...env, AO_RELEASE_BASE_URL: "https://mirror.invalid" },
  });
  assert.equal(installed.status, 0, installed.stderr);
  const entry = join(cache, "1.2.3", `${target}-${sha256.slice(0, 12)}`);
  assert.equal(readdirSync(entry).filter((name) => name.startsWith("skill.")).length, 1);
  for (const [version, hours] of [
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const) {
    mkdirSync(join(cache, version, `${target}-${"b".repeat(12)}`), { recursive: true });
    ageRelease(join(cache, version), hours);
  }
  ageRelease(join(cache, "1.2.3"), 900);
  assert.deepEqual(gc().kept.sort(), ["1.2.3", "2.0.0", "2.1.0"]);
  writeFileSync(join(scripts, "engine.txt"), `1.2.4 ${target} ${sha256}\n`);
  assert.deepEqual(gc().removed, [join(cache, "1.2.3")]);
  assert.ok(!existsSync(join(cache, "1.2.3")));
});

function release(version: string, body: string) {
  const sha256 = createHash("sha256").update(body).digest("hex");
  const asset = { url: "https://example.test/orch", sha256, bytes: Buffer.byteLength(body) };
  return {
    engine_version: version,
    release_tag: `engine-v${version}`,
    source_tree: TREE,
    assets: { [detectTarget(hostInfo())]: asset },
  };
}

await test("killing an install with its process group keeps current and leaves nothing gc misjudges", async (t) => {
  const { root, cache, gc } = sandbox(t);
  const build = JSON.stringify({ engine_version: "1.0.0", source_tree: TREE });
  const good = `#!/bin/sh\n[ "$1" = --self-check ] && echo '${build}'\n`;
  const options = {
    env: { AO_BIN_CACHE_DIR: cache },
    fetch: () => Promise.resolve(new Response(good)),
  };
  assert.equal((await install(release("1.0.0", good), options)).status, "installed");
  const before = readlinkSync(join(cache, "current"));
  const fifo = join(root, "checking");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const stalled = `#!/bin/sh\necho checking > '${fifo}'\nsleep 30\n`;
  const code = `import { install } from ${JSON.stringify(new URL("./install.ts", import.meta.url).href)};
await install(${JSON.stringify(release("2.0.0", stalled))}, {
  env: { AO_BIN_CACHE_DIR: ${JSON.stringify(cache)} },
  fetch: async () => new Response(${JSON.stringify(stalled)}),
});`;
  const checking = new Promise((resolve) => createReadStream(fifo).once("data", resolve));
  const child = superviseCommand(process.execPath, ["--input-type=module", "-e", code], {
    stdio: "ignore",
  });
  await checking;
  child.cancel("SIGKILL");
  assert.equal((await child.done).signal, "SIGKILL");
  assert.equal(readlinkSync(join(cache, "current")), before);
  const ran = spawnSync(join(cache, "current", "orch"), ["--self-check"], { encoding: "utf8" });
  assert.equal(ran.stdout, `${build}\n`);
  const [entry = ""] = readdirSync(join(cache, "2.0.0"));
  const left = readdirSync(join(cache, "2.0.0", entry));
  assert.equal(left.length, 1);
  const [file = ""] = left;
  assert.ok(file.startsWith("orch.tmp."), file);
  const staged = join(cache, "2.0.0", entry, file);
  assert.deepEqual(gc().removed, []);
  age(staged, 2);
  const later = gc();
  assert.deepEqual(later.removed, [staged]);
  assert.deepEqual(later.kept.sort(), ["1.0.0", "2.0.0"]);
});

await test("a FIFO engine.txt protects nothing and never blocks orch gc", (t) => {
  const { root, cache, gc } = sandbox(t);
  const entry = `linux-x64-gnu-${"a".repeat(12)}`;
  const scripts = join(root, "fifo", "scripts");
  mkdirSync(scripts, { recursive: true });
  assert.equal(spawnSync("mkfifo", [join(scripts, "engine.txt")]).status, 0);
  mkdirSync(join(cache, "1.0.0", entry), { recursive: true });
  writeFileSync(join(cache, "1.0.0", entry, "skill.fifo"), `${join(root, "fifo")}\n`);
  for (const [version, hours] of [
    ["1.0.0", 900],
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const) {
    mkdirSync(join(cache, version, entry), { recursive: true });
    ageRelease(join(cache, version), hours);
  }
  assert.deepEqual(gc().removed, [join(cache, "1.0.0")]);
});

await test("a megabyte of blanks in an engine.txt row is split in linear time", (t) => {
  const { root, cache, env } = sandbox(t);
  const entry = `linux-x64-gnu-${"a".repeat(12)}`;
  const dryRun = (dir: string) => {
    const started = performance.now();
    const run = spawnSync(launcher, ["gc", "--cache-dir", dir, "--dry-run"], {
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
    assert.equal(run.status, 0, run.stderr);
    return {
      ms: performance.now() - started,
      removed: (JSON.parse(run.stdout) as { removed: string[] }).removed,
    };
  };
  const baseline = dryRun(join(root, "empty")).ms;
  const rows = [`1.0.0 linux-arm64-gnu ${"a".repeat(64)}`, `1.1.0 linux-x64-gnu ${"a".repeat(64)}`];
  for (const [index, row] of rows.entries()) {
    const version = `1.${index}.0`;
    const scripts = join(root, version, "scripts");
    mkdirSync(scripts, { recursive: true });
    const blanks = " \t"
      .repeat((1_048_575 - row.length - 2) / 2)
      .padEnd(1_048_575 - row.length - 2, " ");
    writeFileSync(join(scripts, "engine.txt"), `${row}${blanks}\r\n`);
    mkdirSync(join(cache, version, entry), { recursive: true });
    writeFileSync(join(cache, version, entry, "skill.record"), `${join(root, version)}\n`);
  }
  for (const [version, hours] of [
    ["1.0.0", 900],
    ["1.1.0", 900],
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const) {
    mkdirSync(join(cache, version, entry), { recursive: true });
    ageRelease(join(cache, version), hours);
  }
  const slow = dryRun(cache);
  assert.deepEqual(slow.removed.sort(), [join(cache, "1.0.0"), join(cache, "1.1.0")]);
  assert.ok(
    slow.ms < baseline + 2000,
    `${Math.round(slow.ms)} ms, baseline ${Math.round(baseline)} ms`,
  );
});
