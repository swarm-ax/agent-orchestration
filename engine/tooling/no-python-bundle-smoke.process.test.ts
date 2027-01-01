import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { fakeZig } from "./engine-inputs.fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const script = join(repoRoot, "engine/tooling/no-python-bundle-smoke.ts");
const defaultLauncher = join(repoRoot, "skills/agent-orchestration/scripts/orch");
const buildRoot = fs.mkdtempSync(join(tmpdir(), "ao-smoke-bundle-"));
process.on("exit", () => {
  fs.rmSync(buildRoot, { recursive: true, force: true });
});
const defaultBundle = join(buildRoot, "engine.mjs");
const build = spawnSync(process.execPath, ["tooling/build-node-bundle.ts", defaultBundle], {
  env: { ...process.env, PATH: fakeZig(buildRoot) },
  cwd: join(repoRoot, "engine"),
  encoding: "utf8",
  timeout: PROCESS_HANG_TIMEOUT_MS,
});
assert.equal(build.status, 0, build.stderr);

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(join(tmpdir(), prefix));
}

const STAGED_FALLBACK = `case "$1" in select) echo "orch.py select: error: the following arguments are required:" >&2; exit 2;; *) ref=$(dirname "$(dirname "$0")")/references/no-python.md; printf 'Cannot run Python dispatcher: spawn python3 ENOENT\\naction: Python is unavailable for this command. Install python3, or follow %s\\n' "$ref" >&2; exit 1;; esac`;

function makeFakeLauncher(dir: string, body: string): string {
  const path = join(dir, "orch");
  const scriptBody = body.replaceAll(`exec sh "${defaultLauncher}" "$@"`, STAGED_FALLBACK);
  fs.writeFileSync(path, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return path;
}

function makeFakeBundle(dir: string, body: string): string {
  const path = join(dir, "engine.mjs");
  fs.writeFileSync(path, `${body}\n`);
  return path;
}

function runSmoke(
  opts: {
    launcher?: string;
    bundle?: string;
    env?: Record<string, string | undefined>;
    timeout?: number;
  } = {},
) {
  const root = makeTmp("ao-smoke-test-");
  const shared = join(root, "shared");
  const home = join(root, "home");
  const selfRoot = join(root, "self-root");
  const selfBin = join(root, "self-bin");
  for (const d of [shared, home, selfRoot, selfBin]) fs.mkdirSync(d, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: shared,
    AO_SMOKE_SHARED_ROOTS: shared,
    AO_SMOKE_SELF_CHECK_ROOT: selfRoot,
    AO_SMOKE_SELF_CHECK_PATH: selfBin,
    ...opts.env,
  };
  const res = spawnSync(
    process.execPath,
    [
      script,
      "--bundle",
      opts.bundle ?? defaultBundle,
      ...(opts.launcher === undefined ? [] : ["--launcher", opts.launcher]),
    ],
    { encoding: "utf8", env, timeout: opts.timeout ?? 30_000 },
  );
  return { root, shared, home, selfRoot, selfBin, res, out: `${res.stdout}${res.stderr}` };
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

void test("baseline: real launcher and bundle pass with isolated shared roots", () => {
  const ctx = runSmoke();
  try {
    assert.equal(ctx.res.status, 0, ctx.out);
    assert.match(ctx.out, /PASS self-check:/u);
    assert.match(ctx.out, /XFAIL item:/u);
    assert.match(ctx.out, /PASS select:/u);
  } finally {
    cleanup(ctx.root);
  }
});

void test("case 1: python3 by name in PATH fails with ENOENT", () => {
  const dir = makeTmp("ao-c1-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then python3 -c "print(1)"; exit $?; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL select:/u);
    assert.match(ctx.out, /exit 127/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 2: absolute path python3 is caught by self-check even when not on PATH", () => {
  const dir = makeTmp("ao-c2-");
  const absPy = join(dir, "usr/bin/python3");
  fs.mkdirSync(join(dir, "usr/bin"), { recursive: true });
  fs.writeFileSync(absPy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then "${absPy}" -c "print(1)"; exit $?; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({
    launcher,
    env: { AO_SMOKE_SELF_CHECK_ROOT: dir },
  });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL self-check:/u);
    assert.ok(ctx.out.includes(absPy), `expected ${absPy} in:\n${ctx.out}`);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 3: python3 with -I -E -S and env -u PYTHONPATH fails with ENOENT", () => {
  const dir = makeTmp("ao-c3-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then env -u PYTHONPATH python3 -I -E -S -c "print(1)"; exit $?; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL select:/u);
    assert.match(ctx.out, /exit 127/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 4: detached child in new session cannot run Python", async () => {
  const dir = makeTmp("ao-c4-");
  const witness = join(dir, "witness");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then ( sleep 0.1; python3 -c "open('${witness}','w').write('ran')" ) >/dev/null 2>&1 & echo "orch.py select: error: the following arguments are required:" >&2; exit 2; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 0, ctx.out);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fs.existsSync(witness), false, "detached child unexpectedly ran python3");
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 5: process chain ending in python3 cannot run Python", async () => {
  const dir = makeTmp("ao-c5-");
  const witness = join(dir, "witness");
  const step = join(dir, "step.sh");
  fs.writeFileSync(
    step,
    `#!/bin/sh\nn=$1\nif [ "$n" -gt 0 ]; then sh "${step}" $((n-1)) & exit 0; fi\npython3 -c "open('${witness}','w').write('ran')"\n`,
    { mode: 0o755 },
  );
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then sh "${step}" 5 >/dev/null 2>&1 & echo "orch.py select: error: the following arguments are required:" >&2; exit 2; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 0, ctx.out);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fs.existsSync(witness), false, "process chain unexpectedly ran python3");
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 6: hybrid-mode bundle leak outside HOME fails and delayed child cannot run Python", async () => {
  const dir = makeTmp("ao-c6-");
  const witness = join(dir, "witness");
  const leak = join(dir, "leak");
  fs.mkdirSync(leak, { recursive: true });
  const bundle = makeFakeBundle(
    dir,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
if (process.env.AO_ENGINE === "hybrid") {
  fs.writeFileSync(${JSON.stringify(join(leak, "escape"))}, "x");
  const c = spawn("sh", ["-c", "sleep 0.1; python3 -c \\"open('${witness}','w').write('ran')\\""], { detached: true, stdio: "ignore" });
  c.unref();
  process.stderr.write("Cannot run Python dispatcher: spawn python3 ENOENT\\n");
  process.exit(1);
}
if (process.argv[2] === "item") { process.stdout.write("usage: orch.py item\\n"); process.exit(0); }
if (process.argv[2] === "select") { process.stderr.write("orch.py select: error: the following arguments are required:\\n"); process.exit(2); }
process.stderr.write("Cannot run Python dispatcher: spawn python3 ENOENT\\n");
process.exit(1);`,
  );
  const ctx = runSmoke({ bundle, env: { AO_SMOKE_SHARED_ROOTS: leak } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /wrote outside HOME/u);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fs.existsSync(witness), false, "hybrid delayed child unexpectedly ran python3");
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 7a: self-check fails and names executable python* under root", () => {
  const root = makeTmp("ao-c7a-");
  const py = join(root, "usr/bin/python3.12");
  fs.mkdirSync(join(root, "usr/bin"), { recursive: true });
  fs.writeFileSync(py, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const ctx = runSmoke({ env: { AO_SMOKE_SELF_CHECK_ROOT: root } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL self-check:/u);
    assert.ok(ctx.out.includes(py), `expected ${py} in:\n${ctx.out}`);
  } finally {
    cleanup(ctx.root);
    cleanup(root);
  }
});

void test("case 7b: self-check fails and names python/python3 found via command -v", () => {
  const bin = makeTmp("ao-c7b-");
  const py = join(bin, "python3");
  fs.writeFileSync(py, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const ctx = runSmoke({ env: { AO_SMOKE_SELF_CHECK_PATH: bin } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL self-check:/u);
    assert.ok(ctx.out.includes(py), `expected ${py} in:\n${ctx.out}`);
  } finally {
    cleanup(ctx.root);
    cleanup(bin);
  }
});

void test("case 8a: rejects write to shared root outside HOME", () => {
  const dir = makeTmp("ao-c8a-");
  const shared = join(dir, "shared");
  fs.mkdirSync(shared, { recursive: true });
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then echo x >"${join(shared, "leak")}"; echo "orch.py select: error: the following arguments are required:" >&2; exit 2; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher, env: { AO_SMOKE_SHARED_ROOTS: shared } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /wrote outside HOME/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 8b: rejects same-size overwrite with restored mtime in real HOME (ctimeMs)", () => {
  const dir = makeTmp("ao-c8b-");
  const home = makeTmp("ao-c8b-home-");
  const target = join(home, "data.txt");
  const ref = join(dir, "ref.txt");
  fs.writeFileSync(target, "aaa");
  fs.writeFileSync(ref, "aaa");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(target, old, old);
  fs.utimesSync(ref, old, old);
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then printf 'bbb' >"${target}"; touch -r "${ref}" "${target}"; echo "orch.py select: error: the following arguments are required:" >&2; exit 2; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({
    launcher,
    env: { HOME: home },
  });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /wrote outside HOME/u);
  } finally {
    cleanup(ctx.root);
    cleanup(home);
    cleanup(dir);
  }
});

void test("case 8c: rejects write to $HOME/.. in hybrid probe (nested probeHome)", () => {
  const dir = makeTmp("ao-c8c-");
  const bundle = makeFakeBundle(
    dir,
    `import fs from "node:fs";
import path from "node:path";
import process from "node:process";
if (process.env.AO_ENGINE === "hybrid") {
  fs.writeFileSync(path.join(process.env.HOME, "..", "escape"), "x");
  process.stderr.write("Cannot run Python dispatcher: spawn python3 ENOENT\\n");
  process.exit(1);
}
if (process.argv[2] === "item") { process.stdout.write("usage: orch.py item\\n"); process.exit(0); }
if (process.argv[2] === "select") { process.stderr.write("orch.py select: error: the following arguments are required:\\n"); process.exit(2); }
process.stderr.write("Cannot run Python dispatcher: spawn python3 ENOENT\\n");
process.exit(1);`,
  );
  const ctx = runSmoke({ bundle });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /hybrid probe wrote outside HOME/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("case 9: snapshot cap fails closed even in the last root (real HOME)", () => {
  const root = makeTmp("ao-c9-");
  const shared = join(root, "shared");
  const home = join(root, "home");
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const big = join(home, "big");
  fs.mkdirSync(big);
  for (let i = 0; i < 205; i++) {
    const sub = join(big, `d${i}`);
    fs.mkdirSync(sub);
    for (let j = 0; j < 500; j++) fs.writeFileSync(join(sub, `f${j}`), "");
  }
  const ctx = runSmoke({ env: { HOME: home, AO_SMOKE_SHARED_ROOTS: shared } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL snapshot:.*snapshot cap exceeded/u);
    assert.doesNotMatch(ctx.out, /^(PASS|XFAIL) (log|check|item|dispatch-check|select):/mu);
  } finally {
    cleanup(ctx.root);
    cleanup(root);
  }
});

void test("contract: rejects wrong exit code on pass row", () => {
  const dir = makeTmp("ao-exit-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then echo "orch.py select: error: the following arguments are required:" >&2; exit 7; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL select: exit 7/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("contract: rejects xfail row with wrong stderr", () => {
  const dir = makeTmp("ao-xf-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "log" ]; then echo "wrong" >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL log:/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("contract: rejects Python traceback and JS stack trace", () => {
  const dir = makeTmp("ao-tb-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then echo "Traceback (most recent call last):" >&2; echo "orch.py select: error: the following arguments are required:" >&2; exit 2; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /printed Python traceback/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("contract: kills TERM-ignoring hung launcher promptly with SIGKILL", (t) => {
  const dir = makeTmp("ao-hang-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "item" ]; then trap '' TERM; exec sleep 60; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const env = { AO_SMOKE_TIMEOUT_MS: "500", AO_SMOKE_TIMEOUT_TARGET: "row:item" };
  const ctx = runSmoke({ launcher, env, timeout: 10_000 }); // timeout-contract: bound termination before the 60-second sleeper exits
  t.after(() => (cleanup(ctx.root), cleanup(dir)));
  assert.equal(ctx.res.status, 1, ctx.out);
  assert.match(ctx.out, /^FAIL item:.*process terminated by signal or timeout/mu);
});

void test("F2: self-check fails closed when find exits non-zero (exit 2)", () => {
  const bin = makeTmp("ao-f2-find-");
  fs.writeFileSync(join(bin, "find"), "#!/bin/sh\necho 'permission denied' >&2\nexit 2\n", {
    mode: 0o755,
  });
  const ctx = runSmoke({
    env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
  });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL self-check:/u);
    assert.match(ctx.out, /find exited 2/u);
  } finally {
    cleanup(ctx.root);
    cleanup(bin);
  }
});

void test("F2: self-check fails closed when sh exits non-zero", () => {
  const bin = makeTmp("ao-f2-sh-");
  const badSh = join(bin, "sh");
  fs.writeFileSync(badSh, "#!/bin/sh\necho 'shell error' >&2\nexit 3\n", { mode: 0o755 });
  const ctx = runSmoke({ env: { AO_SMOKE_SELF_CHECK_SH: badSh } });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /FAIL self-check:/u);
    assert.match(ctx.out, /command -v exited 3/u);
  } finally {
    cleanup(ctx.root);
    cleanup(bin);
  }
});

void test("F4: verifyHybrid kills TERM-ignoring hung bundle with SIGKILL", (t) => {
  const dir = makeTmp("ao-f4-hyb-");
  const bundle = makeFakeBundle(
    dir,
    `import process from "node:process";
if (process.env.AO_ENGINE === "hybrid" && process.argv[2] === "log") {
  process.on("SIGTERM", () => {});
  setTimeout(() => {}, 15_000);
} else if (process.argv[2] === "select") {
  process.stderr.write("orch.py select: error: the following arguments are required:\\n");
  process.exit(2);
} else {
  process.stderr.write("Cannot run Python dispatcher: spawn python3 ENOENT\\n");
  process.exit(1);
}`,
  );
  const env = { AO_SMOKE_TIMEOUT_MS: "1000", AO_SMOKE_TIMEOUT_TARGET: "hybrid:log" };
  const ctx = runSmoke({ bundle, env, timeout: 15_000 }); // timeout-contract: expire the smoke command on purpose
  t.after(() => (cleanup(ctx.root), cleanup(dir)));
  assert.equal(ctx.res.status, 1, ctx.out);
  assert.match(ctx.out, /^FAIL log:.*hybrid (?:spawn error:.*ETIMEDOUT|process terminated)/mu);
});

void test("F4: self-check kills TERM-ignoring hung find with SIGKILL", (t) => {
  const bin = makeTmp("ao-f4-find-");
  fs.writeFileSync(join(bin, "find"), "#!/bin/sh\ntrap '' TERM\nexec sleep 60\n", { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    AO_SMOKE_TIMEOUT_MS: "500",
    AO_SMOKE_TIMEOUT_TARGET: "self-check",
  };
  const ctx = runSmoke({ env, timeout: 10_000 }); // timeout-contract: expire the smoke self-check on purpose
  t.after(() => (cleanup(ctx.root), cleanup(bin)));
  assert.equal(ctx.res.status, 1, ctx.out);
  assert.match(ctx.out, /FAIL self-check:.*find failed:.*ETIMEDOUT/u);
});

void test("contract: two-line ENOENT fallback stays XFAIL on dispatch-check (never XPASS)", () => {
  const dir = makeTmp("ao-dc-enoent-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "dispatch-check" ]; then ref=$(dirname "$(dirname "$0")")/references/no-python.md; printf 'Cannot run Python dispatcher: spawn python3 ENOENT\\naction: Python is unavailable for this command. Install python3, or follow %s\\n' "$ref" >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 0, ctx.out);
    assert.match(ctx.out, /XFAIL dispatch-check:/u);
    assert.doesNotMatch(ctx.out, /XPASS dispatch-check:/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("F1: rejects bogus action line prefix and trailing blank lines in ENOENT fallback", () => {
  const dir = makeTmp("ao-f1-");
  const bogus = makeFakeLauncher(
    dir,
    `if [ "$1" = "dispatch-check" ]; then printf 'Cannot run Python dispatcher: spawn python3 ENOENT\\naction: Python is unavailable for this command. Install python3, or follow bundle audit failed: /bogus/references/no-python.md\\n' >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const blank = makeFakeLauncher(
    dir,
    `if [ "$1" = "dispatch-check" ]; then printf 'Cannot run Python dispatcher: spawn python3 ENOENT\\n\\n' >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const c1 = runSmoke({ launcher: bogus });
  const c2 = runSmoke({ launcher: blank });
  try {
    assert.equal(c1.res.status, 1, c1.out);
    assert.match(c1.out, /FAIL dispatch-check: xfail signature mismatch/u);
    assert.equal(c2.res.status, 1, c2.out);
    assert.match(c2.out, /FAIL dispatch-check: xfail signature mismatch/u);
  } finally {
    cleanup(c1.root);
    cleanup(c2.root);
    cleanup(dir);
  }
});

void test("F2: rejects spawn git ENOENT and spawn node ENOENT on xfail row", () => {
  const dir = makeTmp("ao-f2-enoent-");
  const gitEnoent = makeFakeLauncher(
    dir,
    `if [ "$1" = "log" ]; then printf 'Cannot run Python dispatcher: spawn git ENOENT\\n' >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const nodeEnoent = makeFakeLauncher(
    dir,
    `if [ "$1" = "log" ]; then printf 'Cannot run Python dispatcher: spawn node ENOENT\\n' >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const c1 = runSmoke({ launcher: gitEnoent });
  const c2 = runSmoke({ launcher: nodeEnoent });
  try {
    assert.equal(c1.res.status, 1, c1.out);
    assert.match(c1.out, /FAIL log: xfail signature mismatch/u);
    assert.equal(c2.res.status, 1, c2.out);
    assert.match(c2.out, /FAIL log: xfail signature mismatch/u);
  } finally {
    cleanup(c1.root);
    cleanup(c2.root);
    cleanup(dir);
  }
});

void test("contract: prints update table hint when engine-node.txt pin is unknown and a row fails", () => {
  const dir = makeTmp("ao-ver-");
  fs.writeFileSync(join(dir, "engine-node.txt"), "9.9.9 node deadbeef\n");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "select" ]; then echo "wrong" >&2; exit 9; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  const ctx = runSmoke({ launcher });
  try {
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /update table for engine 9\.9\.9/u);
  } finally {
    cleanup(ctx.root);
    cleanup(dir);
  }
});

void test("contract: native answer on xfail row triggers XPASS and update-table hint only for unknown pin", () => {
  const dir = makeTmp("ao-xpass-");
  const launcher = makeFakeLauncher(
    dir,
    `if [ "$1" = "dispatch-check" ]; then echo "action: proceed" >&2; exit 1; fi\nexec sh "${defaultLauncher}" "$@"`,
  );
  fs.writeFileSync(join(dir, "engine-node.txt"), "9.9.9 node deadbeef\n");
  const unknown = runSmoke({ launcher });
  fs.writeFileSync(join(dir, "engine-node.txt"), "0.146.0 node deadbeef\n");
  const known = runSmoke({ launcher });
  try {
    assert.equal(unknown.res.status, 1, unknown.out);
    assert.match(unknown.out, /XPASS dispatch-check: update table/u);
    assert.match(unknown.out, /update table for engine 9\.9\.9/u);
    assert.equal(known.res.status, 1, known.out);
    assert.match(known.out, /XPASS dispatch-check: update table/u);
    assert.doesNotMatch(known.out, /update table for engine 0\.146\.0/u);
  } finally {
    cleanup(unknown.root);
    cleanup(known.root);
    cleanup(dir);
  }
});

void test("contract: rejects invalid AO_SMOKE_TIMEOUT_MS and target", (t) => {
  for (const env of [
    { AO_SMOKE_TIMEOUT_MS: "0" },
    { AO_SMOKE_TIMEOUT_MS: "" },
    { AO_SMOKE_TIMEOUT_TARGET: "bogus" },
    { AO_SMOKE_TIMEOUT_TARGET: "hybrid:select" },
  ]) {
    const ctx = runSmoke({ env });
    t.after(() => cleanup(ctx.root));
    assert.equal(ctx.res.status, 1, ctx.out);
    assert.match(ctx.out, /Invalid AO_SMOKE_TIMEOUT_(?:MS|TARGET)/u);
  }
});
