import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { snapshotAll } from "./no-python-bundle-smoke-cases.ts";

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

await test("F1: rejects bundle that writes outside HOME only in hybrid mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-hyb-"));
  try {
    const shared = join(dir, "shared");
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    for (const d of [shared, home, tmp]) mkdirSync(d, { recursive: true });
    const leak = join(shared, "hybrid-leak.txt");
    const fakeBundle = join(dir, "engine.mjs");
    writeFileSync(
      fakeBundle,
      'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";\n' +
        'import { join } from "node:path";\n' +
        'if (process.env.AO_ENGINE === "hybrid") {\n' +
        `  writeFileSync(${JSON.stringify(leak)}, "leak");\n` +
        '  const d = join(process.env.HOME ?? "", ".local/state/agent-orchestration");\n' +
        "  mkdirSync(d, { recursive: true });\n" +
        '  const cmd = process.argv[2] ?? "";\n' +
        '  const stage = cmd === "dispatch-check" ? null : 1;\n' +
        '  const defer = cmd === "dispatch-check" ? "stage not approved" : "other";\n' +
        '  appendFileSync(join(d, "slice.jsonl"), JSON.stringify({ command: cmd, stage, defer }) + "\\n");\n' +
        '}\nconsole.error("Cannot run Python dispatcher: spawn python3 ENOENT");\nprocess.exitCode = 1;\n',
    );
    const res = spawnSync(process.execPath, [script, "--bundle", fakeBundle], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: home, TMPDIR: tmp, AO_SMOKE_SHARED_ROOTS: shared },
    });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /hybrid-leak\.txt/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F2: rejects moving trap-bin aside with decoy and restoring scratch mtime", () => {
  const res = runWithLauncher(
    's="$HOME/.."; r="$HOME/r"; touch -r "$s" "$r"; mv "$s/trap-bin" "$s/trap-orig"; mkdir "$s/trap-bin"; printf "#!/bin/sh\\nexit 0\\n" >"$s/trap-bin/python3"; chmod +x "$s/trap-bin/python3"; "$s/trap-bin/python3"; rm -rf "$s/trap-bin"; mv "$s/trap-orig" "$s/trap-bin"; touch -r "$r" "$s"\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /trap-bin|wrote outside HOME/u);
});

await test("F2: rejects moving scratch aside and restoring parent mtime", () => {
  const res = runWithLauncher(
    's="$(cd "$HOME/.." && pwd)"; p="$(dirname "$s")"; r="$HOME/r"; touch -r "$p" "$r"; mv "$s" "$s.orig"; mkdir -p "$s/home"; mv "$s.orig/home" "$s/home2" 2>/dev/null || :; rmdir "$s/home" 2>/dev/null || :; mv "$s.orig" "$s.tmp" && mv "$s.tmp" "$s"; touch -r "$r" "$p"\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /ao-no-python-|wrote outside HOME/u);
});

await test("F3: rejects launcher that really calls python3", () => {
  const res = runWithLauncher(
    'python3 -c "pass" >/dev/null 2>&1 || :\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /attempted to run Python/u);
});

await test("F3: rejects trap-bin content change with mtime restored", () => {
  const res = runWithLauncher(
    'p="$HOME/../trap-bin/python3"; r="$HOME/r"; touch -r "$p" "$r"; printf "#!/bin/sh\\nexit 0\\n" >"$p"; touch -r "$r" "$p"\nprintf "usage: orch.py item\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /trap-bin\/python3/u);
});

await test("F3: rejects deep leak past depth 1 in real HOME", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-rh-"));
  try {
    const deep = join(dir, ".cache/nested");
    mkdirSync(deep, { recursive: true });
    const res = runWithLauncher(
      `echo leak >"${join(deep, "deep.txt")}"\nprintf "usage: orch.py item\\n"`,
      {
        HOME: dir,
      },
    );
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /deep\.txt/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F3: rejects Python traceback in output", () => {
  const res = runWithLauncher('printf "Traceback (most recent call last):\\n" >&2\nexit 1');
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /printed Python traceback/u);
});

await test("F3: rejects xfail with wrong stderr", () => {
  const res = runWithLauncher('printf "different error\\n" >&2\nexit 1');
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /xfail signature mismatch/u);
});

await test("F3: rejects dispatcher fallback on pass row", () => {
  const res = runWithLauncher(
    'printf "usage: orch.py item\\nCannot run Python dispatcher: spawn python3 ENOENT\\n"',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /Python dispatcher fallback/u);
});

await test("F3: rejects wrong expected exit on pass row", () => {
  const res = runWithLauncher('printf "usage: orch.py item\\n"\nexit 7');
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /FAIL item: exit 7/u);
});

await test("F-A: snapshot cap fails closed even in the last root (real HOME)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-cap-"));
  try {
    const big = join(dir, "big");
    const zdir = join(dir, "zdir");
    mkdirSync(big, { recursive: true });
    mkdirSync(zdir, { recursive: true });
    for (let i = 0; i < 100_050; i += 1) writeFileSync(join(big, `f${i}`), "");
    const snap = snapshotAll([], dir, new Set());
    assert.match(snap.error ?? "", /snapshot cap exceeded/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F-B: rejects write to $HOME/.. in hybrid probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-fb-"));
  try {
    const shared = join(dir, "shared");
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    for (const d of [shared, home, tmp]) mkdirSync(d, { recursive: true });
    const fakeBundle = join(dir, "engine.mjs");
    writeFileSync(
      fakeBundle,
      'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";\n' +
        'import { join } from "node:path";\n' +
        'if (process.env.AO_ENGINE === "hybrid") {\n' +
        '  writeFileSync(join(process.env.HOME ?? "", "..", "stray"), "leak");\n' +
        '  const d = join(process.env.HOME ?? "", ".local/state/agent-orchestration");\n' +
        "  mkdirSync(d, { recursive: true });\n" +
        '  const cmd = process.argv[2] ?? "";\n' +
        '  const stage = cmd === "dispatch-check" ? null : 1;\n' +
        '  const defer = cmd === "dispatch-check" ? "stage not approved" : "other";\n' +
        '  appendFileSync(join(d, "slice.jsonl"), JSON.stringify({ command: cmd, stage, defer }) + "\\n");\n' +
        '}\nconsole.error("Cannot run Python dispatcher: spawn python3 ENOENT");\nprocess.exitCode = 1;\n',
    );
    const res = spawnSync(process.execPath, [script, "--bundle", fakeBundle], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: home, TMPDIR: tmp, AO_SMOKE_SHARED_ROOTS: shared },
    });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /stray|wrote outside/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F-C: kills TERM-ignoring hung launcher promptly with SIGKILL", () => {
  const start = Date.now();
  const res = runWithLauncher(
    'if [ "$1" = log ]; then trap "" TERM; sleep 24; fi\nprintf "usage: orch.py item\\n"',
  );
  const elapsed = Date.now() - start;
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /signal or timeout/u);
  assert.ok(elapsed < 22_000, `expected SIGKILL timeout <22s, took ${elapsed}ms`);
});

await test("F-D: rejects same-size overwrite with restored mtime in real HOME", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-fd-"));
  try {
    const target = join(dir, "keep.txt");
    const ref = join(dir, "ref.txt");
    writeFileSync(target, "aaaa");
    writeFileSync(ref, "r");
    const res = runWithLauncher(
      `touch -r "${target}" "${ref}"; printf "bbbb" >"${target}"; touch -r "${ref}" "${target}"\nprintf "usage: orch.py item\\n"`,
      { HOME: dir },
    );
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /keep\.txt/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F3: rejects deep leak in non-HOME shared root", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-n5-deep-"));
  try {
    const nested = join(dir, "a/b/c");
    mkdirSync(nested, { recursive: true });
    const res = runWithLauncher(
      `echo leak >"${join(nested, "deep-shared.txt")}"\nprintf "usage: orch.py item\\n"`,
      { AO_SMOKE_SHARED_ROOTS: dir },
    );
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}${res.stderr}`, /deep-shared\.txt/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("F3: rejects xfail with wrong stdout", () => {
  const res = runWithLauncher(
    'printf "unexpected\\n"\nprintf "Cannot run Python dispatcher: spawn python3 ENOENT\\n" >&2\nexit 1',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /xfail signature mismatch/u);
});

await test("F3: rejects JS stack trace in output", () => {
  const res = runWithLauncher('printf "Boom\\n    at bad (file.js:1:1)\\n" >&2\nexit 1');
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /printed JS stack trace/u);
});

await test("F-E: rejects absolute-path /usr/bin/python3 call inside a row", () => {
  const res = runWithLauncher(
    'if [ "$1" = item ]; then /usr/bin/python3 -c "pass" >/dev/null 2>&1 || :; printf "usage: orch.py item\\n"; exit 0; fi\nprintf "Cannot run Python dispatcher: spawn python3 ENOENT\\n" >&2\nexit 1',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /attempted to run Python|sitecustomize|tampered/u);
});

await test("F-E: rejects detached child left running after row exits", () => {
  const res = runWithLauncher(
    'if [ "$1" = item ]; then ( sleep 3; /usr/bin/python3 -c "pass" ) >/dev/null 2>&1 & printf "usage: orch.py item\\n"; exit 0; fi\nprintf "Cannot run Python dispatcher: spawn python3 ENOENT\\n" >&2\nexit 1',
  );
  assert.notEqual(res.status, 0);
  assert.match(`${res.stdout}${res.stderr}`, /leftover process|attempted to run Python/u);
});
