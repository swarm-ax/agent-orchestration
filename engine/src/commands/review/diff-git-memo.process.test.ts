import assert from "node:assert/strict";
import childProcess, {
  type ExecFileSyncOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const FLAGS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--list-cmds",
]);

const READ_ONLY_SUBCOMMANDS = new Set([
  "cat-file",
  "diff",
  "diff-tree",
  "for-each-ref",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "patch-id",
  "rev-list",
  "rev-parse",
  "show-ref",
  "status",
  "symbolic-ref",
]);

const CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const CONFIG_WRITE_FLAGS = new Set([
  "--add",
  "--edit",
  "-e",
  "--remove-section",
  "--rename-section",
  "--replace-all",
  "--unset",
  "--unset-all",
]);

const REMOTE_READ_SUBS = new Set(["get-url", "show"]);

function resolvePathSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function findGitSubcommand(
  args: readonly string[],
  baseCwd: string,
): { subIndex: number; effectiveCwd: string } {
  let effectiveCwd = baseCwd;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "-C") {
      const next = args[i + 1];
      if (next === undefined) return { subIndex: -1, effectiveCwd: resolvePathSafe(effectiveCwd) };
      effectiveCwd = resolve(effectiveCwd, next);
      i += 1;
      continue;
    }
    if (FLAGS_WITH_VALUE.has(token)) {
      i += 1;
      continue;
    }
    if (!token.startsWith("-")) return { subIndex: i, effectiveCwd: resolvePathSafe(effectiveCwd) };
  }
  return { subIndex: -1, effectiveCwd: resolvePathSafe(effectiveCwd) };
}

function classifySubcommand(
  sub: string,
  rest: readonly string[],
): { readOnly: boolean; allowInput: boolean } {
  if (READ_ONLY_SUBCOMMANDS.has(sub)) {
    return { readOnly: true, allowInput: sub === "patch-id" || sub === "cat-file" };
  }
  if (sub === "config") {
    const hasRead = rest.some((flag) => CONFIG_READ_FLAGS.has(flag));
    const hasWrite = rest.some((flag) => CONFIG_WRITE_FLAGS.has(flag));
    return { readOnly: hasRead && !hasWrite, allowInput: false };
  }
  if (sub === "remote") {
    const ok =
      rest.length === 0 ||
      (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) ||
      (rest[0] !== undefined && REMOTE_READ_SUBS.has(rest[0]));
    return { readOnly: ok, allowInput: false };
  }
  if (sub === "replace") {
    return {
      readOnly: rest.length === 1 && (rest[0] === "-l" || rest[0] === "--list"),
      allowInput: false,
    };
  }
  if (sub === "submodule") {
    return { readOnly: rest[0] === "status", allowInput: false };
  }
  return { readOnly: false, allowInput: false };
}

export function inspectGitCommand(
  args: readonly string[],
  baseCwd: string,
): { readOnly: boolean; effectiveCwd: string; allowInput: boolean } {
  const { subIndex, effectiveCwd } = findGitSubcommand(args, baseCwd);
  if (subIndex < 0) return { readOnly: false, effectiveCwd, allowInput: false };
  const sub = args[subIndex] ?? "";
  return { effectiveCwd, ...classifySubcommand(sub, args.slice(subIndex + 1)) };
}

function insideRepo(cwd: string, repoRoot: string): boolean {
  return cwd === repoRoot || cwd.startsWith(`${repoRoot}/`);
}

function gitEnvKey(env: NodeJS.ProcessEnv | undefined): [string, string][] {
  const source = env ?? process.env;
  return Object.entries(source)
    .filter(([key, value]) => key.startsWith("GIT_") && value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as [string, string][];
}

function clonePayload<T>(value: T): T {
  return Buffer.isBuffer(value) ? (Buffer.from(value) as T) : value;
}

function cloneSpawnResult<T>(res: SpawnSyncReturns<T>): SpawnSyncReturns<T> {
  const stdout = clonePayload(res.stdout);
  const stderr = clonePayload(res.stderr);
  return {
    ...res,
    stdout,
    stderr,
    output: res.output.map((entry) =>
      entry === null ? null : clonePayload(entry),
    ) as (T | null)[],
  };
}

function isEmptyInput(input: SpawnSyncOptions["input"]): boolean {
  if (input === undefined || input === "") return true;
  if (Buffer.isBuffer(input)) return input.length === 0;
  if (ArrayBuffer.isView(input)) return input.byteLength === 0;
  return false;
}

function inputKey(input: SpawnSyncOptions["input"]): string | null | undefined {
  if (isEmptyInput(input)) return null;
  if (typeof input === "string") return input;
  if (Buffer.isBuffer(input)) return input.toString("base64");
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("base64");
  }
  return undefined;
}

function canCacheSpawnOptions(opts: SpawnSyncOptions | undefined, allowInput: boolean): boolean {
  if (opts === undefined) return true;
  if (opts.shell === true) return false;
  if (!isEmptyInput(opts.input) && (!allowInput || inputKey(opts.input) === undefined))
    return false;
  if (opts.stdio !== undefined && opts.stdio !== "pipe") {
    if (!Array.isArray(opts.stdio)) return false;
    if (opts.stdio[1] !== "pipe" || opts.stdio[2] !== "pipe") return false;
  }
  return true;
}

function canCacheExecOptions(opts: ExecFileSyncOptions | undefined, allowInput: boolean): boolean {
  if (opts === undefined) return true;
  if (opts.shell === true) return false;
  if (!isEmptyInput(opts.input) && (!allowInput || inputKey(opts.input) === undefined))
    return false;
  if (opts.stdio !== undefined && opts.stdio !== "pipe") return false;
  return true;
}

function cwdOf(cwd: string | URL | undefined): string {
  if (cwd === undefined) return process.cwd();
  return typeof cwd === "string" ? cwd : cwd.pathname;
}

export interface GitMemoHandle {
  readonly stats: { hits: number; misses: number; invalidations: number };
  readonly restore: () => void;
}

export function installImmutableGitMemo(repoRoot: string): GitMemoHandle {
  const root = resolvePathSafe(repoRoot);
  const realSpawnSync = childProcess.spawnSync;
  const realExecFileSync = childProcess.execFileSync;
  const spawnCache = new Map<string, SpawnSyncReturns<string | Buffer>>();
  const execCache = new Map<string, string | Buffer>();
  const stats = { hits: 0, misses: 0, invalidations: 0 };

  const invalidate = (): void => {
    spawnCache.clear();
    execCache.clear();
    stats.invalidations += 1;
  };

  const wrappedSpawnSync = function wrappedSpawnSync(
    command: string,
    args?: readonly string[] | SpawnSyncOptions,
    options?: SpawnSyncOptions,
  ): SpawnSyncReturns<string | Buffer> {
    const argList = Array.isArray(args) ? (args as readonly string[]) : undefined;
    const opts = Array.isArray(args) ? options : (args as SpawnSyncOptions | undefined);
    if (command !== "git" || argList === undefined) {
      return realSpawnSync(command, argList ?? [], opts);
    }
    const { readOnly, effectiveCwd, allowInput } = inspectGitCommand(argList, cwdOf(opts?.cwd));
    if (!insideRepo(effectiveCwd, root)) {
      return realSpawnSync(command, argList, opts);
    }
    if (!readOnly) {
      invalidate();
      return realSpawnSync(command, argList, opts);
    }
    if (!canCacheSpawnOptions(opts, allowInput)) {
      return realSpawnSync(command, argList, opts);
    }
    const key = JSON.stringify({
      args: argList,
      cwd: effectiveCwd,
      encoding: opts?.encoding ?? null,
      input: inputKey(opts?.input),
      gitEnv: gitEnvKey(opts?.env),
    });
    const hit = spawnCache.get(key);
    if (hit !== undefined) {
      stats.hits += 1;
      return cloneSpawnResult(hit);
    }
    stats.misses += 1;
    const res = realSpawnSync(command, argList, opts);
    if (res.error === undefined) spawnCache.set(key, cloneSpawnResult(res));
    return res;
  };

  const wrappedExecFileSync = function wrappedExecFileSync(
    file: string,
    args?: readonly string[] | ExecFileSyncOptions,
    options?: ExecFileSyncOptions,
  ): string | Buffer {
    const argList = Array.isArray(args) ? (args as readonly string[]) : undefined;
    const opts = Array.isArray(args) ? options : (args as ExecFileSyncOptions | undefined);
    if (file !== "git" || argList === undefined) {
      return realExecFileSync(file, argList ?? [], opts);
    }
    const { readOnly, effectiveCwd, allowInput } = inspectGitCommand(argList, cwdOf(opts?.cwd));
    if (!insideRepo(effectiveCwd, root)) {
      return realExecFileSync(file, argList, opts);
    }
    if (!readOnly) {
      invalidate();
      return realExecFileSync(file, argList, opts);
    }
    if (!canCacheExecOptions(opts, allowInput)) {
      return realExecFileSync(file, argList, opts);
    }
    const key = JSON.stringify({
      args: argList,
      cwd: effectiveCwd,
      encoding: opts?.encoding ?? null,
      input: inputKey(opts?.input),
      gitEnv: gitEnvKey(opts?.env),
    });
    const hit = execCache.get(key);
    if (hit !== undefined) {
      stats.hits += 1;
      return clonePayload(hit);
    }
    stats.misses += 1;
    const out = realExecFileSync(file, argList, opts);
    execCache.set(key, clonePayload(out));
    return out;
  };

  childProcess.spawnSync = wrappedSpawnSync as typeof childProcess.spawnSync;
  childProcess.execFileSync = wrappedExecFileSync as typeof childProcess.execFileSync;
  syncBuiltinESMExports();

  return {
    stats,
    restore: () => {
      childProcess.spawnSync = realSpawnSync;
      childProcess.execFileSync = realExecFileSync;
      syncBuiltinESMExports();
    },
  };
}

export function pythonGitMemoSnippet(repoRoot: string): string {
  const root = resolvePathSafe(repoRoot);
  return `
import subprocess as _sp
_MEMO_ROOT = ${JSON.stringify(root)}
_REAL_RUN = _sp.run
_GIT_CACHE = {}
_VAL_FLAGS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--list-cmds"}
_RO_SUBS = {"cat-file", "diff", "diff-tree", "for-each-ref", "log", "ls-files", "ls-tree", "merge-base", "patch-id", "rev-list", "rev-parse", "show-ref", "status", "symbolic-ref"}
_CFG_READ = {"--get", "--get-all", "--get-regexp", "--list", "-l"}
_CFG_WRITE = {"--add", "--edit", "-e", "--remove-section", "--rename-section", "--replace-all", "--unset", "--unset-all"}

def _inspect_git(args, base_cwd):
    eff = base_cwd
    i = 1
    sub_idx = -1
    while i < len(args):
        tok = args[i]
        if tok == "-C":
            if i + 1 >= len(args):
                return False, os.path.realpath(eff), False
            eff = os.path.join(eff, args[i + 1])
            i += 2
            continue
        if tok in _VAL_FLAGS:
            i += 2
            continue
        if tok.startswith("-"):
            i += 1
            continue
        sub_idx = i
        break
    eff = os.path.realpath(eff)
    if sub_idx < 0:
        return False, eff, False
    sub = args[sub_idx]
    if sub in _RO_SUBS:
        return True, eff, sub in {"patch-id", "cat-file"}
    rest = args[sub_idx + 1:]
    if sub == "config":
        return (any(a in _CFG_READ for a in rest) and not any(a in _CFG_WRITE for a in rest)), eff, False
    if sub == "remote":
        ok = (len(rest) == 0 or (len(rest) == 1 and rest[0] in {"-v", "--verbose"}) or (len(rest) > 0 and rest[0] in {"get-url", "show"}))
        return ok, eff, False
    if sub == "replace":
        return (len(rest) == 1 and rest[0] in {"-l", "--list"}), eff, False
    if sub == "submodule":
        return (len(rest) >= 1 and rest[0] == "status"), eff, False
    return False, eff, False

def _memo_run(args, *p, **kw):
    if p or not isinstance(args, (list, tuple)) or len(args) < 2 or args[0] != "git":
        return _REAL_RUN(args, *p, **kw)
    if kw.get("shell") or kw.get("stdin") not in (None, _sp.DEVNULL):
        return _REAL_RUN(args, *p, **kw)
    base_cwd = os.fspath(kw["cwd"]) if kw.get("cwd") is not None else os.getcwd()
    ro, eff, allow_input = _inspect_git(args, base_cwd)
    if eff != _MEMO_ROOT and not eff.startswith(_MEMO_ROOT + "/"):
        return _REAL_RUN(args, *p, **kw)
    if not ro:
        _GIT_CACHE.clear()
        return _REAL_RUN(args, *p, **kw)
    inp = kw.get("input")
    empty_inp = inp is None or inp == "" or inp == b""
    if not empty_inp and (not allow_input or not isinstance(inp, (str, bytes))):
        return _REAL_RUN(args, *p, **kw)
    if not (kw.get("capture_output") or kw.get("stdout") == _sp.PIPE):
        return _REAL_RUN(args, *p, **kw)
    env_src = kw.get("env") if kw.get("env") is not None else os.environ
    git_env = tuple(sorted((k, v) for k, v in env_src.items() if k.startswith("GIT_")))
    inp_key = None if empty_inp else inp
    key = (tuple(args), eff, bool(kw.get("text") or kw.get("universal_newlines")), kw.get("encoding"), kw.get("errors"), bool(kw.get("capture_output")), kw.get("stdout"), kw.get("stderr"), inp_key, git_env)
    hit = _GIT_CACHE.get(key)
    if hit is None:
        call_kw = dict(kw)
        call_kw["check"] = False
        res = _REAL_RUN(args, **call_kw)
        hit = (res.returncode, res.stdout, res.stderr)
        _GIT_CACHE[key] = hit
    rc, out, err = hit
    if kw.get("check") and rc != 0:
        raise _sp.CalledProcessError(rc, args, output=out, stderr=err)
    return _sp.CompletedProcess(args, rc, out, err)

_sp.run = _memo_run
`;
}

if (import.meta.main) {
  void test("immutable git memo caches read-only queries, clones buffers, and invalidates on write", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-git-memo-")));
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    try {
      assert.equal(
        childProcess.spawnSync("git", ["init", "-b", "main"], { cwd: dir, env }).status,
        0,
      );
      writeFileSync(join(dir, "a.txt"), "v1\n");
      assert.equal(childProcess.spawnSync("git", ["add", "."], { cwd: dir, env }).status, 0);
      assert.equal(
        childProcess.spawnSync("git", ["commit", "-m", "c1"], { cwd: dir, env }).status,
        0,
      );

      assert.equal(inspectGitCommand(["-C", dir, "rev-parse", "HEAD"], tmpdir()).readOnly, true);
      assert.equal(
        inspectGitCommand(["-C", dir, "config", "--get", "user.name"], tmpdir()).readOnly,
        true,
      );
      assert.equal(
        inspectGitCommand(["-C", dir, "config", "user.name", "x"], tmpdir()).readOnly,
        false,
      );
      assert.equal(inspectGitCommand(["replace", "-l"], dir).readOnly, true);
      assert.equal(inspectGitCommand(["replace", "-d", "abc"], dir).readOnly, false);
      assert.equal(inspectGitCommand(["submodule", "status"], dir).readOnly, true);
      assert.equal(inspectGitCommand(["submodule", "update"], dir).readOnly, false);
      assert.equal(inspectGitCommand(["patch-id", "--verbatim"], dir).allowInput, true);
      assert.equal(inspectGitCommand(["commit", "-m", "x"], dir).readOnly, false);

      const memo = installImmutableGitMemo(dir);
      try {
        const first = childProcess.spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, env });
        const second = childProcess.spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, env });
        assert.equal(first.status, 0);
        assert.deepEqual(second.stdout, first.stdout);
        assert.equal(memo.stats.misses, 1);
        assert.equal(memo.stats.hits, 1);

        first.stdout[0] = 0;
        const third = childProcess.spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, env });
        assert.notEqual(third.stdout[0], 0);
        assert.equal(memo.stats.hits, 2);

        writeFileSync(join(dir, "a.txt"), "v2\n");
        childProcess.spawnSync("git", ["add", "."], { cwd: dir, env });
        childProcess.spawnSync("git", ["commit", "-m", "c2"], { cwd: dir, env });
        assert.ok(memo.stats.invalidations >= 2);
        const afterCommit = childProcess.spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: dir,
          env,
          encoding: "utf8",
        });
        assert.notEqual(afterCommit.stdout.trim(), third.stdout.toString("utf8").trim());
      } finally {
        memo.restore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
