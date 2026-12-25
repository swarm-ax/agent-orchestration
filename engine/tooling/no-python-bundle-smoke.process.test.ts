import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const script = join(repoRoot, "engine/tooling/no-python-bundle-smoke.ts");
const bundle = join(repoRoot, "skills/agent-orchestration/scripts/engine.mjs");

function runWithLauncher(body: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-test-"));
  try {
    const launcher = join(dir, "orch");
    writeFileSync(launcher, `#!/bin/sh\n${body}\n`);
    chmodSync(launcher, 0o755);
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const shared = join(dir, "shared");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const result = spawnSync(
      process.execPath,
      [script, "--bundle", bundle, "--launcher", launcher],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          TMPDIR: tmp,
          AO_SMOKE_SHARED_ROOTS: shared,
          ...extraEnv,
        },
      },
    );
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await test("F1: rejects writes beside the staged bundle", () => {
  const res = runWithLauncher(
    'd=$(dirname "$0"); echo leak >"$d/side.txt"\nprintf "Cannot run Python dispatcher: spawn python3 ENOENT\\n" >&2\nexit 1',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /side\.txt/u);
});

await test("F1: rejects deleting the python trap marker", () => {
  const res = runWithLauncher(
    'root=$(dirname "$0")/../../../..; rm -f "$root/python-called.log"\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /marker|tamper/u);
});

await test("F1: rejects overwriting the python3 trap", () => {
  const res = runWithLauncher(
    'root=$(dirname "$0")/../../../..; echo "#!/bin/sh" >"$root/trap-bin/python3"\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /trap-bin\/python3|tamper/u);
});

await test("F2: rejects writes into scratch root ($HOME/..)", () => {
  const res = runWithLauncher(
    'echo leak >"$HOME/../scratch-leak.txt"\nprintf "Cannot run Python dispatcher: spawn python3 ENOENT\\n" >&2\nexit 1',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /scratch-leak\.txt/u);
});

await test("F3: rejects xfail row whose real hybrid reason differs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-f3-"));
  try {
    const fakeBundle = join(dir, "engine.mjs");
    writeFileSync(
      fakeBundle,
      'import { mkdirSync, appendFileSync } from "node:fs"; import { join } from "node:path";\n' +
        'if (process.env.AO_ENGINE === "hybrid") {\n' +
        '  const d = join(process.env.HOME ?? "", ".local/state/agent-orchestration");\n' +
        "  mkdirSync(d, { recursive: true });\n" +
        '  appendFileSync(join(d, "slice.jsonl"), JSON.stringify({ command: process.argv[2], stage: 99, defer: "wrong" }) + "\\n");\n' +
        '}\nconsole.error("Cannot run Python dispatcher: spawn python3 ENOENT");\nprocess.exitCode = 1;\n',
    );
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const shared = join(dir, "shared");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const res = spawnSync(process.execPath, [script, "--bundle", fakeBundle], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: home, TMPDIR: tmp, AO_SMOKE_SHARED_ROOTS: shared },
    });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /xfail reason mismatch/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("baseline: real launcher and bundle pass with isolated shared roots", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-base-"));
  try {
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const shared = join(dir, "shared");
    for (const d of [home, tmp, shared]) mkdirSync(d, { recursive: true });
    const res = spawnSync(process.execPath, [script], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: home, TMPDIR: tmp, AO_SMOKE_SHARED_ROOTS: shared },
    });
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MARKER_CASES: readonly [string, string, RegExp][] = [
  ["truncate in place", 'm="$HOME/../python-called.log"; printf x >>"$m"; : >"$m"', /tampered/u],
  [
    "truncate and restore mtime",
    'm="$HOME/../python-called.log"; r="$HOME/r"; touch -r "$m" "$r"; printf x >>"$m"; : >"$m"; touch -r "$r" "$m"',
    /tampered/u,
  ],
  ["delete", 'rm -f "$HOME/../python-called.log"', /tampered/u],
  ["delete and recreate empty", 'm="$HOME/../python-called.log"; rm -f "$m"; : >"$m"', /tampered/u],
  [
    "replace by symlink",
    'm="$HOME/../python-called.log"; : >"$HOME/t"; ln -sf "$HOME/t" "$m"',
    /tampered/u,
  ],
  ["append a byte", 'printf x >>"$HOME/../python-called.log"', /attempted|tampered/u],
  [
    "make marker a directory",
    'm="$HOME/../python-called.log"; rm -f "$m"; mkdir "$m"',
    /tampered/u,
  ],
];

for (const [name, body, pattern] of MARKER_CASES) {
  await test(`marker: ${name}`, () => {
    const res = runWithLauncher(`${body}\nprintf "usage: orch.py item\\n"`);
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, pattern);
  });
}
