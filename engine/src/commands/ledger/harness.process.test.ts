import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { comparable, putFile } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runLedgerMutation, type LedgerMutationEnv } from "./entry.ts";

export const guardedMutation: typeof runLedgerMutation = (command, argv, input) =>
  guardDefer([command, ...argv], () => runLedgerMutation(command, argv, input));

export const rx = (source: TemplateStringsArray): RegExp => pythonRegex(source.raw.join(""));

// Differential parity: every handled case replays the same sandbox twice at the same path, once
// with the real orch.py and once with the TS port, and compares the exit code, stdout, stderr and
// the whole tree (type, mode, bytes) afterwards. Random idempotency keys and newly generated
// host identities are normalized after checking their shape. `defer` cases must leave the sandbox byte for byte intact.
export const root = new URL("../../../../", import.meta.url).pathname;
export const oracle = process.env.ORCH_BIN ?? "";
export const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
export const skillVersion =
  pythonRegex(String.raw`^ {2}version: "([0-9]+\.[0-9]+\.[0-9]+)"`, "m").exec(
    readFileSync(join(root, "skills/agent-orchestration/SKILL.md"), "utf8"),
  )?.[1] ?? "unknown";
export const ASSETS = "AGENT_ORCHESTRATION_ASSETS";
export const HOST = "0123456789abcdef0123456789abcdef\n";
export const root0 = typeof process.getuid === "function" && process.getuid() === 0;

export type Box = { base: string; home: string; work: string; assets: string };
export type Run = string[];
export type Case = {
  name: string;
  runs: (Run | ((box: Box) => Run))[];
  /** Files below the assets directory (`ledger.jsonl`, `ledger.jsonl.write.lock.sqlite`, ...). */
  home?: Record<string, string>;
  /** Files below the working directory. */
  work?: Record<string, string>;
  /** Host identity file content; `false` leaves it out. */
  state?: string | false;
  env?: (box: Box) => Record<string, string>;
  unset?: string[];
  assetsAt?: string;
  setup?: (box: Box) => void;
  /** The port must hand over (and leave every file alone) instead of handling the run. */
  defers?: boolean;
  skip?: boolean;
  /** What the ledger must contain afterwards, so a case cannot pass by writing nothing. */
  has?: RegExp;
};
export type Outcome = { code: number | null; stdout: string; stderr: string };

export type Over = Record<string, string | null>;
export const FIELDS: Over = {
  event: "select",
  repo: "r",
  complexity: "trivial",
  risk: "low",
  provider: "openai",
  model: "gpt",
  effort: "low",
  now: "2026-01-01T00:00:00+00:00",
};
export const COMPLETE: Over = {
  event: null,
  complexity: "hard",
  risk: "high",
  provider: "claude",
  model: "opus",
  effort: "high",
  outcome: "ok",
  now: "2026-01-01T00:05:00+00:00",
};
/** `log` flags from the defaults above; `null` drops a flag, `extra` follows as given. */
export const args = (over: Over, ...extra: string[]): Run => [
  "log",
  ...Object.entries({ ...FIELDS, ...over }).flatMap(([name, value]) =>
    value === null ? [] : [`--${name}`, value],
  ),
  ...extra,
];
/** A select, then a complete, by a reviewer (no checkout is consulted). */
export const sel = (over: Over = {}, ...extra: string[]): Run =>
  args({ role: "reviewer", ...over }, ...extra);
export const fin = (over: Over = {}, ...extra: string[]): Run =>
  args({ ...COMPLETE, role: "reviewer", ...over }, ...extra);
export const c = (
  name: string,
  runs: (Run | ((box: Box) => Run))[],
  extra: Partial<Case> = {},
): Case => ({
  name,
  runs,
  ...extra,
});
export const d = (
  name: string,
  runs: (Run | ((box: Box) => Run))[],
  extra: Partial<Case> = {},
): Case => c(name, runs, { ...extra, defers: true });
export const ledgerRow = JSON.stringify({
  ts: "2025-01-01T00:00:00+00:00",
  event: "select",
  repo: "r",
});

const FIXED_DATE = "2026-01-01T00:00:00+00:00";
/** `git commit` would start a detached `git maintenance run --auto` that races the tree comparison. */
export const GIT_ENV: Record<string, string | undefined> = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
};
export function git(box: Box, ...params: string[]): void {
  execFileSync("git", params, { cwd: box.work, stdio: "ignore", env: GIT_ENV });
}
export const checkout = (box: Box): void => {
  writeFileSync(join(box.work, "a.txt"), "a\n");
  git(box, "init", "-q", "-b", "main");
  git(box, "add", "a.txt");
  git(box, "commit", "-q", "-m", "one");
};
const lay = (dir: string, files: Record<string, string>): void => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    putFile(join(dir, name), content);
  }
};
export const fifo = (path: string): void => void execFileSync("mkfifo", [path]);
export const link = (box: Box, name: string, target: string): void =>
  symlinkSync(target, join(box.home, name));

export function reset(base: string): void {
  try {
    chmodSync(join(base, "home"), 0o755);
  } catch {
    // The directory is absent or already writable.
  }
  rmSync(base, { recursive: true, force: true });
}

export function build(spec: Case, base: string): Box {
  reset(base);
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  const box = { base, home, work, assets: join(home, spec.assetsAt ?? "assets.yaml") };
  lay(home, spec.home ?? {});
  lay(work, spec.work ?? {});
  if (spec.state !== false) {
    const state = join(home, ".local/state/agent-orchestration");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "host-id"), spec.state ?? HOST, { mode: 0o600 });
  }
  spec.setup?.(box);
  return box;
}

function environment(spec: Case, box: Box): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.home,
    LANG: "C.UTF-8",
    [ASSETS]: box.assets,
    ...spec.env?.(box),
  };
  for (const name of spec.unset ?? []) delete env[name];
  return env;
}

const gitIndex = (name: string): boolean =>
  name.endsWith(".git/index") || rx`\.git/worktrees/[^/]+/index\Z`.test(name);

export function tree(dir: string, bodyOf = comparable): Record<string, string> {
  const found: Record<string, string> = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (info.isFile() && gitIndex(name)) found[name] = `file ${mode} (stat data)`;
    else if (info.isFile())
      found[name] =
        `file ${mode} ${info.mode & 0o444 ? bodyOf(path, readFileSync(path).toString("latin1")) : "(unreadable)"}`;
    else found[name] = `special ${mode}`;
  };
  visit(dir, ".");
  return found;
}

const KEY = '"idempotency_key":"';
export function normalize(files: Record<string, string>): Record<string, string> {
  const keys: string[] = [];
  const mask = (text: string): string => {
    const [head = "", ...rest] = text.split(KEY);
    return (
      head +
      rest
        .map((part) => {
          const key = part.slice(0, 32);
          assert.match(key, rx`^[0-9a-f]{32}\Z`);
          keys.push(key);
          return `${KEY}<key>${part.slice(32)}`;
        })
        .join("")
    );
  };
  const out = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, mask(text)]));
  assert.equal(new Set(keys).size, keys.length, "idempotency keys must be unique");
  return out;
}

function normalizeFreshHost(files: Record<string, string>): Record<string, string> {
  const path = "home/.local/state/agent-orchestration/host-id";
  const contents = files[path];
  if (contents === undefined) return files;
  const id = rx`^file 600 ([0-9a-f]{32})\n\Z`.exec(contents)?.[1];
  assert.ok(id !== undefined, "a fresh host id is a private UUID without hyphens");
  return Object.fromEntries(
    Object.entries(files).map(([name, body]) => [name, body.replaceAll(id, "<host>")]),
  );
}

export function ledgerText(files: Record<string, string>): string {
  return (files["home/ledger.jsonl"] ?? "").replace(rx`^file [0-7]+ `, "");
}

function descriptors(): number {
  return readdirSync("/proc/self/fd").length;
}

export function play(
  spec: Case,
  base: string,
  port: boolean,
  options: { python?: () => typeof orch; snapshot?: typeof tree } = {},
): { results: Outcome[]; files: ReturnType<typeof tree> } {
  const box = build(spec, base);
  const env = environment(spec, box);
  const results: Outcome[] = [];
  for (const next of spec.runs) {
    const run = typeof next === "function" ? next(box) : next;
    if (!port) {
      const { file, lead } = options.python?.() ?? orch;
      const done = spawnSync(file, [...lead, ...run], {
        cwd: box.work,
        encoding: "utf8",
        env: { ...env, _AO_HANDED_OFF: "1" },
      });
      results.push({ code: done.status, stdout: done.stdout, stderr: done.stderr });
      continue;
    }
    const [command = "", ...argv] = run;
    // The port gets the variable's text as the router does: a case may spell it with `..` or `/`.
    const assetsPath = env[ASSETS] ?? box.assets;
    const input: LedgerMutationEnv = { cwd: box.work, assetsPath, env, skillVersion };
    const before = descriptors();
    const result = guardDefer(run, () => runLedgerMutation(command, argv, input));
    assert.equal(descriptors(), before, "no descriptor may leak");
    results.push(
      result.status === "handled"
        ? { code: result.exitCode, stdout: result.stdout, stderr: result.stderr }
        : { code: null, stdout: "defer", stderr: result.reason },
    );
  }
  return { results, files: (options.snapshot ?? tree)(base) };
}

/** Plays each case twice (Python oracle, TS port) and compares; `defers` cases must not write. */
export async function runCases(cases: readonly Case[]): Promise<void> {
  for (const spec of cases) {
    await test(spec.name, () => {
      if (spec.skip === true) return; // permission bits do not bind root
      const base = mkdtempSync(join(tmpdir(), "ledger-mut-"));
      const box = join(base, "box");
      try {
        const port = play(spec, box, true);
        if (spec.defers === true) {
          assert.ok(
            port.results.every((outcome) => outcome.stdout === "defer"),
            JSON.stringify(port.results),
          );
          const untouched = build(spec, box);
          assert.deepEqual(tree(box), port.files, "a defer must not write");
          assert.equal(untouched.base, box);
          return;
        }
        const python = play(spec, box, false);
        assert.deepEqual(port.results, python.results);
        const snapshot = (outcome: typeof port): Record<string, string> =>
          normalize(spec.state === false ? normalizeFreshHost(outcome.files) : outcome.files);
        assert.deepEqual(snapshot(port), snapshot(python));
        if (spec.has !== undefined) assert.match(ledgerText(python.files), spec.has);
      } finally {
        reset(box);
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
}

type CliCase = {
  mode?: { dir: string; bits: number };
  pythonExit?: number;
};

/** Replay one CLI call through Node (or the compiled CLI) and the Python oracle in the same sandbox. */
export async function checkCli(spec: Case, { mode, pythonExit }: CliCase = {}): Promise<void> {
  const binary = process.env.AO_TEST_NATIVE_BIN;
  await test(`native-safe: ${spec.name}`, { skip: mode !== undefined && root0 }, () => {
    const argv = spec.runs[0];
    assert.ok(Array.isArray(argv));
    const base = mkdtempSync(join(tmpdir(), "native-safe-"));
    const fixture = join(base, "box");
    const skill = join(base, "skill");
    const stub = join(skill, "scripts", "orch.py");
    const bin = join(base, "bin");
    const passed = join(base, "python-args");
    const state = join(base, "state");
    for (const dir of [state, bin, dirname(stub)]) mkdirSync(dir, { recursive: true });
    copyFileSync(join(root, "skills/agent-orchestration/SKILL.md"), join(skill, "SKILL.md"));
    writeFileSync(
      stub,
      "import json, os, sys\nwith open(os.environ['PASSED'], 'w') as out:\n    json.dump(sys.argv[1:], out)\nsys.exit(97)\n",
    );
    // Node uses bridge.py for CLI handoffs. Capture the arguments at that entry point as well.
    writeFileSync(
      join(bin, "python3"),
      '#!/bin/sh\nif [ "$3" = --cli ]; then shift 3; set -- -I "$AO_PYTHON_CLI" "$@"; fi\nexec "$REAL_PYTHON" "$@"\n',
      { mode: 0o755 },
    );
    const python = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
    const run = (file: string, lead: string[], useStub: boolean) => {
      const box = build(spec, fixture);
      const before = tree(fixture);
      const dir = mode === undefined ? undefined : join(box.home, mode.dir);
      const original = dir === undefined ? undefined : lstatSync(dir).mode & 0o777;
      if (dir !== undefined && mode !== undefined) chmodSync(dir, mode.bits);
      try {
        const result = spawnSync(file, [...lead, ...argv], {
          cwd: box.work,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...environment(spec, box),
            PATH: useStub ? `${bin}:${process.env.PATH ?? ""}` : process.env.PATH,
            REAL_PYTHON: python,
            AO_ENGINE: useStub ? "ts" : "python",
            AO_PYTHON_CLI: useStub ? stub : undefined,
            _AO_HANDED_OFF: useStub ? undefined : "1",
            XDG_STATE_HOME: state,
            AO_HOST_ID: HOST.trim(),
            PASSED: passed,
          },
        });
        assert.ifError(result.error);
        return {
          result: { code: result.status, stdout: result.stdout, stderr: result.stderr },
          before,
        };
      } finally {
        if (dir !== undefined && original !== undefined) chmodSync(dir, original);
      }
    };
    try {
      const { result, before } = run(
        binary ?? process.execPath,
        binary === undefined ? [new URL("../../cli.ts", import.meta.url).pathname] : [],
        true,
      );
      const files = tree(fixture);
      if (spec.defers === true)
        assert.deepEqual(files, before, "the CLI must defer before writing");
      const calls = join(state, "agent-orchestration", "engine-calls");
      assert.deepEqual(existsSync(calls) ? readdirSync(calls) : [], [], JSON.stringify(result));
      if (spec.defers === true) {
        assert.deepEqual(result, { code: 97, stdout: "", stderr: "" });
        assert.deepEqual(JSON.parse(readFileSync(passed, "utf8")), argv);
      } else {
        assert.equal(existsSync(passed), false, JSON.stringify(result));
      }
      if (spec.defers !== true || pythonExit !== undefined) {
        const expected = run(orch.file, orch.lead, false).result;
        if (pythonExit !== undefined)
          assert.equal(expected.code, pythonExit, JSON.stringify(expected));
        if (spec.defers !== true) {
          assert.deepEqual(result, expected);
          assert.deepEqual(normalize(files), normalize(tree(fixture)));
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
