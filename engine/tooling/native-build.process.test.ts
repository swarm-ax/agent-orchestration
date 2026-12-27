import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

/** A checkout with the build script and a `scriptc` that only logs its `--define` arguments. */
function checkout(t: TestContext, version: string) {
  const outer = mkdtempSync(join(tmpdir(), "native-build-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, "repo");
  const engine = join(root, "engine");
  const skill = join(root, "skills", "agent-orchestration");
  for (const dir of ["src", "tooling/guard", "tooling/cross"])
    mkdirSync(join(engine, dir), { recursive: true });
  mkdirSync(skill, { recursive: true });
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"])
    writeFileSync(join(engine, name), "{}");
  writeFileSync(join(engine, "tooling", "cross", "pnpm-lock.yaml"), "");
  for (const file of [
    "native-build.ts",
    "cgroup.ts",
    "local-priority.ts",
    "scratch-dir.ts",
    "scratch-place.ts",
    "scratch-root.ts",
    "build-identity.ts",
    "build-node-bundle.ts",
  ])
    copyFileSync(new URL(`./${file}`, import.meta.url), join(engine, "tooling", file));
  copyFileSync(
    new URL("../src/lifecycle-supervisor.ts", import.meta.url),
    join(engine, "src", "lifecycle-supervisor.ts"),
  );
  writeFileSync(join(skill, "SKILL.md"), `---\nname: x\nmetadata:\n${version}\n---\n`);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "defines");
  writeFileSync(
    join(bin, "scriptc"),
    `#!/bin/sh
for arg; do case $arg in --define=*) echo "$arg" >>'${log}' ;; esac; done
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  const compiler = join(bin, "scriptc");
  chmodSync(compiler, 0o755);
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    TMPDIR: root,
    AO_VERIFY_SLOT_DIR: join(root, "slots"),
    AO_VERIFY_SLOT: "0",
  };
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
    build: (override?: NodeJS.ProcessEnv) => run(args, override),
    check: (override: NodeJS.ProcessEnv) => run(args.slice(0, 1), override),
    defines: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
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
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" "$SCRIPTC_STATE_DIR" "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR" "$ZIG_GLOBAL_CACHE_DIR" > ../scratch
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
    const [scratch = "", tmp, temp, ...paths] = readFileSync(resultFile, "utf8").trim().split("\n");
    assert.equal(dirname(scratch), join(selected, `ao-scratch-${String(process.getuid?.())}`));
    assert.equal(tmp, scratch);
    assert.equal(temp, scratch);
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

await test("native-build passes managed scratch vars to both scriptc and git in build-identity", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  mkdirSync(join(box.root, ".git"));
  const selected = join(box.outer, "selected tmp");
  const other = join(box.outer, "other tmp");
  for (const dir of [selected, other]) mkdirSync(dir);
  const gitEnvFile = join(box.root, "git-env");
  const scriptcEnvFile = join(box.root, "scriptc-env");
  const gitWrapper = join(dirname(box.compiler), "git");
  writeFileSync(
    gitWrapper,
    `#!/bin/sh
set -eu
printf '%s\\n' "\${TMPDIR:-}" "\${TMP:-}" "\${TEMP:-}" "\${AO_TEST_TMPDIR:-}" "\${AO_SCRATCH_MANAGED_DIR:-}" > '${gitEnvFile}'
printf '0123456789abcdef0123456789abcdef01234567\\n'
`,
  );
  chmodSync(gitWrapper, 0o755);
  writeFileSync(
    box.compiler,
    `#!/bin/sh
set -eu
if [ "$1" = build ]; then
  printf '%s\\n' "\${TMPDIR:-}" "\${TMP:-}" "\${TEMP:-}" "\${AO_TEST_TMPDIR:-}" "\${AO_SCRATCH_MANAGED_DIR:-}" > '${scriptcEnvFile}'
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  box.build({
    TMPDIR: other,
    TMP: other,
    TEMP: other,
    AO_TEST_TMPDIR: selected,
    AO_SCRATCH_MANAGED_DIR: "",
  });
  const gitLines = readFileSync(gitEnvFile, "utf8").trim().split("\n");
  const scriptcLines = readFileSync(scriptcEnvFile, "utf8").trim().split("\n");
  const scratch = scriptcLines[0] ?? "";
  assert.equal(dirname(scratch), join(selected, `ao-scratch-${String(process.getuid?.())}`));
  assert.deepEqual(scriptcLines, [scratch, scratch, scratch, scratch, scratch]);
  assert.deepEqual(gitLines, [scratch, scratch, scratch, scratch, scratch]);
  assert.equal(existsSync(scratch), false);
});

await test("a source tree outside git is stamped with the input digest", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  box.build();
  const [version, tree = ""] = box.defines().split("\n");
  assert.equal(version, '--define=process.env.AO_BUILD_ENGINE_VERSION="1.2.3"');
  assert.match(tree, /^--define=process\.env\.AO_BUILD_SOURCE_TREE="[0-9a-f]{64}"$/u);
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
if [ "$2" = src/index-store/entry.ts ]; then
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
      AO_VERIFY_SLOT: "0",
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
  ]);
  assert.match(run.stderr, /\/engine\/src\/a,b\.ts:97:16: SC1031: 100% unsupported\n/u);
  assert.match(
    run.stdout,
    /^::error file=engine\/src\/a%2Cb\.ts,line=97,col=16::SC1031: 100%25 unsupported$/mu,
  );
  assert.match(
    run.stderr,
    /in src\/index-store\/entry\.ts; repeat locally: cd engine && pnpm exec node tooling\/native-build\.ts --coverage-only/u,
  );
});

await test("cross targets can write and reuse a coverage receipt while host builds cannot skip coverage", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const calls = join(box.root, "calls");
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
    if [ "$prev" = -o ]; then out="$arg"; fi
    prev="$arg"
  done
  if [ "\${SCRIPTC_TARGET:-}" = aarch64-macos ]; then
    printf '\\317\\372\\355\\376\\014\\000\\000\\001\\000\\000\\000\\000\\002\\000\\000\\000' > "$out"
  else
    printf '\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002\\000\\076\\000' > "$out"
    dd if=/dev/zero bs=1 count=44 >> "$out" 2>/dev/null
  fi
fi
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  const run = (argv: string[]) =>
    spawnSync(process.execPath, ["tooling/native-build.ts", ...argv], {
      cwd: join(box.root, "engine"),
      encoding: "utf8",
      env: {
        PATH: `${dirname(box.compiler)}:/usr/bin:/bin`,
        HOME: box.root,
        TMPDIR: box.root,
        AO_VERIFY_SLOT: "0",
      },
    });
  const receipt = join(box.root, "coverage.digest");
  const first = run(["linux-x64-musl", join(box.root, "orch-musl"), "--coverage-out", receipt]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(existsSync(receipt), true);

  const second = run(["darwin-arm64", join(box.root, "orch-darwin"), "--skip-coverage", receipt]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    "coverage host",
    "build x86_64-linux-musl",
    "build aarch64-macos",
  ]);

  const hostSkip = run(["native", join(box.root, "orch-host"), "--skip-coverage", receipt]);
  assert.equal(hostSkip.status, 1);
  assert.match(hostSkip.stderr, /Only cross-builds can reuse coverage receipts\./u);

  writeFileSync(join(box.root, "engine", "package.json"), '{"changed":true}');
  const stale = run(["darwin-arm64", join(box.root, "orch-stale"), "--skip-coverage", receipt]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Native coverage receipt does not match the current inputs/u);
});
