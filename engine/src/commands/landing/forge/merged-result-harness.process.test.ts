// The F17 differential's fixtures, operations and Python oracle: real repositories and fake gits on
// PATH, sh checks with every output and exit shape, and `_merged_result_check` run per operation
// with that operation's cwd, environment and deadline.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { spawnExec } from "../../../core/git-node.ts";
import { Defer } from "../../review/report-text.ts";
import {
  LandingInvariant,
  mergedResultCheck,
  nodeRunCheck,
  nodeTempTree,
  probeGh,
} from "./entry.ts";
import type { CheckRequest, CheckRun, MergedResultPorts } from "./entry.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
const ORACLE = String.raw`
import contextlib, io, json, os, sys, tempfile, time
sys.path.insert(0, sys.argv[1])
import orch_landing_preflight as pf
with open(sys.argv[2]) as handle:
    ops = json.load(handle)
out = open(sys.argv[3], "w")
for op in ops:
    os.chdir(op["cwd"])
    os.environ.clear()
    os.environ.update(op["env"])
    tempfile.tempdir = None
    deadline = None if op["deadline"] is None else time.monotonic() + op["deadline"]
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            record = {"result": pf._merged_result_check(op["root"], op["tip"], op["head"],
                op["command"], op["extra"], deadline=deadline)}
    except Exception as exc:
        record = {"raised": type(exc).__name__}
    record["lines"] = buf.getvalue().split("\n")[:-1]
    out.write(json.dumps(record) + "\n")
    out.flush()
`;

export type MergedOp = {
  /** The cwd relative to the side's root. */
  dir: string;
  env: Record<string, string>;
  root: string;
  tip: string;
  head: string;
  command: string[];
  extra: string[];
  /** Seconds from the operation's start, or null. */
  deadline: number | null;
};
export type PyRecord = { result?: boolean; raised?: string; lines: string[] };

/** Fake gits: what each does at its step before or instead of the real git. */
const FAKES: Record<string, string> = {
  garbage: `[ "$4" = merge-tree ] && { echo nothex; exit 0; }`,
  tree64: `[ "$4" = merge-tree ] && { printf '%064d\\n' 0 | tr 0 b; exit 0; }`,
  spaced: `[ "$4" = merge-tree ] && { out=$("$real" "$@"); rc=$?; printf '\\034 %s\\r\\n' "$out"; exit $rc; }`,
  twice: `[ "$4" = merge-tree ] && { out=$("$real" "$@"); printf '%s\\n%s\\n' "$out" "$out"; exit 0; }`,
  exit2: `[ "$4" = merge-tree ] && exit 2`,
  readfail: `[ "$4" = read-tree ] && exit 5`,
  indexfail: `[ "$4" = checkout-index ] && { echo partial >&2; exit 3; }`,
  signal: `[ "$4" = merge-tree ] && kill -TERM $$`,
  badout: `[ "$4" = merge-tree ] && printf '\\377' >&2`,
  slow: `[ "$4" = read-tree ] && sleep 3`,
};

export type Fixture = {
  root: string;
  repo: string;
  path: string;
  shas: Record<"base" | "tip" | "clean" | "conflict", string>;
  fakes: Record<string, string>;
};

/** A repository with a target tip and heads that merge cleanly, conflict or are ancestors. */
export function fixture(root: string): Fixture {
  const real = realpathSync(root);
  const repo = join(real, "repo");
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: real,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (...args: string[]): string => {
    const run = spawnSync(
      "git",
      ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
      {
        env,
        encoding: "utf8",
      },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const write = (name: string, text: string, mode = 0o644) => {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), text);
    chmodSync(join(repo, name), mode);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };
  mkdirSync(repo);
  spawnSync("git", ["init", "-q", "-b", "main", repo], { env });
  write("common.txt", "c1\nc2\n");
  const base = commit("base");
  write("a.txt", "a\n");
  write("common.txt", "tip\nc2\n");
  const tip = commit("tip");
  git("checkout", "-q", "-b", "clean", base);
  write("b.txt", "b\n");
  write("check.sh", '#!/bin/sh\ncat a.txt b.txt\nexit "${1:-0}"\n', 0o755);
  write("plain.sh", "#!/bin/sh\necho plain\n");
  write("noshebang.sh", "echo no shebang\n", 0o755);
  write("dir/inner.txt", "inner\n");
  write("bin/tool", '#!/bin/sh\necho tool "$@"\nexit 7\n', 0o755);
  const clean = commit("clean");
  git("checkout", "-q", "-b", "conflict", base);
  write("common.txt", "head\nc2\n");
  const conflict = commit("conflict");
  mkdirSync(join(real, "notrepo"));
  const which = spawnSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).stdout.trim();
  const fakes: Record<string, string> = {};
  for (const [mode, step] of Object.entries(FAKES)) {
    const dir = join(real, "fake", mode);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "git"), `#!/bin/sh\nreal=${which}\n${step}\nexec "$real" "$@"\n`);
    chmodSync(join(dir, "git"), 0o755);
    fakes[mode] = dir;
  }
  for (const [mode, text, permissions] of [
    ["noexec", `#!/bin/sh\nexec ${which} "$@"\n`, 0o644],
    ["unsure", `exec ${which} "$@"\n`, 0o755],
  ] as const) {
    const dir = join(real, "fake", mode);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "git"), text);
    chmodSync(join(dir, "git"), permissions);
    fakes[mode] = dir;
  }
  fakes["empty"] = join(real, "fake", "empty");
  mkdirSync(fakes["empty"]);
  return { root: real, repo, path: env.PATH, shas: { base, tip, clean, conflict }, fakes };
}

/** A seeded generator (mulberry32). */
export class Gen {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    const item = items[Math.floor(this.next() * items.length)];
    if (item === undefined) throw new Error("empty pick");
    return item;
  }
}

const OUTPUTS = [
  "echo ok",
  String.raw`printf 'l1\nl2\nl3\nl4\n'`,
  "printf 'no newline'",
  String.raw`printf 'crlf\r\nnext\r\n'`,
  String.raw`printf 'a\034b\035c\036d\n'`,
  String.raw`printf 'v\013f\014e\n'`,
  String.raw`printf 'ctl\001\177x\ttab\n'`,
  String.raw`printf '%0250d\n' 7`,
  String.raw`printf 'bad\377\376bytes\n'`,
  String.raw`printf '\200\201cont\n'`,
  String.raw`printf '\357\273\277bom\n'`,
  String.raw`printf 'repl\357\277\275\n'`,
  String.raw`printf 'cut\303'`,
  String.raw`printf '\342\200\224dash\n'`,
  "seq 1 3000",
  String.raw`head -c 9000 /dev/zero | tr '\000' x; echo`,
  String.raw`printf x; printf '\342\200\224%.0s' $(seq 1 3000); echo`,
  "echo err >&2",
  'echo "home=${HOME##*/} tmp=${TMPDIR##*/} idx=${GIT_INDEX_FILE-unset} x=${X-unset} y=${Y-unset} lang=${LANG-unset} path=${PATH%%:*}"',
  'test -d "$HOME" && test -d "$TMPDIR" && echo dirs',
  "pwd | sed 's|.*/||'",
  "ls",
  "cat a.txt b.txt 2>&1",
  "test -e .git; echo git=$?",
  "test -e ../index; echo index=$?",
  "mkdir -p ro/sub && touch ro/sub/f && chmod 500 ro/sub ro && echo ro",
  "chmod -R a-w . && echo locked",
  // Python's pipe: not seekable, and a FIFO to test -p.
  "test -p /dev/stdout; echo pipe=$?",
  `python3 -c "import os; os.lseek(1, 0, 1)" 2>/dev/null; echo seek=$?`,
];
const RARE_OUTPUTS = [String.raw`printf 'caf\303\251\n'`, "sleep 1 &"];
const EXITS = [
  "exit 0",
  "exit 0",
  "exit 0",
  "exit 1",
  "exit 2",
  "exit 42",
  "exit 255",
  "kill -TERM $$",
  "kill -KILL $$",
  "kill -USR1 $$",
  "true",
  "false",
];
const NAMES = ["X", "Y", "MISSING", "HOME", "GIT_INDEX_FILE", "LANG", "PATH", "TMPDIR", "TEMP"];

function script(gen: Gen): string {
  const parts: string[] = [];
  const count = gen.pick([0, 1, 1, 2, 2, 3]);
  for (let at = 0; at < count; at++)
    parts.push(gen.chance(0.012) ? gen.pick(RARE_OUTPUTS) : gen.pick(OUTPUTS));
  parts.push(gen.pick(EXITS));
  return parts.join("\n");
}

function command(gen: Gen, path: { value: string }, fixturePath: string): string[] {
  const roll = gen.next();
  if (roll < 0.8) return ["sh", "-c", script(gen)];
  if (roll < 0.86) return ["./check.sh", gen.pick(["0", "1", "3"])];
  if (roll < 0.88) return ["./plain.sh"];
  if (roll < 0.883) return ["./noshebang.sh"];
  if (roll < 0.91) return ["no-such-command-b6k"];
  if (roll < 0.93) return ["./dir"];
  if (roll < 0.95) return [""];
  if (roll < 0.97) {
    path.value = `bin:${fixturePath}`;
    return ["tool", "x y"];
  }
  return ["sh", "-c", `${script(gen)}`, "arg0", "arg 1"];
}

function temps(gen: Gen): Record<string, string> {
  const roll = gen.next();
  if (roll < 0.6) return { TMPDIR: "@/tmpbase" };
  if (roll < 0.7) return { TMPDIR: "tmpbase" };
  if (roll < 0.75) return { TMPDIR: "@/tmpbase/" };
  if (roll < 0.83) return { TEMP: "@/tmpbase" };
  if (roll < 0.88) return { TMP: "@/tmpbase" };
  if (roll < 0.94) return { TMPDIR: "", TEMP: "@/tmpbase" };
  if (roll < 0.99) return { TMPDIR: "@/tmpbase", TEMP: "@/elsewhere" };
  return { TMPDIR: "@/tmpbase/missing", TEMP: "@/tmpbase" };
}

/** The head merged into the tip: clean (most), conflicting, an ancestor, the tip or no commit. */
function head(gen: Gen, fix: Fixture): string {
  const roll = gen.next();
  if (roll < 0.75) return fix.shas.clean;
  if (roll < 0.85) return fix.shas.conflict;
  if (roll < 0.9) return fix.shas.base;
  return roll < 0.94 ? fix.shas.tip : gen.pick(["0".repeat(40), "nonsense"]);
}

function environment(gen: Gen, fix: Fixture, path: string): Record<string, string> {
  const env: Record<string, string> = { PATH: path, ...temps(gen) };
  if (gen.chance(0.6)) env["LANG"] = gen.pick(["C.UTF-8", "en_US.UTF-8", "C"]);
  if (gen.chance(0.5)) env["X"] = "1";
  if (gen.chance(0.3)) env["Y"] = "a b";
  if (gen.chance(0.5)) env["HOME"] = join(fix.root, "home");
  return env;
}

/** `count` operations; a leading "@/" in an environment value is the side's operation directory. */
export function operations(fix: Fixture, seed: number, count: number): MergedOp[] {
  const gen = new Gen(seed);
  const ops: MergedOp[] = [];
  for (let index = 0; index < count; index++) {
    const path = { value: fix.path };
    let deadline: number | null = null;
    let cmd = command(gen, path, fix.path);
    const fake = gen.chance(0.1) ? gen.pick(Object.keys(fix.fakes)) : undefined;
    if (fake !== undefined) {
      const dir = fix.fakes[fake] ?? "";
      const alone = fake === "empty" || (fake === "noexec" && gen.chance(0.5));
      path.value = alone ? dir : `${dir}:${path.value}`;
    }
    // A check or a git step that outlives a short deadline; nothing prints before it.
    if (fake === "slow") deadline = 0.3;
    else if (gen.chance(0.003)) {
      deadline = 0.3;
      cmd = ["sh", "-c", "sleep 3"];
    }
    if (deadline === null && gen.chance(0.06)) deadline = gen.pick([-1, 600]);
    const env = environment(gen, fix, path.value);
    const extra = NAMES.filter(() => gen.chance(0.25));
    const merged = head(gen, fix);
    const where = gen.next();
    const root = where < 0.85 ? fix.repo : where < 0.95 ? "../../repo" : join(fix.root, "notrepo");
    ops.push({
      dir: String(index),
      env,
      root,
      tip: fix.shas.tip,
      head: merged,
      command: cmd,
      extra,
      deadline,
    });
  }
  return ops;
}

/** An operation as one side runs it: its directory, with a leading "@/" in the environment expanded
 * (a PATH may hold "@" itself, as pnpm's store does). */
export function placed(op: MergedOp, side: string): MergedOp & { cwd: string } {
  const cwd = join(side, op.dir);
  const env = Object.fromEntries(
    Object.entries(op.env).map(([name, value]) => [
      name,
      value.startsWith("@/") ? `${cwd}${value.slice(1)}` : value,
    ]),
  );
  return { ...op, env, cwd };
}

export type Ours = { result: boolean | "defer" | "invalid-utf8"; lines: string[]; reason?: string };

/** The port on node's adapters for one placed operation. */
export function ours(
  op: MergedOp & { cwd: string },
  platform?: string,
  runCheck = (request: CheckRequest): CheckRun => nodeRunCheck(request, platform),
): Ours {
  const lines: string[] = [];
  const clock = () => performance.now() / 1000;
  const ports: MergedResultPorts = {
    exec: spawnExec,
    runCheck,
    tree: nodeTempTree,
    clock,
    env: op.env,
    cwd: op.cwd,
    probe: (path, cwd) => probeGh(path, cwd),
    out: (line) => lines.push(line),
  };
  const deadline = op.deadline === null ? null : clock() + op.deadline;
  const input = { ...op, env: op.extra, deadline };
  try {
    return { result: mergedResultCheck(ports, input), lines };
  } catch (error) {
    if (
      error instanceof LandingInvariant &&
      error.message === "invalid UTF-8 from merged-result git"
    )
      return { result: "invalid-utf8", lines: error.lines() };
    if (error instanceof Defer) return { result: "defer", lines, reason: error.message };
    throw error;
  }
}

/** Runs `file args` to its exit; resolves to its exit code and stderr. */
function finished(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(file, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise<string>((resolve) =>
    child.on("exit", (code) => resolve(`${code}: ${stderr}`)),
  );
}

/** Starts Python's `_merged_result_check` over `ops`; resolves to its records once it exits. */
export function oracle(
  ops: readonly (MergedOp & { cwd: string })[],
  dir: string,
  shard: number,
): { output: string; done: Promise<string> } {
  const input = join(dir, `py-ops-${shard}.json`);
  const output = join(dir, `py-out-${shard}.jsonl`);
  writeFileSync(input, JSON.stringify(ops));
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    PYTHONUTF8: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { output, done: finished("python3", ["-c", ORACLE, SCRIPTS, input, output], env) };
}

/** `ours` over `ops` in a node child running this file, as `oracle` runs Python's. */
export function ported(
  ops: readonly (MergedOp & { cwd: string })[],
  dir: string,
  shard: number,
): { output: string; done: Promise<string> } {
  const input = join(dir, `ts-ops-${shard}.json`);
  const output = join(dir, `ts-out-${shard}.jsonl`);
  writeFileSync(input, JSON.stringify(ops));
  const env = { ...process.env, B6K_TS_SHARD: JSON.stringify([input, output]) };
  return { output, done: finished(process.execPath, [import.meta.filename], env) };
}

// A shard `ported` started: it writes one record per operation.
const SHARD = process.env["B6K_TS_SHARD"];
if (SHARD !== undefined) {
  const [input = "", output = ""] = JSON.parse(SHARD) as string[];
  const ops = JSON.parse(readFileSync(input, "utf8")) as (MergedOp & { cwd: string })[];
  writeFileSync(output, ops.map((op) => `${JSON.stringify(ours(op))}\n`).join(""));
}
