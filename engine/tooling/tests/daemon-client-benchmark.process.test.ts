import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { fakeZig, seedEngineInputs, tryLock } from "../engine-inputs.fixture.ts";

const engineRoot = resolve(import.meta.dirname, "../..");
const userFolder = `ao-scratch-${String(process.getuid?.())}`;
const limit = { timeout: 60_000 };

type ChildRecord = {
  child: string;
  env: Record<string, string | undefined>;
  nice?: number;
};

function createBenchFixture(t: TestContext, options: { realNativeBuild?: boolean } = {}) {
  const outer = mkdtempSync(join(tmpdir(), "ao-bench-fixture-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const repo = join(outer, "repo");
  const engine = join(repo, "engine");
  const skill = join(repo, "skills", "agent-orchestration");
  for (const dir of ["src", "tooling/parity", "tooling/cross", "node_modules/.bin"]) {
    mkdirSync(join(engine, dir), { recursive: true });
  }
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(engine, "package.json"), '{"type":"module"}');
  writeFileSync(join(skill, "SKILL.md"), '---\nname: x\nmetadata:\n  version: "1.2.3"\n---\n');
  for (const file of [
    "daemon-client-benchmark.ts",
    "socket-temp.ts",
    "scratch-dir.ts",
    "scratch-place.ts",
    "scratch-root.ts",
    "cgroup.ts",
    "local-priority.ts",
    "slot-holders.ts",
    "local-slot-queue.ts",
  ]) {
    copyFileSync(join(engineRoot, "tooling", file), join(engine, "tooling", file));
  }
  copyFileSync(
    join(engineRoot, "src", "lifecycle-supervisor.ts"),
    join(engine, "src", "lifecycle-supervisor.ts"),
  );
  writeFileSync(join(engine, "tooling", "daemon-fixture.ts"), 'export const query = () => "q";\n');

  const logFile = join(outer, "records.jsonl");
  const logHelper = `
import { appendFileSync } from "node:fs";
import { getPriority } from "node:os";
export function record(child) {
  const keys = [
    "HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP",
    "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR",
    "CI", "AO_VERIFY_SLOT", "AO_VERIFY_SLOT_HELD", "AO_NATIVE_BUILD_SLOT_HELD",
  ];
  const env = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ child, env, nice: getPriority() }) + "\\n");
}
`;
  writeFileSync(join(engine, "tooling", "record.ts"), logHelper);

  const compiledLogged = join(outer, "compiled-logged");
  const compiledStub = `#!/bin/sh
if [ ! -f ${JSON.stringify(compiledLogged)} ]; then
  touch ${JSON.stringify(compiledLogged)}
  ${JSON.stringify(process.execPath)} --input-type=module -e '
    import { record } from ${JSON.stringify(join(engine, "tooling", "record.ts"))};
    record("compiled-client");
  '
fi
if [ "$2" = "request" ]; then
  printf 'ok\\n'
elif [ "$2" = "bench" ]; then
  printf '{"samples":['
  i=0
  while [ "$i" -lt 999 ]; do printf '1000,'; i=$((i + 1)); done
  printf '%s' '1000],"reply":"ok\\n"}'
fi
`;

  const hostStubBin = join(outer, "host-stub.bin");
  if (process.platform === "darwin") {
    const mach = Buffer.alloc(16);
    mach.writeUInt32LE(0xfeedfacf, 0);
    mach.writeUInt32LE(0x0100000c, 4);
    mach.writeUInt32LE(2, 12);
    writeFileSync(hostStubBin, mach);
  } else {
    const arm = process.arch === "arm64";
    const libc = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
    const gnu = (libc.header.glibcVersionRuntime ?? "") !== "";
    const loader = gnu
      ? arm
        ? "/lib/ld-linux-aarch64.so.1"
        : "/lib64/ld-linux-x86-64.so.2"
      : arm
        ? "/lib/ld-musl-aarch64.so.1"
        : "/lib/ld-musl-x86_64.so.1";
    const interp = Buffer.from(`${loader}\0`, "ascii");
    const elf = Buffer.alloc(64 + 56 + interp.length);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf, 0);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(arm ? 183 : 62, 18);
    elf.writeBigUInt64LE(64n, 32);
    elf.writeUInt16LE(56, 54);
    elf.writeUInt16LE(1, 56);
    elf.writeUInt32LE(3, 64);
    elf.writeBigUInt64LE(120n, 64 + 8);
    elf.writeBigUInt64LE(BigInt(interp.length), 64 + 32);
    interp.copy(elf, 120);
    writeFileSync(hostStubBin, elf);
  }

  const scriptcPath = join(engine, "node_modules", ".bin", "scriptc");
  writeFileSync(
    scriptcPath,
    `#!/bin/sh
set -eu
out=""
prev=""
for arg; do
  if [ "$prev" = -o ]; then out="$arg"; fi
  prev="$arg"
done
${JSON.stringify(process.execPath)} --input-type=module -e '
  import { record } from ${JSON.stringify(join(engine, "tooling", "record.ts"))};
  record("scriptc-" + process.argv[1]);
' "$1"
if [ -n "$out" ]; then
  if [ "$1" = build ] && [ "$2" = "tooling/daemon-client-probe.ts" ]; then
    cat <<'EOF' > "$out"
${compiledStub}
EOF
    chmod 755 "$out"
  else
    cp ${JSON.stringify(hostStubBin)} "$out"
  fi
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(engine, "tooling", "daemon-client-native.process.test.ts"),
    'import { record } from "./record.ts";\nrecord("daemon-client-native");\n',
  );
  writeFileSync(
    join(engine, "tooling", "native-rpc.process.test.ts"),
    'import { record } from "./record.ts";\nrecord("native-rpc");\n',
  );
  writeFileSync(
    join(engine, "src", "cli.ts"),
    `import { record } from "../tooling/record.ts";
record("daemon");
console.log("listening /fake");
setInterval(() => {}, 500);
`,
  );
  writeFileSync(
    join(engine, "bridge.py"),
    `import json, os, sys
keys = ["HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR",
        "CI", "AO_VERIFY_SLOT", "AO_VERIFY_SLOT_HELD", "AO_NATIVE_BUILD_SLOT_HELD"]
with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"child": "bridge.py", "env": {k: os.environ[k] for k in keys if k in os.environ}}) + "\\n")
sys.stdout.write("ok\\n")
`,
  );
  writeFileSync(
    join(engine, "tooling", "daemon-client-probe.ts"),
    `import { record } from "./record.ts";
record("node-client");
const cmd = process.argv[3];
if (cmd === "request") process.stdout.write("ok\\n");
else if (cmd === "bench") process.stdout.write(JSON.stringify({ samples: Array(1000).fill(1000), reply: "ok\\n" }));
`,
  );

  if (options.realNativeBuild === true) {
    fakeZig(join(engine, "node_modules", ".bin"));
    for (const file of [
      "native-build.ts",
      "native-build-exchange.ts",
      "native-build-cache.ts",
      "native-build-lowering.ts",
      "native-build-targets.ts",
      "build-identity.ts",
      "engine-source-hash.ts",
      "build-node-bundle.ts",
    ]) {
      copyFileSync(join(engineRoot, "tooling", file), join(engine, "tooling", file));
    }
    for (const name of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"]) {
      writeFileSync(join(engine, name), "{}");
    }
    writeFileSync(join(engine, "tooling", "cross", "pnpm-lock.yaml"), "");
    seedEngineInputs(engine);
    writeFileSync(
      join(engine, "tooling", "parity", "scriptc-map-iter-guard.ts"),
      "export const INTL_ACTION = 'Replace Intl';\nexport async function guardNativeIr() {}\n",
    );
    mkdirSync(join(engine, "tooling", "guard"), { recursive: true });
    symlinkSync(join(engineRoot, "node_modules", "knip"), join(engine, "node_modules", "knip"));
  } else {
    writeFileSync(
      join(engine, "tooling", "native-build.ts"),
      'import { record } from "./record.ts";\nrecord("native-build");\n',
    );
  }

  const slotDir = join(outer, "slots");
  const rootDir = mkdtempSync("/tmp/ab-");
  mkdirSync(slotDir);
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const readRecords = (): ChildRecord[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ChildRecord)
      : [];

  return { outer, engine, slotDir, rootDir, scriptcPath, readRecords };
}

function baseEnv(
  engine: string,
  slotDir: string,
  rootDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(engine, "node_modules", ".bin")}:${process.env.PATH ?? ""}`,
    HOME: dirname(engine),
    AO_TEST_TMPDIR: rootDir,
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_VERIFY_SLOTS: "1",
    AO_NATIVE_BUILD_SLOTS: "1",
  };
  return { ...env, ...extra };
}

function assertFourAndMarker(rec: ChildRecord, expectedDir: string) {
  for (const key of ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"]) {
    assert.equal(rec.env[key], expectedDir, `${rec.child}: ${key}`);
  }
}

await test(
  "benchmark check mode passes scratch vars, marker, and fresh slot marks to all check children and lowers priority before scriptc",
  limit,
  (t) => {
    const f = createBenchFixture(t);
    const res = spawnSync(process.execPath, ["tooling/daemon-client-benchmark.ts", "check"], {
      cwd: f.engine,
      env: baseEnv(f.engine, f.slotDir, f.rootDir),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const byChild = new Map(f.readRecords().map((r) => [r.child, r]));
    const scriptc = byChild.get("scriptc-build");
    const clientTest = byChild.get("daemon-client-native");
    const nativeBuild = byChild.get("native-build");
    const rpcTest = byChild.get("native-rpc");
    assert.ok(scriptc && clientTest && nativeBuild && rpcTest);
    const dir = scriptc.env["HOME"] ?? "";
    assert.equal(dirname(dir), join(f.rootDir, userFolder));
    assert.equal(existsSync(dir), false);
    assert.ok((scriptc.nice ?? 0) >= Math.max(10, getPriority()), `scriptc nice=${scriptc.nice}`);

    for (const rec of [scriptc, clientTest, nativeBuild]) {
      assertFourAndMarker(rec, dir);
      assert.equal(rec.env["AO_VERIFY_SLOT_HELD"], "1", rec.child);
      assert.equal(rec.env["AO_NATIVE_BUILD_SLOT_HELD"], "1", rec.child);
    }
    assertFourAndMarker(rpcTest, dir);
    assert.equal(rpcTest.env["AO_VERIFY_SLOT_HELD"], "1");
    assert.equal(rpcTest.env["AO_NATIVE_BUILD_SLOT_HELD"], undefined);
  },
);

await test(
  "benchmark run mode passes scratch vars, marker, and fresh verify-only slot marks to daemon, bridge.py, compiled client, and node client",
  limit,
  (t) => {
    const f = createBenchFixture(t);
    const res = spawnSync(process.execPath, ["tooling/daemon-client-benchmark.ts"], {
      cwd: f.engine,
      env: baseEnv(f.engine, f.slotDir, f.rootDir),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const byChild = new Map<string, ChildRecord>();
    for (const rec of f.readRecords()) {
      if (!byChild.has(rec.child)) byChild.set(rec.child, rec);
    }
    const scriptc = byChild.get("scriptc-build");
    assert.ok(scriptc);
    const dir = scriptc.env["HOME"] ?? "";
    assert.equal(existsSync(dir), false);
    assertFourAndMarker(scriptc, dir);
    assert.equal(scriptc.env["AO_VERIFY_SLOT_HELD"], "1");
    assert.equal(scriptc.env["AO_NATIVE_BUILD_SLOT_HELD"], "1");

    for (const name of ["daemon", "bridge.py", "compiled-client", "node-client"]) {
      const rec = byChild.get(name);
      assert.ok(rec !== undefined, `missing record for ${name}`);
      assertFourAndMarker(rec, dir);
      assert.equal(rec.env["AO_VERIFY_SLOT_HELD"], "1", name);
      assert.equal(rec.env["AO_NATIVE_BUILD_SLOT_HELD"], undefined, name);
    }
  },
);

for (const [label, override] of [
  ["CI=true", { CI: "true" }],
  ["AO_VERIFY_SLOT=0", { AO_VERIFY_SLOT: "0" }],
] as const) {
  await test(
    `benchmark with ${label} passes bypass vars and nested native-build takes no slot`,
    limit,
    (t) => {
      const f = createBenchFixture(t, { realNativeBuild: true });
      const buildLock = tryLock(join(f.slotDir, "native-build.lock.sqlite"));
      const verifyLock = tryLock(join(f.slotDir, "slot-0.lock.sqlite"));
      assert.ok(buildLock && verifyLock);
      t.after(() => {
        buildLock.close();
        verifyLock.close();
      });
      const res = spawnSync(process.execPath, ["tooling/daemon-client-benchmark.ts", "check"], {
        cwd: f.engine,
        env: baseEnv(f.engine, f.slotDir, f.rootDir, override),
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      const records = f.readRecords();
      const clientTest = records.find((r) => r.child === "daemon-client-native");
      const rpcTest = records.find((r) => r.child === "native-rpc");
      assert.ok(clientTest && rpcTest);
      for (const rec of [clientTest, rpcTest]) {
        for (const [k, v] of Object.entries(override)) assert.equal(rec.env[k], v);
        assert.equal(rec.env["AO_VERIFY_SLOT_HELD"], undefined);
        assert.equal(rec.env["AO_NATIVE_BUILD_SLOT_HELD"], undefined);
      }
    },
  );
}

await test(
  "benchmark waits while another process holds native-build slot without creating a folder",
  limit,
  async (t) => {
    const f = createBenchFixture(t);
    const buildLock = tryLock(join(f.slotDir, "native-build.lock.sqlite"));
    assert.ok(buildLock !== undefined);
    let lockOpen = true;
    const releaseLock = () => {
      if (!lockOpen) return;
      lockOpen = false;
      buildLock.close();
    };
    t.after(releaseLock);
    const child = spawn(process.execPath, ["tooling/daemon-client-benchmark.ts", "check"], {
      cwd: f.engine,
      env: baseEnv(f.engine, f.slotDir, f.rootDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    await delay(150);
    assert.equal(child.exitCode, null);
    assert.equal(existsSync(join(f.rootDir, userFolder)), false);
    releaseLock();
    const [code] = (await once(child, "exit")) as [number | null];
    assert.equal(code, 0);
    assert.deepEqual(
      readdirSync(join(f.rootDir, userFolder)).filter((n) => !n.startsWith(".prune.lock")),
      [],
    );
  },
);

await test(
  "benchmark with a long root uses /tmp/ao-scratch-<uid> and SIGKILL leaves nothing there",
  limit,
  async (t) => {
    const f = createBenchFixture(t);
    const longRoot = join(f.outer, "x".repeat(80));
    mkdirSync(longRoot, { recursive: true });
    const dirFile = join(f.outer, "bench-dir");
    writeFileSync(
      f.scriptcPath,
      `#!/bin/sh
printf '%s\\n' "$TMPDIR" > '${dirFile}'
exec sleep 60
`,
      { mode: 0o755 },
    );
    const child = spawn(process.execPath, ["tooling/daemon-client-benchmark.ts", "check"], {
      cwd: f.engine,
      detached: true,
      env: baseEnv(f.engine, f.slotDir, longRoot),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    while (!existsSync(dirFile) || readFileSync(dirFile, "utf8").trim() === "") await delay(20);
    const usedDir = readFileSync(dirFile, "utf8").trim();
    assert.equal(dirname(usedDir), join("/tmp", userFolder));
    assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
    await once(child, "exit");
    while (existsSync(usedDir)) await delay(20);
    assert.equal(existsSync(usedDir), false);
  },
);

await test(
  "daemon-client-native fails closed instead of skipping when scriptc is missing",
  limit,
  (t) => {
    const outer = mkdtempSync(join(tmpdir(), "ao-daemon-native-missing-"));
    t.after(() => rmSync(outer, { recursive: true, force: true }));
    const engine = join(outer, "engine");
    const skill = join(outer, "skills", "agent-orchestration");
    mkdirSync(join(engine, "src"), { recursive: true });
    mkdirSync(join(engine, "tooling"), { recursive: true });
    mkdirSync(join(skill, "scripts"), { recursive: true });
    writeFileSync(join(engine, "package.json"), '{"type":"module"}');
    writeFileSync(join(skill, "SKILL.md"), 'version: "1.0.0"\n');
    copyFileSync(
      join(engineRoot, "tooling", "daemon-client-native.process.test.ts"),
      join(engine, "tooling", "daemon-client-native.process.test.ts"),
    );
    copyFileSync(
      join(engineRoot, "tooling", "socket-temp.ts"),
      join(engine, "tooling", "socket-temp.ts"),
    );
    writeFileSync(
      join(engine, "tooling", "daemon-fixture.ts"),
      'export const direct = (x: string) => x;\nexport const query = () => "q";\n',
    );
    writeFileSync(join(engine, "src", "daemon-frames.ts"), "export async function* frames() {}\n");

    const res = spawnSync(process.execPath, ["tooling/daemon-client-native.process.test.ts"], {
      cwd: engine,
      env: { PATH: process.env.PATH ?? "", HOME: outer, TMPDIR: outer },
      encoding: "utf8",
    });
    const combined = `${res.stdout}${res.stderr}`;
    assert.notEqual(res.status, 0, `expected non-zero exit when scriptc is missing:\n${combined}`);
    assert.doesNotMatch(combined, /\bSKIP\b|# skip\b/u);
    assert.match(combined, /failed to run node_modules\/\.bin\/scriptc/u);
    assert.match(combined, /ENOENT/u);
    assert.match(combined, /pnpm -C engine install --frozen-lockfile/u);

    const binDir = join(engine, "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    const scriptcStub = join(binDir, "scriptc");
    const repro =
      "cd engine && node_modules/.bin/scriptc coverage src/daemon-client.ts --node-islands off --fail-on divergences";
    for (const [label, body, expected] of [
      ["exit 2", "#!/bin/sh\nexit 2\n", /status=2, signal=null/u],
      ["SIGTERM", "#!/bin/sh\nkill -TERM $$\n", /status=null, signal=SIGTERM/u],
    ] as const) {
      writeFileSync(scriptcStub, body, { mode: 0o755 });
      const failRes = spawnSync(
        process.execPath,
        ["tooling/daemon-client-native.process.test.ts"],
        {
          cwd: engine,
          env: { PATH: process.env.PATH ?? "", HOME: outer, TMPDIR: outer },
          encoding: "utf8",
        },
      );
      const failOut = `${failRes.stdout}${failRes.stderr}`;
      assert.notEqual(failRes.status, 0, `${label}: expected non-zero exit:\n${failOut}`);
      assert.doesNotMatch(failOut, /\bSKIP\b|# skip\b/u, label);
      assert.match(failOut, expected, label);
      assert.ok(failOut.includes(repro), `${label}: missing repro command in:\n${failOut}`);
    }
  },
);
