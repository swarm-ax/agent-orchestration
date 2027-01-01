import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { pythonRegex } from "../../src/parity/regex.ts";
import { dispatchSliceC } from "../../src/slice-router/entry.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const ORCH = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const CLI = join(import.meta.dirname, "../../src/cli.ts");
const SAFE_BIN_DIRS = ["/usr/bin", "/bin"] as const;
export function systemBin(name: string): string {
  for (const dir of SAFE_BIN_DIRS) {
    const candidate = join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* continue */
    }
  }
  throw new Error(`System binary not found in allowlisted dirs: ${name}`);
}
export const PYTHON_SYS = (): string => systemBin("python3");
const SAMPLE_KEY = pythonRegex('"idempotency_key":\\s*"[a-f0-9]{32}"', "g");
export const NOW = "2026-12-31T10:00:00+00:00";
export const MANUAL = "version: 1\nproviders:\n  - id: manual\n";
export const CODEX = "version: 1\nproviders:\n  - id: codex\n";
export const CLAUDE = "version: 1\nproviders:\n  - id: claude\n";
export const EXPIRED_CODEX =
  "version: 1\nproviders:\n  - id: codex\n    status: exhausted\n    exhausted_until: 2026-12-20T00:00:00+00:00\n";
export const P_CODEX = ["--assets", "a.yaml", "--provider", "codex"];
export const P_AGY = ["--assets", "a.yaml", "--provider", "antigravity"];
export const P_CAP = ["--capabilities", "--assets", "a.yaml"];
export const sessionLine = (pct: number): string =>
  `{"timestamp":"${NOW}","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":${pct},"window_minutes":300,"resets_at":"2026-12-31T13:00:00Z"}}}}`;
export const agyScript =
  '#!/bin/sh\nprintf "%s|%s\\n" "$PWD" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n';

export function fixture(
  t: TestContext,
  files: Record<string, string> = {},
): { root: string; cwd: string; env: Record<string, string | undefined> } {
  const root = fs.mkdtempSync(join(tmpdir(), "ao-probe-caller-paths-"));
  t.after(() => {
    for (const rel of [
      "empty-codex",
      "empty-claude",
      "empty-codex/config.toml",
      "empty-claude/settings.json",
    ]) {
      try {
        const p = join(root, rel);
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink()) fs.chmodSync(p, st.isDirectory() ? 0o700 : 0o600);
      } catch {
        /* absent or symlink */
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const d of "work/sub work/acct home/.local/state xdg-cfg tmp bin remote/sub empty-codex empty-claude".split(
    " ",
  ))
    fs.mkdirSync(join(root, d), { recursive: true });
  fs.symlinkSync("../remote/sub", join(root, "work/jump"));
  fs.symlinkSync("sub", join(root, "work/linksub"));
  fs.symlinkSync("sub/..", join(root, "work/linkparent"));
  fs.writeFileSync(join(root, "work/file"), "regular\n", { mode: 0o600 });
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, name)), { recursive: true });
    fs.writeFileSync(join(root, name), body, { mode: 0o600 });
  }
  return {
    root,
    cwd: join(root, "work"),
    env: {
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      XDG_CONFIG_HOME: join(root, "xdg-cfg"),
      XDG_STATE_HOME: join(root, "home/.local/state"),
      CODEX_HOME: join(root, "empty-codex"),
      CLAUDE_CONFIG_DIR: join(root, "empty-claude"),
      PATH: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
      AO_ENGINE: "ts",
      AO_HOST_ID: "fixture",
      AO_LEDGER_CACHE: "0",
      AO_NATIVE: "0",
      AO_OFFLINE: "1",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
      T3CODE_THREAD_ID: "fixture",
    },
  };
}
export type Fixture = ReturnType<typeof fixture>;
const clean = (body: string, { root }: Fixture): string => body.replaceAll(root, "<box>");

function walk(dir: string, prefix = "", out: string[] = []): string[] {
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
      out.push(name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) walk(join(dir, ent.name), name, out);
    }
  } catch {
    /* EACCES / ENOENT */
  }
  return out;
}

function readNode(path: string, name: string, f: Fixture): string {
  const stat = fs.lstatSync(path);
  if (stat.isSymbolicLink()) return clean(fs.readlinkSync(path), f);
  if (!stat.isFile()) return "<dir>";
  if (name.endsWith(".sqlite")) return "<lock>";
  try {
    return clean(
      fs.readFileSync(path, "utf8").replace(SAMPLE_KEY, '"idempotency_key": "<key>"'),
      f,
    );
  } catch {
    return "<unreadable>";
  }
}

export const tree = (
  f: Fixture,
  ignoreCapLock = false,
): readonly (readonly [string, number, string])[] =>
  walk(f.root)
    .sort()
    .filter((n) => !(ignoreCapLock && n.endsWith(".yaml.lock.sqlite")))
    .map((n) => [n, fs.lstatSync(join(f.root, n)).mode & 0o777, readNode(join(f.root, n), n, f)]);

const markers = (f: Fixture): string[] => {
  const dir = join(f.root, "home/.local/state/agent-orchestration/engine-calls");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

export const native = (
  f: Fixture,
  argv: string[],
  assets: unknown = {},
): ReturnType<typeof dispatchSliceC> =>
  dispatchSliceC("probe", [...argv, "--now", NOW], {
    cwd: f.cwd,
    route: { nativeAvailable: false, nodeAvailable: true, env: f.env, assets },
  });

function spawnProbe(
  f: Fixture,
  bin: string,
  args: string[],
  env: Record<string, string | undefined>,
) {
  const r = spawnSync(bin, args, {
    cwd: f.cwd,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  return r;
}

export function oracle(
  f: Fixture,
  argv: string[],
  exitCode?: number,
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnProbe(
    f,
    systemBin("python3"),
    ["-I", "-B", ORCH, "probe", ...argv, "--now", NOW],
    {
      ...f.env,
      AO_ENGINE: "python",
    },
  );
  if (exitCode !== undefined) assert.equal(r.status, exitCode, r.stderr + r.stdout);
  return r;
}

export function cli(
  f: Fixture,
  argv: string[],
  allowPython: boolean,
): { exitCode: number | null; stdout: string; stderr: string } {
  const r = spawnProbe(
    f,
    process.execPath,
    [CLI, "probe", ...argv, "--now", NOW],
    allowPython ? f.env : { ...f.env, AO_ALLOW_PYTHON: "0" },
  );
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
}

function sameRun(
  got: { exitCode: number | null; stdout: string; stderr: string },
  expected: { status: number | null; stdout: string; stderr: string },
  f: Fixture,
  py: Fixture,
  ignoreCapLock = false,
) {
  assert.deepEqual(
    [got.exitCode, clean(got.stdout, f), clean(got.stderr, f)],
    [expected.status, clean(expected.stdout, py), clean(expected.stderr, py)],
  );
  assert.deepEqual(tree(f, ignoreCapLock), tree(py, ignoreCapLock));
}

export type EqMode =
  | "default"
  | "noVeto"
  | "fallback"
  | "capFallback"
  | "deferCwdVeto"
  | "deferCwdFallback";
export function compareEquivalence(
  setup: () => Fixture,
  argv: string[],
  exitCode: number,
  mode: EqMode = "default",
): {
  ts: Fixture;
  slice: ReturnType<typeof native>;
  vetoBox: Fixture | undefined;
  fallbackBox: Fixture | undefined;
} {
  const ignoreCapLock = mode === "capFallback";
  const deferCwd = mode === "deferCwdVeto" || mode === "deferCwdFallback";
  const py = setup();
  const expected = oracle(py, argv, exitCode);
  const ts = setup();
  const slice = native(ts, argv);
  if (deferCwd) assert.deepEqual(slice, { status: "defer", reason: "live probe cwd" });
  else {
    assert.equal(slice.status, "handled", JSON.stringify(slice));
    sameRun(slice, expected, ts, py, ignoreCapLock);
  }
  const verifyCli = (allowPython: boolean) => {
    const f = setup();
    sameRun(cli(f, argv, allowPython), expected, f, py, ignoreCapLock);
    assert.deepEqual(markers(f), []);
    return f;
  };
  return {
    ts,
    slice,
    vetoBox: mode === "noVeto" || mode === "deferCwdFallback" ? undefined : verifyCli(false),
    fallbackBox:
      mode === "fallback" || mode === "capFallback" || mode === "deferCwdFallback"
        ? verifyCli(true)
        : undefined,
  };
}

export function assertCleanBaseDefer(
  setup: () => Fixture,
  argv: string[],
  expectedReason: string,
  expectedPyRc: number,
  mode: "full" | "sliceOnly" | "agy" = "full",
): void {
  const ts = setup();
  const before = tree(ts);
  assert.deepEqual(native(ts, argv), { status: "defer", reason: expectedReason });
  assert.deepEqual(tree(ts), before);
  assert.deepEqual(markers(ts), []);
  if (mode === "sliceOnly") return;
  const py = setup();
  const pyOut = oracle(py, argv, expectedPyRc);
  const veto = setup();
  const c0 = cli(veto, argv, false);
  assert.equal(c0.exitCode, 1, c0.stdout + c0.stderr);
  assert.equal(c0.stdout, "");
  assert.ok(c0.stderr.includes("not ported to the engine"), c0.stderr);
  assert.deepEqual(tree(veto), before);
  if (mode === "agy") assert.equal(fs.existsSync(join(veto.cwd, "agy-calls")), false);
  const fb = setup();
  sameRun(cli(fb, argv, true), pyOut, fb, py);
  assert.deepEqual(markers(fb), []);
}

export function assertHandlerFailedDivergence(
  setup: () => Fixture,
  argv: string[],
  pyRc: number,
  checkFiles?: (f: Fixture, isPyOrFb: boolean) => void,
): void {
  const py = setup();
  const pyOut = oracle(py, argv, pyRc);
  checkFiles?.(py, true);
  const ts = setup();
  const res = native(ts, argv);
  assert.equal(res.status, "defer");
  assert.ok(res.reason.startsWith("handler failed:"), res.reason);
  checkFiles?.(ts, false);
  const veto = setup();
  const c0 = cli(veto, argv, false);
  assert.equal(c0.exitCode, 1);
  assert.ok(c0.stderr.includes("handler failed:"));
  assert.deepEqual(markers(veto), []);
  checkFiles?.(veto, false);
  const fb = setup();
  const c1 = cli(fb, argv, true);
  assert.deepEqual([c1.exitCode, clean(c1.stdout, fb)], [pyOut.status, clean(pyOut.stdout, py)]);
  assert.ok(c1.stderr.includes("TypeScript engine failed on probe"));
  assert.equal(markers(fb).length, 1);
  checkFiles?.(fb, true);
}
