import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { tryLock } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

const engineRoot = resolve(import.meta.dirname, "../..");
const runTestsPath = resolve(engineRoot, "tooling/run-tests.ts");
const runToolPath = resolve(engineRoot, "tooling/run-tool.ts");
const userFolder = `ao-scratch-${String(process.getuid?.())}`;

const quietCgroup = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...rest);
};
syncBuiltinESMExports();`;

const fastWaitPreload = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
const start = performance.now();
performance.now = () => start + (Date.now() - ${Date.now()}) * 100;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...rest);
};
syncBuiltinESMExports();`;

function makeSandbox(t: TestContext) {
  const root = mkdtempSync(join(scratchRoot(), "ao-p6a-r1-"));
  const slotDir = join(root, "slots");
  const scratchDir = join(root, "scratch");
  for (const dir of [slotDir, scratchDir]) mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_VERIFY_SLOTS: "1",
    AO_TEST_TMPDIR: scratchDir,
    TMPDIR: scratchDir,
  };
  for (const key of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_NATIVE_BUILD_SLOT_HELD",
    "AO_REPLAY_SLOT_HELD",
    "AO_SCRATCH_MANAGED_DIR",
    "NODE_TEST_CONTEXT",
  ]) {
    Reflect.deleteProperty(env, key);
  }
  return { root, slotDir, scratchDir, env };
}

async function ended(child: ChildProcess): Promise<number | null> {
  if (child.exitCode === null && child.signalCode === null)
    await new Promise<void>((done) => void child.once("exit", () => done()));
  return child.exitCode;
}

async function nextLine(iter: AsyncIterator<string>, label: string): Promise<string> {
  const item = await iter.next();
  assert.ok(item.done !== true, `${label} closed early`);
  return item.value;
}

function setupFakeBenchmarkRepo(root: string) {
  const cwd = join(root, "engine");
  for (const dir of ["tooling", "src", "node_modules/.bin"])
    mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of [
    "daemon-client-benchmark.ts",
    "socket-temp.ts",
    "local-priority.ts",
    "cgroup.ts",
    "scratch-dir.ts",
    "scratch-place.ts",
    "scratch-root.ts",
  ]) {
    copyFileSync(join(engineRoot, "tooling", file), join(cwd, "tooling", file));
  }
  writeFileSync(join(cwd, "tooling/daemon-fixture.ts"), 'export const query = () => "{}";\n');
  copyFileSync(
    join(engineRoot, "src/lifecycle-supervisor.ts"),
    join(cwd, "src/lifecycle-supervisor.ts"),
  );
  const scriptcLog = join(root, "scriptc-env.json");
  const nativeBuildLog = join(root, "native-build-env.json");
  const scriptc = join(cwd, "node_modules/.bin/scriptc");
  writeFileSync(
    scriptc,
    `#!/bin/sh
set -eu
out=""
prev=""
for arg; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
printf '{"tmpdir":"%s","tmp":"%s","temp":"%s","ao":"%s","managed":"%s","held":"%s","slotDir":"%s"}\\n' \
  "\${TMPDIR:-}" "\${TMP:-}" "\${TEMP:-}" "\${AO_TEST_TMPDIR:-}" "\${AO_SCRATCH_MANAGED_DIR:-}" \
  "\${AO_NATIVE_BUILD_SLOT_HELD:-}" "\${AO_VERIFY_SLOT_DIR:-}" > '${scriptcLog}'
printf '#!/bin/sh\\nexit 0\\n' > "$out"
chmod 755 "$out"
`,
  );
  chmodSync(scriptc, 0o755);
  writeFileSync(
    join(cwd, "tooling/native-build.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(nativeBuildLog)}, JSON.stringify({
  tmpdir: process.env.TMPDIR ?? "",
  tmp: process.env.TMP ?? "",
  temp: process.env.TEMP ?? "",
  ao: process.env.AO_TEST_TMPDIR ?? "",
  managed: process.env.AO_SCRATCH_MANAGED_DIR ?? "",
  held: process.env.AO_NATIVE_BUILD_SLOT_HELD ?? "",
  slotDir: process.env.AO_VERIFY_SLOT_DIR ?? "",
  xdg: process.env.XDG_RUNTIME_DIR ?? "",
  ci: process.env.CI ?? "",
  slotOpt: process.env.AO_VERIFY_SLOT ?? "",
}));
writeFileSync(process.argv[3] ?? "", "ok");
`,
  );
  writeFileSync(
    join(cwd, "tooling/daemon-client-native.process.test.ts"),
    `process.stdout.write("daemon-client-native ok\\n");\n`,
  );
  writeFileSync(
    join(cwd, "tooling/native-rpc.process.test.ts"),
    `process.stdout.write("native-rpc ok\\n");\n`,
  );
  return { cwd, scriptcLog, nativeBuildLog };
}

void test(
  "daemon-client-benchmark waits on shared native-build slot and exports scratchChildEnv",
  { timeout: 25_000 },
  async (t) => {
    const { root, slotDir, env } = makeSandbox(t);
    const { cwd, scriptcLog, nativeBuildLog } = setupFakeBenchmarkRepo(root);
    const holder = tryLock(join(slotDir, "native-build.lock.sqlite"));
    assert.ok(holder !== undefined);
    t.after(() => {
      if (holder.isOpen) holder.close();
    });

    const blocked = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(fastWaitPreload)}`,
        "tooling/daemon-client-benchmark.ts",
        "check",
      ],
      { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(() => signalGroup(Number(blocked.pid), "SIGKILL"));
    const stderrLines = createInterface({ input: blocked.stderr })[Symbol.asyncIterator]();
    const notice = await nextLine(stderrLines, "daemon-client-benchmark wait stderr");
    assert.match(notice, /\[verify-slot\] waiting for the native-build slot \(1 of 1 busy\)/u);
    assert.equal(existsSync(scriptcLog), false, "scriptc must not run while slot is held");

    holder.close();
    const code = await ended(blocked);
    assert.equal(code, 0);

    const sc = JSON.parse(readFileSync(scriptcLog, "utf8")) as Record<string, string>;
    const nb = JSON.parse(readFileSync(nativeBuildLog, "utf8")) as Record<string, string>;
    assert.ok((sc.tmpdir ?? "") !== "", "scriptc TMPDIR must be set");
    assert.deepEqual(
      [sc.tmpdir, sc.tmp, sc.temp, sc.ao, sc.managed],
      [sc.tmpdir, sc.tmpdir, sc.tmpdir, sc.tmpdir, sc.tmpdir],
    );
    assert.equal(sc.held, "1");
    assert.equal(sc.slotDir, slotDir);
    assert.deepEqual(
      [nb.tmpdir, nb.tmp, nb.temp, nb.ao, nb.managed],
      [sc.tmpdir, sc.tmpdir, sc.tmpdir, sc.tmpdir, sc.tmpdir],
    );
    assert.equal(nb.held, "1");
    assert.equal(nb.slotDir, slotDir);
    assert.equal(existsSync(join(nb.xdg ?? "", "agent-verify-slots-v1")), false);

    const holder2 = tryLock(join(slotDir, "native-build.lock.sqlite"));
    assert.ok(holder2 !== undefined);
    t.after(() => {
      if (holder2.isOpen) holder2.close();
    });
    const inherited = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(quietCgroup)}`,
        "tooling/daemon-client-benchmark.ts",
        "check",
      ],
      { cwd, env: { ...env, AO_NATIVE_BUILD_SLOT_HELD: "1" }, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(inherited.status, 0, inherited.stderr);
  },
);

void test(
  "AO_TEST_TMPDIR wins over unwritable TMPDIR for run-tests and run-tool",
  { timeout: 25_000 },
  (t) => {
    const { root, scratchDir, env } = makeSandbox(t);
    const unwritable = join(root, "locked-tmp");
    const suite = join(root, "suite");
    const bin = join(root, "lint-bin");
    for (const dir of [unwritable, suite, bin]) mkdirSync(dir, { recursive: true });
    chmodSync(unwritable, 0o500);
    t.after(() => {
      if (existsSync(unwritable)) chmodSync(unwritable, 0o700);
    });

    const testEnv: NodeJS.ProcessEnv = {
      ...env,
      TMPDIR: unwritable,
      TMP: unwritable,
      TEMP: unwritable,
      AO_TEST_TMPDIR: scratchDir,
    };

    writeFileSync(join(suite, "package.json"), '{"type":"module"}');
    const infoFile = join(root, "rt-info.json");
    writeFileSync(
      join(suite, "ok.test.ts"),
      `import { writeFileSync } from "node:fs";
       import { join } from "node:path";
       import { test } from "node:test";
       test("writes-to-tmpdir", () => {
         writeFileSync(join(process.env.TMPDIR ?? "", "probe.txt"), "ok");
         writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify([
           process.env.TMPDIR,
           process.env.TMP,
           process.env.TEMP,
           process.env.AO_TEST_TMPDIR,
         ]));
       });\n`,
    );
    const rt = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(quietCgroup)}`,
        runTestsPath,
        "ok.test.ts",
      ],
      { cwd: suite, env: testEnv, encoding: "utf8" },
    );
    assert.equal(rt.status, 0, rt.stderr + rt.stdout);
    const rtVars = JSON.parse(readFileSync(infoFile, "utf8")) as string[];
    assert.equal(dirname(rtVars[0] ?? ""), join(scratchDir, userFolder));
    assert.match(basename(rtVars[0] ?? ""), /^ao-engine-/u);
    assert.deepEqual(rtVars, [rtVars[0], rtVars[0], rtVars[0], rtVars[0]]);

    const fakeOxlint = join(bin, "oxlint");
    writeFileSync(
      fakeOxlint,
      `#!/bin/sh
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" "$AO_TEST_TMPDIR"
`,
    );
    chmodSync(fakeOxlint, 0o755);
    const lint = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(quietCgroup)}`,
        runTestsPath,
        "--lint",
      ],
      {
        cwd: suite,
        env: { ...testEnv, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        encoding: "utf8",
      },
    );
    assert.equal(lint.status, 0, lint.stderr);
    assert.deepEqual(lint.stdout.trim().split("\n"), [
      scratchDir,
      scratchDir,
      scratchDir,
      scratchDir,
    ]);

    const tool = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(quietCgroup)}`,
        runToolPath,
        process.execPath,
        "-e",
        "console.log(JSON.stringify([process.env.TMPDIR, process.env.TMP, process.env.TEMP, process.env.AO_TEST_TMPDIR]))",
      ],
      { cwd: suite, env: testEnv, encoding: "utf8" },
    );
    assert.equal(tool.status, 0, tool.stderr);
    assert.deepEqual(JSON.parse(tool.stdout.trim()), [
      scratchDir,
      scratchDir,
      scratchDir,
      scratchDir,
    ]);
  },
);

void test(
  "run-tool matches /bin/sh exit status for non-executable (126) and missing (127) commands",
  { timeout: 15_000 },
  (t) => {
    const { root, env } = makeSandbox(t);
    const nonExec = join(root, "not-executable.sh");
    writeFileSync(nonExec, "#!/bin/sh\necho hi\n");
    chmodSync(nonExec, 0o600);
    const missing = join(root, "does-not-exist-cmd");

    const shNonExec = spawnSync("/bin/sh", ["-c", nonExec], { env, encoding: "utf8" });
    const toolNonExec = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(quietCgroup)}`, runToolPath, nonExec],
      { env, encoding: "utf8" },
    );
    assert.equal(shNonExec.status, 126);
    assert.equal(toolNonExec.status, shNonExec.status, toolNonExec.stderr);

    const shMissing = spawnSync("/bin/sh", ["-c", missing], { env, encoding: "utf8" });
    const toolMissing = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(quietCgroup)}`, runToolPath, missing],
      { env, encoding: "utf8" },
    );
    assert.equal(shMissing.status, 127);
    assert.equal(toolMissing.status, shMissing.status, toolMissing.stderr);
  },
);
