import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { fakeZig, seedEngineInputs, tryLock } from "./engine-inputs.fixture.ts";

const userFolder = `ao-scratch-${String(process.getuid?.())}`;

/** A checkout with the build script and a `scriptc` that only logs its `--define` arguments. */
function checkout(t: TestContext, version: string) {
  const outer = mkdtempSync(join(tmpdir(), "native-build-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, "repo");
  const engine = join(root, "engine");
  const skill = join(root, "skills", "agent-orchestration");
  for (const dir of ["src", "tooling/guard", "tooling/cross", "tooling/parity"])
    mkdirSync(join(engine, dir), { recursive: true });
  seedEngineInputs(engine);
  mkdirSync(skill, { recursive: true });
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"])
    writeFileSync(join(engine, name), "{}");
  writeFileSync(join(engine, "tooling", "cross", "pnpm-lock.yaml"), "");
  for (const file of [
    "native-build.ts",
    "native-build-exchange.ts",
    "cgroup.ts",
    "local-priority.ts",
    "slot-holders.ts",
    "local-slot-queue.ts",
    "scratch-dir.ts",
    "scratch-place.ts",
    "scratch-root.ts",
    "native-build-cache.ts",
    "native-build-lowering.ts",
    "native-build-targets.ts",
    "build-identity.ts",
    "engine-source-hash.ts",
    "build-node-bundle.ts",
  ])
    copyFileSync(new URL(`./${file}`, import.meta.url), join(engine, "tooling", file));
  copyFileSync(
    new URL("../src/lifecycle-supervisor.ts", import.meta.url),
    join(engine, "src", "lifecycle-supervisor.ts"),
  );
  writeFileSync(join(skill, "SKILL.md"), `---\nname: x\nmetadata:\n${version}\n---\n`);
  symlinkSync(new URL("../node_modules", import.meta.url), join(engine, "node_modules"));
  const guards = join(root, "guards");
  // The guard's own test runs the real scriptc; here it only records the entries it was given.
  writeFileSync(
    join(engine, "tooling", "parity", "scriptc-map-iter-guard.ts"),
    `import { appendFileSync } from "node:fs";\nexport const INTL_ACTION = 'Replace Intl';\nexport async function guardNativeIr(entries: string[]) {\n  appendFileSync(${JSON.stringify(guards)}, entries.join(" ") + "\\n");\n}\n`,
  );
  const bin = join(root, "bin");
  mkdirSync(bin);
  fakeZig(bin);
  const log = join(root, "defines");
  const buildArgs = join(root, "build-args");
  writeFileSync(
    join(bin, "scriptc"),
    `#!/bin/sh
if [ "$1" = build ]; then printf '%s\\n' "$@" > '${buildArgs}'; fi
for arg; do
  case $arg in
    --define=*) echo "$arg" >>'${log}' ;;
    --emit-lowered|--from-lowered|--from-lowered-accept=*) [ "$1" = build ] || exit 1 ;;
  esac
done
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  const compiler = join(bin, "scriptc");
  chmodSync(compiler, 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root };
  const args = ["tooling/native-build.ts", "native", join(root, "out")];
  const run = (argv: string[], override?: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, argv, {
      cwd: engine,
      encoding: "utf8",
      env: { ...env, ...override },
    });
  return {
    outer,
    root,
    compiler,
    build: (...options: string[]) => run([...args, ...options]),
    check: (override: NodeJS.ProcessEnv) => run(args.slice(0, 1), override),
    buildArgs: () => readFileSync(buildArgs, "utf8").trim().split("\n"),
    defines: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    guards: () => (existsSync(guards) ? readFileSync(guards, "utf8") : ""),
  };
}

for (const [key, status] of [
  ["TMPDIR", 0],
  ["AO_TEST_TMPDIR", 1],
] as const) {
  await test(`native compiler uses ${key} and cleans scratch after exit ${status}`, (t) => {
    const box = checkout(t, '  version: "1.2.3"');
    const selected = join(box.outer, "selected tmp");
    const other = join(box.outer, "other tmp");
    for (const root of [selected, other]) mkdirSync(root);
    const resultFile = join(box.root, "scratch");
    writeFileSync(
      box.compiler,
      `#!/bin/sh
set -eu
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" "$AO_TEST_TMPDIR" "$AO_SCRATCH_MANAGED_DIR" "$SCRIPTC_STATE_DIR" "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR" "$ZIG_GLOBAL_CACHE_DIR" > ../scratch
touch "\${TMPDIR:-$TMP}/fixture"
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":true,"diagnostics":[]}'
exit ${status}
`,
    );
    const result = box.check({
      TMPDIR: other,
      TMP: other,
      TEMP: other,
      AO_TEST_TMPDIR: "",
      [key]: selected,
    });
    assert.equal(result.status, status, result.stderr);
    if (status === 1) assert.match(result.stderr, /scriptc coverage failed/u);
    const [scratch = "", tmp, temp, aoTmp, managed, ...paths] = readFileSync(resultFile, "utf8")
      .trim()
      .split("\n");
    assert.equal(dirname(scratch), join(selected, userFolder));
    assert.equal(tmp, scratch);
    assert.equal(temp, scratch);
    assert.equal(aoTmp, scratch);
    assert.equal(managed, scratch);
    assert.deepEqual(
      paths,
      ["state", "cache", "zig", "zig-global"].map((name) => join(scratch, name)),
    );
    assert.equal(existsSync(scratch), false);
    assert.equal(existsSync(join(other, "fixture")), false);
  });
}

await test("native compiler keeps explicitly configured caches private and persistent", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const scriptc = join(box.outer, "scriptc cache");
  const zig = join(box.outer, "zig cache");
  mkdirSync(scriptc, { mode: 0o755 });
  writeFileSync(
    box.compiler,
    `#!/bin/sh
set -eu
touch "$SCRIPTC_CACHE_DIR/fixture" "$ZIG_LOCAL_CACHE_DIR/fixture"
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":true,"diagnostics":[]}'
`,
  );
  const result = box.check({
    SCRIPTC_CACHE_DIR: scriptc,
    ZIG_LOCAL_CACHE_DIR: "../zig cache",
  });
  assert.equal(result.status, 0, result.stderr);
  for (const cache of [scriptc, join(box.root, "zig cache")]) {
    assert.equal(statSync(cache).mode & 0o777, 0o700);
    assert.equal(existsSync(join(cache, "fixture")), true);
  }
  assert.equal(existsSync(zig), false);
});

await test("native compiler defaults to a 2048 MB cache and honors an override", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  writeFileSync(
    box.compiler,
    `#!/bin/sh
printf '%s' "$SCRIPTC_CACHE_MAX_MB" > ../cache-max
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":true,"diagnostics":[]}'
`,
  );
  for (const [override, expected] of [
    [undefined, "2048"],
    ["", "2048"],
    ["512", "512"],
  ]) {
    const result = box.check({ SCRIPTC_CACHE_MAX_MB: override });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(box.root, "cache-max"), "utf8"), expected);
  }
});

await test("native compiler falls back when configured caches are not usable directories", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const file = join(box.outer, "file");
  const link = join(box.outer, "link");
  writeFileSync(file, "unchanged");
  symlinkSync(box.outer, link);
  writeFileSync(
    box.compiler,
    `#!/bin/sh
set -eu
test "$SCRIPTC_CACHE_DIR" = "$TMPDIR/cache"
test "$ZIG_LOCAL_CACHE_DIR" = "$TMPDIR/zig"
touch "$SCRIPTC_CACHE_DIR/fixture" "$ZIG_LOCAL_CACHE_DIR/fixture"
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":true,"diagnostics":[]}'
`,
  );
  const result = box.check({ SCRIPTC_CACHE_DIR: file, ZIG_LOCAL_CACHE_DIR: link });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(file, "utf8"), "unchanged");
  assert.equal(existsSync(join(box.outer, "fixture")), false);
});

await test("a source tree outside git is stamped with the input digest", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  box.build();
  assert.equal(box.buildArgs()[0], "build");
  assert.match(
    box.buildArgs()[1] ?? "",
    process.platform === "linux" ? /exchange-.*entry\.ts$/u : /src\/native\.ts$/u,
  );
  assert.ok(box.buildArgs().every((arg) => !arg.startsWith("--optimization")));
  const [version, tree = ""] = box.defines().split("\n");
  assert.equal(version, '--define=process.env.AO_BUILD_ENGINE_VERSION="1.2.3"');
  assert.match(tree, /^--define=process\.env\.AO_BUILD_SOURCE_TREE="[0-9a-f]{64}"$/u);
});

await test("native build rejects invalid lowered options before calling scriptc", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  for (const options of [
    ["--emit-lowered"],
    ["--emit-lowered", ""],
    ["--from-lowered"],
    ["--from-lowered", ""],
    ["--from-lowered", "--unknown"],
    ["--emit-lowered", "out.ir", "--from-lowered", "in.ir"],
    ["--emit-lowered", "out.ir", "--emit-lowered", "other.ir"],
    ["--from-lowered", "in.ir", "--unknown", "value"],
  ]) {
    const result = box.build(...options);
    assert.equal(result.status, 1, options.join(" "));
    assert.match(result.stderr, /Usage:/u);
    assert.equal(box.guards(), "");
    assert.equal(box.defines(), "");
  }
});

await test("native build forwards resolved lowered paths only to scriptc build", (t) => {
  for (const [flag, extra, own] of [
    ["--emit-lowered", [], false],
    ["--from-lowered", ["--from-lowered-accept=options"], true],
  ] as const) {
    const box = checkout(t, '  version: "1.2.3"');
    // The fixture compiler logs arguments without producing an executable.
    const result = box.build("--coverage-out", "../coverage.digest", flag, "../lowered file");
    assert.match(result.stdout, /scriptc coverage src\/native\.ts: 0 error diagnostics/u);
    assert.match(result.stderr, /ENOENT/u);
    const args = box.buildArgs();
    const index = args.indexOf(flag);
    assert.notEqual(index, -1);
    // scriptc writes a lowered file to scratch; only a build that passes puts it at its path.
    assert.equal(args[index + 1] === join(box.root, "lowered file"), own);
    assert.deepEqual(args.slice(index + 2, index + 2 + extra.length), extra);
    assert.equal(existsSync(join(box.root, "lowered file")), false);
    assert.equal(args.includes("--from-lowered-accept=options"), extra.length > 0);
  }
});

await test("a git failure inside a checkout stops the build", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  writeFileSync(join(box.root, ".git"), "gitdir: /nowhere\n");
  const result = box.build();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("Cannot read the source tree of"), result.stderr);
  assert.equal(box.defines(), "");
});

await test("a broken .git never takes the tree of an outer repository or the input digest", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: box.outer,
      env: { PATH: process.env.PATH, HOME: box.outer, GIT_CONFIG_NOSYSTEM: "1" },
    }).status;
  assert.equal(git("init", "-q"), 0);
  assert.equal(git("commit", "-q", "--allow-empty", "-m", "outer"), 0);
  const path = join(box.root, ".git");
  for (const make of [() => symlinkSync("missing", path), () => mkdirSync(path)]) {
    make();
    const result = box.build();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("Cannot read the source tree of"), result.stderr);
    assert.equal(box.defines(), "");
    rmSync(path, { recursive: true });
  }
});

await test("the version line of SKILL.md is read as strictly as the engine reads it", (t) => {
  for (const line of ["version: 1.2.3", "  version: 1.2.3", '    version: "1.2.3"']) {
    const box = checkout(t, line);
    assert.ok(box.build().stderr.includes("Invalid AO_BUILD_ENGINE_VERSION"), line);
    assert.equal(box.defines(), "");
  }
});

await test("--coverage-only covers the queue's entries and names the line and the local command", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const calls = join(box.root, "calls");
  writeFileSync(
    box.compiler,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
if [ "$2" = src/idempotency-sqlite.ts ]; then
  printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":false,"diagnostics":[{"severity":"error","code":"SC1031","message":"100%% unsupported","file":"%s/src/a,b.ts","line":97,"column":16}]}' "$PWD"
  exit 1
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"coverage","success":true,"diagnostics":[]}'
`,
  );
  const plain = box.check({ GITHUB_ACTIONS: "true" });
  const run = spawnSync(process.execPath, ["tooling/native-build.ts", "--coverage-only"], {
    cwd: join(box.root, "engine"),
    encoding: "utf8",
    env: {
      PATH: `${dirname(box.compiler)}:/usr/bin:/bin`,
      HOME: box.root,
      TMPDIR: box.root,
      GITHUB_ACTIONS: "true",
    },
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(run.status, 1, run.stderr);
  const flags = "--node-islands off --print diagnostics --fail-on divergences";
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    `coverage src/native.ts ${flags}`,
    `coverage src/native.ts ${flags}`,
    `coverage tooling/projection-parity.ts ${flags}`,
    `coverage src/index-store/entry.ts ${flags}`,
    `coverage src/idempotency-sqlite.ts ${flags}`,
  ]);
  const entries =
    "src/native.ts tooling/projection-parity.ts src/index-store/entry.ts src/idempotency-sqlite.ts";
  assert.equal(box.guards(), `${entries}\n${entries}\n`);
  assert.match(run.stderr, /\/engine\/src\/a,b\.ts:97:16: SC1031: 100% unsupported\n/u);
  assert.match(
    run.stdout,
    /^::error file=engine\/src\/a%2Cb\.ts,line=97,col=16::SC1031: 100%25 unsupported$/mu,
  );
  assert.match(
    run.stderr,
    /in src\/idempotency-sqlite\.ts; repeat locally: cd engine && pnpm exec node tooling\/native-build\.ts --coverage-only/u,
  );
});

await test("cross targets can write and reuse a coverage receipt while host builds cannot skip coverage", async (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const calls = join(box.root, "calls");
  const ready = join(box.root, "ready");
  const resume = join(box.root, "resume");
  const cache = join(box.root, "cache");
  for (const target of ["linux-x64-musl", "darwin-arm64"]) {
    const packDir = join(
      box.root,
      "engine",
      "tooling",
      "cross",
      "node_modules",
      "@scriptc",
      `runtime-${target}`,
    );
    mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, "runtime-pack.json"), "{}\n");
  }
  writeFileSync(
    box.compiler,
    `#!/bin/sh
set -eu
printf '%s %s\\n' "$1" "\${SCRIPTC_TARGET:-host}" >> '${calls}'
if [ "$1" = build ]; then
  out=""
  prev=""
  for arg; do
    case "$arg" in --optimization*) exit 10 ;; esac
    if [ "$prev" = -o ]; then out="$arg"; fi
    prev="$arg"
  done
  if [ "\${SCRIPTC_TARGET:-}" = aarch64-macos ]; then
    printf '\\317\\372\\355\\376\\014\\000\\000\\001\\000\\000\\000\\000\\002\\000\\000\\000' > "$out"
  else
    printf '\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002\\000\\076\\000' > "$out"
    dd if=/dev/zero bs=1 count=44 >> "$out" 2>/dev/null
  fi
  printf '%s' "\${BUILD_TAG:-}" >> "$out"
  printf '%s\\n' "$out" "$SCRIPTC_STATE_DIR" > "../compiler-out-\${BUILD_TAG:-default}"
  if [ "\${BUILD_TAG:-}" = first ]; then
    touch '${ready}'
    while [ ! -e '${resume}' ]; do sleep 0.01; done
  fi
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  const settings = (tag?: string) => ({
    cwd: join(box.root, "engine"),
    encoding: "utf8" as const,
    timeout: 10_000,
    env: {
      PATH: `${dirname(box.compiler)}:/usr/bin:/bin`,
      HOME: box.root,
      TMPDIR: box.root,
      SCRIPTC_CACHE_DIR: cache,
      // Exercise the per-target cache lock when CI-style builds overlap.
      AO_VERIFY_SLOT: "0",
      BUILD_TAG: tag,
    },
  });
  const run = (argv: string[], tag?: string) =>
    spawnSync(process.execPath, ["tooling/native-build.ts", ...argv], settings(tag));
  const compilerPaths = (tag: string): [string, string] => {
    const [binary = "", state = ""] = readFileSync(join(box.root, `compiler-out-${tag}`), "utf8")
      .trim()
      .split("\n");
    return [binary, state];
  };
  const receipt = join(box.root, "coverage.digest");
  const output = join(box.root, "orch-musl");
  const first = run(["linux-x64-musl", output, "--coverage-out", receipt], "initial");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(existsSync(receipt), true);

  const second = run(
    ["darwin-arm64", join(box.root, "orch-darwin"), "--skip-coverage", receipt],
    "darwin",
  );
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    "coverage host",
    "build x86_64-linux-musl",
    "build aarch64-macos",
  ]);
  assert.equal(box.guards().split("\n").length, 2, "only the covered build runs the IR guard");

  const before = readFileSync(output);
  const original = openSync(output, "r");
  t.after(() => closeSync(original));
  const pending = new Promise<Error | null>((done) => {
    execFile(
      process.execPath,
      ["tooling/native-build.ts", "linux-x64-musl", output, "--skip-coverage", receipt],
      settings("first"),
      (error) => done(error),
    );
  });
  try {
    for (let i = 0; i < 300 && !existsSync(ready); i++) await delay(10);
    assert.ok(existsSync(ready), "the first compiler is holding its output");
    assert.deepEqual(readFileSync(output), before);
    const otherOutput = join(box.root, "orch-other");
    const other = run(["linux-x64-musl", otherOutput, "--skip-coverage", receipt], "second");
    assert.equal(other.status, 0, other.stderr);
    assert.equal(readFileSync(otherOutput).subarray(-6).toString(), "second");
    assert.deepEqual(readFileSync(output), before);
  } finally {
    writeFileSync(resume, "");
    await pending;
  }
  const error = await pending;
  if (error !== null) throw error;
  assert.equal(readFileSync(output).subarray(-5).toString(), "first");
  assert.equal(statSync(output).mode & 0o777, 0o755);
  assert.deepEqual(
    readFileSync(original),
    before,
    "replacing the output must preserve its old inode",
  );
  const [binary, state] = compilerPaths("first");
  assert.deepEqual(compilerPaths("initial"), [binary, state]);
  for (const tag of ["darwin", "second"]) {
    const [otherBinary, otherState] = compilerPaths(tag);
    assert.notEqual(otherBinary, binary);
    assert.notEqual(otherState, state);
  }
  assert.ok(binary.startsWith(cache + "/"));
  assert.equal(statSync(dirname(binary)).mode & 0o777, 0o700);

  const hostSkip = run(["native", join(box.root, "orch-host"), "--skip-coverage", receipt]);
  assert.equal(hostSkip.status, 1);
  assert.match(hostSkip.stderr, /Only cross-builds can reuse coverage receipts\./u);

  writeFileSync(join(box.root, "engine", "package.json"), '{"changed":true}');
  const stale = run(["darwin-arm64", join(box.root, "orch-stale"), "--skip-coverage", receipt]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Native coverage receipt does not match the current inputs/u);
});

await test("a failing scriptc#5798 IR guard stops the build before it writes the executable", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  writeFileSync(
    join(box.root, "engine", "tooling", "parity", "scriptc-map-iter-guard.ts"),
    'export const INTL_ACTION = "Replace Intl";\nexport async function guardNativeIr() {\n  throw new Error("1 Map entries-iterator loop(s)");\n}\n',
  );
  const result = box.build();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^1 Map entries-iterator loop\(s\)$/mu);
  assert.equal(existsSync(join(box.root, "out")), false);
  assert.equal(box.defines(), "");
});

await test("the IR guard's timers fire while a coverage run is still going", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const fired = join(box.root, "timer-fired");
  writeFileSync(
    join(box.root, "engine", "tooling", "parity", "scriptc-map-iter-guard.ts"),
    `import { writeFileSync } from "node:fs";\nexport const INTL_ACTION = "Replace Intl";\nexport async function guardNativeIr() {\n  await new Promise((done) => setTimeout(done, 50));\n  writeFileSync(${JSON.stringify(fired)}, "");\n}\n`,
  );
  writeFileSync(
    box.compiler,
    `#!/bin/sh
for attempt in $(seq 300); do [ -e '${fired}' ] && break; sleep 0.02; done
[ -e '${fired}' ] || exit 3
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  // The fixture compiler writes no executable, so a build that passes coverage ends in ENOENT.
  const result = box.build();
  assert.doesNotMatch(result.stderr, /scriptc coverage failed/u);
  assert.match(result.stderr, /ENOENT/u);
});

await test("a coverage run ends at its shared output limit and reads no stdin", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  // Neither stream is over 16 MiB alone, and the descendant keeps both open.
  const holder = join(box.root, "holder.pid");
  writeFileSync(
    box.compiler,
    `#!/bin/sh\ncat >/dev/null\nsleep 60 &\necho $! >'${holder}'\n` +
      "yes | head -c 9000000\nyes | head -c 9000000 >&2\nwait\n",
  );
  const result = box.build();
  // Throws unless the holder is still alive, so the run did not wait for it to close the pipes.
  process.kill(Number(readFileSync(holder, "utf8")));
  assert.match(result.stderr, /coverage output is over \d+ bytes \(ENOBUFS\)/u);
  assert.equal(box.defines(), "");
});

await test("a second lowering stops the build, and missing timing records only warn", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const states = join(box.root, "states");
  const clean = 'scriptc lowering {"phase":"reachable-emit","reachable":4690}';
  const abort = 'scriptc lowering {"phase":"reachable-emit","aborted":"stream-flags"}';
  const relower = 'scriptc lowering {"phase":"general-streams-relower"}';
  const build = (records: string) => {
    writeFileSync(
      box.compiler,
      `#!/bin/sh
if [ "$1" = build ]; then
  test "$SCRIPTC_TIMING" = 1 || exit 9
  echo "$SCRIPTC_STATE_DIR" >> '${states}'
  printf '%s\\n' 'note: kept' ${records} >&2
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
    );
    const { status, stdout, stderr } = box.build();
    assert.equal(status, 1);
    assert.match(stderr, /^note: kept$/mu);
    assert.doesNotMatch(stderr, /^scriptc lowering/mu);
    return { stdout, stderr };
  };
  // The fixture compiler writes no executable, so a build that passes the guard ends in ENOENT.
  for (const records of [`'${abort}'`, `'${clean}' '${relower}'`]) {
    const refused = build(records);
    assert.match(refused.stderr, /action: find the new use in the code native\.ts reaches/u);
    assert.doesNotMatch(refused.stderr, /ENOENT/u);
  }
  const passed = build(`'${clean}'`);
  assert.match(passed.stderr, /ENOENT/u);
  assert.doesNotMatch(passed.stdout + passed.stderr, /warning:/u);
  const blind = build("");
  assert.match(blind.stdout, /^warning: scriptc printed no SCRIPTC_TIMING records/mu);
  assert.match(blind.stderr, /ENOENT/u);
  assert.doesNotMatch(blind.stderr, /warning:/u);
  assert.equal(new Set(readFileSync(states, "utf8").trim().split("\n")).size, 4);
});

/** A `scriptc` with a frontend cache keyed by its state path, which it fills before `clang` links. */
function cachingCompiler(box: ReturnType<typeof checkout>) {
  const clang = join(box.root, "clang-works");
  const records = join(box.root, "records");
  const seen = join(box.root, "seen");
  const report = (success: boolean, diagnostics: string) =>
    `printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":${success},"diagnostics":[${diagnostics}]}' "$1"`;
  writeFileSync(
    box.compiler,
    `#!/bin/sh
if [ "$1" = build ]; then
  out="" emit="" from="" prev=""
  for arg; do
    case "$prev" in -o) out=$arg ;; --emit-lowered) emit=$arg ;; --from-lowered) from=$arg ;; esac
    prev=$arg
  done
  entry="$SCRIPTC_CACHE_DIR/frontend-$(printf %s "$SCRIPTC_STATE_DIR" | tr / _)"
  if [ -n "$from" ]; then
    grep -q '^lowered$' "$from" || exit 8
    record='scriptc timing {"phase":"lowered-read"}'
  elif [ -e "$entry" ]; then
    record='scriptc timing {"phase":"frontend-cache-hit"}'
  else
    record=$(cat '${records}')
    touch "$entry"
  fi
  printf '%s\\n' "$record" | tee -a '${seen}' >&2
  if [ -n "$emit" ]; then mkdir -p "$(dirname "$emit")"; echo lowered > "$emit"; fi
  if [ ! -e '${clang}' ]; then
    ${report(false, '{"severity":"error","code":"SC3004","message":"spawnSync clang ENOENT"}')}
    exit 1
  fi
  ln -s '${process.execPath}' "$out"
fi
${report(true, "")}
`,
  );
  return {
    clang: (works: boolean) => (works ? writeFileSync(clang, "") : rmSync(clang, { force: true })),
    lowers: (record: string) => writeFileSync(records, `scriptc lowering ${record}\n`),
    seen: () => readFileSync(seen, "utf8").trim().split("\n"),
  };
}
const TWICE = '{"phase":"reachable-emit","aborted":"stream-flags"}';
const ONCE = '{"phase":"reachable-emit","reachable":4690}';

await test("a refused program stays refused when clang failed on the first attempt", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const compiler = cachingCompiler(box);
  const out = join(box.root, "out");
  compiler.lowers(TWICE);
  compiler.clang(false);
  const first = box.build();
  assert.equal(first.status, 1);
  assert.match(first.stderr, /spawnSync clang ENOENT/u);
  compiler.clang(true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const retry = box.build();
    assert.equal(retry.status, 1, retry.stdout);
    assert.match(retry.stderr, /action: find the new use in the code native\.ts reaches/u);
    assert.equal(existsSync(out), false);
  }
  compiler.lowers(ONCE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fixed = box.build();
    assert.equal(fixed.status, 0, fixed.stderr);
  }
  assert.ok(existsSync(out));
  // Only the program that passed is taken from the cache.
  assert.deepEqual(compiler.seen(), [
    ...Array.from({ length: 3 }, () => `scriptc lowering ${TWICE}`),
    `scriptc lowering ${ONCE}`,
    'scriptc timing {"phase":"frontend-cache-hit"}',
  ]);
});

await test("--emit-lowered publishes only a program that passed the guard", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const compiler = cachingCompiler(box);
  const lowered = join(box.root, "ir", "native.lowered");
  const emit = () => box.build("--emit-lowered", lowered);
  compiler.clang(true);
  compiler.lowers(TWICE);
  const refused = emit();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /stream-flags/u);
  assert.equal(existsSync(lowered), false);

  mkdirSync(dirname(lowered));
  writeFileSync(lowered, "earlier");
  assert.equal(emit().status, 1);
  compiler.lowers(ONCE);
  compiler.clang(false);
  assert.equal(emit().status, 1);
  assert.equal(readFileSync(lowered, "utf8"), "earlier");

  compiler.clang(true);
  const passed = emit();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(readFileSync(lowered, "utf8"), "lowered\n");
  assert.deepEqual(readdirSync(dirname(lowered)), ["native.lowered"]);
  const reused = box.build("--from-lowered", lowered);
  assert.equal(reused.status, 0, reused.stderr);
});

await test("native-build exports the four scratch variables to git, takes the native-build slot, and cleans up on SIGTERM and SIGKILL", async (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const gitLog = join(box.root, "git-env");
  const bin = dirname(box.compiler);
  const gitShim = join(bin, "git");
  writeFileSync(
    gitShim,
    `#!/bin/sh
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" "$AO_TEST_TMPDIR" "$AO_SCRATCH_MANAGED_DIR" > '${gitLog}'
printf '0123456789abcdef0123456789abcdef01234567\\n'
`,
    { mode: 0o755 },
  );
  mkdirSync(join(box.root, ".git"));
  const hostStubBin = join(box.outer, "host-stub.bin");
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
  writeFileSync(
    box.compiler,
    `#!/bin/sh
set -eu
if [ "$1" = build ]; then
  out=""
  prev=""
  for arg; do
    if [ "$prev" = -o ]; then out="$arg"; fi
    prev="$arg"
  done
  cp ${JSON.stringify(hostStubBin)} "$out"
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  const slotDir = join(box.outer, "slots");
  mkdirSync(slotDir);
  const scratchBase = join(box.outer, "scratch-base");
  mkdirSync(scratchBase);
  const runEnv: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: box.root,
    AO_TEST_TMPDIR: scratchBase,
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_NATIVE_BUILD_SLOTS: "1",
  };
  const lock = tryLock(join(slotDir, "native-build.lock.sqlite"));
  assert.ok(lock !== undefined);
  let lockOpen = true;
  const releaseLock = () => {
    if (!lockOpen) return;
    lockOpen = false;
    lock.close();
  };
  t.after(releaseLock);
  for (const bypass of [{ CI: "true" }, { AO_VERIFY_SLOT: "0" }]) {
    const res = spawnSync(process.execPath, ["tooling/native-build.ts", "--coverage-only"], {
      cwd: join(box.root, "engine"),
      encoding: "utf8",
      env: { ...runEnv, ...bypass },
    });
    assert.equal(res.status, 0, res.stderr);
  }

  const waitingScratchBase = join(box.outer, "waiting-scratch-base");
  mkdirSync(waitingScratchBase);
  const waiting = spawn(
    process.execPath,
    ["tooling/native-build.ts", "native", join(box.root, "out-git")],
    {
      cwd: join(box.root, "engine"),
      env: { ...runEnv, AO_TEST_TMPDIR: waitingScratchBase },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => waiting.kill("SIGKILL"));
  await delay(150);
  assert.equal(waiting.exitCode, null);
  assert.equal(existsSync(join(waitingScratchBase, userFolder)), false);
  releaseLock();
  const [code] = (await once(waiting, "exit")) as [number | null];
  assert.equal(code, 0);
  const [tmpdirVal = "", tmpVal, tempVal, aoVal, managedVal] = readFileSync(gitLog, "utf8")
    .trim()
    .split("\n");
  assert.equal(dirname(tmpdirVal), join(waitingScratchBase, userFolder));
  assert.deepEqual(
    [tmpVal, tempVal, aoVal, managedVal],
    [tmpdirVal, tmpdirVal, tmpdirVal, tmpdirVal],
  );
  assert.equal(existsSync(tmpdirVal), false);

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const dirFile = join(box.root, `dir-${signal}`);
    writeFileSync(
      box.compiler,
      `#!/bin/sh
printf '%s\\n' "$TMPDIR" > '${dirFile}'
exec sleep 60
`,
    );
    const child = spawn(process.execPath, ["tooling/native-build.ts", "--coverage-only"], {
      cwd: join(box.root, "engine"),
      detached: true,
      env: runEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    while (!existsSync(dirFile) || readFileSync(dirFile, "utf8").trim() === "") await delay(20);
    const dir = readFileSync(dirFile, "utf8").trim();
    assert.equal(dirname(dir), join(scratchBase, userFolder));
    assert.equal(signalGroup(Number(child.pid), signal), true);
    await once(child, "exit");
    while (existsSync(dir)) await delay(20);
    assert.deepEqual(
      readdirSync(join(scratchBase, userFolder)).filter((n) => !n.startsWith(".prune.lock")),
      [],
    );
  }
});
